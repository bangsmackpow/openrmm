import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import {
  monitoringCheckKindSchema,
  monitoringCheckSeveritySchema,
  monitoringPolicySchema,
  type MonitoringPolicy,
} from "@rmm/protocol";
import { z } from "zod";
import { MONITORING_CHECK_PRESETS } from "#/lib/monitoring-checks";
import { parseAlertRecipientList, type TenantSettings } from "#/lib/settings";
import { isAdminRole, requireAdmin, requireMember, requirePermission, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { resolveAlertByFingerprint } from "#/server/monitoring/alerts";
import {
  loadMonitoringCheckRows,
  toMonitoringCheckView,
  type MonitoringCheckRow,
  type MonitoringCheckView,
} from "#/server/monitoring/checks";
import {
  loadDeviceMetricHistory,
  type DeviceMetricHistory,
  type MetricHistoryRange,
} from "#/server/monitoring/hourly";
import {
  loadActiveMaintenanceByDevice,
  type ActiveMaintenanceView,
} from "#/server/monitoring/maintenance";
import {
  applyMonitoringPreset,
  clearDeviceMaintenance,
  deleteMonitoringCheck,
  saveMonitoringCheck,
  setDeviceMaintenance,
} from "#/server/monitoring/manage";
import { getMonitoringPolicy, saveMonitoringPolicy } from "#/server/monitoring/policy";
import { loadTenantSettings } from "#/server/settings";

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
  activeMaintenance: ActiveMaintenanceView | null;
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
  checks: MonitoringCheckView[];
  policy: MonitoringPolicy;
  canManagePolicy: boolean;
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

export interface MonitoringPolicyUpdateResult {
  page: MonitoringPageData;
  pushed: boolean;
  warning: string | null;
}

export interface MonitoringCheckUpdateResult extends MonitoringPolicyUpdateResult {}
export type { DeviceMetricHistory, MetricHistoryRange };
export type { MonitoringCheckView } from "#/server/monitoring/checks";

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

function emailConfigured(settings: TenantSettings): boolean {
  const workspaceRecipients = parseAlertRecipientList(settings.alertEmailTo);
  return Boolean(
    env.EMAIL &&
      env.ALERT_EMAIL_FROM?.trim() &&
      (workspaceRecipients.length > 0 || env.ALERT_EMAIL_TO?.trim()),
  );
}

async function loadMonitoringPage(tenantId: string, canManagePolicy: boolean): Promise<MonitoringPageData> {
  const now = Date.now();
  const eventsCutoff = new Date(now - 24 * 60 * 60 * 1000).toISOString();

  const [
    onlineIds,
    devicesResult,
    metricsResult,
    alertsResult,
    eventsResult,
    alertCountsResult,
    eventsCountResult,
    policy,
    settings,
    checkRows,
    maintenanceByDevice,
  ] = await Promise.all([
      gatewayStub(env).getOnlineDeviceIds(),
      env.DB.prepare("SELECT id, name, os_version, agent_version, last_seen_at FROM devices WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
        .bind(tenantId)
        .all<DeviceRow>(),
      // Latest health is one row per device (overwritten by heartbeats); the
      // join from devices uses device_health's device_id primary key.
      env.DB.prepare(
        `SELECT h.device_id, h.ts, h.cpu_percent, h.memory_total_bytes, h.memory_available_bytes, h.disks_json
           FROM devices d
           JOIN device_health h ON h.device_id = d.id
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
      getMonitoringPolicy(env, tenantId),
      loadTenantSettings(env, tenantId),
      loadMonitoringCheckRows(env, tenantId),
      loadActiveMaintenanceByDevice(env, tenantId, now),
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
      activeMaintenance: maintenanceByDevice.get(device.id) ?? null,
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
    policy,
    checks: checkRows.map((row: MonitoringCheckRow) => toMonitoringCheckView(row)),
    canManagePolicy,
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
      emailConfigured: emailConfigured(settings),
    },
    generatedAt: isoNow(),
  };
}

export const getMonitoringPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  return loadMonitoringPage(ctx.tenant.id, isAdminRole(ctx.role));
});

const monitoringPolicyInputSchema = monitoringPolicySchema.omit({ revision: true });

export const updateMonitoringPolicyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => monitoringPolicyInputSchema.parse(data))
  .handler(async ({ data }): Promise<MonitoringPolicyUpdateResult> => {
    const ctx = await requireAdmin();
    const saved = await saveMonitoringPolicy(env, ctx.tenant.id, data);
    let pushed = false;
    let warning: string | null = null;
    try {
      await gatewayStub(env).refreshMonitoringPolicy(ctx.tenant.id);
      pushed = true;
    } catch (error) {
      console.error("Failed to push monitoring policy to connected agents", error);
      warning =
        "The policy was saved, but connected agents could not be notified immediately. They will receive it on their next connection.";
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "monitoring.policy_updated",
      targetType: "monitoring_policy",
      targetId: ctx.tenant.id,
      metadata: { revision: saved.revision, policy: saved, pushed },
    });
    return { page: await loadMonitoringPage(ctx.tenant.id, true), pushed, warning };
  });

export const resolveAlertFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ fingerprint: z.string().min(1).max(512) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("devices");
    const alert = await env.DB.prepare("SELECT fingerprint, rule_key, status FROM alerts WHERE fingerprint = ? AND tenant_id = ?")
      .bind(data.fingerprint, ctx.tenant.id)
      .first<{ fingerprint: string; rule_key: string; status: string }>();
    if (!alert) throw new Error("Alert not found in this workspace.");
    if (alert.status === "open") {
      const resolved = await resolveAlertByFingerprint(env, ctx.tenant.id, alert.fingerprint);
      if (resolved) {
        await writeAudit({
          tenantId: ctx.tenant.id,
          actorUserId: ctx.user.id,
          action: "alert.resolved",
          targetType: "alert",
          targetId: alert.fingerprint,
          metadata: { ruleKey: alert.rule_key, resolvedBy: "operator" },
        });
      }
    }
    return loadMonitoringPage(ctx.tenant.id, isAdminRole(ctx.role));
  });

const monitoringCheckInputSchema = z.object({
  checkId: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(100),
  kind: monitoringCheckKindSchema,
  target: z.string().trim().min(1).max(500),
  expected: z.string().trim().max(64).nullable().optional(),
  severity: monitoringCheckSeveritySchema,
  enabled: z.boolean(),
  deviceId: z.string().min(1).nullable().optional(),
});

export const saveMonitoringCheckFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => monitoringCheckInputSchema.parse(data))
  .handler(async ({ data }): Promise<MonitoringCheckUpdateResult> => {
    const ctx = await requireAdmin();
    const result = await saveMonitoringCheck({ tenantId: ctx.tenant.id, userId: ctx.user.id }, data);
    return {
      page: await loadMonitoringPage(ctx.tenant.id, true),
      pushed: result.pushed,
      warning: result.warning,
    };
  });

export interface MonitoringPresetApplyResult extends MonitoringPolicyUpdateResult {
  created: number;
  skipped: number;
}

export const applyMonitoringPresetFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({
      presetId: z.string().min(1).max(64),
      deviceId: z.string().min(1).nullable().optional(),
    }).parse(data),
  )
  .handler(async ({ data }): Promise<MonitoringPresetApplyResult> => {
    const ctx = await requireAdmin();
    const preset = MONITORING_CHECK_PRESETS.find((candidate) => candidate.id === data.presetId);
    if (!preset) throw new Error("Monitoring check preset not found.");
    const result = await applyMonitoringPreset({ tenantId: ctx.tenant.id, userId: ctx.user.id }, preset, data.deviceId ?? null);
    return {
      page: await loadMonitoringPage(ctx.tenant.id, true),
      created: result.created,
      skipped: result.skipped,
      pushed: result.pushed,
      warning: result.warning,
    };
  });

export const deleteMonitoringCheckFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ checkId: z.string().min(1).max(64) }).parse(data))
  .handler(async ({ data }): Promise<MonitoringCheckUpdateResult> => {
    const ctx = await requireAdmin();
    const result = await deleteMonitoringCheck({ tenantId: ctx.tenant.id, userId: ctx.user.id }, data.checkId);
    return {
      page: await loadMonitoringPage(ctx.tenant.id, true),
      pushed: result.pushed,
      warning: result.warning,
    };
  });

export const setDeviceMaintenanceFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({
      deviceId: z.string().min(1),
      durationMinutes: z.number().int().min(5).max(60 * 24 * 14),
      reason: z.string().trim().max(200).nullable().optional(),
    }).parse(data),
  )
  .handler(async ({ data }) => {
    const ctx = await requirePermission("devices");
    const result = await setDeviceMaintenance(
      { tenantId: ctx.tenant.id, userId: ctx.user.id },
      { deviceId: data.deviceId, durationMinutes: data.durationMinutes, reason: data.reason },
    );
    return { endsAt: result.endsAt, page: await loadMonitoringPage(ctx.tenant.id, isAdminRole(ctx.role)) };
  });

export const clearDeviceMaintenanceFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("devices");
    await clearDeviceMaintenance({ tenantId: ctx.tenant.id, userId: ctx.user.id }, data.deviceId);
    return { page: await loadMonitoringPage(ctx.tenant.id, isAdminRole(ctx.role)) };
  });

export const getDeviceMetricHistoryFn = createServerFn({ method: "GET" })
  .validator((data: unknown) =>
    z.object({ deviceId: z.string().min(1), range: z.enum(["24h", "7d", "30d", "90d"]) }).parse(data),
  )
  .handler(async ({ data }): Promise<DeviceMetricHistory> => {
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string }>();
    if (!device) throw new Error("Device not found in this workspace.");
    return loadDeviceMetricHistory(env, ctx.tenant.id, device.id, data.range);
  });
