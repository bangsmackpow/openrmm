import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import {
  DEFAULT_TIMEOUT_SECONDS,
  ENROLLMENT_TOKEN_PREFIX,
  REALTIME_TICKET_TTL_SECONDS,
  runCommandInputSchema,
  type AgentCapabilities,
  type JobView,
  type ProtocolJob,
} from "@rmm/protocol";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import * as schema from "#/db/schema";
import { getDb } from "#/lib/db";
import { isAdminRole, requireAdmin, requireMember, writeAudit } from "#/server/authz";
import { mintRealtimeTicket, randomToken, sha256Hex } from "#/server/gateway/crypto";
import { isoNow, type JobRow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { decryptJobRow, openText, sealText } from "#/server/security/data-crypto";
import { loadTenantGroups, type DeviceGroupView, type GroupDevice } from "#/server/groups";
import { reconcileSoftwarePoliciesAndPush } from "#/server/software/policies";

/**
 * Origin used by machine clients (agent, installer, downloads, realtime WSS).
 * In production this is the Worker's workers.dev origin so the branded zone's
 * Bot Fight Mode does not challenge PowerShell or the Go agent.
 */
function agentOrigin(): string {
  return (env.AGENT_ORIGIN ?? "").trim().replace(/\/+$/, "");
}

export interface DeviceDiskView {
  mount: string;
  totalBytes: number;
  freeBytes: number;
}

export interface DeviceHealthView {
  ts: string;
  cpuPercent: number;
  memoryTotalBytes: number;
  memoryAvailableBytes: number;
  memoryUsedPercent: number;
  disks: DeviceDiskView[];
}

export interface DeviceAlertSummary {
  openCount: number;
  criticalCount: number;
  warningCount: number;
  titles: string[];
}

export interface DeviceView {
  id: string;
  name: string;
  hostname: string;
  siteId: string | null;
  siteName: string | null;
  os: string;
  osVersion: string | null;
  arch: string;
  agentVersion: string;
  capabilities: AgentCapabilities;
  lanIp: string | null;
  wanIp: string | null;
  wanIpUpdatedAt: string | null;
  online: boolean;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface DeviceListView extends DeviceView {
  health: DeviceHealthView | null;
  alerts: DeviceAlertSummary;
}

interface DeviceRow {
  id: string;
  tenant_id: string;
  site_id: string | null;
  site_name?: string | null;
  os_caption?: string | null;
  name: string;
  hostname: string;
  os: string;
  os_version: string | null;
  arch: string;
  agent_version: string;
  capabilities: string;
  lan_ip: string | null;
  wan_ip: string | null;
  wan_ip_updated_at: string | null;
  created_at: string;
  last_seen_at: string | null;
}

interface DeviceHealthRow {
  device_id: string;
  ts: string;
  cpu_percent: number;
  memory_total_bytes: number;
  memory_available_bytes: number;
  disks_json: string;
}

interface OpenAlertRow {
  device_id: string;
  severity: string;
  title: string;
}

function parseCapabilities(value: string): AgentCapabilities {
  try {
    const parsed = JSON.parse(value) as AgentCapabilities;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function listDeviceRows(tenantId: string): Promise<DeviceRow[]> {
  const result = await env.DB.prepare(
    `SELECT d.*, s.name AS site_name, ps.os_caption
       FROM devices d
       LEFT JOIN sites s ON s.id = d.site_id AND s.tenant_id = d.tenant_id
       LEFT JOIN device_patch_status ps ON ps.device_id = d.id AND ps.tenant_id = d.tenant_id
      WHERE d.tenant_id = ?
      ORDER BY d.created_at DESC`,
  )
    .bind(tenantId)
    .all<DeviceRow>();
  return result.results ?? [];
}

function toDeviceView(row: DeviceRow, online: boolean): DeviceView {
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    siteId: row.site_id ?? null,
    siteName: row.site_name ?? null,
    os: row.os,
    osVersion: row.os_version,
    arch: row.arch,
    agentVersion: row.agent_version,
    capabilities: parseCapabilities(row.capabilities),
    lanIp: row.lan_ip,
    wanIp: row.wan_ip,
    wanIpUpdatedAt: row.wan_ip_updated_at,
    online,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

function toGroupDevice(row: DeviceRow): GroupDevice {
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    os: row.os,
    osVersion: row.os_version,
    arch: row.arch,
    agentVersion: row.agent_version,
    siteId: row.site_id ?? null,
    siteName: row.site_name ?? null,
    osCaption: row.os_caption ?? null,
  };
}

export interface SiteOptionView {
  id: string;
  name: string;
}

function parseHealth(row: DeviceHealthRow): DeviceHealthView {
  let disks: DeviceDiskView[] = [];
  try {
    const parsed = JSON.parse(row.disks_json) as unknown;
    if (Array.isArray(parsed)) {
      disks = parsed
        .filter(
          (item): item is DeviceDiskView =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as DeviceDiskView).mount === "string" &&
            typeof (item as DeviceDiskView).totalBytes === "number" &&
            typeof (item as DeviceDiskView).freeBytes === "number",
        )
        .map((disk) => ({ mount: disk.mount, totalBytes: disk.totalBytes, freeBytes: disk.freeBytes }));
    }
  } catch {
    disks = [];
  }
  const memoryUsedPercent =
    row.memory_total_bytes > 0
      ? Math.max(0, Math.min(100, ((row.memory_total_bytes - row.memory_available_bytes) / row.memory_total_bytes) * 100))
      : 0;
  return {
    ts: row.ts,
    cpuPercent: row.cpu_percent,
    memoryTotalBytes: row.memory_total_bytes,
    memoryAvailableBytes: row.memory_available_bytes,
    memoryUsedPercent,
    disks,
  };
}

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export const listDevicesFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  const now = isoNow();
  const [rows, onlineIds, healthResult, alertResult, tokenResult, siteResult] = await Promise.all([
    listDeviceRows(ctx.tenant.id),
    gatewayStub(env).getOnlineDeviceIds(),
    env.DB.prepare(
      `SELECT h.device_id, h.ts, h.cpu_percent, h.memory_total_bytes, h.memory_available_bytes, h.disks_json
         FROM devices d
         JOIN device_health h ON h.device_id = d.id
        WHERE d.tenant_id = ?`,
    )
      .bind(ctx.tenant.id)
      .all<DeviceHealthRow>(),
    env.DB.prepare(
      `SELECT device_id, severity, title
         FROM alerts
        WHERE tenant_id = ? AND status = 'open'
        ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, updated_at DESC`,
    )
      .bind(ctx.tenant.id)
      .all<OpenAlertRow>(),
    env.DB.prepare(
      `SELECT id, label, max_uses, use_count, expires_at, created_at, used_at
         FROM enrollment_tokens
        WHERE tenant_id = ?
          AND revoked_at IS NULL
          AND expires_at > ?
          AND (max_uses = 0 OR use_count < max_uses)
          AND (max_uses <> 1 OR used_at IS NULL)
        ORDER BY created_at DESC
        LIMIT 25`,
    )
      .bind(ctx.tenant.id, now)
      .all<EnrollmentTokenRow>(),
    env.DB.prepare("SELECT id, name FROM sites WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(ctx.tenant.id)
      .all<SiteOptionView>(),
  ]);
  const groupsResult = await loadTenantGroups(ctx.tenant.id, rows.map(toGroupDevice));
  const groups: DeviceGroupView[] = groupsResult.groups;
  const online = new Set(onlineIds);
  const healthByDevice = new Map((healthResult.results ?? []).map((row) => [row.device_id, parseHealth(row)]));
  const alertsByDevice = new Map<string, DeviceAlertSummary>();
  for (const alert of alertResult.results ?? []) {
    const summary = alertsByDevice.get(alert.device_id) ?? {
      openCount: 0,
      criticalCount: 0,
      warningCount: 0,
      titles: [],
    };
    summary.openCount += 1;
    if (alert.severity === "critical") summary.criticalCount += 1;
    else summary.warningCount += 1;
    if (summary.titles.length < 5) summary.titles.push(alert.title);
    alertsByDevice.set(alert.device_id, summary);
  }
  const devices: DeviceListView[] = rows.map((row) => {
    const base = toDeviceView(row, online.has(row.id));
    return {
      ...base,
      health: healthByDevice.get(row.id) ?? null,
      alerts: alertsByDevice.get(row.id) ?? { openCount: 0, criticalCount: 0, warningCount: 0, titles: [] },
    };
  });
  const canAdmin = isAdminRole(ctx.role);
  const enrollmentTokens: EnrollmentTokenView[] = canAdmin
    ? (tokenResult.results ?? []).map((row) => ({
        id: row.id,
        label: row.label,
        maxUses: row.max_uses,
        useCount: row.use_count,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
      }))
    : [];
  return {
    devices,
    enrollmentTokens,
    canAdmin,
    sites: siteResult.results ?? [],
    groups,
    fetchedAt: now,
    agentOrigin: agentOrigin(),
  };
});

export const getDashboardFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  const [rows, onlineIds, recentRows] = await Promise.all([
    listDeviceRows(ctx.tenant.id),
    gatewayStub(env).getOnlineDeviceIds(),
    env.DB.prepare(
      "SELECT j.*, d.name AS device_name FROM jobs j LEFT JOIN devices d ON d.id = j.device_id AND d.tenant_id = j.tenant_id WHERE j.tenant_id = ? AND j.created_by IS NOT 'system:agent-update' ORDER BY j.created_at DESC LIMIT 8",
    )
      .bind(ctx.tenant.id)
      .all<JobRow & { device_name: string | null }>(),
  ]);
  const online = new Set(onlineIds);
  const devices = rows.map((row) => toDeviceView(row, online.has(row.id)));
  const recentJobs = await Promise.all(
    (recentRows.results ?? []).map(async (row) => ({
      ...(await decryptJobRow(env, row)),
      deviceName: row.device_name,
    })),
  );
  return {
    workspace: ctx.tenant,
    role: ctx.role,
    workspaceCount: ctx.workspaces.length,
    deviceCount: devices.length,
    onlineCount: devices.filter((device) => device.online).length,
    devices: devices.slice(0, 5),
    recentJobs,
  };
});

