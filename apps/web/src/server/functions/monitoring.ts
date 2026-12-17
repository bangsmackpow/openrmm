import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireAdmin, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";

export interface MonitoringDiskView {
  mount: string;
  totalBytes: number;
  freeBytes: number;
}

export interface MonitoringDeviceView {
  id: string;
  name: string;
  online: boolean;
  osVersion: string | null;
  agentVersion: string;
  lastSeenAt: string | null;
  cpuPercent: number | null;
  memoryTotalBytes: number | null;
  memoryAvailableBytes: number | null;
  memoryUsedPercent: number | null;
  disks: MonitoringDiskView[];
  lastSampleAt: string | null;
}

export interface AlertView {
  fingerprint: string;
  deviceId: string;
  deviceName: string;
  ruleKey: string;
  severity: string;
  title: string;
  detail: string;
  status: string;
  openedAt: string;
  resolvedAt: string | null;
  lastNotifiedAt: string | null;
  notifyError: string | null;
  updatedAt: string;
}

export interface MonitoringEventView {
  id: string;
  deviceId: string;
  deviceName: string;
  ts: string;
  channel: string;
  provider: string;
  eventId: number;
  level: number;
  message: string | null;
}

export interface MonitoringPageData {
  devices: MonitoringDeviceView[];
  alerts: AlertView[];
  events: MonitoringEventView[];
  counts: {
    openAlerts: number;
    criticalOpenAlerts: number;
    resolvedAlerts: number;
    onlineDevices: number;
    totalDevices: number;
    events24h: number;
    emailConfigured: boolean;
  };
  generatedAt: string;
}

interface DeviceRow {
  id: string;
  name: string;
  os_version: string | null;
  agent_version: string;
  last_seen_at: string | null;
}

interface MetricRow {
  device_id: string;
  ts: string;
  cpu_percent: number;
  memory_total_bytes: number;
  memory_available_bytes: number;
  disks_json: string;
}

interface AlertRow {
  fingerprint: string;
  device_id: string;
  device_name: string | null;
  rule_key: string;
  severity: string;
  title: string;
  detail: string;
  status: string;
  opened_at: string;
  resolved_at: string | null;
  last_notified_at: string | null;
  notify_error: string | null;
  updated_at: string;
}

interface EventRow {
  id: string;
  device_id: string;
  device_name: string | null;
  ts: string;
  channel: string;
  provider: string;
  event_id: number;
  level: number;
  message: string | null;
}

function parseDisks(value: string): MonitoringDiskView[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is MonitoringDiskView =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as MonitoringDiskView).mount === "string" &&
          typeof (item as MonitoringDiskView).totalBytes === "number" &&
          typeof (item as MonitoringDiskView).freeBytes === "number",
      )
      .map((disk) => ({ mount: disk.mount, totalBytes: disk.totalBytes, freeBytes: disk.freeBytes }));
  } catch {
    return [];
  }
}

function emailConfigured(): boolean {
  return Boolean(env.RESEND_API_KEY?.trim() && env.ALERT_EMAIL_FROM?.trim() && env.ALERT_EMAIL_TO?.trim());
}

