import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  claimApprovalGrant,
  completeApprovalGrant,
  createOrReusePendingApproval,
  findUsableApprovalGrant,
  restoreApprovalGrant,
} from "#/server/approvals/shared";
import { requirePermission, writeAudit, type MemberContext } from "#/server/authz";
import { parseStoredCapabilities, resolveDeviceCapabilities } from "#/lib/device-capabilities";
import { GOVNC_DOWNLOAD_URL, GOVNC_VERSION } from "#/lib/govnc";
import { viewerTicketTtlSeconds } from "#/lib/remote";
import { mintRemoteTicket, randomToken, sha256Hex } from "#/server/gateway/crypto";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { loadTenantSettings } from "#/server/settings";

const DEFAULT_DURATION_MINUTES = 30;
const MAX_DURATION_MINUTES = 120;

interface RemoteSessionRow {
  id: string;
  tenant_id: string;
  device_id: string;
  device_name?: string | null;
  device_os?: string | null;
  requested_by: string;
  status: string;
  expires_at: string;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  ended_reason: string | null;
  tls_fingerprint: string | null;
}

function agentOrigin(): string {
  return (env.AGENT_ORIGIN ?? "").trim().replace(/\/+$/, "");
}

function websocketOrigin(): string {
  const origin = agentOrigin() || (env.BETTER_AUTH_URL ?? "").trim().replace(/\/+$/, "");
  return origin.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
}

async function mintViewerRelayUrl(input: {
  sessionId: string;
  tenantId: string;
  userId: string;
  expiresAtMs: number;
}): Promise<string> {
  const ttlSeconds = viewerTicketTtlSeconds(input.expiresAtMs, Date.now());
  const ticket = await mintRemoteTicket(
    env.REALTIME_TICKET_SECRET,
    { sessionId: input.sessionId, tenantId: input.tenantId, userId: input.userId },
    ttlSeconds,
  );
  return `${websocketOrigin()}/remote/connect#ticket=${encodeURIComponent(ticket)}`;
}

async function createRemoteSession(
  ctx: MemberContext,
  device: { id: string; name: string; os?: string },
  durationMinutes: number,
  approvalRequestId?: string,
) {
  const nowMs = Date.now();
  const now = isoNow();
  // Replace any stale session for this device so only one remote server can run.
  const existing = await env.DB.prepare(
    `SELECT id FROM remote_sessions
      WHERE tenant_id = ? AND device_id = ? AND expires_at > ?
        AND status NOT IN ('ended', 'expired', 'failed')`,
  )
    .bind(ctx.tenant.id, device.id, now)
    .all<{ id: string }>();
  for (const row of existing.results ?? []) {
    try {
      await env.REMOTE_SESSION.get(env.REMOTE_SESSION.idFromName(row.id)).endSession(
        row.id,
        "replaced_by_new_session",
      );
    } catch {
      await env.DB.prepare(
        "UPDATE remote_sessions SET status = 'ended', ended_at = ?, ended_reason = ? WHERE id = ? AND tenant_id = ?",
      )
        .bind(now, "replaced_by_new_session", row.id, ctx.tenant.id)
        .run();
    }
  }

  const sessionId = `rem_${randomUUID()}`;
  const secret = randomToken(32);
  const serverToken = `${sessionId}.${secret}`;
  const serverTokenHash = await sha256Hex(serverToken);
  const durationMinutesActual = Math.min(MAX_DURATION_MINUTES, Math.max(5, durationMinutes));
  const expiresAtMs = nowMs + durationMinutesActual * 60 * 1000;
  const expiresAt = new Date(expiresAtMs).toISOString();

  await env.DB.prepare(
    `INSERT INTO remote_sessions
       (id, tenant_id, device_id, requested_by, status, server_token_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, 'requested', ?, ?, ?)`,
  )
    .bind(sessionId, ctx.tenant.id, device.id, ctx.user.id, serverTokenHash, expiresAt, now)
    .run();

  const relayUrl = `${websocketOrigin()}/agent/v1/remote/connect?session=${encodeURIComponent(sessionId)}`;
  let delivered = false;
  try {
    const result = await gatewayStub(env).startRemoteSession({
      id: sessionId,
      deviceId: device.id,
      tenantId: ctx.tenant.id,
      relayUrl,
      token: serverToken,
      expiresAt,
    });
    delivered = Boolean(result.delivered);
  } catch (error) {
    console.error("startRemoteSession failed", error);
  }

  if (!delivered) {
    await env.DB.prepare(
      "UPDATE remote_sessions SET status = 'failed', ended_at = ?, ended_reason = ? WHERE id = ? AND tenant_id = ?",
    )
      .bind(now, "Device went offline while requesting remote access.", sessionId, ctx.tenant.id)
      .run();
    throw new Error("Device went offline while requesting remote access. Try again when it is connected.");
  }

  // Viewer tickets are redeemed by GoVNC; keep the leakage window short even
  // though the server-side session lasts longer. The ticket lives in the URL
  // fragment (never sent in an HTTP request) and GoVNC sends it as an
  // Authorization header on the WebSocket upgrade. The portal refreshes this
  // link for the session owner while the modal is waiting for the viewer.
  const viewerRelayUrl = await mintViewerRelayUrl({
    sessionId,
    tenantId: ctx.tenant.id,
    userId: ctx.user.id,
    expiresAtMs,
  });

  await writeAudit({
    tenantId: ctx.tenant.id,
    actorUserId: ctx.user.id,
    action: "remote.session_requested",
    targetType: "device",
    targetId: device.id,
    metadata: {
      sessionId,
      durationMinutes: durationMinutesActual,
      expiresAt,
      ...(approvalRequestId ? { approvalRequestId } : {}),
    },
  });

  return {
    sessionId,
    deviceId: device.id,
    deviceName: device.name,
    deviceOs: device.os ?? "",
    expiresAt,
    viewerRelayUrl,
    downloadUrl: GOVNC_DOWNLOAD_URL,
    viewerVersion: GOVNC_VERSION,
  };
}

