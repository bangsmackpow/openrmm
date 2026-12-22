import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import type { MonitoringCheckKind, MonitoringCheckSeverity } from "@rmm/protocol";
import {
  normalizeMonitoringCheckTarget,
  type MonitoringCheckPreset,
} from "#/lib/monitoring-checks";
import { writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { resolveOpenCheckAlerts } from "./checks";

export interface MonitoringManageContext {
  tenantId: string;
  userId: string;
}

export interface SaveMonitoringCheckInput {
  checkId?: string;
  name: string;
  kind: MonitoringCheckKind;
  target: string;
  expected?: string | null;
  severity: MonitoringCheckSeverity;
  enabled: boolean;
  deviceId?: string | null;
}

export interface MonitoringManageResult {
  id: string;
  pushed: boolean;
  warning: string | null;
}

function cleanCheckName(value: string): string {
  const cleaned = value
    .split("")
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join("")
    .trim()
    .slice(0, 100);
  if (cleaned.length < 1) throw new Error("Check name is required.");
  return cleaned;
}

async function pushChecksToAgents(tenantId: string): Promise<{ pushed: boolean; warning: string | null }> {
  try {
    await gatewayStub(env).refreshMonitoringPolicy(tenantId);
    return { pushed: true, warning: null };
  } catch (error) {
    console.error("Failed to push monitoring checks to connected agents", error);
    return {
      pushed: false,
      warning:
        "The change was saved, but connected agents could not be notified immediately. They will receive it on their next connection.",
    };
  }
}

export async function saveMonitoringCheck(
  ctx: MonitoringManageContext,
  input: SaveMonitoringCheckInput,
): Promise<MonitoringManageResult> {
  const name = cleanCheckName(input.name);
  const normalized = normalizeMonitoringCheckTarget(input.kind, input.target, input.expected);
  const deviceId = input.deviceId ?? null;
  if (deviceId) {
    const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(deviceId, ctx.tenantId)
      .first<{ id: string }>();
    if (!device) throw new Error("Selected device was not found in this workspace.");
  }
  const duplicate = await env.DB.prepare(
    "SELECT id FROM monitoring_checks WHERE tenant_id = ? AND lower(name) = lower(?) AND id != ? LIMIT 1",
  )
    .bind(ctx.tenantId, name, input.checkId ?? "")
    .first<{ id: string }>();
  if (duplicate) throw new Error("A monitoring check named " + name + " already exists in this workspace.");

  const now = isoNow();
  let checkId = input.checkId ?? null;
  let existing: { id: string; device_id: string | null } | null = null;
  if (checkId) {
    existing = await env.DB.prepare(
      "SELECT id, device_id FROM monitoring_checks WHERE id = ? AND tenant_id = ?",
    )
      .bind(checkId, ctx.tenantId)
      .first<{ id: string; device_id: string | null }>();
    if (!existing) throw new Error("Monitoring check not found in this workspace.");
    const updateSql =
      "UPDATE monitoring_checks SET device_id = ?, name = ?, kind = ?, target = ?, expected = ?, " +
      "severity = ?, enabled = ?, updated_at = ? WHERE id = ? AND tenant_id = ?";
    await env.DB.prepare(updateSql)
      .bind(deviceId, name, input.kind, normalized.target, normalized.expected, input.severity, input.enabled ? 1 : 0, now, checkId, ctx.tenantId)
      .run();
    if (!input.enabled || (existing.device_id ?? null) !== deviceId) {
      await resolveOpenCheckAlerts(env, ctx.tenantId, checkId);
    }
  } else {
    checkId = "chk_" + randomUUID();
    const cols = ["id", "tenant_id", "device_id", "name", "kind", "target", "expected", "severity", "enabled", "created_by", "created_at", "updated_at"];
    const insertSql = "INSERT INTO monitoring_checks (" + cols.join(", ") + ") VALUES (" + cols.map(() => "?").join(", ") + ")";
    await env.DB.prepare(insertSql)
      .bind(checkId, ctx.tenantId, deviceId, name, input.kind, normalized.target, normalized.expected, input.severity, input.enabled ? 1 : 0, ctx.userId, now, now)
      .run();
  }
  const push = await pushChecksToAgents(ctx.tenantId);
  await writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "monitoring.check_saved",
    targetType: "monitoring_check",
    targetId: checkId,
    metadata: { name, kind: input.kind, target: normalized.target, expected: normalized.expected, severity: input.severity, enabled: input.enabled, deviceId, pushed: push.pushed },
  });
  return { id: checkId, pushed: push.pushed, warning: push.warning };
}

export interface ApplyMonitoringPresetResult extends MonitoringManageResult {
  created: number;
  skipped: number;
}

