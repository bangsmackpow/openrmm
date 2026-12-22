import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertDeviceCapability, parseStoredCapabilities, resolveDeviceCapabilities } from "#/lib/device-capabilities";
import { isAdminRole, requireMember, requirePermission, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { loadPatchesPageData } from "#/server/patches/page-data";
import {
  parseJsonArray,
  PATCH_ACTIVE_STATUSES,
  PATCH_MAX_TARGETS,
  PATCH_REBOOT_DELAY_SECONDS,
  rowToPatchOperationView,
  rowToPatchStatusView,
  type PatchOperationRow,
  type PatchOperationView,
  type PatchStatusRow,
  type PatchStatusView,
} from "#/server/patches/shared";
import type { PatchUpdate } from "@rmm/protocol";

export type {
  PatchDeviceView,
  PatchesPageData,
} from "#/server/patches/page-data";

export interface DevicePatchData {
  deviceId: string;
  deviceName: string;
  deviceOnline: boolean;
  patch: PatchStatusView | null;
  operations: PatchOperationView[];
}

interface PatchOperationJoinedRow extends PatchOperationRow {
  device_name: string | null;
}

const ACTIVE_STATUS_SQL = PATCH_ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ");

function assertOnline(onlineIds: string[], deviceId: string, message: string): void {
  if (!onlineIds.includes(deviceId)) throw new Error(message);
}

async function loadOnlineIds(): Promise<string[]> {
  try {
    return await gatewayStub(env).getOnlineDeviceIds();
  } catch (error) {
    console.warn("patches: failed to list online devices", error);
    return [];
  }
}

export const getPatchesPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  return loadPatchesPageData(ctx.tenant.id, isAdminRole(ctx.role));
});

export const getDevicePatchFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string }>();
    if (!device) return null;

    const [statusRow, operationRows, onlineIds] = await Promise.all([
      env.DB.prepare("SELECT * FROM device_patch_status WHERE device_id = ? AND tenant_id = ?")
        .bind(device.id, ctx.tenant.id)
        .first<PatchStatusRow>(),
      env.DB.prepare(
        `SELECT po.*, d.name AS device_name
           FROM patch_operations po
           LEFT JOIN devices d ON d.id = po.device_id AND d.tenant_id = po.tenant_id
          WHERE po.tenant_id = ? AND po.device_id = ?
          ORDER BY po.created_at DESC
          LIMIT 20`,
      )
        .bind(ctx.tenant.id, device.id)
        .all<PatchOperationJoinedRow>(),
      loadOnlineIds(),
    ]);

    return {
      deviceId: device.id,
      deviceName: device.name,
      deviceOnline: onlineIds.includes(device.id),
      patch: statusRow ? rowToPatchStatusView(statusRow) : null,
      operations: (operationRows.results ?? []).map(rowToPatchOperationView),
    } satisfies DevicePatchData;
  });

export const requestPatchScanFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("patches");
    const device = await env.DB.prepare("SELECT id, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; os: string; capabilities: string | null }>();
    if (!device) throw new Error("Device not found in this workspace.");
    const capabilities = resolveDeviceCapabilities({
      os: device.os,
      capabilities: parseStoredCapabilities(device.capabilities),
    });
    if (!capabilities.patchManagement && !capabilities.readOnlyPatchMonitoring) {
      throw new Error(`Patch monitoring is not supported on this device (${device.os}).`);
    }

    const result = await gatewayStub(env).requestPatchScan(ctx.tenant.id, device.id);
    if (!result.delivered) {
      throw new Error(result.reason ?? "Device is offline; patch scan requires a live agent connection.");
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.scan_requested",
      targetType: "device",
      targetId: device.id,
    });
    return { delivered: true };
  });

const updateIdsSchema = z.array(z.string().trim().min(1).max(128)).min(1).max(PATCH_MAX_TARGETS);
const rebootModeSchema = z.enum(["never", "if_required"]).default("never");

interface HydratedOperation {
  operationId: string;
  deviceId: string;
  targets: PatchUpdate[];
}

