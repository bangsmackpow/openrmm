import { gatewayStub } from "#/server/gateway/stub";
import { isSoftwareRolloutEligible } from "#/lib/software-rollout";

export const SOFTWARE_UNINSTALL_OFFLINE_INTERRUPT_MS = 5 * 60 * 1000;
export const SOFTWARE_UNINSTALL_ONLINE_TIMEOUT_MS = 30 * 60 * 1000;

export interface SoftwareTickResult {
  markedInterrupted: number;
  rolloutPromoted: number;
}

interface RolloutRow {
  tenant_id: string;
  device_id: string;
  app_id: string;
  target_version: string;
  rollout_delay_hours: number;
  rollout_not_before_at: string | null;
  release_version: string;
  release_updated_at: string;
}

interface ActiveUninstallRow {
  id: string;
  tenant_id: string;
  device_id: string;
  status: string;
  updated_at: string;
}

/**
 * Minute cron safety net for software uninstall operations whose agent never
 * reported completion. Normal agent disconnects are handled immediately in the
 * Gateway DO; this sweep covers crashes/restarts and long-hung operations.
 */
export async function runSoftwareTick(env: Env): Promise<SoftwareTickResult> {
  const result: SoftwareTickResult = { markedInterrupted: 0, rolloutPromoted: 0 };
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  let onlineSet = new Set<string>();
  try {
    onlineSet = new Set(await gatewayStub(env).getOnlineDeviceIds());
  } catch (error) {
    console.warn("software tick: failed to list online devices", error);
  }

  const active = await env.DB.prepare(
    `SELECT id, tenant_id, device_id, status, updated_at
       FROM software_uninstall_operations
      WHERE status IN ('queued', 'dispatched', 'running')
      LIMIT 100`,
  ).all<ActiveUninstallRow>();

  for (const row of active.results ?? []) {
    const updatedMs = Date.parse(row.updated_at);
    if (!Number.isFinite(updatedMs)) continue;
    const age = nowMs - updatedMs;
    const online = onlineSet.has(row.device_id);
    const shouldInterrupt = online
      ? age > SOFTWARE_UNINSTALL_ONLINE_TIMEOUT_MS
      : age > SOFTWARE_UNINSTALL_OFFLINE_INTERRUPT_MS;
    if (!shouldInterrupt) continue;

    const message = online
      ? "Software uninstall timed out without reporting progress."
      : "Agent disconnected before reporting software uninstall completion.";
    const updated = await env.DB.prepare(
      `UPDATE software_uninstall_operations
          SET status = 'interrupted', message = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched', 'running')`,
    )
      .bind(message, now, now, row.id, row.tenant_id)
      .run();
    if ((updated.meta.changes ?? 0) === 0) continue;
    result.markedInterrupted += 1;
    try {
      await gatewayStub(env).broadcastSoftwareUninstall(row.tenant_id, row.device_id, row.id);
    } catch {
      // Best-effort console notification.
    }
  }

  const rolloutRows = await env.DB.prepare(
    `SELECT ds.tenant_id, ds.device_id, ds.app_id, ds.target_version, ds.rollout_delay_hours,
            ds.rollout_not_before_at, sr.version AS release_version, sr.updated_at AS release_updated_at
       FROM device_software ds
       JOIN software_releases sr ON sr.app_id = ds.app_id
      WHERE ds.target_version != sr.version OR ds.rollout_not_before_at IS NOT NULL
      LIMIT 1000`,
  ).all<RolloutRow>();
  const rolloutStatements: D1PreparedStatement[] = [];
  for (const row of rolloutRows.results ?? []) {
    if (
      !isSoftwareRolloutEligible(
        nowMs,
        row.release_updated_at,
        Number(row.rollout_delay_hours ?? 0),
        row.rollout_not_before_at,
      )
    ) {
      continue;
    }
    if (row.target_version !== row.release_version) {
      rolloutStatements.push(
        env.DB.prepare(
          `UPDATE device_software
              SET target_version = ?, rollout_not_before_at = NULL, updated_at = ?
            WHERE tenant_id = ? AND device_id = ? AND app_id = ?`,
        ).bind(row.release_version, now, row.tenant_id, row.device_id, row.app_id),
      );
      result.rolloutPromoted += 1;
    } else if (row.rollout_not_before_at) {
      rolloutStatements.push(
        env.DB.prepare(
          `UPDATE device_software SET rollout_not_before_at = NULL, updated_at = ?
            WHERE tenant_id = ? AND device_id = ? AND app_id = ?`,
        ).bind(now, row.tenant_id, row.device_id, row.app_id),
      );
      result.rolloutPromoted += 1;
    }
  }
  for (let index = 0; index < rolloutStatements.length; index += 40) {
    await env.DB.batch(rolloutStatements.slice(index, index + 40));
  }
  if (result.rolloutPromoted > 0) {
    try {
      await gatewayStub(env).refreshAllSoftware();
    } catch (error) {
      console.warn("software tick: failed to push promoted rollout state", error);
    }
  }

  return result;
}
