import { gatewayStub } from "#/server/gateway/stub";

export const SOFTWARE_UNINSTALL_OFFLINE_INTERRUPT_MS = 5 * 60 * 1000;
export const SOFTWARE_UNINSTALL_ONLINE_TIMEOUT_MS = 30 * 60 * 1000;

export interface SoftwareTickResult {
  markedInterrupted: number;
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
  const result: SoftwareTickResult = { markedInterrupted: 0 };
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

  return result;
}