async function createPatchOperation(
  ctx: { tenant: { id: string }; user: { id: string } },
  input: { deviceId: string; updateIds: string[]; rebootMode: "never" | "if_required" },
  schedule: { scheduledFor: string | null },
): Promise<HydratedOperation> {
  const device = await env.DB.prepare("SELECT id, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
    .bind(input.deviceId, ctx.tenant.id)
    .first<{ id: string; os: string; capabilities: string | null }>();
  if (!device) throw new Error("Device not found in this workspace.");
  assertDeviceCapability(device, "patchManagement", "Patch installation");

  const statusRow = await env.DB.prepare(
    "SELECT * FROM device_patch_status WHERE device_id = ? AND tenant_id = ?",
  )
    .bind(device.id, ctx.tenant.id)
    .first<PatchStatusRow>();
  if (!statusRow || statusRow.state !== "ok") {
    throw new Error("No successful patch scan is available for this device. Run Scan now first.");
  }
  const missing = parseJsonArray<PatchUpdate>(statusRow.missing_json);
  const missingById = new Map(missing.map((update) => [update.updateId.toLowerCase(), update]));

  const requestedIds = [...new Set(input.updateIds.map((id) => id.trim().toLowerCase()))];
  const targets: PatchUpdate[] = [];
  for (const id of requestedIds) {
    const update = missingById.get(id);
    if (!update) {
      throw new Error(
        "One or more selected updates are no longer in the device's missing update list. Run Scan now and try again.",
      );
    }
    targets.push(update);
  }
  if (targets.length === 0) throw new Error("Select at least one update to install.");
  if (targets.length > PATCH_MAX_TARGETS) throw new Error(`Select at most ${PATCH_MAX_TARGETS} updates per operation.`);

  const active = await env.DB.prepare(
    `SELECT id FROM patch_operations
      WHERE tenant_id = ? AND device_id = ? AND status IN (${ACTIVE_STATUS_SQL})
      LIMIT 1`,
  )
    .bind(ctx.tenant.id, device.id)
    .first<{ id: string }>();
  if (active) {
    throw new Error("This device already has a scheduled or running patch operation. Wait for it to finish or cancel it first.");
  }

  const operationId = `pat_${randomUUID()}`;
  const now = isoNow();
  const status = schedule.scheduledFor ? "scheduled" : "queued";
  await env.DB.prepare(
    `INSERT INTO patch_operations
       (id, tenant_id, device_id, requested_by, action, status, scheduled_for, reboot_mode, targets_json,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, 'install', ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      operationId,
      ctx.tenant.id,
      device.id,
      ctx.user.id,
      status,
      schedule.scheduledFor,
      input.rebootMode,
      JSON.stringify(targets),
      now,
      now,
    )
    .run();
  return { operationId, deviceId: device.id, targets };
}

function parseFutureSchedule(scheduledFor: string): string {
  const timestamp = Date.parse(scheduledFor);
  if (!Number.isFinite(timestamp)) throw new Error("Choose a valid scheduled date and time.");
  if (timestamp <= Date.now() + 5_000) throw new Error("Scheduled time must be in the future.");
  return new Date(timestamp).toISOString();
}

export const installPatchUpdatesFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        deviceId: z.string().min(1),
        updateIds: updateIdsSchema,
        rebootMode: rebootModeSchema,
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const ctx = await requirePermission("patches");
    const onlineIds = await loadOnlineIds();
    const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string }>();
    if (!device) throw new Error("Device not found in this workspace.");
    assertOnline(
      onlineIds,
      device.id,
      "Device is offline; schedule the install to run when it reconnects, or install now while it is online.",
    );

    const operation = await createPatchOperation(ctx, data, { scheduledFor: null });
    const result = await gatewayStub(env).dispatchPatchOperation(ctx.tenant.id, operation.operationId);
    if (!result.delivered) {
      const now = isoNow();
      const reason = result.reason ?? "Device went offline before the patch operation could be sent.";
      await env.DB.prepare(
        `UPDATE patch_operations
            SET status = 'failed', error = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
      )
        .bind(reason, now, now, operation.operationId, ctx.tenant.id)
        .run();
      try {
        await gatewayStub(env).broadcastPatchOperation(ctx.tenant.id, operation.deviceId, operation.operationId);
      } catch {
        // Best-effort notification.
      }
      throw new Error(reason);
    }

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.install_requested",
      targetType: "patch_operation",
      targetId: operation.operationId,
      metadata: {
        deviceId: operation.deviceId,
        updateCount: operation.targets.length,
        updateIds: operation.targets.map((update) => update.updateId),
        rebootMode: data.rebootMode,
        schedule: "now",
      },
    });
    return { operationId: operation.operationId, delivered: true };
  });

export const schedulePatchInstallFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        deviceId: z.string().min(1),
        updateIds: updateIdsSchema,
        rebootMode: rebootModeSchema,
        scheduledFor: z.string().min(1),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const ctx = await requirePermission("patches");
    const scheduledFor = parseFutureSchedule(data.scheduledFor);
    const operation = await createPatchOperation(ctx, data, { scheduledFor });
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.install_scheduled",
      targetType: "patch_operation",
      targetId: operation.operationId,
      metadata: {
        deviceId: operation.deviceId,
        updateCount: operation.targets.length,
        updateIds: operation.targets.map((update) => update.updateId),
        rebootMode: data.rebootMode,
        scheduledFor,
      },
    });
    try {
      await gatewayStub(env).broadcastPatchOperation(ctx.tenant.id, operation.deviceId, operation.operationId);
    } catch {
      // Best-effort notification.
    }
    return { operationId: operation.operationId, scheduledFor, delivered: true };
  });

