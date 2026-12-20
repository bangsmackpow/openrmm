import { remoteSessionSweepReason } from "#/lib/remote";
import { isoNow } from "#/server/gateway/shared";

export interface RemoteSessionSweepResult {
  expired: number;
  startupFailed: number;
}

interface ActiveRemoteRow {
  id: string;
  tenant_id: string;
  status: string;
  created_at: string;
  expires_at: string;
}

/**
 * Minute reconciliation for remote_sessions rows stuck in active/starting
 * states (for example after a Worker restart or a client that never attached).
 * D1 is updated first so the RemoteSession DO's finish() preserves the
 * terminal status, then the DO is asked to close its sockets best-effort.
 */
export async function reconcileRemoteSessions(
  env: Env,
  nowMs = Date.now(),
): Promise<RemoteSessionSweepResult> {
  const rows = await env.DB.prepare(
    `SELECT id, tenant_id, status, created_at, expires_at
       FROM remote_sessions
      WHERE status NOT IN ('ended', 'expired', 'failed')`,
  ).all<ActiveRemoteRow>();
  const now = isoNow();
  let expired = 0;
  let startupFailed = 0;
  for (const row of rows.results ?? []) {
    const reason = remoteSessionSweepReason(row, nowMs);
    if (!reason) continue;
    const status = reason === "expired" ? "expired" : "failed";
    const message = reason === "expired" ? "Session expired." : "Remote session did not start in time.";
    const updated = await env.DB.prepare(
      `UPDATE remote_sessions
          SET status = ?, ended_at = COALESCE(ended_at, ?), ended_reason = COALESCE(ended_reason, ?)
        WHERE id = ? AND tenant_id = ? AND status NOT IN ('ended', 'expired', 'failed')`,
    )
      .bind(status, now, message, row.id, row.tenant_id)
      .run();
    if ((updated.meta.changes ?? 0) === 0) continue;
    if (status === "expired") expired += 1;
    else startupFailed += 1;
    try {
      await env.REMOTE_SESSION.get(env.REMOTE_SESSION.idFromName(row.id)).endSession(
        row.id,
        reason === "expired" ? "session_expired" : "startup_timeout",
      );
    } catch {
      // The DO may have been evicted; D1 is already terminal.
    }
  }
  return { expired, startupFailed };
}
