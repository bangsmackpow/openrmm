import { randomUUID } from "node:crypto";
import { getAuth } from "#/lib/auth";
import { resolvePermissions } from "#/lib/access";
import {
  DEVICE_FILE_TRANSFER_TTL_MS,
  MAX_DEVICE_FILE_BYTES,
  normalizeDeviceFileName,
} from "#/lib/device-files";
import { bytesToHex } from "#/server/gateway/crypto";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { writeAudit } from "#/server/authz";
import { loadTenantSettings } from "#/server/settings";
import { authenticateDevice } from "#/server/gateway/agent-api";
import {
  claimFileTransferGrant,
  completeFileTransferGrant,
  requireFileTransferApproval,
  restoreFileTransferGrant,
} from "./approval";
import {
  createQueuedFileTransfer,
  deviceFileR2Key,
  loadDeviceFileTransferRow,
  type DeviceFileTransferRow,
} from "./shared";

export const MAX_BROWSER_UPLOAD_BYTES = MAX_DEVICE_FILE_BYTES;
const BROWSER_UPLOAD_PATH = /^\/api\/devices\/([^/]+)\/files\/upload$/;
const BROWSER_DOWNLOAD_PATH = /^\/api\/devices\/([^/]+)\/files\/transfers\/([^/]+)\/download$/;
const AGENT_CONTENT_PATH = /^\/agent\/v1\/files\/transfers\/([^/]+)\/content$/;

class RouteError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function routeError(error: unknown): Response {
  if (error instanceof RouteError) return json({ error: error.message }, error.status);
  console.error("device file route failed", error);
  return json({ error: "Device file request failed." }, 500);
}

function decodePathPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new RouteError(400, "Malformed path parameter.");
  }
}

/** Browser console access: signed-in member with the dedicated file-transfer capability. */
async function requireFileAccess(request: Request, env: Env) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user) throw new RouteError(401, "Sign in to transfer files.");
  const activeId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null;
  const memberships = await env.DB.prepare(
    `SELECT m.organization_id, m.role
       FROM member m
       JOIN organization o ON o.id = m.organization_id
      WHERE m.user_id = ?
      ORDER BY o.name COLLATE NOCASE`,
  )
    .bind(session.user.id)
    .all<{ organization_id: string; role: string }>();
  const active =
    (activeId ? memberships.results?.find((row) => row.organization_id === activeId) : null) ??
    memberships.results?.[0];
  if (!active) throw new RouteError(403, "No workspace is available for this account.");
  const settings = await loadTenantSettings(env, active.organization_id);
  if (settings.requireTwoFactor) {
    const factor = await env.DB.prepare("SELECT two_factor_enabled FROM user WHERE id = ?")
      .bind(session.user.id)
      .first<{ two_factor_enabled: number | boolean | null }>();
    if (!factor?.two_factor_enabled) {
      throw new RouteError(
        403,
        "Two-factor authentication is required by this workspace. Enable it on the Security page before transferring files.",
      );
    }
  }
  const permissions = resolvePermissions(active.role, settings);
  if (!permissions.fileTransfer) {
    throw new RouteError(403, "File transfer is disabled for your role or workspace policy.");
  }
  return { userId: session.user.id, tenantId: active.organization_id, role: active.role };
}

function readContentLength(request: Request, allowZero: boolean): number {
  const raw = request.headers.get("content-length");
  const declared = Number(raw ?? "");
  if (!raw || !Number.isFinite(declared) || declared < 0 || (!allowZero && declared <= 0)) {
    throw new RouteError(411, "Content-Length is required for file transfers.");
  }
  if (!Number.isInteger(declared)) {
    throw new RouteError(400, "Content-Length must be an integer.");
  }
  if (declared > MAX_DEVICE_FILE_BYTES) {
    throw new RouteError(413, `File exceeds the ${MAX_DEVICE_FILE_BYTES / (1024 * 1024)} MiB transfer limit.`);
  }
  return declared;
}