export const reschedulePatchOperationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ operationId: z.string().min(1), scheduledFor: z.string().min(1) }).parse(data),
  )
  .handler(async ({ data }) => {
    const ctx = await requirePermission("patches");
    const row = await env.DB.prepare("SELECT * FROM patch_operations WHERE id = ? AND tenant_id = ?")
      .bind(data.operationId, ctx.tenant.id)
      .first<PatchOperationRow>();
    if (!row) throw new Error("Patch operation not found in this workspace.");
    if (row.status !== "scheduled" && row.status !== "waiting") {
      throw new Error("Only scheduled patch operations can be rescheduled.");
    }
    const scheduledFor = parseFutureSchedule(data.scheduledFor);
    const now = isoNow();
    await env.DB.prepare(
      `UPDATE patch_operations
          SET scheduled_for = ?, status = 'scheduled', error = NULL, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status IN ('scheduled', 'waiting')`,
    )
      .bind(scheduledFor, now, row.id, ctx.tenant.id)
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.install_rescheduled",
      targetType: "patch_operation",
      targetId: row.id,
      metadata: { deviceId: row.device_id, scheduledFor },
    });
    try {
      await gatewayStub(env).broadcastPatchOperation(ctx.tenant.id, row.device_id, row.id);
    } catch {
      // Best-effort notification.
    }
    return { operationId: row.id, scheduledFor };
  });

export const runScheduledPatchOperationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ operationId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("patches");
    const row = await env.DB.prepare("SELECT * FROM patch_operations WHERE id = ? AND tenant_id = ?")
      .bind(data.operationId, ctx.tenant.id)
      .first<PatchOperationRow>();
    if (!row) throw new Error("Patch operation not found in this workspace.");
    if (row.status !== "scheduled" && row.status !== "waiting") {
      throw new Error("This patch operation is not waiting to be scheduled.");
    }
    const result = await gatewayStub(env).dispatchPatchOperation(ctx.tenant.id, row.id);
    if (!result.delivered) throw new Error(result.reason ?? "Device is offline.");
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.install_requested",
      targetType: "patch_operation",
      targetId: row.id,
      metadata: { deviceId: row.device_id, rebootMode: row.reboot_mode, schedule: "now" },
    });
    return { operationId: row.id, delivered: true };
  });

export const cancelPatchOperationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ operationId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("patches");
    const row = await env.DB.prepare("SELECT id, device_id FROM patch_operations WHERE id = ? AND tenant_id = ?")
      .bind(data.operationId, ctx.tenant.id)
      .first<{ id: string; device_id: string }>();
    if (!row) throw new Error("Patch operation not found in this workspace.");
    const result = await gatewayStub(env).cancelPatchOperation(ctx.tenant.id, row.id);
    if (!result.delivered) {
      throw new Error(result.reason ?? "Could not cancel the patch operation.");
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.install_canceled",
      targetType: "patch_operation",
      targetId: row.id,
      metadata: { deviceId: row.device_id },
    });
    return { canceled: true };
  });

export const requestPatchRebootFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("patches");
    const device = await env.DB.prepare("SELECT id, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; os: string; capabilities: string | null }>();
    if (!device) throw new Error("Device not found in this workspace.");
    assertDeviceCapability(device, "patchManagement", "Patch restart");

    const result = await gatewayStub(env).requestPatchReboot(
      ctx.tenant.id,
      device.id,
      PATCH_REBOOT_DELAY_SECONDS,
    );
    if (!result.delivered) throw new Error(result.reason ?? "Device is offline; a restart cannot be scheduled.");
    const nowMs = Date.now();
    const rebootAt = new Date(nowMs + PATCH_REBOOT_DELAY_SECONDS * 1000).toISOString();
    const now = new Date(nowMs).toISOString();
    await env.DB.prepare(
      `INSERT INTO device_patch_status (device_id, tenant_id, reboot_scheduled_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         reboot_scheduled_at = excluded.reboot_scheduled_at,
         updated_at = excluded.updated_at`,
    )
      .bind(device.id, ctx.tenant.id, rebootAt, now)
      .run();
    try {
      await gatewayStub(env).broadcastPatchStatus(ctx.tenant.id, device.id);
    } catch {
      // Best-effort notification.
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.reboot_requested",
      targetType: "device",
      targetId: device.id,
      metadata: { delaySeconds: PATCH_REBOOT_DELAY_SECONDS, rebootAt },
    });
    return { delivered: true, rebootAt, delaySeconds: PATCH_REBOOT_DELAY_SECONDS };
  });

export const cancelPatchRebootFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("patches");
    const device = await env.DB.prepare("SELECT id, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; os: string; capabilities: string | null }>();
    if (!device) throw new Error("Device not found in this workspace.");
    assertDeviceCapability(device, "patchManagement", "Patch restart");

    const result = await gatewayStub(env).cancelPatchReboot(ctx.tenant.id, device.id);
    if (!result.delivered) {
      throw new Error(result.reason ?? "Could not cancel the scheduled restart.");
    }
    const now = isoNow();
    await env.DB.prepare(
      "UPDATE device_patch_status SET reboot_scheduled_at = NULL, updated_at = ? WHERE device_id = ? AND tenant_id = ?",
    )
      .bind(now, device.id, ctx.tenant.id)
      .run();
    try {
      await gatewayStub(env).broadcastPatchStatus(ctx.tenant.id, device.id);
    } catch {
      // Best-effort notification.
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.reboot_canceled",
      targetType: "device",
      targetId: device.id,
    });
    return { canceled: true };
  });
