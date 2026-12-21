import {
  ENROLLMENT_TOKEN_PREFIX,
  enrollRequestSchema,
  enrollResponseSchema,
  type EnrollResponse,
} from "@rmm/protocol";
import {
  randomToken,
  sha256Hex,
  timingSafeEqualText,
  verifyRealtimeTicket,
  verifyRemoteTicket,
  verifyTerminalTicket,
} from "./crypto";
import { clientIp, consumeRateLimit, hashedRateLimitKey, tooManyRequests } from "#/server/security/rate-limit";
import { isoNow } from "./shared";

interface DeviceAuthRow {
  id: string;
  name: string;
  tenant_id: string;
  secret_hash: string;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const errorJson = (error: string, status: number): Response => json({ error }, status);

function gatewayStub(env: Env) {
  return env.GATEWAY.get(env.GATEWAY.idFromName("global"));
}

/** Handles /agent/v1/*. Called from the custom Worker entrypoint before TanStack. */
export async function handleAgentApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/agent/v1/enroll" && request.method === "POST") return handleEnroll(request, env);
  if (url.pathname === "/agent/v1/connect" && request.method === "GET") return handleAgentConnect(request, env);
  if (url.pathname === "/agent/v1/telemetry" && request.method === "POST") {
    return (await import("./telemetry-api")).handleTelemetry(request, env);
  }
  if (url.pathname === "/agent/v1/patches" && request.method === "POST") {
    return (await import("./patch-api")).handlePatchUpload(request, env);
  }
  if (url.pathname === "/agent/v1/software/inventory" && request.method === "POST") {
    return (await import("./software-api")).handleSoftwareInventoryUpload(request, env);
  }
  if (url.pathname.startsWith("/agent/v1/files/transfers/") && url.pathname.endsWith("/content")) {
    return (await import("#/server/files/routes")).handleAgentFileContent(request, env);
  }

  return errorJson("not_found", 404);
}

