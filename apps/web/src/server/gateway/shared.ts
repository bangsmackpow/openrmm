import type { JobView, ScriptEngine } from "@rmm/protocol";

export const GATEWAY_INSTANCE_NAME = "global";

/** Preview kept on the job row; larger outputs are stored in full in R2. */
export const JOB_OUTPUT_PREVIEW_BYTES = 16 * 1024;

export interface JobRow {
  id: string;
  tenant_id: string;
  device_id: string;
  kind: string;
  engine: string;
  script: string;
  timeout_seconds: number;
  status: string;
  exit_code: number | null;
  output: string | null;
  output_r2_key: string | null;
  error: string | null;
  engine_used: string | null;
  created_by: string | null;
  created_at: string;
  dispatched_at: string | null;
  acked_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
}

export function rowToJobView(row: JobRow): JobView {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    deviceId: row.device_id,
    kind: row.kind,
    engine: row.engine as ScriptEngine,
    script: row.script,
    status: row.status as JobView["status"],
    timeoutSeconds: row.timeout_seconds,
    exitCode: row.exit_code,
    output: row.output,
    outputTruncated: Boolean(row.output_r2_key),
    error: row.error,
    engineUsed: row.engine_used,
    createdBy: row.created_by,
    createdAt: row.created_at,
    dispatchedAt: row.dispatched_at,
    ackedAt: row.acked_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    durationMs: row.duration_ms,
  };
}

export const isoNow = () => new Date().toISOString();

const ansiEscapePattern = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\^_])/g;

/** Removes ANSI/VT colour/formatting escapes from command output for display
 * and storage. Agents also strip output, but older agents may still send it. */
export function stripAnsi(value: string): string {
  return value.replace(ansiEscapePattern, "");
}
