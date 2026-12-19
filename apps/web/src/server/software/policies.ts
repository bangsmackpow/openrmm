import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { loadTenantGroups } from "#/server/groups";
import { normalizePolicyTargetType, resolvePolicyTargetDeviceIds } from "#/lib/policy-targets";

export interface SoftwarePolicyRow {
  id: string;
  tenant_id: string;
  name: string;
  app_id: string;
  target_type: string;
  target_id: string | null;
  enabled: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface SoftwareReconcileResult {
  added: number;
  removed: number;
}

export async function loadSoftwarePolicyRows(env: Env, tenantId: string): Promise<SoftwarePolicyRow[]> {
  const rows = await env.DB.prepare(
    "SELECT * FROM software_policies WHERE tenant_id = ? ORDER BY created_at DESC, name COLLATE NOCASE",
  )
    .bind(tenantId)
    .all<SoftwarePolicyRow>();
  return rows.results ?? [];
}

function pairKey(deviceId: string, appId: string): string {
  return `${deviceId}\u0000${appId}`;
}

/**
 * Reconciles policy-sourced device_software rows for one workspace.
 *
 * Desired rows are computed from all enabled policies using current site
 * assignments and group membership (including live smart-group evaluation and
 * predefined OS groups). Rows absent from any policy are removed only when
 * their source is 'policy'; manual deployments and auto-install rows are never
 * touched by policy reconciliation. Removing a policy stops managing/updating
 * the app but does not uninstall copies already present on endpoints.
 */
export async function reconcileSoftwarePolicies(
  env: Env,
  tenantId: string,
): Promise<SoftwareReconcileResult> {
  const now = isoNow();
  const [policyRows, existingRows, releaseRows] = await Promise.all([
    env.DB.prepare("SELECT * FROM software_policies WHERE tenant_id = ? AND enabled = 1")
      .bind(tenantId)
      .all<SoftwarePolicyRow>(),
    env.DB.prepare("SELECT device_id, app_id, source FROM device_software WHERE tenant_id = ?")
      .bind(tenantId)
      .all<{ device_id: string; app_id: string; source: string }>(),
    env.DB.prepare("SELECT app_id, version FROM software_releases").all<{ app_id: string; version: string }>(),
  ]);

  const policies = policyRows.results ?? [];
  const existing = existingRows.results ?? [];
  const releases = new Map((releaseRows.results ?? []).map((row) => [row.app_id, row.version]));

  const desired = new Map<string, { deviceId: string; appId: string }>();
  if (policies.length > 0) {
    const { groups, devices } = await loadTenantGroups(tenantId, undefined, env.DB);
    const groupMemberIds = new Map<string, string[]>(groups.map((group) => [group.id, group.memberIds]));
    for (const policy of policies) {
      const targetType = normalizePolicyTargetType(policy.target_type);
      if (!targetType) continue;
      const deviceIds = resolvePolicyTargetDeviceIds(
        { targetType, targetId: policy.target_id },
        devices,
        groupMemberIds,
      );
      for (const deviceId of deviceIds) {
        desired.set(pairKey(deviceId, policy.app_id), { deviceId, appId: policy.app_id });
      }
    }
  }

  const existingKeys = new Set(existing.map((row) => pairKey(row.device_id, row.app_id)));
  const statements: D1PreparedStatement[] = [];
  let added = 0;
  let removed = 0;

  for (const [key, item] of desired) {
    if (existingKeys.has(key)) continue;
    const version = releases.get(item.appId);
    if (!version) continue;
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO device_software
           (tenant_id, device_id, app_id, target_version, status, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 'policy', ?, ?)`,
      ).bind(tenantId, item.deviceId, item.appId, version, now, now),
    );
    added += 1;
  }

  for (const row of existing) {
    if (row.source !== "policy") continue;
    if (desired.has(pairKey(row.device_id, row.app_id))) continue;
    statements.push(
      env.DB.prepare(
        `DELETE FROM device_software
          WHERE tenant_id = ? AND device_id = ? AND app_id = ? AND source = 'policy'`,
      ).bind(tenantId, row.device_id, row.app_id),
    );
    removed += 1;
  }

  for (let index = 0; index < statements.length; index += 40) {
    await env.DB.batch(statements.slice(index, index + 40));
  }

  return { added, removed };
}

/** Reconciles software policies and pushes desired software to online agents. */
export async function reconcileSoftwarePoliciesAndPush(
  env: Env,
  tenantId: string,
): Promise<SoftwareReconcileResult> {
  const result = await reconcileSoftwarePolicies(env, tenantId);
  try {
    await gatewayStub(env).refreshAllSoftware();
  } catch (error) {
    console.warn("software policy: gateway software refresh failed", error);
  }
  return result;
}

/** Reconciles software policies for every workspace that has at least one policy. */
export async function reconcileAllSoftwarePolicies(
  env: Env,
): Promise<{ tenants: number; added: number; removed: number }> {
  const rows = await env.DB.prepare("SELECT DISTINCT tenant_id FROM software_policies").all<{ tenant_id: string }>();
  let added = 0;
  let removed = 0;
  for (const row of rows.results ?? []) {
    const result = await reconcileSoftwarePolicies(env, row.tenant_id);
    added += result.added;
    removed += result.removed;
  }
  return { tenants: rows.results?.length ?? 0, added, removed };
}