export interface EnrollmentTokenView {
  id: string;
  label: string | null;
  maxUses: number;
  useCount: number;
  expiresAt: string;
  createdAt: string;
}

interface EnrollmentTokenRow {
  id: string;
  label: string | null;
  max_uses: number;
  use_count: number;
  expires_at: string;
  created_at: string;
  used_at: string | null;
}

export const createEnrollmentTokenFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        label: z.string().trim().max(80).optional(),
        // 1 = single-use, 0 = unlimited reusable, >1 = limited reusable.
        maxUses: z.number().int().min(0).max(1000).optional(),
      })
      .parse(data ?? {}),
  )
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const token = `${ENROLLMENT_TOKEN_PREFIX}${randomToken(32)}`;
    const tokenHash = await sha256Hex(token);
    const maxUses = data.maxUses ?? 1;
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + TOKEN_TTL_MS).toISOString();
    const id = `enr_${randomUUID()}`;

    await getDb()
      .insert(schema.enrollmentTokens)
      .values({
        id,
        tenantId: ctx.tenant.id,
        tokenHash,
        label: data.label || null,
        createdBy: ctx.user.id,
        createdAt,
        expiresAt,
        maxUses,
        useCount: 0,
        revokedAt: null,
      });

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "enrollment_token.created",
      targetType: "enrollment_token",
      targetId: id,
      metadata: { label: data.label || null, expiresAt, maxUses },
    });

    return { id, token, expiresAt, maxUses, label: data.label || null, agentOrigin: agentOrigin() };
  });

export const revokeEnrollmentTokenFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ id: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const now = isoNow();
    const result = await env.DB.prepare(
      "UPDATE enrollment_tokens SET revoked_at = ? WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL",
    )
      .bind(now, data.id, ctx.tenant.id)
      .run();
    if ((result.meta.changes ?? 0) > 0) {
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "enrollment_token.revoked",
        targetType: "enrollment_token",
        targetId: data.id,
      });
    }
    return { revoked: (result.meta.changes ?? 0) > 0 };
  });

export const getDeviceDetailFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const row = await env.DB.prepare(
      `SELECT d.*, s.name AS site_name, ps.os_caption
         FROM devices d
         LEFT JOIN sites s ON s.id = d.site_id AND s.tenant_id = d.tenant_id
         LEFT JOIN device_patch_status ps ON ps.device_id = d.id AND ps.tenant_id = d.tenant_id
        WHERE d.id = ? AND d.tenant_id = ?`,
    )
      .bind(data.deviceId, ctx.tenant.id)
      .first<DeviceRow>();
    if (!row) return null;

    const [onlineIds, jobRows, noteRow, siteRows] = await Promise.all([
      gatewayStub(env).getOnlineDeviceIds(),
      env.DB.prepare(
        "SELECT * FROM jobs WHERE tenant_id = ? AND device_id = ? AND created_by IS NOT 'system:agent-update' ORDER BY created_at DESC LIMIT 25",
      )
        .bind(ctx.tenant.id, data.deviceId)
        .all<JobRow>(),
      env.DB.prepare(
        "SELECT notes, updated_at FROM device_notes WHERE tenant_id = ? AND device_id = ? LIMIT 1",
      )
        .bind(ctx.tenant.id, data.deviceId)
        .first<{ notes: string; updated_at: string }>(),
      env.DB.prepare("SELECT id, name FROM sites WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
        .bind(ctx.tenant.id)
        .all<SiteOptionView>(),
    ]);

    return {
      device: toDeviceView(row, onlineIds.includes(row.id)),
      jobs: await Promise.all((jobRows.results ?? []).map((jobRow) => decryptJobRow(env, jobRow))),
      notes: noteRow ? { text: await openText(env, noteRow.notes), updatedAt: noteRow.updated_at } : null,
      sites: siteRows.results ?? [],
    };
  });