export const startRemoteSessionFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        deviceId: z.string().min(1),
        durationMinutes: z.number().int().min(5).max(MAX_DURATION_MINUTES).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const ctx = await requirePermission("remoteAccess");
    const device = await env.DB.prepare("SELECT id, name, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string; os: string; capabilities: string | null }>();
    if (!device) throw new Error("Device not found in this workspace.");
    if (!resolveDeviceCapabilities({ os: device.os, capabilities: parseStoredCapabilities(device.capabilities) }).remoteDesktop) {
      throw new Error(
        "Remote access is not supported on this device. Update the endpoint agent or use a supported platform.",
      );
    }

    const onlineIds = await gatewayStub(env).getOnlineDeviceIds();
    if (!onlineIds.includes(device.id)) {
      throw new Error("Device is offline; remote access requires a live agent connection.");
    }

    const durationMinutes = data.durationMinutes ?? DEFAULT_DURATION_MINUTES;
    const settings = await loadTenantSettings(env, ctx.tenant.id);
    if (!settings.requireRemoteAccessApproval) {
      return {
        approvalRequired: false as const,
        ...(await createRemoteSession(ctx, device, durationMinutes)),
      };
    }

    const grant = await findUsableApprovalGrant(env, {
      tenantId: ctx.tenant.id,
      userId: ctx.user.id,
      action: "remote_session",
      deviceId: device.id,
    });
    if (!grant) {
      const approval = await createOrReusePendingApproval(env, {
        tenantId: ctx.tenant.id,
        deviceId: device.id,
        action: "remote_session",
        requestedBy: ctx.user.id,
        payload: {
          deviceId: device.id,
          deviceName: device.name,
          durationMinutes,
        },
      });
      if (approval.created) {
        await writeAudit({
          tenantId: ctx.tenant.id,
          actorUserId: ctx.user.id,
          action: "remote.approval_requested",
          targetType: "approval_request",
          targetId: approval.id,
          metadata: { deviceId: device.id, deviceName: device.name, durationMinutes },
        });
      }
      return {
        approvalRequired: true as const,
        approvalId: approval.id,
        message:
          "Remote access requires second-administrator approval. A different Owner/Admin must approve it on the Approvals page; then click Remote access again within 15 minutes.",
      };
    }

    await claimApprovalGrant(env, grant);
    let session: Awaited<ReturnType<typeof createRemoteSession>>;
    try {
      session = await createRemoteSession(ctx, device, durationMinutes, grant.id);
    } catch (error) {
      await restoreApprovalGrant(env, grant);
      throw error;
    }
    // The session has started: never restore the grant. Record completion and
    // audit best-effort; claimApprovalGrant already marked it consumed.
    try {
      await completeApprovalGrant(env, grant, {
        sessionId: session.sessionId,
        deviceId: session.deviceId,
        expiresAt: session.expiresAt,
      });
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "approval.executed",
        targetType: "approval_request",
        targetId: grant.id,
        metadata: { action: "remote_session", deviceId: device.id, sessionId: session.sessionId },
      });
    } catch (error) {
      console.warn("remote approval: post-start bookkeeping failed", error);
    }
    return { approvalRequired: false as const, ...session };
  });

