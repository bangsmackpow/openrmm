import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { scriptEngineSchema, TERMINAL_TICKET_TTL_SECONDS } from "@rmm/protocol";
import { z } from "zod";
import {
  claimApprovalGrant,
  completeApprovalGrant,
  createOrReusePendingApproval,
  findUsableApprovalGrant,
  restoreApprovalGrant,
} from "#/server/approvals/shared";
import { assertDeviceCapability } from "#/lib/device-capabilities";
import { requirePermission, writeAudit, type MemberContext } from "#/server/authz";
import { mintTerminalTicket } from "#/server/gateway/crypto";
import { gatewayStub } from "#/server/gateway/stub";
import { loadTenantSettings } from "#/server/settings";

/** Origin used by machine/realtime WebSockets (workers.dev in production). */
function agentOrigin(): string {
  return (env.AGENT_ORIGIN ?? "").trim().replace(/\/+$/, "");
}

async function issueTerminalTicket(
  ctx: MemberContext,
  device: { id: string; name: string },
  engine: "auto" | "powershell" | "bash",
  approvalRequestId?: string,
) {
  const terminalId = `trm_${randomUUID()}`;
  const ticket = await mintTerminalTicket(
    env.REALTIME_TICKET_SECRET,
    {
      terminalId,
      deviceId: device.id,
      tenantId: ctx.tenant.id,
      userId: ctx.user.id,
      engine,
    },
    TERMINAL_TICKET_TTL_SECONDS,
  );

  await writeAudit({
    tenantId: ctx.tenant.id,
    actorUserId: ctx.user.id,
    action: "terminal.session_started",
    targetType: "device",
    targetId: device.id,
    metadata: {
      terminalId,
      engine,
      ...(approvalRequestId ? { approvalRequestId } : {}),
    },
  });

  return {
    terminalId,
    ticket,
    engine,
    expiresInSeconds: TERMINAL_TICKET_TTL_SECONDS,
    realtimeOrigin: agentOrigin(),
  };
}

/**
 * Issues a short-lived terminal ticket for an online device. The browser
 * redeems it via Sec-WebSocket-Protocol (never URL query) on
 * /terminal/connect to relay the interactive shell over the gateway Durable
 * Object. Terminal processes are ephemeral and not stored in D1.
 *
 * When workspace policy requires terminal approval, the first call queues a
 * pending approval for a different administrator; after approval the requester
 * can retry within the grant window to receive a ticket.
 */
export const startTerminalFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        deviceId: z.string().min(1),
        engine: scriptEngineSchema.default("auto"),
      })
      .parse(data ?? {}),
  )
  .handler(async ({ data }) => {
    const ctx = await requirePermission("terminal");
    const device = await env.DB.prepare("SELECT id, name, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string; os: string; capabilities: string | null }>();
    if (!device) throw new Error("Device not found in this workspace.");
    assertDeviceCapability(device, "terminal", "Interactive terminal");
    if (data.engine === "powershell" && device.os.trim().toLowerCase() !== "windows") {
      throw new Error("Windows PowerShell is only available on Windows endpoints.");
    }

    const onlineIds = await gatewayStub(env).getOnlineDeviceIds();
    if (!onlineIds.includes(device.id)) {
      throw new Error("Device is offline; interactive PowerShell requires a live agent connection.");
    }

    const settings = await loadTenantSettings(env, ctx.tenant.id);
    if (!settings.requireTerminalApproval) {
      return { approvalRequired: false as const, ...(await issueTerminalTicket(ctx, device, data.engine)) };
    }

    const grant = await findUsableApprovalGrant(env, {
      tenantId: ctx.tenant.id,
      userId: ctx.user.id,
      action: "terminal_session",
      deviceId: device.id,
    });
    if (!grant) {
      const approval = await createOrReusePendingApproval(env, {
        tenantId: ctx.tenant.id,
        deviceId: device.id,
        action: "terminal_session",
        requestedBy: ctx.user.id,
        payload: { deviceId: device.id, deviceName: device.name, engine: data.engine },
      });
      if (approval.created) {
        await writeAudit({
          tenantId: ctx.tenant.id,
          actorUserId: ctx.user.id,
          action: "terminal.approval_requested",
          targetType: "approval_request",
          targetId: approval.id,
          metadata: { deviceId: device.id, deviceName: device.name, engine: data.engine },
        });
      }
      return {
        approvalRequired: true as const,
        approvalId: approval.id,
        message:
          "Interactive terminal requires second-administrator approval. A different Owner/Admin must approve it on the Approvals page; then reconnect here within 15 minutes.",
      };
    }

    await claimApprovalGrant(env, grant);
    let result: Awaited<ReturnType<typeof issueTerminalTicket>>;
    try {
      result = await issueTerminalTicket(ctx, device, data.engine, grant.id);
    } catch (error) {
      await restoreApprovalGrant(env, grant);
      throw error;
    }
    // The terminal ticket is live: never restore the grant. claimApprovalGrant
    // already consumed it; bookkeeping/audit failures must not enable reuse.
    try {
      await completeApprovalGrant(env, grant, { terminalId: result.terminalId, engine: data.engine });
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "approval.executed",
        targetType: "approval_request",
        targetId: grant.id,
        metadata: { action: "terminal_session", deviceId: device.id, terminalId: result.terminalId },
      });
    } catch (error) {
      console.warn("terminal approval: post-start bookkeeping failed", error);
    }
    return { approvalRequired: false as const, ...result };
  });
