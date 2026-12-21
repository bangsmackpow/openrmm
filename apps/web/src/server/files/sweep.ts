import { isoNow } from "#/server/gateway/shared";

export interface DeviceFileSweepResult {
  expired: number;
  cleaned: number;
}

interface SweepRow {
  id: string;
  tenant_id: string;
  status: string;
  r2_key: string | null;
}

const TERMINAL_ROWS_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_ROWS_PER_RUN = 100;

/**
 * Minute reconciliation for scoped endpoint file transfers: expires stale
 * requests/download links and removes their R2 objects, then prunes terminal
 * transfer rows after 24 hours.
 */
export async function reconcileDeviceFileTransfers(
  env: Env,
  nowMs = Date.now(),
): Promise<DeviceFileSweepResult> {
  const now = isoNow();
  const expiredRows = await env.DB.prepare(
    `SELECT id, tenant_id, status, r2_key
       FROM device_file_transfers
      WHERE expires_at <= ? AND status IN ('queued', 'dispatched', 'running', 'ready')
      LIMIT ?`,
  )
    .bind(now, MAX_ROWS_PER_RUN)
    .all<SweepRow>();
  let expired = 0;
  for (const row of expiredRows.results ?? []) {
    const message =
      row.status === "ready" ? "Download link expired." : "File transfer request expired.";
    const updated = await env.DB.prepare(
      `UPDATE device_file_transfers
          SET status = 'expired', message = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = ?`,
    )
      .bind(message, now, now, row.id, row.tenant_id, row.status)
      .run();
    if ((updated.meta.changes ?? 0) === 0) continue;
    expired += 1;
    if (row.r2_key) {
      await env.OUTPUTS.delete(row.r2_key).catch((error) => {
        console.warn("file transfer sweep: failed to delete R2 object", row.r2_key, error);
      });
      await env.DB.prepare(
        "UPDATE device_file_transfers SET r2_key = NULL WHERE id = ? AND tenant_id = ?",
      )
        .bind(row.id, row.tenant_id)
        .run()
        .catch(() => undefined);
    }
  }

  const cutoff = new Date(nowMs - TERMINAL_ROWS_RETENTION_MS).toISOString();
  const oldRows = await env.DB.prepare(
    `SELECT id, tenant_id, status, r2_key
       FROM device_file_transfers
      WHERE created_at < ? AND status IN ('succeeded', 'failed', 'expired', 'interrupted')
      ORDER BY created_at ASC
      LIMIT ?`,
  )
    .bind(cutoff, MAX_ROWS_PER_RUN)
    .all<SweepRow>();
  let cleaned = 0;
  for (const row of oldRows.results ?? []) {
    if (row.r2_key) {
      await env.OUTPUTS.delete(row.r2_key).catch(() => undefined);
    }
    const removed = await env.DB.prepare(
      "DELETE FROM device_file_transfers WHERE id = ? AND tenant_id = ?",
    )
      .bind(row.id, row.tenant_id)
      .run();
    if ((removed.meta.changes ?? 0) > 0) cleaned += 1;
  }
  return { expired, cleaned };
}
