import { randomUUID } from "node:crypto";
import { isoNow } from "#/server/gateway/shared";
import { compareVersions } from "#/lib/version";
import {
  resolveInventoryThirdPartyProduct,
  describeFixedVersionForSpec,
  isVersionAffectedBySpec,
  parseAffectedSpec,
  type ThirdPartyAffectedSpec,
  type ThirdPartyProductDefinition,
} from "#/lib/third-party";

export interface ThirdPartyAssessmentResult {
  evaluatedDevices: number;
  findingsWritten: number;
  resolved: number;
}

export interface ThirdPartyAssessmentScope {
  tenantId?: string;
  deviceIds?: string[];
}

interface DeviceRow {
  id: string;
  tenant_id: string;
  name: string;
}

interface InventoryRow {
  device_id: string;
  display_name: string;
  display_version: string | null;
  publisher: string | null;
}

interface ExistingAppFindingRow {
  id: string;
  tenant_id: string;
  device_id: string;
  cve_number: string;
  product_key: string;
  status: string;
}

interface AdvisoryRow {
  product_key: string;
  cve_number: string;
  title: string;
  description: string | null;
  severity: string | null;
  base_score: number | null;
  advisory_url: string | null;
  ranges_json: string;
}

interface PreparedAdvisory extends AdvisoryRow {
  spec: ThirdPartyAffectedSpec;
}

interface InstalledProduct {
  product: ThirdPartyProductDefinition;
  version: string;
}