// Workers expose DigestStream on the crypto global; the bundled DOM/Node type
// declarations merge a Crypto interface without it.
function createDigestStream(): WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> } {
  const DigestStreamClass = (
    crypto as unknown as {
      DigestStream: new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> };
    }
  ).DigestStream;
  return new DigestStreamClass("SHA-256");
}

async function hashR2Object(env: Env, key: string): Promise<{ sizeBytes: number; sha256: string }> {
  const object = await env.OUTPUTS.get(key);
  if (!object?.body) throw new RouteError(500, "Uploaded file could not be read back from storage.");
  const digest = createDigestStream();
  const digestWriter = digest.getWriter();
  const reader = object.body.getReader();
  let sizeBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      sizeBytes += value.byteLength;
      if (sizeBytes > MAX_DEVICE_FILE_BYTES) {
        throw new RouteError(413, `File exceeds the ${MAX_DEVICE_FILE_BYTES / (1024 * 1024)} MiB transfer limit.`);
      }
      await digestWriter.write(value);
    }
    await digestWriter.close();
    const sha256 = bytesToHex(new Uint8Array(await digest.digest));
    return { sizeBytes, sha256 };
  } catch (error) {
    await digestWriter.abort(error).catch(() => undefined);
    reader.releaseLock();
    throw error;
  }
}

async function streamRequestToR2(
  request: Request,
  env: Env,
  key: string,
  declaredSize: number,
  metadata: Record<string, string>,
  allowEmpty = false,
): Promise<void> {
  if (declaredSize === 0 && allowEmpty) {
    if (request.body) await request.body.cancel().catch(() => undefined);
    await env.OUTPUTS.put(key, new Uint8Array(0), {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: metadata,
    });
    return;
  }
  if (!request.body) throw new RouteError(400, "File upload body is required.");
  const fixed = new FixedLengthStream(declaredSize);
  const putPromise = env.OUTPUTS.put(key, fixed.readable, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: metadata,
  });
  try {
    await Promise.all([request.body.pipeTo(fixed.writable), putPromise]);
  } catch (error) {
    await env.OUTPUTS.delete(key).catch(() => undefined);
    console.warn("file upload stream failed", error);
    throw new RouteError(400, "File upload failed or its size did not match Content-Length.");
  }
}

export async function handleDeviceFileBrowserRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const uploadMatch = BROWSER_UPLOAD_PATH.exec(url.pathname);
  const downloadMatch = BROWSER_DOWNLOAD_PATH.exec(url.pathname);
  if (!uploadMatch && !downloadMatch) return null;
  try {
    if (uploadMatch) return await handleBrowserUpload(request, env, uploadMatch);
    return await handleBrowserDownload(request, env, downloadMatch!);
  } catch (error) {
    return routeError(error);
  }
}

