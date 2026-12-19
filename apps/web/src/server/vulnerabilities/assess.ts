import { randomUUID } from "node:crypto";
import { isoNow } from "#/server/gateway/shared";
import type { VulnerabilityKbArticle } from "#/lib/vulnerabilities";
import {
  compareBuildNumbers,
  ensureVulnerabilityCatalog,
  listSyncStates,
  parseBuildNumber,
  resolveWindowsProduct,
  selectPrimaryKbArticle,
  type ParsedBuild,
  type WindowsProductResolution,
} from "#/server/vulnerabilities/msrc";

interface DeviceAssessmentRow {
  id: string;
  tenant_id: string;
  name: string;
  os: string;
  os_version: string | null;
  arch: string;
  patch_state: string | null;
  os_caption: string | null;
  os_build: string | null;
}

interface StatusRow {
  device_id: string;
  tenant_id: string;
  release_number: string | null;
  product_name: string | null;
  installed_build: string | null;
  status: string;
  open_count: number;
  critical_count: number;
  important_count: number;
  evaluated_at: string | null;
  updated_at: string;
}

interface AdvisoryRow {
  release_number: string;
  cve_number: string;
  title: string;
  description: string | null;
  severity: string | null;
  base_score: number | null;
  impact: string | null;
  exploited: string | null;
  publicly_disclosed: string | null;
  updated_at: string;
}

interface AffectedRow {
  id: string;
  release_number: string;
  product_name: string;
  cve_number: string;
  architecture: string | null;
  base_product_version: string | null;
  severity: string | null;
  kb_articles_json: string;
  synced_at: string;
}

interface ExistingFindingRow {
  id: string;
  tenant_id: string;
  device_id: string;
  cve_number: string;
  status: string;
  detected_at: string;
}

interface CandidateFinding {
  cveNumber: string;
  severity: string | null;
  fixedBuild: ParsedBuild;
  fixedBuildRaw: string | null;
  kbArticles: VulnerabilityKbArticle[];
}

export interface VulnerabilityTickResult {
  releaseNumber: string | null;
  releaseSyncedAt: string | null;
  advisoryCount: number;
  products: Array<{ key: string; status: string; count: number; error?: string }>;
  errors: string[];
  evaluatedDevices: number;
  statusesUpdated: number;
  findingsWritten: number;
}

function parseKbArticles(json: string): VulnerabilityKbArticle[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is VulnerabilityKbArticle => Boolean(entry) && typeof entry === "object");
  } catch {
    return [];
  }
}

function laterIso(left: string | null | undefined, right: string | null | undefined): string {
  return (left ?? "") >= (right ?? "") ? (left ?? "") : (right ?? "");
}

async function loadDeviceAssessmentRows(env: Env, deviceIds?: string[]): Promise<DeviceAssessmentRow[]> {
  const filter = deviceIds && deviceIds.length > 0 ? [...new Set(deviceIds)] : null;
  const sql = `SELECT d.id, d.tenant_id, d.name, d.os, d.os_version, d.arch,
            ps.state AS patch_state, ps.os_caption, ps.os_build
       FROM devices d
       LEFT JOIN device_patch_status ps ON ps.device_id = d.id AND ps.tenant_id = d.tenant_id
      ${filter ? `WHERE d.id IN (${filter.map(() => "?").join(", ")})` : ""}
      ORDER BY d.name COLLATE NOCASE`;
  const statement = env.DB.prepare(sql);
  const rows = await (filter ? statement.bind(...filter) : statement).all<DeviceAssessmentRow>();
  return rows.results ?? [];
}

async function applyStatements(env: Env, statements: D1PreparedStatement[]): Promise<void> {
  for (let index = 0; index < statements.length; index += 40) {
    await env.DB.batch(statements.slice(index, index + 40));
  }
}

/**
 * Synchronizes the Microsoft Security Update Guide catalog (throttled to 24h
 * unless force is set), evaluates every device against its matching Windows
 * product fixed builds, upserts open findings preserving first-detected time,
 * resolves findings no longer present, and updates per-device assessment
 * status/counts. Designed for the 6-hour cron and the admin sync action.
 */