const updateDeviceSiteSchema = z.object({
  deviceId: z.string().min(1),
  siteId: z.string().min(1).nullable(),
});

export const updateDeviceSiteFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updateDeviceSiteSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const device = await env.DB.prepare(
      "SELECT id, name, site_id FROM devices WHERE id = ? AND tenant_id = ?",
    )
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string; site_id: string | null }>();
    if (!device) throw new Error("Device not found in this workspace.");
    let site: { id: string; name: string } | null = null;
    if (data.siteId) {
      site = await env.DB.prepare("SELECT id, name FROM sites WHERE id = ? AND tenant_id = ?")
        .bind(data.siteId, ctx.tenant.id)
        .first<{ id: string; name: string }>();
      if (!site) throw new Error("Site not found in this workspace.");
    }
    const now = isoNow();
    await env.DB.prepare("UPDATE devices SET site_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
      .bind(site?.id ?? null, now, device.id, ctx.tenant.id)
      .run();
    await reconcileSoftwarePoliciesAndPush(env, ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "device.site_updated",
      targetType: "device",
      targetId: device.id,
      metadata: {
        deviceName: device.name,
        previousSiteId: device.site_id,
        siteId: site?.id ?? null,
        siteName: site?.name ?? null,
      },
    });
    return { deviceId: device.id, siteId: site?.id ?? null, siteName: site?.name ?? null };
  });

const updateDeviceNotesSchema = z.object({
  deviceId: z.string().min(1),
  notes: z.string().max(8000),
});

