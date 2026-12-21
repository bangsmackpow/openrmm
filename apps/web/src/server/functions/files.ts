import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { normalizeDeviceFileName } from "#/lib/device-files";
import { requirePermission, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import {
  claimFileTransferGrant,
  completeFileTransferGrant,
  requireFileTransferApproval,
  restoreFileTransferGrant,
  type FileTransferApprovalRequired,
} from "#/server/files/approval";
import {
  createQueuedFileTransfer,
  loadDeviceFileTransferRow,
  toDeviceFileTransferView,
  type DeviceFileTransferView,
} from "#/server/files/shared";

export type { DeviceFileTransferView };
export type { FileTransferApprovalRequired };

export interface DeviceFileListView {
  files: Array<{ name: string; sizeBytes: number; modifiedAt: string }>;
  generatedAt: string;
}

export type DeviceFileActionResponse =
  | FileTransferApprovalRequired
  | { approvalRequired: false; transfer: DeviceFileTransferView };

async function requireDeviceInWorkspace(tenantId: string, deviceId: string): Promise<{ id: string; name: string }> {
  const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
    .bind(deviceId, tenantId)
    .first<{ id: string; name: string }>();
  if (!device) throw new Error("Device not found in this workspace.");
  return device;
}

function cleanFileName(raw: string): string {
  return normalizeDeviceFileName(raw);
}

export const listDeviceFilesFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }): Promise<DeviceFileListView> => {
    const ctx = await requirePermission("fileTransfer");
    const device = await requireDeviceInWorkspace(ctx.tenant.id, data.deviceId);
    const requestId = `fl_${randomUUID()}`;
    const files = await gatewayStub(env).listDeviceFiles(ctx.tenant.id, device.id, requestId);
    return { files, generatedAt: isoNow() };
  });

const requestFileSchema = z.object({
  deviceId: z.string().min(1),
  fileName: z.string().min(1).max(300),
});

export const requestDeviceFileDownloadFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => requestFileSchema.parse(data))
  .handler(async ({ data }): Promise<DeviceFileActionResponse> => {
    const ctx = await requirePermission("fileTransfer");
    const device = await requireDeviceInWorkspace(ctx.tenant.id, data.deviceId);
    const fileName = cleanFileName(data.fileName);
    const gate = await requireFileTransferApproval(env, {
      tenantId: ctx.tenant.id,
      userId: ctx.user.id,
      device,
      direction: "download",
      fileName,
      sizeBytes: 0,
    });
    if (gate.approvalRequired) return gate;
    await claimFileTransferGrant(env, gate.grant);
    let created: Awaited<ReturnType<typeof createQueuedFileTransfer>>;
    try {
      created = await createQueuedFileTransfer(env, {
        tenantId: ctx.tenant.id,
        deviceId: device.id,
        direction: "download",
        fileName,
        sizeBytes: 0,
        sha256: null,
        r2Key: null,
        requestedBy: ctx.user.id,
      });
      if (!created.delivered) {
        throw new Error(created.reason ?? "Device is offline; file transfer requires a live agent connection.");
      }
    } catch (error) {
      await restoreFileTransferGrant(env, gate.grant);
      throw error;
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "file.download_requested",
      targetType: "device",
      targetId: device.id,
      metadata: { deviceName: device.name, transferId: created.transfer.id, fileName },
    });
    await completeFileTransferGrant(env, gate.grant, {
      actorUserId: ctx.user.id,
      transferId: created.transfer.id,
      deviceId: device.id,
      direction: "download",
      fileName,
    });
    return { approvalRequired: false, transfer: created.transfer };
  });

export const requestDeviceFileDeleteFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => requestFileSchema.parse(data))
  .handler(async ({ data }): Promise<DeviceFileActionResponse> => {
    const ctx = await requirePermission("fileTransfer");
    const device = await requireDeviceInWorkspace(ctx.tenant.id, data.deviceId);
    const fileName = cleanFileName(data.fileName);
    const gate = await requireFileTransferApproval(env, {
      tenantId: ctx.tenant.id,
      userId: ctx.user.id,
      device,
      direction: "delete",
      fileName,
      sizeBytes: 0,
    });
    if (gate.approvalRequired) return gate;
    await claimFileTransferGrant(env, gate.grant);
    let created: Awaited<ReturnType<typeof createQueuedFileTransfer>>;
    try {
      created = await createQueuedFileTransfer(env, {
        tenantId: ctx.tenant.id,
        deviceId: device.id,
        direction: "delete",
        fileName,
        sizeBytes: 0,
        sha256: null,
        r2Key: null,
        requestedBy: ctx.user.id,
      });
      if (!created.delivered) {
        throw new Error(created.reason ?? "Device is offline; file transfer requires a live agent connection.");
      }
    } catch (error) {
      await restoreFileTransferGrant(env, gate.grant);
      throw error;
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "file.delete_requested",
      targetType: "device",
      targetId: device.id,
      metadata: { deviceName: device.name, transferId: created.transfer.id, fileName },
    });
    await completeFileTransferGrant(env, gate.grant, {
      actorUserId: ctx.user.id,
      transferId: created.transfer.id,
      deviceId: device.id,
      direction: "delete",
      fileName,
    });
    return { approvalRequired: false, transfer: created.transfer };
  });

export const getFileTransferFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1), transferId: z.string().min(1) }).parse(data))
  .handler(async ({ data }): Promise<{ transfer: DeviceFileTransferView }> => {
    const ctx = await requirePermission("fileTransfer");
    const row = await loadDeviceFileTransferRow(env, ctx.tenant.id, data.transferId);
    if (!row || row.device_id !== data.deviceId) throw new Error("File transfer not found.");
    return { transfer: toDeviceFileTransferView(row) };
  });