async function handleEnroll(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorJson("invalid_json", 400);
  }

  const parsed = enrollRequestSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: "invalid_request", issues: parsed.error.issues.map((issue) => issue.message) }, 400);
  }
  const input = parsed.data;
  if (!input.token.startsWith(ENROLLMENT_TOKEN_PREFIX)) return errorJson("invalid_token", 401);

  const ipLimit = await consumeRateLimit(
    env,
    await hashedRateLimitKey("enroll-ip", clientIp(request)),
    { windowSeconds: 60, max: 30 },
  );
  if (!ipLimit.allowed) return tooManyRequests(ipLimit, "Too many enrollment attempts. Try again shortly.");
  const tokenHash = await sha256Hex(input.token);
  const tokenLimit = await consumeRateLimit(
    env,
    `rmm:enroll-token:${tokenHash}`,
    { windowSeconds: 10 * 60, max: 20 },
  );
  if (!tokenLimit.allowed) return tooManyRequests(tokenLimit, "Too many enrollment attempts for this token.");

  const now = new Date().toISOString();
  const deviceId = `dev_${crypto.randomUUID()}`;
  const deviceSecret = randomToken(32);
  const secretHash = await sha256Hex(deviceSecret);
  const lanIp = input.capabilities.lanIp?.trim() || null;
  const wanIp = request.headers.get("cf-connecting-ip")?.trim() || null;

  // Atomically claim one use. Single-use tokens (max_uses=1) require used_at
  // to be null; reusable tokens (0 = unlimited, >1 = limited) may be claimed
  // until they expire, are revoked, or reach their limit.
  const claim = await env.DB.prepare(
    `UPDATE enrollment_tokens
        SET use_count = use_count + 1,
            used_at = COALESCE(used_at, ?),
            used_by_device_id = COALESCE(used_by_device_id, ?)
      WHERE token_hash = ?
        AND revoked_at IS NULL
        AND expires_at > ?
        AND (max_uses = 0 OR use_count < max_uses)
        AND (max_uses <> 1 OR used_at IS NULL)
      RETURNING id, tenant_id`,
  )
    .bind(now, deviceId, tokenHash, now)
    .first<{ id: string; tenant_id: string }>();
  if (!claim) return errorJson("invalid_token", 401);

  await env.DB.prepare(
    `INSERT INTO devices
       (id, tenant_id, name, hostname, os, os_version, arch, agent_version, protocol_version, capabilities, secret_hash,
        lan_ip, wan_ip, wan_ip_updated_at, created_at, updated_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  )
    .bind(
      deviceId,
      claim.tenant_id,
      input.name.trim() || input.hostname,
      input.hostname,
      input.os,
      input.capabilities.osVersion ?? null,
      input.arch,
      input.agentVersion,
      JSON.stringify(input.capabilities),
      secretHash,
      lanIp,
      wanIp,
      wanIp ? now : null,
      now,
      now,
    )
    .run();

  const response: EnrollResponse = {
    deviceId,
    deviceSecret,
    tenantId: claim.tenant_id,
    serverTime: now,
  };
  return json(enrollResponseSchema.parse(response), 201);
}

export async function authenticateDevice(request: Request, env: Env): Promise<DeviceAuthRow | null> {
  const header = request.headers.get("Authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const credential = header.slice("Bearer ".length).trim();
  const dot = credential.indexOf(".");
  if (dot <= 0 || dot === credential.length - 1) return null;

  const deviceId = credential.slice(0, dot);
  const secret = credential.slice(dot + 1);
  const device = await env.DB.prepare("SELECT id, name, tenant_id, secret_hash FROM devices WHERE id = ?")
    .bind(deviceId)
    .first<DeviceAuthRow>();
  if (!device) return null;

  const candidateHash = await sha256Hex(secret);
  return timingSafeEqualText(candidateHash, device.secret_hash) ? device : null;
}

export async function recordDeviceWanIp(env: Env, request: Request, device: { id: string; tenant_id: string }): Promise<void> {
  const wanIp = request.headers.get("cf-connecting-ip")?.trim();
  if (!wanIp) return;
  const now = isoNow();
  try {
    await env.DB.prepare(
      `UPDATE devices
          SET wan_ip = ?, wan_ip_updated_at = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND (wan_ip IS NULL OR wan_ip != ?)`,
    )
      .bind(wanIp, now, now, device.id, device.tenant_id, wanIp)
      .run();
  } catch (error) {
    console.warn("failed to record device WAN IP", error);
  }
}

async function handleAgentConnect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return errorJson("upgrade_required", 426);

  const device = await authenticateDevice(request, env);
  if (!device) return errorJson("unauthorized", 401);
  await recordDeviceWanIp(env, request, device);

  const headers = new Headers(request.headers);
  headers.delete("x-rmm-device-id");
  headers.delete("x-rmm-tenant-id");
  headers.set("x-rmm-device-id", device.id);
  headers.set("x-rmm-tenant-id", device.tenant_id);

  const target = new URL(request.url);
  target.pathname = "/agent/connect";
  target.search = "";

  return gatewayStub(env).fetch(new Request(target.toString(), { method: "GET", headers }));
}

interface RemoteSessionRow {
  id: string;
  tenant_id: string;
  server_token_hash: string;
  status: string;
  expires_at: string;
}

function remoteSessionOpen(row: RemoteSessionRow | null, now: string): row is RemoteSessionRow {
  return Boolean(row && row.expires_at > now && !["ended", "expired", "failed"].includes(row.status));
}

/** Handles /agent/v1/remote/connect?session=... for the on-demand GoVNC server process. */
function bearerToken(request: Request): string {
  const header = request.headers.get("Authorization");
  if (!header?.startsWith("Bearer ")) return "";
  return header.slice("Bearer ".length).trim();
}

function offeredProtocols(request: Request): string[] {
  return (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Browser WebSockets cannot set Authorization headers, so ticket-bearing
 * tokens travel in Sec-WebSocket-Protocol instead of the URL query string. */
function websocketTicket(request: Request): { ticket: string; selectedProtocol: string } {
  const protocols = offeredProtocols(request);
  const selectedProtocol = protocols.includes("rmm.v1") ? "rmm.v1" : protocols[0] && !protocols[0].startsWith("rmm.ticket.") ? protocols[0] : "";
  for (const protocol of protocols) {
    if (protocol.startsWith("rmm.ticket.")) {
      return { ticket: protocol.slice("rmm.ticket.".length), selectedProtocol };
    }
  }
  return { ticket: bearerToken(request), selectedProtocol };
}

export async function handleAgentRemoteConnect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return errorJson("upgrade_required", 426);
  const url = new URL(request.url);
  const sessionId = url.searchParams.get("session")?.trim();
  const token = bearerToken(request);
  if (!sessionId || !token) return errorJson("unauthorized", 401);

  const row = await env.DB.prepare(
    "SELECT id, tenant_id, server_token_hash, status, expires_at FROM remote_sessions WHERE id = ?",
  )
    .bind(sessionId)
    .first<RemoteSessionRow>();
  const now = isoNow();
  if (!remoteSessionOpen(row, now)) return errorJson("session_unavailable", 410);
  const hash = await sha256Hex(token);
  if (!timingSafeEqualText(hash, row.server_token_hash)) return errorJson("unauthorized", 401);

  const headers = new Headers(request.headers);
  headers.delete("x-rmm-remote-role");
  headers.delete("x-rmm-session-id");
  headers.delete("x-rmm-tenant-id");
  headers.set("x-rmm-remote-role", "server");
  headers.set("x-rmm-session-id", row.id);
  headers.set("x-rmm-tenant-id", row.tenant_id);
  const target = new URL(request.url);
  target.pathname = "/server/connect";
  target.search = "";
  return env.REMOTE_SESSION.get(env.REMOTE_SESSION.idFromName(row.id)).fetch(
    new Request(target.toString(), { method: "GET", headers }),
  );
}

/** Handles /remote/connect for an authenticated console operator viewer.
 * GoVNC sends the ticket in the Authorization: Bearer header (never query). */
export async function handleRemoteViewerConnect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return errorJson("upgrade_required", 426);
  const offered = websocketTicket(request);
  const ticket = bearerToken(request) || offered.ticket;
  if (!ticket) return errorJson("ticket_required", 401);
  const claims = await verifyRemoteTicket(env.REALTIME_TICKET_SECRET, ticket);
  if (!claims) return errorJson("invalid_ticket", 401);

  const row = await env.DB.prepare(
    "SELECT id, tenant_id, server_token_hash, status, expires_at FROM remote_sessions WHERE id = ? AND tenant_id = ?",
  )
    .bind(claims.sessionId, claims.tenantId)
    .first<RemoteSessionRow>();
  const now = isoNow();
  if (!remoteSessionOpen(row, now)) return errorJson("session_unavailable", 410);

  const headers = new Headers(request.headers);
  headers.delete("x-rmm-remote-role");
  headers.delete("x-rmm-session-id");
  headers.delete("x-rmm-tenant-id");
  headers.delete("x-rmm-user-id");
  headers.delete("authorization");
  headers.delete("sec-websocket-protocol");
  if (offered.selectedProtocol) headers.set("sec-websocket-protocol", offered.selectedProtocol);
  headers.set("x-rmm-remote-role", "viewer");
  headers.set("x-rmm-session-id", row.id);
  headers.set("x-rmm-tenant-id", row.tenant_id);
  headers.set("x-rmm-user-id", claims.userId);
  const target = new URL(request.url);
  target.pathname = "/viewer/connect";
  target.search = "";
  return env.REMOTE_SESSION.get(env.REMOTE_SESSION.idFromName(row.id)).fetch(
    new Request(target.toString(), { method: "GET", headers }),
  );
}

/** Handles /terminal/connect for an authenticated interactive terminal socket. */
export async function handleTerminalConnect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return errorJson("upgrade_required", 426);
  const { ticket, selectedProtocol } = websocketTicket(request);
  if (!ticket) return errorJson("ticket_required", 401);
  const claims = await verifyTerminalTicket(env.REALTIME_TICKET_SECRET, ticket);
  if (!claims) return errorJson("invalid_ticket", 401);

  const headers = new Headers(request.headers);
  headers.delete("x-rmm-terminal-id");
  headers.delete("x-rmm-terminal-engine");
  headers.delete("x-rmm-device-id");
  headers.delete("x-rmm-tenant-id");
  headers.delete("x-rmm-user-id");
  headers.delete("authorization");
  headers.delete("sec-websocket-protocol");
  if (selectedProtocol) headers.set("sec-websocket-protocol", selectedProtocol);
  headers.set("x-rmm-terminal-id", claims.terminalId);
  headers.set("x-rmm-terminal-engine", claims.engine);
  headers.set("x-rmm-device-id", claims.deviceId);
  headers.set("x-rmm-tenant-id", claims.tenantId);
  headers.set("x-rmm-user-id", claims.userId);
  const target = new URL(request.url);
  target.pathname = "/terminal/connect";
  target.search = "";
  return gatewayStub(env).fetch(new Request(target.toString(), { method: "GET", headers }));
}

/** Handles /realtime/connect for authenticated console subscribers. */
export async function handleRealtimeConnect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return errorJson("upgrade_required", 426);
  const { ticket, selectedProtocol } = websocketTicket(request);
  if (!ticket) return errorJson("ticket_required", 401);

  const claims = await verifyRealtimeTicket(env.REALTIME_TICKET_SECRET, ticket);
  if (!claims) return errorJson("invalid_ticket", 401);

  const headers = new Headers(request.headers);
  headers.delete("x-rmm-tenant-id");
  headers.delete("x-rmm-user-id");
  headers.delete("authorization");
  headers.delete("sec-websocket-protocol");
  if (selectedProtocol) headers.set("sec-websocket-protocol", selectedProtocol);
  headers.set("x-rmm-tenant-id", claims.tenantId);
  headers.set("x-rmm-user-id", claims.userId);

  const target = new URL(request.url);
  target.pathname = "/console/connect";
  target.search = "";

  return gatewayStub(env).fetch(new Request(target.toString(), { method: "GET", headers }));
}
