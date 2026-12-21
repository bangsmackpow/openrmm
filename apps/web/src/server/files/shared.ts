import { randomUUID } from "node:crypto";
import { DEVICE_FILE_TRANSFER_TTL_MS, type DeviceFileTransferStatus } from "#/lib/device-files";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";

export type DeviceFileTransferDirection = "upload" | "download" | "delete";

export interface DeviceFileTransferRow {
  id: string;
  tenant_id: string;
  device_id: string;
  direction: string;
  file_name: string;
  size_bytes: number;
  sha256: string | null;
  r2_key: string | null;
  status: string;
  message: string | null;
  requested_by: string;
  expires_at: string;
  created_at: string;
  updated_at: string;
  dispatched_at: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface DeviceFileTransferView {
  id: string;
  deviceId: string;
  direction: string;
  fileName: string;
  sizeBytes: number;
  sha256: string | null;
  status: DeviceFileTransferStatus;
  message: string | null;
  downloadUrl: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export function deviceFileR2Key(tenantId: string, deviceId: string, transferId: string): string {
  return `device-files/${tenantId}/${deviceId}/${transferId}/content`;
}

export function toDeviceFileTransferView(row: DeviceFileTransferRow): DeviceFileTransferView {
  const downloadUrl =
    row.direction === "download" && row.status === "ready"
      ? `/api/devices/${encodeURIComponent(row.device_id)}/files/transfers/${encodeURIComponent(row.id)}/download`
      : null;
  return {
    id: row.id,
    deviceId: row.device_id,
    direction: row.direction,
    fileName: row.file_name,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    status: row.status as DeviceFileTransferStatus,
    message: row.message,
    downloadUrl,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

export async function loadDeviceFileTransferRow(
  env: Env,
  tenantId: string,
  transferId: string,
): Promise<DeviceFileTransferRow | null> {
  return (
    (await env.DB.prepare("SELECT * FROM device_file_transfers WHERE id = ? AND tenant_id = ?")
      .bind(transferId, tenantId)
      .first<DeviceFileTransferRow>()) ?? null
  );
}

export interface CreateFileTransferInput {
  tenantId: string;
  deviceId: string;
  direction: DeviceFileTransferDirection;
  fileName: string;
  sizeBytes: number;
  sha256: string | null;
  r2Key: string | null;
  requestedBy: string;
}

/**
 * Inserts a queued transfer and immediately pushes it to the agent. On an
 * offline/failed dispatch the row is marked failed and any temporary R2 object
 * is removed.
 */
export async function createQueuedFileTransfer(
  env: Env,
  input: CreateFileTransferInput,
): Promise<{ delivered: boolean; reason?: string; transfer: DeviceFileTransferView }> {
  const active = await env.DB.prepare(
    `SELECT id FROM device_file_transfers
      WHERE tenant_id = ? AND device_id = ? AND file_name = ?
        AND status IN ('queued', 'dispatched', 'running')
      LIMIT 1`,
  )
    .bind(input.tenantId, input.deviceId, input.fileName)
    .first<{ id: string }>();
  if (active) {
    throw new Error(`A file transfer for "${input.fileName}" is already in progress on this device.`);
  }
  const id = `xfr_${randomUUID()}`;
  const nowMs = Date.now();
  const now = isoNow();
  const expiresAt = new Date(nowMs + DEVICE_FILE_TRANSFER_TTL_MS).toISOString();
  await env.DB.prepare(
    `INSERT INTO device_file_transfers
       (id, tenant_id, device_id, direction, file_name, size_bytes, sha256, r2_key, status, requested_by,
        expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.tenantId,
      input.deviceId,
      input.direction,
      input.fileName,
      Math.max(0, Math.round(input.sizeBytes)),
      input.sha256,
      input.r2Key,
      input.requestedBy,
      expiresAt,
      now,
      now,
    )
    .run();

  let delivered = false;
  let reason: string | undefined;
  try {
    const result = await gatewayStub(env).dispatchFileTransfer(input.tenantId, id);
    delivered = Boolean(result.delivered);
    if (!delivered) reason = result.reason ?? "Device is offline; file transfer requires a live agent connection.";
  } catch (error) {
    reason = error instanceof Error ? error.message : "Could not reach the device gateway.";
    console.warn("file transfer dispatch failed", error);
  }

  if (!delivered) {
    const failedAt = isoNow();
    const message = (reason ?? "File transfer dispatch failed.").slice(0, 500);
    await env.DB.prepare(
      `UPDATE device_file_transfers
          SET status = 'failed', message = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?,
              r2_key = NULL
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(message, failedAt, failedAt, id, input.tenantId)
      .run();
    if (input.r2Key) await env.OUTPUTS.delete(input.r2Key).catch(() => undefined);
  }
  const fresh = await loadDeviceFileTransferRow(env, input.tenantId, id);
  if (!fresh) throw new Error("File transfer record was not created.");
  return { delivered, reason, transfer: toDeviceFileTransferView(fresh) };
}