export const updateDeviceNotesFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updateDeviceNotesSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string }>();
    if (!device) throw new Error("Device not found in this workspace.");
    const now = isoNow();
    const notes = data.notes.replace(/\r\n/g, "\n").trim();
    if (!notes) {
      await env.DB.prepare("DELETE FROM device_notes WHERE device_id = ? AND tenant_id = ?")
        .bind(device.id, ctx.tenant.id)
        .run();
    } else {
      await env.DB.prepare(
        `INSERT INTO device_notes (device_id, tenant_id, notes, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           notes = excluded.notes,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
        .bind(device.id, ctx.tenant.id, await sealText(env, notes), ctx.user.id, now)
        .run();
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "device.notes_updated",
      targetType: "device",
      targetId: device.id,
      metadata: { deviceName: device.name, length: notes.length, cleared: notes.length === 0 },
    });
    return { deviceId: device.id, notes, updatedAt: notes ? now : null };
  });

export const runCommandFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => runCommandInputSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string }>();
    if (!device) throw new Error("Device not found.");

    const jobId = `job_${randomUUID()}`;
    const createdAt = isoNow();
    const timeoutSeconds = data.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
    const protocolJob: ProtocolJob = {
      id: jobId,
      tenantId: ctx.tenant.id,
      deviceId: data.deviceId,
      kind: "command",
      engine: data.engine,
      script: data.script,
      timeoutSeconds,
      createdAt,
    };

    await getDb()
      .insert(schema.jobs)
      .values({
        id: jobId,
        tenantId: ctx.tenant.id,
        deviceId: data.deviceId,
        kind: "command",
        engine: data.engine,
        script: await sealText(env, data.script),
        timeoutSeconds,
        status: "queued",
        createdBy: ctx.user.id,
        createdAt,
      });

    let delivered = false;
    try {
      delivered = (await gatewayStub(env).dispatchJob(protocolJob)).delivered;
    } catch (error) {
      console.error("dispatchJob failed", error);
    }

    if (delivered) {
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "command.dispatched",
        targetType: "job",
        targetId: jobId,
        metadata: { deviceId: data.deviceId, engine: data.engine, timeoutSeconds },
      });
    } else {
      const completedAt = isoNow();
      await env.DB.prepare(
        "UPDATE jobs SET status = 'delivery_failed', error = ?, completed_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched')",
      )
        .bind("Device is offline — command was not queued.", completedAt, jobId, ctx.tenant.id)
        .run();
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "command.failed_offline",
        targetType: "job",
        targetId: jobId,
        metadata: { deviceId: data.deviceId, engine: data.engine },
      });
    }

    const jobRow = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?")
      .bind(jobId, ctx.tenant.id)
      .first<JobRow>();
    const job: JobView = jobRow
      ? await decryptJobRow(env, jobRow)
      : {
          id: jobId,
          tenantId: ctx.tenant.id,
          deviceId: data.deviceId,
          kind: "command",
          engine: data.engine,
          script: data.script,
          status: "queued",
          timeoutSeconds,
          exitCode: null,
          output: null,
          outputTruncated: false,
          error: null,
          engineUsed: null,
          createdBy: ctx.user.id,
          createdAt,
          dispatchedAt: null,
          ackedAt: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        };

    return { delivered, job };
  });

export const getJobFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ jobId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const row = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?")
      .bind(data.jobId, ctx.tenant.id)
      .first<JobRow>();
    return row ? await decryptJobRow(env, row) : null;
  });

export const listDeviceJobsFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string }>();
    if (!device) throw new Error("Device not found in this workspace.");
    const rows = await env.DB.prepare(
      "SELECT * FROM jobs WHERE tenant_id = ? AND device_id = ? AND created_by IS NOT 'system:agent-update' ORDER BY created_at DESC LIMIT 20",
    )
      .bind(ctx.tenant.id, data.deviceId)
      .all<JobRow>();
    return { jobs: await Promise.all((rows.results ?? []).map((row) => decryptJobRow(env, row))) };
  });

/** Requests cancellation of an active job on a connected agent. */
export const cancelJobFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ jobId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const result = await gatewayStub(env).cancelJob(ctx.tenant.id, data.jobId);
    if (result.delivered) {
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "command.cancel_requested",
        targetType: "job",
        targetId: data.jobId,
      });
    }
    return { delivered: Boolean(result.delivered), ...(result.reason ? { reason: String(result.reason) } : {}) };
  });

/** Loads the complete output for a job, falling back to the D1 preview when
 * the output was small enough to live entirely on the job row. */
export const getJobOutputFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ jobId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const row = await env.DB.prepare("SELECT output, output_r2_key FROM jobs WHERE id = ? AND tenant_id = ?")
      .bind(data.jobId, ctx.tenant.id)
      .first<{ output: string | null; output_r2_key: string | null }>();
    if (!row) throw new Error("Job not found.");
    if (row.output_r2_key) {
      const object = await env.OUTPUTS.get(row.output_r2_key);
      if (!object) {
        return { output: await openText(env, row.output ?? ""), outputTruncated: true, unavailable: true };
      }
      return { output: await openText(env, await object.text()), outputTruncated: false, unavailable: false };
    }
    return { output: await openText(env, row.output ?? ""), outputTruncated: false, unavailable: false };
  });

export const mintRealtimeTicketFn = createServerFn({ method: "POST" }).handler(async () => {
  const ctx = await requireMember();
  const ticket = await mintRealtimeTicket(
    env.REALTIME_TICKET_SECRET,
    { tenantId: ctx.tenant.id, userId: ctx.user.id },
    REALTIME_TICKET_TTL_SECONDS,
  );
  return { ticket, expiresInSeconds: REALTIME_TICKET_TTL_SECONDS, realtimeOrigin: agentOrigin() };
});
