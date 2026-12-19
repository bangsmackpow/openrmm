import { env } from "cloudflare:workers";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import {
  normalizeVulnerabilityWorkflowStatus,
  parseVulnerabilityKbArticles,
  type DeviceVulnerabilitySummaryView,
  type VulnerabilityCatalogStatus,
  type VulnerabilityFindingView,
  type VulnerabilitiesPageData,
} from "#/lib/vulnerabilities";

export interface VulnerabilityQuery {
  search: string;
  severity: string;
  deviceId: string;
  status: "open" | "resolved" | "all";
  page: number;
}

const PAGE_SIZE = 100;

interface FindingJoinRow {
  id: string;
  device_id: string;
  device_name: string | null;
  cve_number: string;
  title: string;
  description: string | null;
  severity: string | null;
  base_score: number | null;
  impact: string | null;
  exploited: string | null;
  publicly_disclosed: string | null;
  release_number: string;
  product_name: string | null;
  installed_build: string | null;
  fixed_build: string | null;
  kb_articles_json: string;
  status: string;
  workflow_status: string;
  workflow_updated_at: string | null;
  workflow_note: string | null;
  patch_operation_id: string | null;
  detected_at: string;
  resolved_at: string | null;
  last_evaluated_at: string;
}

interface DeviceStatusJoinRow {
  device_id: string;
  device_name: string | null;
  os: string | null;
  os_version: string | null;
  product_name: string | null;
  installed_build: string | null;
  release_number: string | null;
  status: string;
  open_count: number;
  critical_count: number;
  important_count: number;
  evaluated_at: string | null;
  updated_at: string;
}

interface ReleaseSyncRow {
  scope: string;
  synced_at: string;
  details_json: string | null;
}

async function loadOnlineIds(): Promise<string[]> {
  try {
    return await gatewayStub(env).getOnlineDeviceIds();
  } catch {
    return [];
  }
}

