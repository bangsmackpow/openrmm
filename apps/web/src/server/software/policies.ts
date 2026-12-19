import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { loadTenantGroups } from "#/server/groups";
import { normalizePolicyTargetType, resolvePolicyTargetDeviceIds } from "#/lib/policy-targets";
import {
  effectiveRolloutDelayHours,
  normalizeRolloutDelayHours,
  softwareRolloutNotBeforeAt,
} from "#/lib/software-rollout";

export interface SoftwarePolicyRow {
  id: string;
  tenant_id: string;
  name: string;
  app_id: string;
  target_type: string;
  target_id: string | null;
  enabled: number;
  rollout_delay_hours: number;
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
    env.DB.prepare(
      "SELECT device_id, app_id, source, rollout_delay_hours FROM device_software WHERE tenant_id = ?",
    )
      .bind(tenantId)
      .all<{ device_id: string; app_id: string; source: string; rollout_delay_hours: number }>(),
    env.DB.prepare("SELECT app_id, version, updated_at FROM software_releases").all<{
      app_id: string;
      version: string;
      updated_at: string;
    }>(),
  ]);

  const policies = policyRows.results ?? [];
  const existing = existingRows.results ?? [];
  const existingByKey = new Map(existing.map((row) => [pairKey(row.device_id, row.app_id), row]));
  const releases = new Map((releaseRows.results ?? []).map((row) => [row.app_id, row]));

  const desired = new Map<string, { deviceId: string; appId: string; delayHours: number }>();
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
      const policyDelay = normalizeRolloutDelayHours(policy.rollout_delay_hours);
      for (const deviceId of deviceIds) {
        const key = pairKey(deviceId, policy.app_id);
        const previous = desired.get(key);
        desired.set(key, {
          deviceId,
          appId: policy.app_id,
          delayHours: previous
            ? effectiveRolloutDelayHours(previous.delayHours, policyDelay)
            : policyDelay,
        });
      }
    }
  }

  const statements: D1PreparedStatement[] = [];
  let added = 0;
  let removed = 0;

  for (const [key, item] of desired) {
    const existingRow = existingByKey.get(key);
    if (existingRow) {
      // Manual deployments keep their own immediate semantics; policy rows
      // track the shortest matching ring delay and update without re-creating.
      if (
        existingRow.source === "policy" &&
        normalizeRolloutDelayHours(existingRow.rollout_delay_hours) !== item.delayHours
      ) {
        statements.push(
          env.DB.prepare(
            `UPDATE device_software
                SET rollout_delay_hours = ?,
                    rollout_not_before_at = CASE WHEN ? = 0 THEN NULL ELSE rollout_not_before_at END,
                    updated_at = ?
              WHERE tenant_id = ? AND device_id = ? AND app_id = ? AND source = 'policy'`,
          ).bind(item.delayHours, item.delayHours, now, tenantId, item.deviceId, item.appId),
        );
      }
      continue;
    }
    const release = releases.get(item.appId);
    if (!release) continue;
    const computedNotBefore = softwareRolloutNotBeforeAt(release.updated_at, item.delayHours);
    const notBefore = computedNotBefore && Date.parse(computedNotBefore) > Date.parse(now) ? computedNotBefore : null;
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO device_software
           (tenant_id, device_id, app_id, target_version, status, source, rollout_delay_hours,
            rollout_not_before_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 'policy', ?, ?, ?, ?)`,
      ).bind(tenantId, item.deviceId, item.appId, release.version, item.delayHours, notBefore, now, now),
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
