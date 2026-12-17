import { gatewayStub } from "#/server/gateway/stub";
import { OFFLINE_THRESHOLD_MS, openAlert, resolveAlert } from "./alerts";

const METRICS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const EVENTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const COUNTER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RESOLVED_ALERT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface DeviceRow {
  id: string;
  tenant_id: string;
  name: string;
  last_seen_at: string | null;
}

export interface MonitoringTickResult {
  checkedAt: string;
  devices: number;
  online: number;
  resolvedOffline: number;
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

  const metricsCutoff = new Date(now - METRICS_RETENTION_MS).toISOString();
  const eventsCutoff = new Date(now - EVENTS_RETENTION_MS).toISOString();
  const countersCutoff = new Date(now - COUNTER_RETENTION_MS).toISOString();
  const alertCutoff = new Date(now - RESOLVED_ALERT_RETENTION_MS).toISOString();
  // Delete raw metrics per device using the (device_id, ts) primary key instead
  // of a global timestamp scan (the secondary time indexes were removed).
  const cleanupStatements = [
    env.DB.prepare("DELETE FROM events WHERE ts < ?").bind(eventsCutoff),
    env.DB.prepare("DELETE FROM alert_counters WHERE updated_at < ?").bind(countersCutoff),
    env.DB.prepare("DELETE FROM alerts WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ?").bind(alertCutoff),
    ...devices.map((device) =>
      env.DB.prepare("DELETE FROM metric_samples WHERE device_id = ? AND ts < ?").bind(device.id, metricsCutoff),
    ),
  ];
  for (let offset = 0; offset < cleanupStatements.length; offset += 50) {
    await env.DB.batch(cleanupStatements.slice(offset, offset + 50));
  }

  return {
    checkedAt,
    devices: devices.length,
    online: devices.filter((device) => online.has(device.id)).length,
    resolvedOffline,
  };
}