async function handleBrowserUpload(
  request: Request,
  env: Env,
  match: RegExpExecArray,
): Promise<Response> {
  if (request.method !== "POST") throw new RouteError(405, "Method not allowed.");
  const access = await requireFileAccess(request, env);
  const deviceId = decodePathPart(match[1] ?? "");
  const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
    .bind(deviceId, access.tenantId)
    .first<{ id: string; name: string }>();
  if (!device) throw new RouteError(404, "Device not found in this workspace.");
  let fileName: string;
  try {
    fileName = normalizeDeviceFileName(new URL(request.url).searchParams.get("fileName") ?? "");
  } catch (error) {
    throw new RouteError(400, error instanceof Error ? error.message : "Invalid file name.");
  }
  const declaredSize = readContentLength(request, false);
  const onlineIds = await gatewayStub(env).getOnlineDeviceIds();
  if (!onlineIds.includes(device.id)) {
    throw new RouteError(409, "Device is offline; file transfer requires a live agent connection.");
  }
  const gate = await requireFileTransferApproval(env, {
    tenantId: access.tenantId,
    userId: access.userId,
    device,
    direction: "upload",
    fileName,
    sizeBytes: declaredSize,
  });
  if (gate.approvalRequired) {
    await request.body?.cancel().catch(() => undefined);
    return json({ error: gate.message, approvalRequired: true, approvalId: gate.approvalId }, 403);
  }
  await claimFileTransferGrant(env, gate.grant);

  const incomingId = randomUUID();
  const r2Key = `device-files/${access.tenantId}/${device.id}/incoming-${incomingId}/content`;
  let hashed: { sizeBytes: number; sha256: string };
  try {
    await streamRequestToR2(request, env, r2Key, declaredSize, {
      tenantId: access.tenantId,
      deviceId: device.id,
      direction: "upload",
    });
    hashed = await hashR2Object(env, r2Key);
    if (hashed.sizeBytes !== declaredSize) {
      throw new RouteError(400, "Uploaded file size did not match Content-Length.");
    }
  } catch (error) {
    await env.OUTPUTS.delete(r2Key).catch(() => undefined);
    await restoreFileTransferGrant(env, gate.grant);
    throw error;
  }

  let created: Awaited<ReturnType<typeof createQueuedFileTransfer>>;
  try {
    created = await createQueuedFileTransfer(env, {
      tenantId: access.tenantId,
      deviceId: device.id,
      direction: "upload",
      fileName,
      sizeBytes: hashed.sizeBytes,
      sha256: hashed.sha256,
      r2Key,
      requestedBy: access.userId,
    });
    if (!created.delivered) {
      throw new RouteError(409, created.reason ?? "Device is offline; file transfer requires a live agent connection.");
    }
  } catch (error) {
    await env.OUTPUTS.delete(r2Key).catch(() => undefined);
    await restoreFileTransferGrant(env, gate.grant);
    if (error instanceof Error && error.message.includes("already in progress")) {
      throw new RouteError(409, error.message);
    }
    throw error;
  }
  await writeAudit({
    tenantId: access.tenantId,
    actorUserId: access.userId,
    action: "file.upload_requested",
    targetType: "device",
    targetId: device.id,
    metadata: {
      deviceName: device.name,
      transferId: created.transfer.id,
      fileName,
      sizeBytes: hashed.sizeBytes,
      sha256: hashed.sha256,
    },
  });
  await completeFileTransferGrant(env, gate.grant, {
    actorUserId: access.userId,
    transferId: created.transfer.id,
    deviceId: device.id,
    direction: "upload",
    fileName,
  });
  return json({ transfer: created.transfer }, 202);
}