export const endRemoteSessionFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ sessionId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("remoteAccess");
    const row = await env.DB.prepare("SELECT id FROM remote_sessions WHERE id = ? AND tenant_id = ?")
      .bind(data.sessionId, ctx.tenant.id)
      .first<{ id: string }>();
    if (!row) throw new Error("Remote session not found in this workspace.");
    try {
      await env.REMOTE_SESSION.get(env.REMOTE_SESSION.idFromName(data.sessionId)).endSession(
        data.sessionId,
        "operator_ended",
      );
    } catch (error) {
      console.error("endRemoteSession DO call failed", error);
      await env.DB.prepare(
        `UPDATE remote_sessions
            SET status = CASE WHEN status IN ('ended','expired','failed') THEN status ELSE 'ended' END,
                ended_at = COALESCE(ended_at, ?), ended_reason = COALESCE(ended_reason, 'operator_ended')
          WHERE id = ? AND tenant_id = ?`,
      )
        .bind(isoNow(), data.sessionId, ctx.tenant.id)
        .run();
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "remote.session_ended",
      targetType: "remote_session",
      targetId: data.sessionId,
    });
    return { ok: true };
  });

export const getRemoteSessionFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ sessionId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("remoteAccess");
    const row = await env.DB.prepare(
      `SELECT r.id, r.tenant_id, r.device_id, r.requested_by, d.name AS device_name, d.os AS device_os,
              r.status, r.expires_at, r.created_at, r.started_at, r.ended_at, r.ended_reason, r.tls_fingerprint
         FROM remote_sessions r
         LEFT JOIN devices d ON d.id = r.device_id AND d.tenant_id = r.tenant_id
        WHERE r.id = ? AND r.tenant_id = ?`,
    )
      .bind(data.sessionId, ctx.tenant.id)
      .first<RemoteSessionRow>();
    if (!row) throw new Error("Remote session not found in this workspace.");
    const nowMs = Date.now();
    const expiresAtMs = Date.parse(row.expires_at);
    const active =
      !["ended", "expired", "failed"].includes(row.status) &&
      Number.isFinite(expiresAtMs) &&
      expiresAtMs > nowMs;
    let serverConnected = false;
    let viewerConnected = false;
    if (active) {
      try {
        const status = await env.REMOTE_SESSION.get(env.REMOTE_SESSION.idFromName(row.id)).status();
        serverConnected = Boolean(status.serverConnected);
        viewerConnected = Boolean(status.viewerConnected);
      } catch {
        // The session DO may not exist yet / any more.
      }
    }
    // Refresh the short-lived viewer link for the requester while no viewer has
    // attached yet, so waiting on the modal or retrying Open in GoVNC does not
    // hit an expired five-minute ticket.
    const viewerRelayUrl =
      active && row.requested_by === ctx.user.id && !viewerConnected
        ? await mintViewerRelayUrl({
            sessionId: row.id,
            tenantId: ctx.tenant.id,
            userId: ctx.user.id,
            expiresAtMs,
          })
        : null;
    return {
      sessionId: row.id,
      deviceId: row.device_id,
      deviceName: row.device_name ?? "Unknown device",
      deviceOs: row.device_os ?? "",
      status: row.status,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      endedReason: row.ended_reason,
      tlsFingerprint: row.tls_fingerprint,
      serverConnected,
      viewerConnected,
      viewerRelayUrl,
    };
  });
