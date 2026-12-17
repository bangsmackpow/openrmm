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
import { requireAdmin, writeAudit } from "#/server/authz";
import { mintRealtimeTicket, randomToken, sha256Hex } from "#/server/gateway/crypto";
import { isoNow, rowToJobView, type JobRow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";

/**
 * Origin used by machine clients (agent, installer, downloads, realtime WSS).
 * In production this is the Worker's workers.dev origin so the branded zone's
 * Bot Fight Mode does not challenge PowerShell or the Go agent.
 */
function agentOrigin(): string {
  return (env.AGENT_ORIGIN ?? "").trim().replace(/\/+$/, "");
}

export interface DeviceView {
  id: string;
  name: string;
  hostname: string;
  os: string;
  osVersion: string | null;
  arch: string;
  agentVersion: string;
  capabilities: AgentCapabilities;
  online: boolean;
  lastSeenAt: string | null;
  createdAt: string;
}

interface DeviceRow {
  id: string;
  tenant_id: string;
  name: string;
  hostname: string;
  os: string;
  os_version: string | null;
  arch: string;
  agent_version: string;
  capabilities: string;
  created_at: string;
  last_seen_at: string | null;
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
  const result = await env.DB.prepare("SELECT * FROM devices WHERE tenant_id = ? ORDER BY created_at DESC")
    .bind(tenantId)
    .all<DeviceRow>();
  return result.results ?? [];
}

function toDeviceView(row: DeviceRow, online: boolean): DeviceView {
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    os: row.os,
    osVersion: row.os_version,
    arch: row.arch,
    agentVersion: row.agent_version,
    capabilities: parseCapabilities(row.capabilities),
    online,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export const listDevicesFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireAdmin();
  const [rows, onlineIds] = await Promise.all([
    listDeviceRows(ctx.tenant.id),
    gatewayStub(env).getOnlineDeviceIds(),
  ]);
  const online = new Set(onlineIds);
  return {
    devices: rows.map((row) => toDeviceView(row, online.has(row.id))),
    fetchedAt: isoNow(),
    agentOrigin: agentOrigin(),
  };
});

export const getDashboardFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireAdmin();
  const [rows, onlineIds, recentRows] = await Promise.all([
    listDeviceRows(ctx.tenant.id),
    gatewayStub(env).getOnlineDeviceIds(),
    env.DB.prepare(
      "SELECT j.*, d.name AS device_name FROM jobs j LEFT JOIN devices d ON d.id = j.device_id AND d.tenant_id = j.tenant_id WHERE j.tenant_id = ? ORDER BY j.created_at DESC LIMIT 8",
    )
      .bind(ctx.tenant.id)
      .all<JobRow & { device_name: string | null }>(),
  ]);
  const online = new Set(onlineIds);
  const devices = rows.map((row) => toDeviceView(row, online.has(row.id)));
  return {
    workspace: ctx.tenant,
    deviceCount: devices.length,
    onlineCount: devices.filter((device) => device.online).length,
    devices: devices.slice(0, 5),
    recentJobs: (recentRows.results ?? []).map((row) => ({
      ...rowToJobView(row),
      deviceName: row.device_name,
    })),
  };
});

export const createEnrollmentTokenFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({ label: z.string().trim().max(80).optional() })
      .parse(data ?? {}),
  )
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const token = `${ENROLLMENT_TOKEN_PREFIX}${randomToken(32)}`;
    const tokenHash = await sha256Hex(token);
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
      });

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "enrollment_token.created",
      targetType: "enrollment_token",
      targetId: id,
      metadata: { label: data.label || null, expiresAt },
    });

    return { id, token, expiresAt, agentOrigin: agentOrigin() };
  });

export const getDeviceDetailFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const row = await env.DB.prepare("SELECT * FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<DeviceRow>();
    if (!row) return null;

    const [onlineIds, jobRows] = await Promise.all([
      gatewayStub(env).getOnlineDeviceIds(),
      env.DB.prepare("SELECT * FROM jobs WHERE tenant_id = ? AND device_id = ? ORDER BY created_at DESC LIMIT 25")
        .bind(ctx.tenant.id, data.deviceId)
        .all<JobRow>(),
    ]);

    return {
      device: toDeviceView(row, onlineIds.includes(row.id)),
      jobs: (jobRows.results ?? []).map(rowToJobView),
    };
  });

export const runCommandFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => runCommandInputSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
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
        script: data.script,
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
      ? rowToJobView(jobRow)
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
    const ctx = await requireAdmin();
    const row = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?")
      .bind(data.jobId, ctx.tenant.id)
      .first<JobRow>();
    return row ? rowToJobView(row) : null;
  });

/** Loads the complete output for a job, falling back to the D1 preview when
 * the output was small enough to live entirely on the job row. */
export const getJobOutputFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ jobId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const row = await env.DB.prepare("SELECT output, output_r2_key FROM jobs WHERE id = ? AND tenant_id = ?")
      .bind(data.jobId, ctx.tenant.id)
      .first<{ output: string | null; output_r2_key: string | null }>();
    if (!row) throw new Error("Job not found.");
    if (row.output_r2_key) {
      const object = await env.OUTPUTS.get(row.output_r2_key);
      if (!object) {
        return { output: row.output ?? "", outputTruncated: true, unavailable: true };
      }
      return { output: await object.text(), outputTruncated: false, unavailable: false };
    }
    return { output: row.output ?? "", outputTruncated: false, unavailable: false };
  });

export const mintRealtimeTicketFn = createServerFn({ method: "POST" }).handler(async () => {
  const ctx = await requireAdmin();
  const ticket = await mintRealtimeTicket(
    env.REALTIME_TICKET_SECRET,
    { tenantId: ctx.tenant.id, userId: ctx.user.id },
    REALTIME_TICKET_TTL_SECONDS,
  );
  return { ticket, expiresInSeconds: REALTIME_TICKET_TTL_SECONDS, realtimeOrigin: agentOrigin() };
});