export async function loadVulnerabilitiesPageData(
  tenantId: string,
  query: VulnerabilityQuery,
  canAdmin: boolean,
): Promise<VulnerabilitiesPageData> {
  const where = ["v.tenant_id = ?"];
  const binds: Array<string | number> = [tenantId];
  if (query.status !== "all") {
    where.push("v.status = ?");
    binds.push(query.status);
  }
  if (query.severity) {
    where.push("lower(COALESCE(v.severity, '')) = lower(?)");
    binds.push(query.severity);
  }
  if (query.deviceId) {
    where.push("v.device_id = ?");
    binds.push(query.deviceId);
  }
  const search = query.search.trim();
  if (search) {
    const pattern = `%${search}%`;
    where.push(
      "(v.cve_number LIKE ? OR v.title LIKE ? OR COALESCE(v.description, '') LIKE ? OR COALESCE(d.name, '') LIKE ? OR COALESCE(v.product_name, '') LIKE ?)",
    );
    binds.push(pattern, pattern, pattern, pattern, pattern);
  }
  const whereSql = where.join(" AND ");
  const page = Math.max(0, query.page);

  const [
    summaryRow,
    deviceStatusRows,
    findingCountRow,
    findingRows,
    catalogStateRow,
    affectedProductRows,
    onlineIds,
  ] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS open_count,
              COALESCE(SUM(CASE WHEN lower(COALESCE(severity, '')) = 'critical' THEN 1 ELSE 0 END), 0) AS critical_count,
              COALESCE(SUM(CASE WHEN lower(COALESCE(severity, '')) = 'important' THEN 1 ELSE 0 END), 0) AS important_count,
              COUNT(DISTINCT device_id) AS vulnerable_devices
         FROM device_vulnerabilities
        WHERE tenant_id = ? AND status = 'open'`,
    )
      .bind(tenantId)
      .first<{
        open_count: number;
        critical_count: number;
        important_count: number;
        vulnerable_devices: number;
      }>(),
    env.DB.prepare(
      `SELECT s.device_id, d.name AS device_name, d.os, d.os_version, s.product_name, s.installed_build,
              s.release_number, s.status, s.open_count, s.critical_count, s.important_count,
              s.evaluated_at, s.updated_at
         FROM device_vulnerability_status s
         LEFT JOIN devices d ON d.id = s.device_id AND d.tenant_id = s.tenant_id
        WHERE s.tenant_id = ?
        ORDER BY s.open_count DESC, s.critical_count DESC, COALESCE(d.name, s.device_id) COLLATE NOCASE`,
    )
      .bind(tenantId)
      .all<DeviceStatusJoinRow>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS count
         FROM device_vulnerabilities v
         LEFT JOIN devices d ON d.id = v.device_id AND d.tenant_id = v.tenant_id
        WHERE ${whereSql}`,
    )
      .bind(...binds)
      .first<{ count: number }>(),
    env.DB.prepare(
      `SELECT v.id, v.device_id, d.name AS device_name, v.cve_number, v.title, v.description, v.severity,
              v.base_score, v.impact, v.exploited, v.publicly_disclosed, v.release_number, v.product_name,
              v.installed_build, v.fixed_build, v.kb_articles_json, v.status, v.workflow_status,
              v.workflow_updated_at, v.workflow_note, v.patch_operation_id, v.detected_at, v.resolved_at,
              v.last_evaluated_at
         FROM device_vulnerabilities v
         LEFT JOIN devices d ON d.id = v.device_id AND d.tenant_id = v.tenant_id
        WHERE ${whereSql}
        ORDER BY CASE lower(COALESCE(v.severity, ''))
                   WHEN 'critical' THEN 0
                   WHEN 'important' THEN 1
                   WHEN 'moderate' THEN 2
                   WHEN 'low' THEN 3
                   ELSE 4
                 END,
                 COALESCE(v.base_score, 0) DESC,
                 v.cve_number ASC,
                 COALESCE(d.name, v.device_id) COLLATE NOCASE
        LIMIT ? OFFSET ?`,
    )
      .bind(...binds, PAGE_SIZE, page * PAGE_SIZE)
      .all<FindingJoinRow>(),
    env.DB.prepare(
      `SELECT scope, synced_at, details_json
         FROM vuln_sync_state
        WHERE scope LIKE 'release:%'
        ORDER BY synced_at DESC
        LIMIT 1`,
    ).first<ReleaseSyncRow>(),
    env.DB.prepare(
      "SELECT DISTINCT product_name FROM vuln_affected_products ORDER BY product_name COLLATE NOCASE",
    ).all<{ product_name: string }>(),
    loadOnlineIds(),
  ]);

  let releaseNumber: string | null = null;
  let advisoryCount = 0;
  if (catalogStateRow) {
    releaseNumber = catalogStateRow.scope.replace(/^release:/, "");
    try {
      const details = catalogStateRow.details_json
        ? (JSON.parse(catalogStateRow.details_json) as { releaseNumber?: string; advisoryCount?: number })
        : null;
      releaseNumber = details?.releaseNumber ?? releaseNumber;
      advisoryCount = details?.advisoryCount ?? 0;
    } catch {
      // Keep release parsed from scope when details are malformed.
    }
  }
  if (releaseNumber && advisoryCount === 0) {
    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM vuln_advisories WHERE release_number = ?")
      .bind(releaseNumber)
      .first<{ count: number }>();
    advisoryCount = Number(count?.count ?? 0);
  }

  const productNames = (affectedProductRows.results ?? []).map((row) => row.product_name);
  const catalog: VulnerabilityCatalogStatus = {
    releaseNumber,
    syncedAt: catalogStateRow?.synced_at ?? null,
    advisoryCount,
    affectedProductCount: productNames.length,
    productNames,
  };

  const online = new Set(onlineIds);
  const devices: DeviceVulnerabilitySummaryView[] = (deviceStatusRows.results ?? []).map((row) => ({
    deviceId: row.device_id,
    deviceName: row.device_name ?? "Unknown device",
    online: online.has(row.device_id),
    os: row.os ?? "",
    osVersion: row.os_version,
    productName: row.product_name,
    installedBuild: row.installed_build,
    releaseNumber: row.release_number,
    status: row.status,
    openCount: row.open_count,
    criticalCount: row.critical_count,
    importantCount: row.important_count,
    evaluatedAt: row.evaluated_at,
    updatedAt: row.updated_at,
  }));

  let assessedDevices = 0;
  let unsupportedDevices = 0;
  let noScanDevices = 0;
  for (const device of devices) {
    if (device.status === "assessed") assessedDevices += 1;
    else if (device.status === "unsupported") unsupportedDevices += 1;
    else if (["no_scan", "missing_build", "missing_revision"].includes(device.status)) noScanDevices += 1;
  }

  const findings: VulnerabilityFindingView[] = (findingRows.results ?? []).map((row) => ({
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name ?? "Unknown device",
    cveNumber: row.cve_number,
    title: row.title,
    description: row.description,
    severity: row.severity,
    baseScore: row.base_score,
    impact: row.impact,
    exploited: row.exploited,
    publiclyDisclosed: row.publicly_disclosed,
    releaseNumber: row.release_number,
    productName: row.product_name,
    installedBuild: row.installed_build,
    fixedBuild: row.fixed_build,
    kbArticles: parseVulnerabilityKbArticles(row.kb_articles_json),
    status: row.status === "resolved" ? "resolved" : "open",
    workflowStatus: normalizeVulnerabilityWorkflowStatus(row.workflow_status, row.status),
    workflowUpdatedAt: row.workflow_updated_at,
    workflowNote: row.workflow_note,
    patchOperationId: row.patch_operation_id,
    detectedAt: row.detected_at,
    resolvedAt: row.resolved_at,
    lastEvaluatedAt: row.last_evaluated_at,
  }));

  return {
    findings,
    totalFindings: Number(findingCountRow?.count ?? 0),
    page,
    pageSize: PAGE_SIZE,
    devices,
    catalog,
    summary: {
      openCount: Number(summaryRow?.open_count ?? 0),
      criticalCount: Number(summaryRow?.critical_count ?? 0),
      importantCount: Number(summaryRow?.important_count ?? 0),
      vulnerableDevices: Number(summaryRow?.vulnerable_devices ?? 0),
      assessedDevices,
      unsupportedDevices,
      noScanDevices,
    },
    filters: {
      search,
      severity: query.severity,
      deviceId: query.deviceId,
      status: query.status,
    },
    canAdmin,
    generatedAt: isoNow(),
  };
}
