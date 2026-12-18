import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { scriptEngineSchema, TERMINAL_TICKET_TTL_SECONDS } from "@rmm/protocol";
import { z } from "zod";
import { requireMember, writeAudit } from "#/server/authz";
import { mintTerminalTicket } from "#/server/gateway/crypto";
import { gatewayStub } from "#/server/gateway/stub";

/** Origin used by machine/realtime WebSockets (workers.dev in production). */
function agentOrigin(): string {
  return (env.AGENT_ORIGIN ?? "").trim().replace(/\/+$/, "");
}

/**
 * Issues a short-lived terminal ticket for an online device. The browser
 * redeems it via Sec-WebSocket-Protocol (never URL query) on
 * /terminal/connect to relay the interactive shell over the gateway Durable
 * Object. Terminal processes are ephemeral and not stored in D1.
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
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string }>();
    if (!device) throw new Error("Device not found in this workspace.");

    const onlineIds = await gatewayStub(env).getOnlineDeviceIds();
    if (!onlineIds.includes(device.id)) {
      throw new Error("Device is offline; interactive PowerShell requires a live agent connection.");
    }

    const terminalId = `trm_${randomUUID()}`;
    const ticket = await mintTerminalTicket(
      env.REALTIME_TICKET_SECRET,
      {
        terminalId,
        deviceId: device.id,
        tenantId: ctx.tenant.id,
        userId: ctx.user.id,
        engine: data.engine,
      },
      TERMINAL_TICKET_TTL_SECONDS,
    );

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "terminal.session_started",
      targetType: "device",
      targetId: device.id,
      metadata: { terminalId, engine: data.engine },
    });

    return {
      terminalId,
      ticket,
      engine: data.engine,
      expiresInSeconds: TERMINAL_TICKET_TTL_SECONDS,
      realtimeOrigin: agentOrigin(),
    };
  });
