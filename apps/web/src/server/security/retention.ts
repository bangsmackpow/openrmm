/**
 * Daily retention cleanup. Removes sensitive job scripts/outputs after 30 days
 * (including their encrypted R2 full-output objects), expires audit records
 * after one year, and prunes stale rate-limit / lockout buckets.
 */
export interface RetentionResult {
  jobs: number;
  auditEvents: number;
  rateLimitRows: number;
  sessions: number;
  verifications: number;
}

const JOB_RETENTION_DAYS = 30;
const AUDIT_RETENTION_DAYS = 365;
const RATE_LIMIT_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_ROWS_PER_RUN = 500;

const TERMINAL_JOB_STATUSES = "('succeeded','failed','timed_out','cancelled','delivery_failed')";

export async function runRetentionCleanup(env: Env, nowMs = Date.now()): Promise<RetentionResult> {
  const jobCutoff = new Date(nowMs - JOB_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const oldJobs = await env.DB.prepare(
    `SELECT id, output_r2_key FROM jobs
      WHERE created_at < ? AND status IN ${TERMINAL_JOB_STATUSES}
      ORDER BY created_at ASC LIMIT ?`,
  )
    .bind(jobCutoff, MAX_ROWS_PER_RUN)
    .all<{ id: string; output_r2_key: string | null }>();
  const jobRows = oldJobs.results ?? [];
  for (const row of jobRows) {
    if (row.output_r2_key) {
      try {
        await env.OUTPUTS.delete(row.output_r2_key);
      } catch (error) {
        console.warn("Retention: failed to delete R2 job output", row.output_r2_key, error);
      }
    }
  }
  if (jobRows.length > 0) {
    const placeholders = jobRows.map(() => "?").join(", ");
    await env.DB.prepare(`DELETE FROM jobs WHERE id IN (${placeholders})`)
      .bind(...jobRows.map((row) => row.id))
      .run();
  }

  const auditCutoff = new Date(nowMs - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const audit = await env.DB.prepare(
    `DELETE FROM audit_events
      WHERE id IN (
        SELECT id FROM audit_events WHERE created_at < ? ORDER BY created_at ASC LIMIT ?
      )`,
  )
    .bind(auditCutoff, MAX_ROWS_PER_RUN)
    .run();

  const rateLimitCutoff = nowMs - RATE_LIMIT_RETENTION_MS;
  const rate = await env.DB.prepare("DELETE FROM rate_limit WHERE last_request < ?")
    .bind(rateLimitCutoff)
    .run();
  const sessions = await env.DB.prepare("DELETE FROM session WHERE expires_at < ?").bind(nowMs).run();
  const verifications = await env.DB.prepare("DELETE FROM verification WHERE expires_at < ?")
    .bind(nowMs)
    .run();

  return {
    jobs: jobRows.length,
    auditEvents: Number(audit.meta.changes ?? 0),
    rateLimitRows: Number(rate.meta.changes ?? 0),
    sessions: Number(sessions.meta.changes ?? 0),
    verifications: Number(verifications.meta.changes ?? 0),
  };
}