export async function runVulnerabilityTick(
  env: Env,
  options: { force?: boolean; deviceIds?: string[] } = {},
): Promise<VulnerabilityTickResult> {
  const force = Boolean(options.force);
  const devices = await loadDeviceAssessmentRows(env, options.deviceIds);
  const withProducts = devices.map((device) => ({
    device,
    result: resolveWindowsProduct({
      os: device.os,
      arch: device.arch,
      osVersion: device.os_version,
      osCaption: device.os_caption,
      osBuild: device.os_build,
    }),
  }));
  const resolutions = withProducts
    .map((entry) => entry.result.resolution)
    .filter((resolution): resolution is WindowsProductResolution => resolution !== null);

  const catalog = await ensureVulnerabilityCatalog(env, resolutions, { force });
  if (!catalog.releaseNumber) {
    console.warn("vulnerability tick: catalog unavailable", catalog.errors);
    return {
      releaseNumber: null,
      releaseSyncedAt: null,
      advisoryCount: 0,
      products: catalog.products.map((product) => ({
        key: product.key,
        status: product.status,
        count: product.count,
        error: product.error,
      })),
      errors: catalog.errors,
      evaluatedDevices: 0,
      statusesUpdated: 0,
      findingsWritten: 0,
    };
  }

  const release = catalog.releaseNumber;
  const syncStates = await listSyncStates(env);
  const syncStateByScope = new Map(syncStates.map((row) => [row.scope, row]));
  const releaseSyncedAt =
    syncStateByScope.get(`release:${release}`)?.synced_at ?? catalog.releaseSyncedAt ?? null;
  const now = isoNow();

  const existingStatusRows = await env.DB.prepare("SELECT * FROM device_vulnerability_status").all<StatusRow>();
  const existingStatusByDevice = new Map((existingStatusRows.results ?? []).map((row) => [row.device_id, row]));
  const statusStatements: D1PreparedStatement[] = [];
  const dirtyAssessed: Array<{
    device: DeviceAssessmentRow;
    resolution: WindowsProductResolution;
    installedBuild: string;
  }> = [];
  let statusesUpdated = 0;

  function statusUpsert(
    device: DeviceAssessmentRow,
    status: string,
    productName: string | null,
    installedBuild: string | null,
    counts: { open: number; critical: number; important: number },
  ): D1PreparedStatement {
    return env.DB.prepare(
      `INSERT INTO device_vulnerability_status
         (device_id, tenant_id, release_number, product_name, installed_build, status, open_count,
          critical_count, important_count, evaluated_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         tenant_id = excluded.tenant_id,
         release_number = excluded.release_number,
         product_name = excluded.product_name,
         installed_build = excluded.installed_build,
         status = excluded.status,
         open_count = excluded.open_count,
         critical_count = excluded.critical_count,
         important_count = excluded.important_count,
         evaluated_at = excluded.evaluated_at,
         updated_at = excluded.updated_at`,
    ).bind(
      device.id,
      device.tenant_id,
      release,
      productName,
      installedBuild,
      status,
      counts.open,
      counts.critical,
      counts.important,
      now,
      now,
    );
  }

  for (const { device, result } of withProducts) {
    const existing = existingStatusByDevice.get(device.id);
    const desiredBuild = device.os_build?.trim() || device.os_version?.trim() || null;
    if (!result.resolution) {
      const status =
        result.reason === "unsupported"
          ? "unsupported"
          : result.reason === "missing_revision"
            ? "missing_revision"
            : "no_scan";
      if (
        !existing ||
        existing.status !== status ||
        existing.release_number !== release ||
        existing.product_name !== null ||
        existing.installed_build !== desiredBuild
      ) {
        statusStatements.push(statusUpsert(device, status, null, desiredBuild, { open: 0, critical: 0, important: 0 }));
        statusStatements.push(
          env.DB.prepare(
            `UPDATE device_vulnerabilities
                SET status = 'resolved', workflow_status = 'resolved', workflow_updated_at = COALESCE(workflow_updated_at, ?),
                    resolved_at = COALESCE(resolved_at, ?), last_evaluated_at = ?, updated_at = ?
              WHERE tenant_id = ? AND device_id = ? AND finding_type = 'os' AND status = 'open'`,
          ).bind(now, now, now, now, device.tenant_id, device.id),
        );
        statusesUpdated += 1;
      }
      continue;
    }

    const resolution = result.resolution;
    const productScope = `product:${release}:${resolution.key}`;
    const productState = syncStateByScope.get(productScope);
    if (!productState) {
      const status = "pending_sync";
      if (
        !existing ||
        existing.status !== status ||
        existing.release_number !== release ||
        existing.product_name !== resolution.primaryProductName ||
        existing.installed_build !== desiredBuild
      ) {
        statusStatements.push(
          statusUpsert(device, status, resolution.primaryProductName, desiredBuild, { open: 0, critical: 0, important: 0 }),
        );
        statusesUpdated += 1;
      }
      continue;
    }

    const installedBuild = `${resolution.build.major}.${resolution.build.minor}.${resolution.build.build}.${resolution.build.revision}`;
    const latestSyncAt = laterIso(releaseSyncedAt, productState.synced_at);
    const dirty =
      !existing ||
      existing.status !== "assessed" ||
      existing.release_number !== release ||
      existing.product_name !== resolution.primaryProductName ||
      existing.installed_build !== installedBuild ||
      existing.updated_at < latestSyncAt;
    if (!dirty) continue;
    dirtyAssessed.push({ device, resolution, installedBuild });
  }

  await applyStatements(env, statusStatements);
  if (dirtyAssessed.length === 0) {
    return {
      releaseNumber: release,
      releaseSyncedAt,
      advisoryCount: catalog.advisoryCount,
      products: catalog.products.map((product) => ({
        key: product.key,
        status: product.status,
        count: product.count,
        error: product.error,
      })),
      errors: catalog.errors,
      evaluatedDevices: 0,
      statusesUpdated,
      findingsWritten: 0,
    };
  }

  const advisoryRows = await env.DB.prepare("SELECT * FROM vuln_advisories WHERE release_number = ?")
    .bind(release)
    .all<AdvisoryRow>();
  const advisoryByCve = new Map((advisoryRows.results ?? []).map((row) => [row.cve_number, row]));

  const productNames = [
    ...new Set(dirtyAssessed.flatMap((entry) => entry.resolution.productNames)),
  ];
  const placeholders = productNames.map(() => "?").join(", ");
  const affectedRows = await env.DB.prepare(
    `SELECT * FROM vuln_affected_products
      WHERE release_number = ? AND product_name IN (${placeholders})`,
  )
    .bind(release, ...productNames)
    .all<AffectedRow>();

  const affectedByProduct = new Map<string, CandidateFinding[]>();
  for (const row of affectedRows.results ?? []) {
    const kbArticles = parseKbArticles(row.kb_articles_json);
    const primary = selectPrimaryKbArticle(kbArticles);
    const fixedBuild = parseBuildNumber(primary?.fixedBuildNumber);
    if (!fixedBuild || fixedBuild.revision === null || !row.cve_number) continue;
    const list = affectedByProduct.get(row.product_name) ?? [];
    list.push({
      cveNumber: row.cve_number,
      severity: (row.severity ?? "").trim() || null,
      fixedBuild,
      fixedBuildRaw: primary?.fixedBuildNumber ?? fixedBuild.raw,
      kbArticles,
    });
    affectedByProduct.set(row.product_name, list);
  }

  const deviceIds = [...new Set(dirtyAssessed.map((entry) => entry.device.id))];
  const existingFindingsByDevice = new Map<string, ExistingFindingRow[]>();
  for (let index = 0; index < deviceIds.length; index += 64) {
    const chunk = deviceIds.slice(index, index + 64);
    const rows = await env.DB.prepare(
      `SELECT id, tenant_id, device_id, cve_number, status, detected_at
         FROM device_vulnerabilities
        WHERE finding_type = 'os' AND device_id IN (${chunk.map(() => "?").join(", ")})`,
    )
      .bind(...chunk)
      .all<ExistingFindingRow>();
    for (const row of rows.results ?? []) {
      const list = existingFindingsByDevice.get(row.device_id) ?? [];
      list.push(row);
      existingFindingsByDevice.set(row.device_id, list);
    }
  }

  const findingStatements: D1PreparedStatement[] = [];
  let findingsWritten = 0;
  for (const { device, resolution, installedBuild } of dirtyAssessed) {
    const current = new Map<string, CandidateFinding>();
    for (const productName of resolution.productNames) {
      for (const candidate of affectedByProduct.get(productName) ?? []) {
        if (
          candidate.fixedBuild.major !== resolution.build.major ||
          candidate.fixedBuild.minor !== resolution.build.minor ||
          candidate.fixedBuild.build !== resolution.build.build
        ) {
          continue;
        }
        if (compareBuildNumbers(resolution.build, candidate.fixedBuild) >= 0) continue;
        const existingCandidate = current.get(candidate.cveNumber);
        if (
          !existingCandidate ||
          compareBuildNumbers(candidate.fixedBuild, existingCandidate.fixedBuild) > 0
        ) {
          current.set(candidate.cveNumber, candidate);
        }
      }
    }

    let criticalCount = 0;
    let importantCount = 0;
    for (const [cveNumber, candidate] of current) {
      const advisory = advisoryByCve.get(cveNumber);
      const severity = advisory?.severity?.trim() || candidate.severity || null;
      const normalizedSeverity = severity?.toLowerCase();
      if (normalizedSeverity === "critical") criticalCount += 1;
      if (normalizedSeverity === "important") importantCount += 1;
      findingStatements.push(
        env.DB.prepare(
          `INSERT INTO device_vulnerabilities
             (id, tenant_id, device_id, cve_number, finding_type, product_key, title, description, severity,
              base_score, impact, exploited, publicly_disclosed, release_number, product_name, installed_build,
              fixed_build, kb_articles_json, status, detected_at, resolved_at, last_evaluated_at, updated_at)
           VALUES (?, ?, ?, ?, 'os', 'windows-os', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, ?, ?)
           ON CONFLICT(device_id, finding_type, product_key, cve_number) DO UPDATE SET
             tenant_id = excluded.tenant_id,
             title = excluded.title,
             description = excluded.description,
             severity = excluded.severity,
             base_score = excluded.base_score,
             impact = excluded.impact,
             exploited = excluded.exploited,
             publicly_disclosed = excluded.publicly_disclosed,
             release_number = excluded.release_number,
             product_name = excluded.product_name,
             installed_build = excluded.installed_build,
             fixed_build = excluded.fixed_build,
             kb_articles_json = excluded.kb_articles_json,
             status = 'open',
             workflow_status = CASE
               WHEN device_vulnerabilities.status = 'resolved' THEN 'open'
               ELSE device_vulnerabilities.workflow_status
             END,
             patch_operation_id = CASE
               WHEN device_vulnerabilities.status = 'resolved' THEN NULL
               ELSE device_vulnerabilities.patch_operation_id
             END,
             detected_at = CASE
               WHEN device_vulnerabilities.status = 'resolved' THEN excluded.detected_at
               ELSE device_vulnerabilities.detected_at
             END,
             resolved_at = NULL,
             last_evaluated_at = excluded.last_evaluated_at,
             updated_at = excluded.updated_at`,
        ).bind(
          `vln_${randomUUID()}`,
          device.tenant_id,
          device.id,
          cveNumber,
          advisory?.title ?? cveNumber,
          advisory?.description ?? null,
          severity,
          advisory?.base_score ?? null,
          advisory?.impact ?? null,
          advisory?.exploited ?? null,
          advisory?.publicly_disclosed ?? null,
          release,
          resolution.primaryProductName,
          installedBuild,
          candidate.fixedBuildRaw,
          JSON.stringify(candidate.kbArticles),
          now,
          now,
          now,
        ),
      );
      findingsWritten += 1;
    }

    const existingRows = existingFindingsByDevice.get(device.id) ?? [];
    for (const row of existingRows) {
      if (row.status !== "open" || current.has(row.cve_number)) continue;
      findingStatements.push(
        env.DB.prepare(
          `UPDATE device_vulnerabilities
              SET status = 'resolved', workflow_status = 'resolved', workflow_updated_at = COALESCE(workflow_updated_at, ?),
                  resolved_at = ?, last_evaluated_at = ?, updated_at = ?
            WHERE id = ? AND tenant_id = ? AND finding_type = 'os'`,
        ).bind(now, now, now, now, row.id, device.tenant_id),
      );
    }

    findingStatements.push(
      env.DB.prepare(
        `INSERT INTO device_vulnerability_status
           (device_id, tenant_id, release_number, product_name, installed_build, status, open_count,
            critical_count, important_count, evaluated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'assessed', ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           release_number = excluded.release_number,
           product_name = excluded.product_name,
           installed_build = excluded.installed_build,
           status = 'assessed',
           open_count = excluded.open_count,
           critical_count = excluded.critical_count,
           important_count = excluded.important_count,
           evaluated_at = excluded.evaluated_at,
           updated_at = excluded.updated_at`,
      ).bind(
        device.id,
        device.tenant_id,
        release,
        resolution.primaryProductName,
        installedBuild,
        current.size,
        criticalCount,
        importantCount,
        now,
        now,
      ),
    );
    statusesUpdated += 1;
  }

  await applyStatements(env, findingStatements);
  return {
    releaseNumber: release,
    releaseSyncedAt,
    advisoryCount: catalog.advisoryCount,
    products: catalog.products.map((product) => ({
      key: product.key,
      status: product.status,
      count: product.count,
      error: product.error,
    })),
    errors: catalog.errors,
    evaluatedDevices: dirtyAssessed.length,
    statusesUpdated,
    findingsWritten,
  };
}
