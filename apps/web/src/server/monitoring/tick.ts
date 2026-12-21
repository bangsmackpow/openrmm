import { gatewayStub } from "#/server/gateway/stub";
import { OFFLINE_THRESHOLD_MS, openAlert, resolveAlert } from "./alerts";

const METRIC_ROLLUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const HOURLY_ROLLUP_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const EVENTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const COUNTER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RESOLVED_ALERT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface DeviceRow {
  id: string;
  tenant_id: string;
  name: string;
  last_seen_at: string | null;
}

interface ActiveJobRow {
  id: string;
  tenant_id: string;
  status: string;
  timeout_seconds: number;
  created_at: string;
  dispatched_at: string | null;
  started_at: string | null;
  cancel_requested_at: string | null;
}

export interface MonitoringTickResult {
  checkedAt: string;
  devices: number;
  online: number;
  resolvedOffline: number;
  staleJobs: number;
}

/**
 * Runs every minute from the Worker scheduled handler:
 *  - opens a warning alert for devices that have been offline for 3+ minutes
 *  - resolves the offline alert when the agent socket is live again
 *  - prunes telemetry and stale alert state according to retention windows
 */
export async function runMonitoringTick(env: Env): Promise<MonitoringTickResult> {
  const checkedAt = new Date().toISOString();
  const now = Date.now();
  const onlineIds = await gatewayStub(env).getOnlineDeviceIds();
  const online = new Set(onlineIds);

  const devicesResult = await env.DB.prepare("SELECT id, tenant_id, name, last_seen_at FROM devices").all<DeviceRow>();
  const devices = devicesResult.results ?? [];
  let resolvedOffline = 0;

  for (const device of devices) {
    const ref = { tenantId: device.tenant_id, deviceId: device.id, deviceName: device.name };
    if (online.has(device.id)) {
      if (await resolveAlert(env, ref.tenantId, ref.deviceId, "offline")) resolvedOffline += 1;
      continue;
    }
    if (!device.last_seen_at) continue;
    const lastSeen = Date.parse(device.last_seen_at);
    if (!Number.isFinite(lastSeen)) continue;
    if (now - lastSeen >= OFFLINE_THRESHOLD_MS) {
      await openAlert(env, {
        ...ref,
        ruleKey: "offline",
        severity: "warning",
        title: "Device offline",
        detail: `No agent connection since ${device.last_seen_at}. Offline threshold: ${Math.round(OFFLINE_THRESHOLD_MS / 60000)} minutes.`,
      });
    } else if (await resolveAlert(env, ref.tenantId, ref.deviceId, "offline")) {
      resolvedOffline += 1;
    }
  }

  const rollupCutoff = new Date(now - METRIC_ROLLUP_RETENTION_MS).toISOString();
  const hourlyRollupCutoff = new Date(now - HOURLY_ROLLUP_RETENTION_MS).toISOString();
  const eventsCutoff = new Date(now - EVENTS_RETENTION_MS).toISOString();
  const countersCutoff = new Date(now - COUNTER_RETENTION_MS).toISOString();
  const alertCutoff = new Date(now - RESOLVED_ALERT_RETENTION_MS).toISOString();
  // Delete rollups per device using the (device_id, bucket_start) primary key
  // instead of a global timestamp scan.
  const cleanupStatements = [
    env.DB.prepare("DELETE FROM events WHERE ts < ?").bind(eventsCutoff),
    env.DB.prepare("DELETE FROM alert_counters WHERE updated_at < ?").bind(countersCutoff),
    env.DB.prepare("DELETE FROM alerts WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ?").bind(alertCutoff),
    ...devices.map((device) =>
      env.DB.prepare("DELETE FROM metric_rollups WHERE device_id = ? AND bucket_start < ?").bind(device.id, rollupCutoff),
    ),
    ...devices.map((device) =>
      env.DB.prepare("DELETE FROM metric_hourly_rollups WHERE device_id = ? AND hour_start < ?").bind(
        device.id,
        hourlyRollupCutoff,
      ),
    ),
  ];
  for (let offset = 0; offset < cleanupStatements.length; offset += 50) {
    await env.DB.batch(cleanupStatements.slice(offset, offset + 50));
  }

  // Reconcile jobs that never received a final result (agent offline/crashed,
  // old agent ignoring cancel, etc.) so they do not stay "running" forever.
  const activeJobs = await env.DB.prepare(
    `SELECT id, tenant_id, status, timeout_seconds, created_at, dispatched_at, started_at, cancel_requested_at
       FROM jobs
      WHERE status IN ('queued', 'dispatched', 'received', 'running', 'cancelling')`,
  ).all<ActiveJobRow>();
  const jobUpdates: D1PreparedStatement[] = [];
  const JOB_GRACE_MS = 120_000;
  const CANCEL_GRACE_MS = 90_000;
  const DELIVERY_ACK_TIMEOUT_MS = 90_000;
  for (const job of activeJobs.results ?? []) {
    if (job.status === "dispatched" && job.dispatched_at) {
      const dispatchedAt = Date.parse(job.dispatched_at);
      if (Number.isFinite(dispatchedAt) && now - dispatchedAt >= DELIVERY_ACK_TIMEOUT_MS) {
        jobUpdates.push(
          env.DB.prepare(
            `UPDATE jobs
                SET status = 'delivery_failed', completed_at = ?, error = ?
              WHERE id = ? AND tenant_id = ? AND status = 'dispatched'`,
          ).bind(
            checkedAt,
            "Agent did not acknowledge the job within 90 seconds; the connection may be stale.",
            job.id,
            job.tenant_id,
          ),
        );
        continue;
      }
    }
    if (job.status === "cancelling" && job.cancel_requested_at) {
      const requestedAt = Date.parse(job.cancel_requested_at);
      if (Number.isFinite(requestedAt) && now - requestedAt >= CANCEL_GRACE_MS) {
        jobUpdates.push(
          env.DB.prepare(
            `UPDATE jobs
                SET status = 'failed', completed_at = ?, error = ?
              WHERE id = ? AND tenant_id = ? AND status = 'cancelling'`,
          ).bind(
            checkedAt,
            "Cancel was not acknowledged by the agent (agent may be offline or too old to support cancel).",
            job.id,
            job.tenant_id,
          ),
        );
        continue;
      }
    }
    if (job.status === "cancelling") continue;
    const startedAt = Date.parse(job.started_at ?? job.dispatched_at ?? job.created_at);
    if (!Number.isFinite(startedAt)) continue;
    const timeoutMs = Math.max(1, job.timeout_seconds) * 1000;
    if (now - startedAt >= timeoutMs + JOB_GRACE_MS) {
      jobUpdates.push(
        env.DB.prepare(
          `UPDATE jobs
              SET status = 'timed_out', completed_at = ?, error = ?
            WHERE id = ? AND tenant_id = ? AND status = ?`,
        ).bind(
          checkedAt,
          "No final result was received from the agent before the job timeout elapsed.",
          job.id,
          job.tenant_id,
          job.status,
        ),
      );
    }
  }
  for (let offset = 0; offset < jobUpdates.length; offset += 50) {
    await env.DB.batch(jobUpdates.slice(offset, offset + 50));
  }

  return {
    checkedAt,
    devices: devices.length,
    online: devices.filter((device) => online.has(device.id)).length,
    resolvedOffline,
    staleJobs: jobUpdates.length,
  };
}
