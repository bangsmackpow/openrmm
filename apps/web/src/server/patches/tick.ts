import { gatewayStub } from "#/server/gateway/stub";
import {
  isPatchOperationTerminal,
  PATCH_GRACE_MS,
  PATCH_OFFLINE_INTERRUPT_MS,
  PATCH_ONLINE_TIMEOUT_MS,
  type PatchOperationRow,
} from "./shared";

export interface PatchTickResult {
  dispatched: number;
  markedWaiting: number;
  markedMissed: number;
  markedInterrupted: number;
}

/**
 * Minute cron: dispatch due scheduled patch installs (retrying for a 30-minute
 * grace window while the device is offline), and reconcile operations whose
 * agent disconnected or never reported completion.
 */
export async function runPatchTick(env: Env): Promise<PatchTickResult> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const result: PatchTickResult = {
    dispatched: 0,
    markedWaiting: 0,
    markedMissed: 0,
    markedInterrupted: 0,
  };

  const due = await env.DB.prepare(
    `SELECT * FROM patch_operations
      WHERE status IN ('scheduled', 'waiting') AND scheduled_for IS NOT NULL AND scheduled_for <= ?
      ORDER BY scheduled_for
      LIMIT 50`,
  )
    .bind(now)
    .all<PatchOperationRow>();

  for (const op of due.results ?? []) {
    const scheduledMs = op.scheduled_for ? Date.parse(op.scheduled_for) : NaN;
    if (!Number.isFinite(scheduledMs)) {
      const updated = await env.DB.prepare(
        `UPDATE patch_operations
            SET status = 'missed', error = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('scheduled', 'waiting')`,
      )
        .bind("Patch operation had an invalid scheduled time.", now, now, op.id, op.tenant_id)
        .run();
      if ((updated.meta.changes ?? 0) > 0) {
        result.markedMissed += 1;
        try {
          await gatewayStub(env).broadcastPatchOperation(op.tenant_id, op.device_id, op.id);
        } catch {
          // Best-effort console notification.
        }
      }
      continue;
    }

    let delivered = false;
    try {
      delivered = (await gatewayStub(env).dispatchPatchOperation(op.tenant_id, op.id)).delivered;
    } catch (error) {
      console.warn("patch tick: dispatch failed", op.id, error);
    }
    if (delivered) {
      result.dispatched += 1;
      continue;
    }

    if (nowMs - scheduledMs > PATCH_GRACE_MS) {
      const updated = await env.DB.prepare(
        `UPDATE patch_operations
            SET status = 'missed', error = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('scheduled', 'waiting')`,
      )
        .bind(
          "Device was offline for 30 minutes after the scheduled time. Reschedule the install when the device is back online.",
          now,
          now,
          op.id,
          op.tenant_id,
        )
        .run();
      if ((updated.meta.changes ?? 0) > 0) {
        result.markedMissed += 1;
        try {
          await gatewayStub(env).broadcastPatchOperation(op.tenant_id, op.device_id, op.id);
        } catch {
          // Best-effort console notification.
        }
      }
    } else if (op.status === "scheduled") {
      const updated = await env.DB.prepare(
        `UPDATE patch_operations SET status = 'waiting', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'scheduled'`,
      )
        .bind(now, op.id, op.tenant_id)
        .run();
      if ((updated.meta.changes ?? 0) > 0) {
        result.markedWaiting += 1;
        try {
          await gatewayStub(env).broadcastPatchOperation(op.tenant_id, op.device_id, op.id);
        } catch {
          // Best-effort console notification.
        }
      }
    }
  }

  let onlineIds: string[] = [];
  try {
    onlineIds = await gatewayStub(env).getOnlineDeviceIds();
  } catch (error) {
    console.warn("patch tick: failed to list online devices", error);
  }
  const online = new Set(onlineIds);
  const active = await env.DB.prepare(
    `SELECT * FROM patch_operations WHERE status IN ('dispatched', 'running', 'cancelling') LIMIT 100`,
  ).all<PatchOperationRow>();
  for (const op of active.results ?? []) {
    const updatedMs = Date.parse(op.updated_at);
    if (!Number.isFinite(updatedMs)) continue;
    const age = nowMs - updatedMs;
    const deviceOnline = online.has(op.device_id);
    const shouldInterrupt = deviceOnline
      ? age > PATCH_ONLINE_TIMEOUT_MS
      : age > PATCH_OFFLINE_INTERRUPT_MS;
    if (!shouldInterrupt) continue;

    const nextStatus = op.status === "cancelling" ? "cancelled" : "interrupted";
    const error = deviceOnline
      ? "Patch operation timed out without reporting progress."
      : "Agent disconnected before reporting patch operation completion.";
    const updated = await env.DB.prepare(
      `UPDATE patch_operations
          SET status = ?, error = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status IN ('dispatched', 'running', 'cancelling')`,
    )
      .bind(nextStatus, error, now, now, op.id, op.tenant_id)
      .run();
    if (!isPatchOperationTerminal(op.status) && (updated.meta.changes ?? 0) > 0) {
      result.markedInterrupted += 1;
      try {
        await gatewayStub(env).broadcastPatchOperation(op.tenant_id, op.device_id, op.id);
      } catch {
        // Best-effort console notification.
      }
    }
  }

  return result;
}