function buildScope(scope: ThirdPartyAssessmentScope | undefined, alias = "d"): { where: string; binds: string[] } {
  const clauses: string[] = [];
  const binds: string[] = [];
  if (scope?.tenantId) {
    clauses.push(`${alias}.tenant_id = ?`);
    binds.push(scope.tenantId);
  }
  if (scope?.deviceIds && scope.deviceIds.length > 0) {
    const unique = [...new Set(scope.deviceIds)];
    clauses.push(`${alias}.id IN (${unique.map(() => "?").join(", ")})`);
    binds.push(...unique);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", binds };
}

async function applyStatements(env: Env, statements: D1PreparedStatement[]): Promise<void> {
  for (let index = 0; index < statements.length; index += 40) {
    await env.DB.batch(statements.slice(index, index + 40));
  }
}

/**
 * Evaluates every supported third-party application in a device's installed
 * software inventory against the synced NVD advisory catalog. Findings are
 * upserted preserving operator workflow/detected time, and app findings no
 * longer matching (app upgraded/removed) are auto-resolved.
 */
export async function assessThirdPartyVulnerabilities(
  env: Env,
  scope?: ThirdPartyAssessmentScope,
): Promise<ThirdPartyAssessmentResult> {
  const now = isoNow();
  const deviceScope = buildScope(scope, "d");
  const [deviceRows, inventoryRows, managedRows, existingRows] = await Promise.all([
    env.DB.prepare(
      `SELECT d.id, d.tenant_id, d.name FROM devices d ${deviceScope.where} ORDER BY d.name COLLATE NOCASE`,
    )
      .bind(...deviceScope.binds)
      .all<DeviceRow>(),
    env.DB.prepare(
      `SELECT i.device_id, i.display_name, i.display_version, i.publisher
         FROM device_software_inventory i
         JOIN devices d ON d.id = i.device_id AND d.tenant_id = i.tenant_id
         ${deviceScope.where}`,
    )
      .bind(...deviceScope.binds)
      .all<InventoryRow>(),
    env.DB.prepare(
      `SELECT ds.device_id, ds.app_id
         FROM device_software ds
         JOIN devices d ON d.id = ds.device_id AND d.tenant_id = ds.tenant_id
         ${deviceScope.where}`,
    )
      .bind(...deviceScope.binds)
      .all<{ device_id: string; app_id: string }>(),
    env.DB.prepare(
      `SELECT v.id, v.tenant_id, v.device_id, v.cve_number, v.product_key, v.status
         FROM device_vulnerabilities v
         JOIN devices d ON d.id = v.device_id AND d.tenant_id = v.tenant_id
         ${deviceScope.where ? `${deviceScope.where} AND v.finding_type = 'application'` : "WHERE v.finding_type = 'application'"}`,
    )
      .bind(...deviceScope.binds)
      .all<ExistingAppFindingRow>(),
  ]);

  const devices = deviceRows.results ?? [];
  if (devices.length === 0) return { evaluatedDevices: 0, findingsWritten: 0, resolved: 0 };
  const deviceById = new Map(devices.map((device) => [device.id, device]));

  const managedByDevice = new Map<string, Set<string>>();
  for (const row of managedRows.results ?? []) {
    const set = managedByDevice.get(row.device_id) ?? new Set<string>();
    set.add(row.app_id);
    managedByDevice.set(row.device_id, set);
  }

  const inventoryByDevice = new Map<string, InventoryRow[]>();
  for (const row of inventoryRows.results ?? []) {
    if (!deviceById.has(row.device_id)) continue;
    const list = inventoryByDevice.get(row.device_id) ?? [];
    list.push(row);
    inventoryByDevice.set(row.device_id, list);
  }

  // Resolve products per device and keep the lowest reported version when a
  // product appears more than once in the uninstall registry.
  const installedByDevice = new Map<string, Map<string, InstalledProduct>>();
  const allProductKeys = new Set<string>();
  for (const device of devices) {
    const managedApps = managedByDevice.get(device.id) ?? new Set<string>();
    const installed = new Map<string, InstalledProduct>();
    for (const item of inventoryByDevice.get(device.id) ?? []) {
      const resolved = resolveInventoryThirdPartyProduct({
        displayName: item.display_name,
        displayVersion: item.display_version,
        publisher: item.publisher,
        catalogManaged: managedApps.has("firefox") && /firefox/i.test(item.display_name),
      });
      if (!resolved) continue;
      const existing = installed.get(resolved.product.key);
      if (!existing || compareVersions(resolved.version, existing.version) < 0) {
        installed.set(resolved.product.key, { product: resolved.product, version: resolved.version });
      }
      allProductKeys.add(resolved.product.key);
    }
    installedByDevice.set(device.id, installed);
  }

  const advisoriesByProduct = new Map<string, PreparedAdvisory[]>();
  if (allProductKeys.size > 0) {
    const keys = [...allProductKeys];
    const placeholders = keys.map(() => "?").join(", ");
    const rows = await env.DB.prepare(
      `SELECT product_key, cve_number, title, description, severity, base_score, advisory_url, ranges_json
         FROM third_party_advisories
        WHERE product_key IN (${placeholders})`,
    )
      .bind(...keys)
      .all<AdvisoryRow>();
    for (const row of rows.results ?? []) {
      const spec = parseAffectedSpec(row.ranges_json);
      const list = advisoriesByProduct.get(row.product_key) ?? [];
      list.push({ ...row, spec });
      advisoriesByProduct.set(row.product_key, list);
    }
  }

  const existingByDevice = new Map<string, ExistingAppFindingRow[]>();
  for (const row of existingRows.results ?? []) {
    if (!deviceById.has(row.device_id)) continue;
    const list = existingByDevice.get(row.device_id) ?? [];
    list.push(row);
    existingByDevice.set(row.device_id, list);
  }

  const statements: D1PreparedStatement[] = [];
  let findingsWritten = 0;
  let resolved = 0;

  for (const device of devices) {
    const installed = installedByDevice.get(device.id) ?? new Map<string, InstalledProduct>();
    const candidateKeys = new Set<string>();
    for (const [productKey, installedProduct] of installed) {
      const advisories = advisoriesByProduct.get(productKey) ?? [];
      for (const advisory of advisories) {
        if (!isVersionAffectedBySpec(installedProduct.version, advisory.spec)) continue;
        const findingKey = `${productKey}\u0000${advisory.cve_number}`;
        if (candidateKeys.has(findingKey)) continue;
        candidateKeys.add(findingKey);
        const fixedVersion = describeFixedVersionForSpec(advisory.spec);
        statements.push(
          env.DB.prepare(
            `INSERT INTO device_vulnerabilities
               (id, tenant_id, device_id, cve_number, finding_type, product_key, title, description, severity,
                base_score, impact, exploited, publicly_disclosed, release_number, product_name, app_id, vendor,
                installed_build, fixed_build, installed_version, fixed_version, kb_articles_json, status,
                detected_at, resolved_at, last_evaluated_at, updated_at)
             VALUES (?, ?, ?, ?, 'application', ?, ?, ?, ?, ?, NULL, NULL, NULL, 'nvd', ?, ?, ?, NULL, NULL, ?, ?, '[]',
                     'open', ?, NULL, ?, ?)
             ON CONFLICT(device_id, finding_type, product_key, cve_number) DO UPDATE SET
               tenant_id = excluded.tenant_id,
               title = excluded.title,
               description = excluded.description,
               severity = excluded.severity,
               base_score = excluded.base_score,
               release_number = excluded.release_number,
               product_name = excluded.product_name,
               app_id = excluded.app_id,
               vendor = excluded.vendor,
               installed_version = excluded.installed_version,
               fixed_version = excluded.fixed_version,
               status = 'open',
               workflow_status = CASE
                 WHEN device_vulnerabilities.status = 'resolved' THEN 'open'
                 ELSE device_vulnerabilities.workflow_status
               END,
               remediation_ref = CASE
                 WHEN device_vulnerabilities.status = 'resolved' THEN NULL
                 ELSE device_vulnerabilities.remediation_ref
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
            advisory.cve_number,
            productKey,
            advisory.title,
            advisory.description,
            advisory.severity,
            advisory.base_score,
            installedProduct.product.label,
            installedProduct.product.catalogAppId ?? null,
            installedProduct.product.vendor,
            installedProduct.version,
            fixedVersion,
            now,
            now,
            now,
          ),
        );
        findingsWritten += 1;
      }
    }

    for (const row of existingByDevice.get(device.id) ?? []) {
      if (row.status !== "open") continue;
      const findingKey = `${row.product_key}\u0000${row.cve_number}`;
      if (candidateKeys.has(findingKey)) continue;
      statements.push(
        env.DB.prepare(
          `UPDATE device_vulnerabilities
              SET status = 'resolved',
                  workflow_status = 'resolved',
                  workflow_updated_at = COALESCE(workflow_updated_at, ?),
                  resolved_at = COALESCE(resolved_at, ?),
                  last_evaluated_at = ?,
                  updated_at = ?
            WHERE id = ? AND tenant_id = ? AND finding_type = 'application' AND status = 'open'`,
        ).bind(now, now, now, now, row.id, row.tenant_id),
      );
      resolved += 1;
    }
  }

  await applyStatements(env, statements);
  return { evaluatedDevices: devices.length, findingsWritten, resolved };
}

export async function runThirdPartyAssessmentGlobal(env: Env): Promise<ThirdPartyAssessmentResult> {
  return assessThirdPartyVulnerabilities(env);
}

export async function runThirdPartyAssessmentForDevices(
  env: Env,
  options: ThirdPartyAssessmentScope,
): Promise<ThirdPartyAssessmentResult> {
  return assessThirdPartyVulnerabilities(env, options);
}
