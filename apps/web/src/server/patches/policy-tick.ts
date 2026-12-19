import { randomUUID } from "node:crypto";
import { writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import {
  hasMaintenanceWindow,
  isWithinMaintenanceWindow,
  patchUpdateIsEligible,
  sortPatchUpdatesByPriority,
} from "#/lib/patch-policies";
import { loadPatchPolicyContext } from "#/server/patches/policies";
import {
  parseJsonArray,
  PATCH_ACTIVE_STATUSES,
  PATCH_MAX_TARGETS,
  type PatchStatusRow,
  type StoredPatchUpdate,
} from "#/server/patches/shared";

/** After an automatic policy install attempt, wait before retrying the same device. */
export const PATCH_POLICY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export interface PatchPolicyTickResult {
  dispatched: number;
}

const ACTIVE_STATUS_SQL = PATCH_ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ");

/**
 * Minute cron: evaluate enabled patch policies and automatically install
 * eligible missing updates on matching online devices. Each device uses its
 * highest-precedence matching policy (ties favor the more specific target).
 * Drivers are never auto-installed, devices with an active operation or pending
 * reboot are skipped, and a six-hour cooldown prevents retry loops.
 */
export async function runPatchPolicyTick(env: Env): Promise<PatchPolicyTickResult> {
  const result: PatchPolicyTickResult = { dispatched: 0 };
  const tenantRows = await env.DB.prepare(
    "SELECT DISTINCT tenant_id FROM patch_policies WHERE enabled = 1",
  ).all<{ tenant_id: string }>();
  const tenantIds = (tenantRows.results ?? []).map((row) => row.tenant_id);
  if (tenantIds.length === 0) return result;

  let onlineSet: Set<string>;
  try {
    onlineSet = new Set(await gatewayStub(env).getOnlineDeviceIds());
  } catch (error) {
    console.warn("patch policy tick: failed to list online devices", error);
    return result;
  }

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const cooldownCutoff = new Date(nowMs - PATCH_POLICY_COOLDOWN_MS).toISOString();

  for (const tenantId of tenantIds) {
    const context = await loadPatchPolicyContext(env, tenantId);
    if (!context.policies.some((policy) => policy.enabled)) continue;

    const [statusRows, activeRows, recentAutoRows] = await Promise.all([
      env.DB.prepare("SELECT * FROM device_patch_status WHERE tenant_id = ? AND state = 'ok'")
        .bind(tenantId)
        .all<PatchStatusRow>(),
      env.DB.prepare(
        `SELECT DISTINCT device_id FROM patch_operations
          WHERE tenant_id = ? AND status IN (${ACTIVE_STATUS_SQL})`,
      )
        .bind(tenantId)
        .all<{ device_id: string }>(),
      env.DB.prepare(
        `SELECT DISTINCT device_id FROM patch_operations
          WHERE tenant_id = ? AND requested_by = 'system:patch-policy'
            AND dispatched_at IS NOT NULL AND created_at > ?`,
      )
        .bind(tenantId, cooldownCutoff)
        .all<{ device_id: string }>(),
    ]);

    const statusByDevice = new Map((statusRows.results ?? []).map((row) => [row.device_id, row]));
    const activeDevices = new Set((activeRows.results ?? []).map((row) => row.device_id));
    const coolingDevices = new Set((recentAutoRows.results ?? []).map((row) => row.device_id));

    for (const device of context.devices) {
      const policy = context.effectiveByDeviceId.get(device.id);
      if (!policy || !policy.enabled) continue;
      if (hasMaintenanceWindow(policy) && !isWithinMaintenanceWindow(nowMs, policy)) continue;
      if (activeDevices.has(device.id) || coolingDevices.has(device.id)) continue;
      if (!onlineSet.has(device.id)) continue;
      const status = statusByDevice.get(device.id);
      if (!status || status.reboot_required) continue;

      const fallbackSeenAt = status.scanned_at ?? status.updated_at;
      const eligible = sortPatchUpdatesByPriority(
        parseJsonArray<StoredPatchUpdate>(status.missing_json).filter((update) =>
          patchUpdateIsEligible(update, policy, nowMs, fallbackSeenAt),
        ),
      );
      if (eligible.length === 0) continue;
      const targets = eligible.slice(0, PATCH_MAX_TARGETS);

      const operationId = `pat_${randomUUID()}`;
      await env.DB.prepare(
        `INSERT INTO patch_operations
           (id, tenant_id, device_id, requested_by, action, status, scheduled_for, reboot_mode, targets_json,
            created_at, updated_at)
         VALUES (?, ?, ?, 'system:patch-policy', 'install', 'queued', NULL, ?, ?, ?, ?)`,
      )
        .bind(operationId, tenantId, device.id, policy.rebootMode, JSON.stringify(targets), now, now)
        .run();

      let delivered = false;
      let reason: string | undefined;
      try {
        const dispatchResult = await gatewayStub(env).dispatchPatchOperation(tenantId, operationId);
        delivered = dispatchResult.delivered;
        reason = dispatchResult.reason;
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }

      if (!delivered) {
        const failedAt = isoNow();
        await env.DB.prepare(
          `UPDATE patch_operations
              SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
            WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
        )
          .bind(reason ?? "Device could not receive the policy install.", failedAt, failedAt, operationId, tenantId)
          .run();
        continue;
      }

      result.dispatched += 1;
      await writeAudit({
        tenantId,
        actorUserId: null,
        action: "patch.policy_auto_install",
        targetType: "patch_operation",
        targetId: operationId,
        metadata: {
          deviceId: device.id,
          deviceName: device.name,
          policyId: policy.id,
          policyName: policy.name,
          precedence: policy.precedence,
          deferralDays: policy.deferralDays,
          updateScope: policy.updateScope,
          rebootMode: policy.rebootMode,
          updateCount: targets.length,
          updateIds: targets.map((update) => update.updateId),
        },
      });
    }
  }

  return result;
}