async function handleBrowserDownload(
  request: Request,
  env: Env,
  match: RegExpExecArray,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") throw new RouteError(405, "Method not allowed.");
  const access = await requireFileAccess(request, env);
  const deviceId = decodePathPart(match[1] ?? "");
  const transferId = decodePathPart(match[2] ?? "");
  const row = await loadDeviceFileTransferRow(env, access.tenantId, transferId);
  if (!row || row.device_id !== deviceId || row.direction !== "download") {
    throw new RouteError(404, "File download not found.");
  }
  if (row.status !== "ready") {
    throw new RouteError(409, row.status === "expired" ? "This download link has expired." : "File is not ready to download.");
  }
  if (row.expires_at <= isoNow()) {
    throw new RouteError(410, "This download link has expired.");
  }
  if (!row.r2_key) throw new RouteError(404, "File payload not found.");
  const object = await env.OUTPUTS.get(row.r2_key);
  if (!object?.body) throw new RouteError(404, "File payload not found.");
  const safeName = row.file_name.replace(/["\\\r\n]/g, "_") || "file.bin";
  if (request.method === "HEAD") {
    await object.body.cancel().catch(() => undefined);
  }
  return new Response(request.method === "HEAD" ? null : object.body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "content-disposition": `attachment; filename="${safeName}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Agent-authenticated transfer payload endpoint used by the Go filetransfer manager. */
export async function handleAgentFileContent(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const match = AGENT_CONTENT_PATH.exec(url.pathname);
  if (!match) return json({ error: "not_found" }, 404);
  try {
    if (request.method !== "GET" && request.method !== "PUT") throw new RouteError(405, "Method not allowed.");
    const device = await authenticateDevice(request, env);
    if (!device) throw new RouteError(401, "Unauthorized.");
    const transferId = decodePathPart(match[1] ?? "");
    const row = await loadDeviceFileTransferRow(env, device.tenant_id, transferId);
    if (!row || row.device_id !== device.id) throw new RouteError(404, "File transfer not found.");
    if (row.expires_at <= isoNow()) throw new RouteError(410, "File transfer has expired.");

    if (request.method === "GET") return await handleAgentFetchPayload(env, row);
    return await handleAgentPutPayload(request, env, row);
  } catch (error) {
    return routeError(error);
  }
}

async function handleAgentFetchPayload(env: Env, row: DeviceFileTransferRow): Promise<Response> {
  if (row.direction !== "upload") throw new RouteError(404, "File transfer is not an upload.");
  if (!["queued", "dispatched", "running"].includes(row.status)) {
    throw new RouteError(409, "File transfer is no longer waiting for the agent.");
  }
  if (!row.r2_key) throw new RouteError(404, "Uploaded file payload not found.");
  const object = await env.OUTPUTS.get(row.r2_key);
  if (!object?.body) throw new RouteError(404, "Uploaded file payload not found.");
  return new Response(object.body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function handleAgentPutPayload(
  request: Request,
  env: Env,
  row: DeviceFileTransferRow,
): Promise<Response> {
  if (row.direction !== "download") throw new RouteError(404, "File transfer is not a download.");
  if (!["queued", "dispatched", "running"].includes(row.status)) {
    throw new RouteError(409, "File transfer is no longer waiting for the agent.");
  }
  const declaredSize = readContentLength(request, true);
  const r2Key = deviceFileR2Key(row.tenant_id, row.device_id, row.id);
  await streamRequestToR2(
    request,
    env,
    r2Key,
    declaredSize,
    { tenantId: row.tenant_id, deviceId: row.device_id, transferId: row.id, direction: "download" },
    true,
  );
  let hashed: { sizeBytes: number; sha256: string };
  try {
    hashed = await hashR2Object(env, r2Key);
    if (hashed.sizeBytes !== declaredSize) {
      throw new RouteError(400, "Uploaded file size did not match Content-Length.");
    }
  } catch (error) {
    await env.OUTPUTS.delete(r2Key).catch(() => undefined);
    throw error;
  }
  const now = isoNow();
  const expiresAt = new Date(Date.now() + DEVICE_FILE_TRANSFER_TTL_MS).toISOString();
  const updated = await env.DB.prepare(
    `UPDATE device_file_transfers
        SET r2_key = ?, size_bytes = ?, sha256 = ?, status = 'ready',
            message = 'File ready to download.', started_at = COALESCE(started_at, ?),
            completed_at = COALESCE(completed_at, ?), expires_at = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND device_id = ? AND status IN ('queued', 'dispatched', 'running')`,
  )
    .bind(
      r2Key,
      hashed.sizeBytes,
      hashed.sha256,
      now,
      now,
      expiresAt,
      now,
      row.id,
      row.tenant_id,
      row.device_id,
    )
    .run();
  if ((updated.meta.changes ?? 0) === 0) {
    await env.OUTPUTS.delete(r2Key).catch(() => undefined);
    throw new RouteError(409, "File transfer is no longer waiting for the agent.");
  }
  return json({
    ok: true,
    transferId: row.id,
    sizeBytes: hashed.sizeBytes,
    sha256: hashed.sha256,
  });
}
