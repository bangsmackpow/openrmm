import { gatewayStub } from "#/server/gateway/stub";
import { isoNow } from "#/server/gateway/shared";
import { jobSigningPublicKey } from "#/server/security/job-signing";

export const AGENT_VERSION = "0.15.0";

export const TICK_INTERVALS_MS: Record<string, number> = {
  "software-catalog": 7 * 60 * 60 * 1000,
  "vulnerability-os": 7 * 60 * 60 * 1000,
  "third-party-nvd": 90 * 60 * 1000,
  monitoring: 10 * 60 * 1000,
  "agent-update-nudge": 10 * 60 * 1000,
  patch: 10 * 60 * 1000,
  "patch-policy": 10 * 60 * 1000,
  software: 10 * 60 * 1000,
  "security-posture": 15 * 60 * 1000,
  retention: 25 * 60 * 60 * 1000,
  "scheduled-reports": 10 * 60 * 1000,
  "remote-sessions": 10 * 60 * 1000,
};

interface SystemTickRow {
  tick_name: string;
  last_started_at: string;
  last_finished_at: string | null;
  last_status: string;
  last_duration_ms: number | null;
  last_summary_json: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface SystemTickView {
  name: string;
  status: string;
  lastStartedAt: string;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  summaryJson: string | null;
  stale: boolean;
  intervalMs: number;
}

export interface OperationalHealthView {
  status: "ok" | "degraded";
  checkedAt: string;
  databaseOk: boolean;
  r2Ok: boolean;
  emailBindingConfigured: boolean;
  senderConfigured: boolean;
  ticks: SystemTickView[];
  counts: {
    devices: number;
    onlineDevices: number;
    activeJobs: number;
    pendingApprovals: number;
    activePatchOperations: number;
    activeSoftwareUninstalls: number;
    activeRemoteSessions: number;
    openAlerts: number;
    enabledReportSchedules: number;
  };
  agentVersions: Array<{ version: string; count: number }>;
  issues: string[];
}

export function tickIsStale(
  tick: Pick<SystemTickRow, "last_status" | "last_finished_at"> | null | undefined,
  intervalMs: number,
  nowMs: number,
): boolean {
  if (!tick || !tick.last_finished_at || tick.last_status === "running") return true;
  const finishedMs = Date.parse(tick.last_finished_at);
  if (!Number.isFinite(finishedMs)) return true;
  return nowMs - finishedMs > intervalMs * 2;
}

export async function recordSystemTick(
  env: Env,
  tickName: string,
  input: {
    startedAt: string;
    status: "ok" | "error";
    durationMs: number;
    summary?: unknown;
    error?: string | null;
  },
): Promise<void> {
  const now = isoNow();
  try {
    await env.DB.prepare(
      `INSERT INTO system_ticks
         (tick_name, last_started_at, last_finished_at, last_status, last_duration_ms,
          last_summary_json, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tick_name) DO UPDATE SET
         last_started_at = excluded.last_started_at,
         last_finished_at = excluded.last_finished_at,
         last_status = excluded.last_status,
         last_duration_ms = excluded.last_duration_ms,
         last_summary_json = excluded.last_summary_json,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
    )
      .bind(
        tickName,
        input.startedAt,
        now,
        input.status,
        Math.max(0, Math.round(input.durationMs)),
        input.summary === undefined ? null : JSON.stringify(input.summary),
        input.error ? input.error.slice(0, 1000) : null,
        now,
      )
      .run();
  } catch (error) {
    console.warn("observability: failed to record system tick", tickName, error);
  }
}

/** Runs one background tick and records success/failure/duration for operators. */
export async function runTrackedTick<T>(env: Env, tickName: string, run: () => Promise<T>): Promise<T> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  try {
    const result = await run();
    await recordSystemTick(env, tickName, {
      startedAt,
      status: "ok",
      durationMs: Date.now() - startedMs,
      summary: result,
    });
    return result;
  } catch (error) {
    await recordSystemTick(env, tickName, {
      startedAt,
      status: "error",
      durationMs: Date.now() - startedMs,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export async function loadOperationalHealth(env: Env): Promise<OperationalHealthView> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const issues: string[] = [];
  let databaseOk = false;
  try {
    const row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    databaseOk = row?.ok === 1;
  } catch (error) {
    issues.push(`D1 check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  let r2Ok = false;
  try {
    await env.OUTPUTS.list({ limit: 1 });
    r2Ok = true;
  } catch (error) {
    issues.push(`R2 check failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const tickRows = await env.DB.prepare("SELECT * FROM system_ticks ORDER BY tick_name").all<SystemTickRow>();
  const rowsByName = new Map((tickRows.results ?? []).map((row) => [row.tick_name, row]));
  const ticks: SystemTickView[] = Object.entries(TICK_INTERVALS_MS).map(([name, intervalMs]) => {
    const row = rowsByName.get(name) ?? null;
    const stale = tickIsStale(row, intervalMs, nowMs);
    if (!row) issues.push(`No ${name} tick recorded yet.`);
    else if (row.last_status === "error") issues.push(`${name} tick failed: ${row.last_error ?? "unknown error"}`);
    else if (row.last_status === "running") issues.push(`${name} tick is still running or crashed before completion.`);
    else if (stale) issues.push(`${name} tick is stale (last finished ${row.last_finished_at ?? "never"}).`);
    return {
      name,
      status: row?.last_status ?? "missing",
      lastStartedAt: row?.last_started_at ?? "",
      lastFinishedAt: row?.last_finished_at ?? null,
      lastDurationMs: row?.last_duration_ms ?? null,
      lastError: row?.last_error ?? null,
      summaryJson: row?.last_summary_json ?? null,
      stale,
      intervalMs,
    };
  });

  let onlineIds: string[] = [];
  try {
    onlineIds = await gatewayStub(env).getOnlineDeviceIds();
  } catch (error) {
    issues.push(`Gateway check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const countRow = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM devices) AS devices,
       (SELECT COUNT(*) FROM jobs WHERE status IN ('queued','dispatched','received','running','cancelling')) AS active_jobs,
       (SELECT COUNT(*) FROM approval_requests WHERE status = 'pending') AS pending_approvals,
       (SELECT COUNT(*) FROM patch_operations WHERE status IN ('scheduled','waiting','queued','dispatched','running','cancelling')) AS active_patch_operations,
       (SELECT COUNT(*) FROM software_uninstall_operations WHERE status IN ('queued','dispatched','running')) AS active_uninstalls,
       (SELECT COUNT(*) FROM remote_sessions WHERE status NOT IN ('ended','expired','failed') AND expires_at > ?) AS active_remote_sessions,
       (SELECT COUNT(*) FROM alerts WHERE status = 'open') AS open_alerts,
       (SELECT COUNT(*) FROM report_schedules WHERE enabled = 1) AS enabled_schedules`,
  )
    .bind(now)
    .first<{
      devices: number;
      active_jobs: number;
      pending_approvals: number;
      active_patch_operations: number;
      active_uninstalls: number;
      active_remote_sessions: number;
      open_alerts: number;
      enabled_schedules: number;
    }>();
  const agentRows = await env.DB.prepare(
    "SELECT agent_version AS version, COUNT(*) AS count FROM devices GROUP BY agent_version ORDER BY count DESC",
  ).all<{ version: string; count: number }>();

  const counts = {
    devices: Number(countRow?.devices ?? 0),
    onlineDevices: onlineIds.length,
    activeJobs: Number(countRow?.active_jobs ?? 0),
    pendingApprovals: Number(countRow?.pending_approvals ?? 0),
    activePatchOperations: Number(countRow?.active_patch_operations ?? 0),
    activeSoftwareUninstalls: Number(countRow?.active_uninstalls ?? 0),
    activeRemoteSessions: Number(countRow?.active_remote_sessions ?? 0),
    openAlerts: Number(countRow?.open_alerts ?? 0),
    enabledReportSchedules: Number(countRow?.enabled_schedules ?? 0),
  };
  return {
    status: databaseOk && r2Ok && issues.length === 0 ? "ok" : "degraded",
    checkedAt: isoNow(),
    databaseOk,
    r2Ok,
    emailBindingConfigured: Boolean(env.EMAIL),
    senderConfigured: Boolean(env.ALERT_EMAIL_FROM?.trim() || env.AUTH_EMAIL_FROM?.trim()),
    ticks,
    counts,
    agentVersions: (agentRows.results ?? []).map((row) => ({ version: row.version, count: Number(row.count) })),
    issues,
  };
}

/** Lightweight uptime endpoint used by monitors and the restore-drill script. */
export async function handleHealthRequest(env: Env): Promise<Response> {
  const started = Date.now();
  let ok = false;
  let error: string | null = null;
  try {
    const row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    ok = row?.ok === 1;
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  const body = {
    ok,
    service: "openrmm",
    version: AGENT_VERSION,
    time: new Date().toISOString(),
    latencyMs: Date.now() - started,
    jobSigningPublicKey: jobSigningPublicKey(env),
    ...(error ? { error } : {}),
  };
  return new Response(JSON.stringify(body), {
    status: ok ? 200 : 503,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