export async function applyMonitoringPreset(
  ctx: MonitoringManageContext,
  preset: MonitoringCheckPreset,
  deviceIdInput: string | null,
): Promise<ApplyMonitoringPresetResult> {
  const deviceId = deviceIdInput ?? null;
  if (deviceId) {
    const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(deviceId, ctx.tenantId)
      .first<{ id: string }>();
    if (!device) throw new Error("Selected device was not found in this workspace.");
  }
  const existingRows = await env.DB.prepare(
    "SELECT lower(name) AS name FROM monitoring_checks WHERE tenant_id = ?",
  )
    .bind(ctx.tenantId)
    .all<{ name: string }>();
  const existingNames = new Set((existingRows.results ?? []).map((row) => row.name));

  const now = isoNow();
  const createdNames: string[] = [];
  let skipped = 0;
  for (const check of preset.checks) {
    const name = cleanCheckName(check.name);
    if (existingNames.has(name.toLowerCase())) {
      skipped += 1;
      continue;
    }
    const normalized = normalizeMonitoringCheckTarget(check.kind, check.target, check.expected);
    const checkId = "chk_" + randomUUID();
    const cols = ["id", "tenant_id", "device_id", "name", "kind", "target", "expected", "severity", "enabled", "created_by", "created_at", "updated_at"];
    const insertSql = "INSERT INTO monitoring_checks (" + cols.join(", ") + ") VALUES (" + cols.map(() => "?").join(", ") + ")";
    await env.DB.prepare(insertSql)
      .bind(
        checkId,
        ctx.tenantId,
        deviceId,
        name,
        check.kind,
        normalized.target,
        normalized.expected,
        check.severity,
        1,
        ctx.userId,
        now,
        now,
      )
      .run();
    existingNames.add(name.toLowerCase());
    createdNames.push(name);
  }

  const push = createdNames.length > 0 ? await pushChecksToAgents(ctx.tenantId) : { pushed: false, warning: null };
  await writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "monitoring.preset_applied",
    targetType: "monitoring_preset",
    targetId: preset.id,
    metadata: { presetId: preset.id, presetName: preset.name, created: createdNames.length, skipped, deviceId, pushed: push.pushed },
  });
  return { id: preset.id, created: createdNames.length, skipped, pushed: push.pushed, warning: push.warning };
}

export async function deleteMonitoringCheck(
  ctx: MonitoringManageContext,
  checkId: string,
): Promise<MonitoringManageResult> {
  const existing = await env.DB.prepare("SELECT id, name FROM monitoring_checks WHERE id = ? AND tenant_id = ?")
    .bind(checkId, ctx.tenantId)
    .first<{ id: string; name: string }>();
  if (!existing) throw new Error("Monitoring check not found in this workspace.");
  await env.DB.prepare("DELETE FROM monitoring_checks WHERE id = ? AND tenant_id = ?")
    .bind(checkId, ctx.tenantId)
    .run();
  await resolveOpenCheckAlerts(env, ctx.tenantId, checkId);
  const push = await pushChecksToAgents(ctx.tenantId);
  await writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "monitoring.check_deleted",
    targetType: "monitoring_check",
    targetId: checkId,
    metadata: { name: existing.name, pushed: push.pushed },
  });
  return { id: checkId, pushed: push.pushed, warning: push.warning };
}

async function requireDevice(tenantId: string, deviceId: string): Promise<{ id: string; name: string }> {
  const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
    .bind(deviceId, tenantId)
    .first<{ id: string; name: string }>();
  if (!device) throw new Error("Device not found in this workspace.");
  return device;
}

export async function setDeviceMaintenance(
  ctx: MonitoringManageContext,
  input: { deviceId: string; durationMinutes: number; reason?: string | null },
): Promise<{ endsAt: string }> {
  const device = await requireDevice(ctx.tenantId, input.deviceId);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const endsAt = new Date(nowMs + input.durationMinutes * 60_000).toISOString();
  const reason = (input.reason ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200) || null;
  await env.DB.prepare(
    "UPDATE device_maintenance_windows SET ends_at = ? WHERE tenant_id = ? AND device_id = ? AND ends_at > ?",
  )
    .bind(now, ctx.tenantId, device.id, now)
    .run();
  const id = "mnt_" + randomUUID();
  await env.DB.prepare(
    "INSERT INTO device_maintenance_windows (id, tenant_id, device_id, reason, starts_at, ends_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, ctx.tenantId, device.id, reason, now, endsAt, ctx.userId, now)
    .run();
  await writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "device.maintenance_started",
    targetType: "device",
    targetId: device.id,
    metadata: { deviceName: device.name, durationMinutes: input.durationMinutes, endsAt, reason, maintenanceId: id },
  });
  return { endsAt };
}

export async function clearDeviceMaintenance(
  ctx: MonitoringManageContext,
  deviceId: string,
): Promise<{ cleared: number }> {
  const device = await requireDevice(ctx.tenantId, deviceId);
  const now = isoNow();
  const result = await env.DB.prepare(
    "UPDATE device_maintenance_windows SET ends_at = ? WHERE tenant_id = ? AND device_id = ? AND ends_at > ?",
  )
    .bind(now, ctx.tenantId, device.id, now)
    .run();
  const cleared = Number(result.meta.changes ?? 0);
  await writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "device.maintenance_cleared",
    targetType: "device",
    targetId: device.id,
    metadata: { deviceName: device.name, cleared },
  });
  return { cleared };
}