async function loadMonitoringPage(tenantId: string): Promise<MonitoringPageData> {
  const now = Date.now();
  const eventsCutoff = new Date(now - 24 * 60 * 60 * 1000).toISOString();

  const [onlineIds, devicesResult, metricsResult, alertsResult, eventsResult, alertCountsResult, eventsCountResult] =
    await Promise.all([
      gatewayStub(env).getOnlineDeviceIds(),
      env.DB.prepare("SELECT id, name, os_version, agent_version, last_seen_at FROM devices WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
        .bind(tenantId)
        .all<DeviceRow>(),
      // One indexed lookup per device via metric_samples' (device_id, ts)
      // primary key — avoids scanning all 7 days of raw samples per refresh.
      env.DB.prepare(
        `SELECT m.device_id, m.ts, m.cpu_percent, m.memory_total_bytes, m.memory_available_bytes, m.disks_json
           FROM devices d
           JOIN metric_samples m
             ON m.device_id = d.id
            AND m.ts = (SELECT MAX(m2.ts) FROM metric_samples m2 WHERE m2.device_id = d.id)
          WHERE d.tenant_id = ?`,
      )
        .bind(tenantId)
        .all<MetricRow>(),
      env.DB.prepare(
        `SELECT a.fingerprint, a.device_id, d.name AS device_name, a.rule_key, a.severity, a.title, a.detail,
                a.status, a.opened_at, a.resolved_at, a.last_notified_at, a.notify_error, a.updated_at
           FROM alerts a
           LEFT JOIN devices d ON d.id = a.device_id AND d.tenant_id = a.tenant_id
          WHERE a.tenant_id = ?
          ORDER BY CASE a.status WHEN 'open' THEN 0 ELSE 1 END, a.updated_at DESC
          LIMIT 100`,
      )
        .bind(tenantId)
        .all<AlertRow>(),
      env.DB.prepare(
        `SELECT e.id, e.device_id, d.name AS device_name, e.ts, e.channel, e.provider, e.event_id, e.level, e.message
           FROM events e
           LEFT JOIN devices d ON d.id = e.device_id AND d.tenant_id = e.tenant_id
          WHERE e.tenant_id = ?
          ORDER BY e.ts DESC
          LIMIT 100`,
      )
        .bind(tenantId)
        .all<EventRow>(),
      env.DB.prepare(
        `SELECT status, severity, COUNT(*) AS count
           FROM alerts
          WHERE tenant_id = ?
          GROUP BY status, severity`,
      )
        .bind(tenantId)
        .all<{ status: string; severity: string; count: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM events WHERE tenant_id = ? AND ts >= ?")
        .bind(tenantId, eventsCutoff)
        .first<{ count: number }>(),
    ]);

  const online = new Set(onlineIds);
  const metricsByDevice = new Map((metricsResult.results ?? []).map((row) => [row.device_id, row]));
  const devices: MonitoringDeviceView[] = (devicesResult.results ?? []).map((device) => {
    const metric = metricsByDevice.get(device.id);
    const memoryTotal = metric?.memory_total_bytes ?? null;
    const memoryAvailable = metric?.memory_available_bytes ?? null;
    return {
      id: device.id,
      name: device.name,
      online: online.has(device.id),
      osVersion: device.os_version,
      agentVersion: device.agent_version,
      lastSeenAt: device.last_seen_at,
      cpuPercent: metric ? metric.cpu_percent : null,
      memoryTotalBytes: memoryTotal,
      memoryAvailableBytes: memoryAvailable,
      memoryUsedPercent:
        metric && memoryTotal && memoryAvailable !== null && memoryTotal > 0
          ? Math.max(0, Math.min(100, ((memoryTotal - memoryAvailable) / memoryTotal) * 100))
          : null,
      disks: metric ? parseDisks(metric.disks_json) : [],
      lastSampleAt: metric?.ts ?? null,
    };
  });

  const alertCounts = alertCountsResult.results ?? [];
  let openAlerts = 0;
  let criticalOpenAlerts = 0;
  let resolvedAlerts = 0;
  for (const row of alertCounts) {
    if (row.status === "open") {
      openAlerts += row.count;
      if (row.severity === "critical") criticalOpenAlerts += row.count;
    } else if (row.status === "resolved") {
      resolvedAlerts += row.count;
    }
  }

  return {
    devices,
    alerts: (alertsResult.results ?? []).map((row) => ({
      fingerprint: row.fingerprint,
      deviceId: row.device_id,
      deviceName: row.device_name ?? "Unknown device",
      ruleKey: row.rule_key,
      severity: row.severity,
      title: row.title,
      detail: row.detail,
      status: row.status,
      openedAt: row.opened_at,
      resolvedAt: row.resolved_at,
      lastNotifiedAt: row.last_notified_at,
      notifyError: row.notify_error,
      updatedAt: row.updated_at,
    })),
    events: (eventsResult.results ?? []).map((row) => ({
      id: row.id,
      deviceId: row.device_id,
      deviceName: row.device_name ?? "Unknown device",
      ts: row.ts,
      channel: row.channel,
      provider: row.provider,
      eventId: row.event_id,
      level: row.level,
      message: row.message,
    })),
    counts: {
      openAlerts,
      criticalOpenAlerts,
      resolvedAlerts,
      onlineDevices: devices.filter((device) => device.online).length,
      totalDevices: devices.length,
      events24h: eventsCountResult?.count ?? 0,
      emailConfigured: emailConfigured(),
    },
    generatedAt: isoNow(),
  };
}

export const getMonitoringPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireAdmin();
  return loadMonitoringPage(ctx.tenant.id);
});

export const resolveAlertFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ fingerprint: z.string().min(1).max(512) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const alert = await env.DB.prepare("SELECT fingerprint, rule_key, status FROM alerts WHERE fingerprint = ? AND tenant_id = ?")
      .bind(data.fingerprint, ctx.tenant.id)
      .first<{ fingerprint: string; rule_key: string; status: string }>();
    if (!alert) throw new Error("Alert not found in this workspace.");
    if (alert.status === "open") {
      const now = isoNow();
      await env.DB.prepare("UPDATE alerts SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE fingerprint = ? AND tenant_id = ?")
        .bind(now, now, alert.fingerprint, ctx.tenant.id)
        .run();
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "alert.resolved",
        targetType: "alert",
        targetId: alert.fingerprint,
        metadata: { ruleKey: alert.rule_key, resolvedBy: "operator" },
      });
    }
    return loadMonitoringPage(ctx.tenant.id);
  });
