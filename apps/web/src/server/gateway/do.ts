import {
  agentToServerMessageSchema,
  MAX_OUTPUT_BYTES,
  PROTOCOL_VERSION,
  terminalClientMessageSchema,
  type AgentExitMessage,
  type AgentHelloMessage,
  type AgentPongMessage,
  type AgentUpdateStatusMessage,
  type DeviceFileEntry,
  type DeviceFileListResponseMessage,
  type DeviceFileTransferStatusMessage,
  type GatewayEvent,
  type JobView,
  type ProtocolJob,
  type PatchOperationStatusMessage,
  type RemoteSessionStart,
  type RemoteSessionStatusMessage,
  type SoftwareApp,
  type SoftwareStatusMessage,
  type SoftwareUninstallStatusMessage,
  type SoftwareView,
  type TerminalExitMessage,
  type TerminalOpenedMessage,
  type TerminalOutputMessage,
} from "@rmm/protocol";
import { DurableObject } from "cloudflare:workers";
import { loadAgentMonitoringPolicy } from "#/server/monitoring/checks";
import {
  isPatchOperationTerminal,
  parseJsonArray,
  PATCH_MAX_TARGETS,
  type PatchOperationRow,
} from "#/server/patches/shared";
import { autoInstallApps, compareVersions, getSoftwareDefinition } from "#/server/software/catalog";
import { mintSoftwareDownloadToken } from "./crypto";
import { isSoftwareRolloutEligible } from "#/lib/software-rollout";
import { reconcileSoftwarePolicies } from "#/server/software/policies";
import { getBuiltInScriptForOs } from "#/server/scripts/builtins";
import { isoNow, JOB_OUTPUT_PREVIEW_BYTES, stripAnsi, type JobRow } from "./shared";
import { decryptJobRow, sealText } from "#/server/security/data-crypto";
import { signJob } from "#/server/security/job-signing";
import {
  AGENT_LAST_SEEN_WRITE_INTERVAL_MS,
  AGENT_LIVENESS_INTERVAL_MS,
  agentLivenessOverdue,
  supportsAppLiveness,
  TERMINAL_HEARTBEAT_TIMEOUT_MS,
  TERMINAL_OPEN_TIMEOUT_MS,
} from "./liveness";

type AgentAttachment = {
  kind: "agent";
  deviceId: string;
  tenantId: string;
  connectedAt: string;
  agentVersion?: string;
  protocolVersion?: number;
  lastPingAt?: string;
  lastPongAt?: string;
  lastSeenWriteAt?: string;
};

type ConsoleAttachment = {
  kind: "console";
  tenantId: string;
  userId: string;
  connectedAt: string;
};

type TerminalAttachment = {
  kind: "terminal";
  terminalId: string;
  deviceId: string;
  tenantId: string;
  userId: string;
  connectedAt: string;
  opened?: boolean;
  heartbeat?: boolean;
  lastPingAt?: string;
};

type Attachment = AgentAttachment | ConsoleAttachment | TerminalAttachment;

interface SoftwareReleaseRow {
  app_id: string;
  version: string;
  download_url: string;
  sha256: string | null;
  updated_at: string;
}

interface DeviceSoftwareRow {
  tenant_id: string;
  device_id: string;
  app_id: string;
  target_version: string;
  installed_version: string | null;
  status: string;
  progress: number | null;
  message: string | null;
  source: string;
  rollout_delay_hours: number;
  rollout_not_before_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DeviceSoftwareJoinedRow extends DeviceSoftwareRow {
  release_version: string;
  download_url: string;
  sha256: string | null;
  release_updated_at: string;
}

interface CustomPackageManifestRow {
  package_id: string;
  package_name: string;
  publisher: string | null;
  description: string | null;
  detection_name: string;
  signer_contains: string | null;
  version_id: string;
  version: string;
  installer_type: string;
  install_args: string;
  sha256: string;
}

interface SoftwareUninstallOperationRow {
  id: string;
  tenant_id: string;
  device_id: string;
  inventory_id: string;
  registry_scope: string;
  registry_key: string;
  display_name: string;
  status: string;
  stage: string | null;
  message: string | null;
  removed: number;
  reboot_required: number;
}

interface DeviceFileTransferRow {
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

interface PendingFileList {
  deviceId: string;
  tenantId: string;
  resolve: (files: DeviceFileEntry[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function rowToSoftwareView(row: DeviceSoftwareRow): SoftwareView {
  return {
    tenantId: row.tenant_id,
    deviceId: row.device_id,
    appId: row.app_id,
    targetVersion: row.target_version,
    installedVersion: row.installed_version,
    status: row.status,
    progress: row.progress,
    message: row.message,
    updatedAt: row.updated_at,
  };
}

/**
 * Single gateway Durable Object for the MVP. It owns agent presence and routes
 * jobs/events between agents and console sockets. Presence lives here; jobs and
 * audit metadata live in D1. Hibernation keeps idle connections cheap.
 */
export class Gateway extends DurableObject<Env> {
  private pendingFileLists = new Map<string, PendingFileList>();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    if (url.pathname === "/agent/connect") return this.acceptAgent(request);
    if (url.pathname === "/console/connect") return this.acceptConsole(request);
    if (url.pathname === "/terminal/connect") return this.acceptTerminal(request);
    return new Response("Not found", { status: 404 });
  }

  private async acceptAgent(request: Request): Promise<Response> {
    const deviceId = request.headers.get("x-rmm-device-id");
    const tenantId = request.headers.get("x-rmm-tenant-id");
    if (!deviceId || !tenantId) return new Response("Missing device context", { status: 400 });

    // One live control socket per device; a newer connection replaces the old one.
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att?.kind === "agent" && att.deviceId === deviceId) {
        this.rejectPendingFileLists(att.deviceId, "Agent reconnected before answering the file listing request.");
        await this.interruptFileTransfers(att, "Agent reconnected before the file transfer completed.");
        try {
          ws.close(4001, "replaced by a newer connection");
        } catch {
          // already closed
        }
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const now = isoNow();
    const attachment: AgentAttachment = {
      kind: "agent",
      deviceId,
      tenantId,
      connectedAt: now,
      lastSeenWriteAt: now,
    };
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server);
    await this.ensureWatchdogAlarm();

    await this.env.DB.prepare("UPDATE devices SET last_seen_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
      .bind(now, now, deviceId, tenantId)
      .run();

    this.broadcast(tenantId, { type: "device.presence", deviceId, online: true, at: now });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Schedule the periodic liveness/terminal watchdog if it is not already
   * pending. Hibernation-safe: all socket state lives in attachments. */
  private async ensureWatchdogAlarm(): Promise<void> {
    try {
      const existing = await this.ctx.storage.getAlarm();
      if (existing === null) {
        await this.ctx.storage.setAlarm(Date.now() + AGENT_LIVENESS_INTERVAL_MS);
      }
    } catch (error) {
      console.warn("Gateway: failed to schedule watchdog alarm", error);
    }
  }

  /**
   * Periodic watchdog:
   *  - pings liveness-capable agents (0.15.0+) and closes sockets that stop
   *    answering within two intervals, clearing stale presence and terminals;
   *  - best-effort app ping to legacy agents (ignored safely);
   *  - expires terminal sockets whose shell never opened;
   *  - closes terminal sockets that enabled browser heartbeats and then went
   *    silent, so orphaned PowerShell processes are killed promptly.
   */
  async alarm(): Promise<void> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let keepAlarm = false;
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (!att) continue;
      if (att.kind === "agent" && ws.readyState === 1) {
        keepAlarm = true;
        if (agentLivenessOverdue(att, nowMs)) {
          try {
            ws.close(4002, "agent liveness timeout");
          } catch {
            // already closed
          }
          continue;
        }
        if (!supportsAppLiveness(att.agentVersion)) {
          try {
            ws.send(JSON.stringify({ type: "ping", at: nowIso }));
          } catch {
            // Legacy socket failures are handled by close events.
          }
          continue;
        }
        const awaitingPong = Boolean(att.lastPingAt) && (!att.lastPongAt || att.lastPongAt < (att.lastPingAt ?? ""));
        if (awaitingPong) continue;
        try {
          ws.send(JSON.stringify({ type: "ping", at: nowIso }));
          ws.serializeAttachment({ ...att, lastPingAt: nowIso });
        } catch {
          try {
            ws.close(1011, "could not ping agent");
          } catch {
            // already closed
          }
        }
        continue;
      }
      if (att.kind === "terminal" && ws.readyState === 1) {
        keepAlarm = true;
        const connectedMs = Date.parse(att.connectedAt);
        if (!att.opened && Number.isFinite(connectedMs) && nowMs - connectedMs >= TERMINAL_OPEN_TIMEOUT_MS) {
          this.finishTerminal(
            ws,
            att.terminalId,
            "The endpoint agent did not open the shell in time. It may be offline or its control connection may be stale.",
            4004,
          );
          continue;
        }
        if (att.heartbeat && att.lastPingAt) {
          const pingedMs = Date.parse(att.lastPingAt);
          if (Number.isFinite(pingedMs) && nowMs - pingedMs >= TERMINAL_HEARTBEAT_TIMEOUT_MS) {
            try {
              ws.close(4002, "terminal heartbeat timeout");
            } catch {
              // already closed
            }
          }
        }
      }
    }
    try {
      if (keepAlarm) {
        await this.ctx.storage.setAlarm(Date.now() + AGENT_LIVENESS_INTERVAL_MS);
      } else {
        await this.ctx.storage.deleteAlarm();
      }
    } catch (error) {
      console.warn("Gateway: failed to reschedule watchdog alarm", error);
    }
  }

  private async acceptConsole(request: Request): Promise<Response> {
    const tenantId = request.headers.get("x-rmm-tenant-id");
    const userId = request.headers.get("x-rmm-user-id");
    if (!tenantId || !userId) return new Response("Missing console context", { status: 400 });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const attachment: ConsoleAttachment = { kind: "console", tenantId, userId, connectedAt: isoNow() };
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server);
    return this.upgradeResponse(client, request);
  }

  private upgradeResponse(client: WebSocket, request: Request): Response {
    const protocol = request.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
    const headers = new Headers();
    if (protocol) headers.set("Sec-WebSocket-Protocol", protocol);
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  private async acceptTerminal(request: Request): Promise<Response> {
    const terminalId = request.headers.get("x-rmm-terminal-id");
    const deviceId = request.headers.get("x-rmm-device-id");
    const tenantId = request.headers.get("x-rmm-tenant-id");
    const userId = request.headers.get("x-rmm-user-id");
    if (!terminalId || !deviceId || !tenantId || !userId) {
      return new Response("Missing terminal context", { status: 400 });
    }
    const engineHeader = request.headers.get("x-rmm-terminal-engine");
    const engine = engineHeader === "powershell" || engineHeader === "bash" ? engineHeader : "auto";

    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att?.kind === "terminal" && att.terminalId === terminalId) {
        try {
          ws.close(4001, "replaced by a newer terminal socket");
        } catch {
          // already closed
        }
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const attachment: TerminalAttachment = {
      kind: "terminal",
      terminalId,
      deviceId,
      tenantId,
      userId,
      connectedAt: isoNow(),
    };
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server);
    await this.ensureWatchdogAlarm();

    const agent = this.findAgentSocket(deviceId, tenantId);
    if (!agent) {
      this.finishTerminal(server, terminalId, "Device is offline; interactive terminal requires a live agent connection.", 4004);
    } else {
      try {
        agent.send(JSON.stringify({ type: "terminal_open", terminalId, engine }));
      } catch {
        this.finishTerminal(server, terminalId, "Could not reach the agent control connection.", 4004);
      }
    }
    return this.upgradeResponse(client, request);
  }

  private sendTerminalExit(ws: WebSocket, terminalId: string, error: string, exitCode = -1): void {
    try {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "terminal_exit", terminalId, exitCode, error }));
      }
    } catch {
      // Socket already gone.
    }
  }

  /** Send the final exit frame and close the browser terminal socket so it
   * cannot linger as an orphan after the shell is gone. */
  private finishTerminal(ws: WebSocket, terminalId: string, error: string, code = 1011): void {
    this.sendTerminalExit(ws, terminalId, error);
    try {
      ws.close(code, "terminal ended");
    } catch {
      // Socket already gone.
    }
  }

  private handleTerminalClientFrame(att: TerminalAttachment, ws: WebSocket, data: unknown): void {
    const parsed = terminalClientMessageSchema.safeParse(data);
    if (!parsed.success) return;
    const frame = parsed.data;

    if (frame.type === "ping") {
      ws.serializeAttachment({ ...att, heartbeat: true, lastPingAt: isoNow() });
      try {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // Socket already gone.
      }
      return;
    }

    const agent = this.findAgentSocket(att.deviceId, att.tenantId);
    if (frame.type === "close") {
      if (agent) {
        try {
          agent.send(JSON.stringify({ type: "terminal_close", terminalId: att.terminalId }));
        } catch {
          // Agent socket closed meanwhile.
        }
      }
      try {
        ws.close(1000, "client closed terminal");
      } catch {
        // ignore
      }
      return;
    }

    if (!agent) {
      this.finishTerminal(ws, att.terminalId, "Device connection lost.", 4004);
      return;
    }
    try {
      if (frame.type === "input") {
        agent.send(JSON.stringify({ type: "terminal_input", terminalId: att.terminalId, data: frame.data }));
      } else if (frame.type === "interrupt") {
        agent.send(JSON.stringify({ type: "terminal_interrupt", terminalId: att.terminalId }));
      }
    } catch {
      this.finishTerminal(ws, att.terminalId, "Device connection lost.", 4004);
    }
  }

  private routeTerminalFromAgent(
    att: AgentAttachment,
    msg: TerminalOpenedMessage | TerminalOutputMessage | TerminalExitMessage,
  ): void {
    let target: WebSocket | null = null;
    let targetAttachment: TerminalAttachment | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      const terminal = this.attachment(ws);
      if (
        terminal?.kind === "terminal" &&
        terminal.terminalId === msg.terminalId &&
        terminal.tenantId === att.tenantId &&
        terminal.deviceId === att.deviceId &&
        ws.readyState === 1
      ) {
        target = ws;
        targetAttachment = terminal;
        break;
      }
    }
    if (!target) {
      if (msg.type === "terminal_opened") {
        const agent = this.findAgentSocket(att.deviceId, att.tenantId);
        try {
          agent?.send(JSON.stringify({ type: "terminal_close", terminalId: msg.terminalId }));
        } catch {
          // Agent socket gone.
        }
      }
      return;
    }
    try {
      target.send(
        JSON.stringify(msg.type === "terminal_output" ? { ...msg, data: stripAnsi(msg.data) } : msg),
      );
      if (msg.type === "terminal_opened" && targetAttachment) {
        target.serializeAttachment({ ...targetAttachment, opened: true });
      }
      if (msg.type === "terminal_exit") {
        // The shell is gone; close the browser socket after forwarding exit.
        try {
          target.close(1000, "terminal exited");
        } catch {
          // already closed
        }
      }
    } catch {
      // Terminal socket closed; its close handler stops the agent shell.
    }
  }

  private notifyTerminalsDisconnected(att: AgentAttachment): void {
    for (const ws of this.ctx.getWebSockets()) {
      const terminal = this.attachment(ws);
      if (
        terminal?.kind !== "terminal" ||
        terminal.tenantId !== att.tenantId ||
        terminal.deviceId !== att.deviceId ||
        ws.readyState !== 1
      ) {
        continue;
      }
      this.finishTerminal(ws, terminal.terminalId, "Device connection lost.", 4004);
    }
  }

  /** RPC: request an on-demand Windows Update scan on a connected device. */
  async requestPatchScan(tenantId: string, deviceId: string): Promise<{ delivered: boolean; reason?: string }> {
    const target = this.findAgentSocket(deviceId, tenantId);
    if (!target) return { delivered: false, reason: "Device is offline; patch scan requires a live agent connection." };
    try {
      target.send(JSON.stringify({ type: "patch_scan" }));
      return { delivered: true };
    } catch {
      return { delivered: false, reason: "Agent connection closed before the patch scan request could be sent." };
    }
  }

  /** RPC: push a queued/scheduled patch install operation to the device agent. */
  async dispatchPatchOperation(
    tenantId: string,
    operationId: string,
  ): Promise<{ delivered: boolean; reason?: string }> {
    const row = await this.env.DB.prepare("SELECT * FROM patch_operations WHERE id = ? AND tenant_id = ?")
      .bind(operationId, tenantId)
      .first<PatchOperationRow>();
    if (!row) return { delivered: false, reason: "Patch operation not found." };
    if (isPatchOperationTerminal(row.status)) return { delivered: false, reason: "Patch operation already finished." };
    if (row.status !== "queued" && row.status !== "scheduled" && row.status !== "waiting") {
      return { delivered: false, reason: "Patch operation is already dispatched or running." };
    }

    const target = this.findAgentSocket(row.device_id, tenantId);
    if (!target) return { delivered: false, reason: "Device is offline." };

    const targets = parseJsonArray<{ updateId?: string; revisionNumber?: number }>(row.targets_json);
    const updates = targets
      .filter((item) => typeof item.updateId === "string" && item.updateId.length > 0)
      .slice(0, PATCH_MAX_TARGETS)
      .map((item) => ({
        updateId: String(item.updateId),
        revisionNumber: typeof item.revisionNumber === "number" ? item.revisionNumber : 0,
      }));
    if (updates.length === 0) return { delivered: false, reason: "Patch operation has no update targets." };

    const now = isoNow();
    const claimed = await this.env.DB.prepare(
      `UPDATE patch_operations
          SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'scheduled', 'waiting')`,
    )
      .bind(now, now, row.id, tenantId)
      .run();
    if ((claimed.meta.changes ?? 0) === 0) {
      return { delivered: false, reason: "Patch operation is already dispatched or finished." };
    }

    try {
      target.send(
        JSON.stringify({
          type: "patch_install",
          operationId: row.id,
          updates,
          rebootMode: row.reboot_mode === "if_required" ? "if_required" : "never",
        }),
      );
    } catch {
      await this.env.DB.prepare(
        `UPDATE patch_operations
            SET status = 'failed', error = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'dispatched'`,
      )
        .bind("Agent connection closed before the patch operation could be sent.", now, now, row.id, tenantId)
        .run();
      this.broadcast(tenantId, { type: "patch.operation", operationId: row.id, deviceId: row.device_id });
      return { delivered: false, reason: "Agent connection closed before the patch operation could be sent." };
    }

    this.broadcast(tenantId, { type: "patch.operation", operationId: row.id, deviceId: row.device_id });
    return { delivered: true };
  }

  /** RPC: cancel a scheduled or running patch operation. */
  async cancelPatchOperation(
    tenantId: string,
    operationId: string,
  ): Promise<{ delivered: boolean; reason?: string }> {
    const row = await this.env.DB.prepare("SELECT * FROM patch_operations WHERE id = ? AND tenant_id = ?")
      .bind(operationId, tenantId)
      .first<PatchOperationRow>();
    if (!row) return { delivered: false, reason: "Patch operation not found." };
    if (isPatchOperationTerminal(row.status)) return { delivered: false, reason: "Patch operation already finished." };

    const now = isoNow();
    if (row.status === "scheduled" || row.status === "waiting" || row.status === "queued") {
      await this.env.DB.prepare(
        `UPDATE patch_operations
            SET status = 'cancelled', error = 'Canceled by operator.', completed_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('scheduled', 'waiting', 'queued')`,
      )
        .bind(now, now, row.id, tenantId)
        .run();
      this.broadcast(tenantId, { type: "patch.operation", operationId: row.id, deviceId: row.device_id });
      return { delivered: true };
    }

    const target = this.findAgentSocket(row.device_id, tenantId);
    if (!target) {
      const message = "Device connection lost before the patch operation could be canceled.";
      await this.env.DB.prepare(
        `UPDATE patch_operations
            SET status = 'interrupted', error = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('dispatched', 'running', 'cancelling')`,
      )
        .bind(message, now, now, row.id, tenantId)
        .run();
      this.broadcast(tenantId, { type: "patch.operation", operationId: row.id, deviceId: row.device_id });
      return { delivered: false, reason: message };
    }

    const claimed = await this.env.DB.prepare(
      `UPDATE patch_operations
          SET status = 'cancelling', updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status IN ('dispatched', 'running', 'cancelling')`,
    )
      .bind(now, row.id, tenantId)
      .run();
    if ((claimed.meta.changes ?? 0) === 0) {
      return { delivered: false, reason: "Patch operation already finished." };
    }
    try {
      target.send(JSON.stringify({ type: "patch_cancel", operationId: row.id }));
    } catch {
      return { delivered: false, reason: "Agent connection closed before the cancel could be sent." };
    }
    this.broadcast(tenantId, { type: "patch.operation", operationId: row.id, deviceId: row.device_id });
    return { delivered: true };
  }

  /** RPC: schedule a Windows restart on a connected device. */
  async requestPatchReboot(
    tenantId: string,
    deviceId: string,
    delaySeconds: number,
  ): Promise<{ delivered: boolean; reason?: string }> {
    const target = this.findAgentSocket(deviceId, tenantId);
    if (!target) return { delivered: false, reason: "Device is offline; a restart cannot be scheduled." };
    try {
      target.send(JSON.stringify({ type: "patch_reboot", delaySeconds }));
      return { delivered: true };
    } catch {
      return { delivered: false, reason: "Agent connection closed before the restart request could be sent." };
    }
  }

  /** RPC: cancel a pending restart countdown on a connected device. */
  async cancelPatchReboot(tenantId: string, deviceId: string): Promise<{ delivered: boolean; reason?: string }> {
    const target = this.findAgentSocket(deviceId, tenantId);
    if (!target) {
      return { delivered: false, reason: "Device is offline; the scheduled restart cannot be canceled until the agent reconnects." };
    }
    try {
      target.send(JSON.stringify({ type: "patch_reboot_cancel" }));
      return { delivered: true };
    } catch {
      return { delivered: false, reason: "Agent connection closed before the restart cancel could be sent." };
    }
  }

  /** RPC: notify console sockets that a device's patch inventory changed. */
  async broadcastPatchStatus(tenantId: string, deviceId: string): Promise<void> {
    this.broadcast(tenantId, { type: "patch.status", deviceId });
  }

  /** RPC: notify console sockets that a patch operation changed. */
  async broadcastPatchOperation(tenantId: string, deviceId: string, operationId: string): Promise<void> {
    this.broadcast(tenantId, { type: "patch.operation", operationId, deviceId });
  }

  private async handlePatchOperationStatus(
    att: AgentAttachment,
    msg: PatchOperationStatusMessage,
  ): Promise<void> {
    const row = await this.env.DB.prepare("SELECT * FROM patch_operations WHERE id = ? AND tenant_id = ?")
      .bind(msg.operationId, att.tenantId)
      .first<PatchOperationRow>();
    if (!row || row.device_id !== att.deviceId) return;
    if (isPatchOperationTerminal(row.status)) return;

    const now = isoNow();
    if (msg.status === "running") {
      await this.env.DB.prepare(
        `UPDATE patch_operations
            SET status = CASE WHEN status = 'cancelling' THEN 'cancelling' ELSE 'running' END,
                stage = ?, progress = COALESCE(?, progress), message = ?, error = NULL,
                started_at = COALESCE(started_at, ?), dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ?`,
      )
        .bind(
          msg.stage || row.stage,
          msg.progress ?? null,
          msg.message ?? row.message,
          now,
          now,
          now,
          row.id,
          row.tenant_id,
        )
        .run();
    } else {
      const resultsJson = msg.results ? JSON.stringify(msg.results) : row.results_json;
      await this.env.DB.prepare(
        `UPDATE patch_operations
            SET status = ?, stage = ?, progress = COALESCE(?, progress), message = ?, error = ?, results_json = ?,
                reboot_required = ?, started_at = COALESCE(started_at, ?), dispatched_at = COALESCE(dispatched_at, ?),
                completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ?`,
      )
        .bind(
          msg.status,
          msg.stage || row.stage,
          msg.progress ?? null,
          msg.message ?? row.message,
          msg.error ?? null,
          resultsJson,
          msg.rebootRequired !== undefined ? (msg.rebootRequired ? 1 : 0) : row.reboot_required,
          now,
          now,
          now,
          now,
          row.id,
          row.tenant_id,
        )
        .run();

      if (msg.rebootScheduledAt) {
        await this.env.DB.prepare(
          `INSERT INTO device_patch_status (device_id, tenant_id, reboot_scheduled_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(device_id) DO UPDATE SET
             reboot_scheduled_at = excluded.reboot_scheduled_at,
             updated_at = excluded.updated_at`,
        )
          .bind(att.deviceId, att.tenantId, msg.rebootScheduledAt, now)
          .run();
        await this.broadcastPatchStatus(att.tenantId, att.deviceId);
      }
    }
    this.broadcast(att.tenantId, { type: "patch.operation", operationId: row.id, deviceId: row.device_id });
  }

  /**
   * RPC: push the built-in Update RMM agent job to connected agents older
   * than minVersion (but new enough to understand the `update` command).
   * Called by the minute cron so security/remote-protocol updates roll out
   * promptly instead of waiting for each agent's 6-hour updater poll.
   */
  async nudgeOutdatedAgents(minVersion: string): Promise<{ dispatched: number }> {
    if (!getBuiltInScriptForOs("update-rmm-agent", "windows")) return { dispatched: 0 };
    const seen = new Set<string>();
    let dispatched = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att?.kind !== "agent" || ws.readyState !== 1 || seen.has(att.deviceId)) continue;
      seen.add(att.deviceId);
      if (agentLivenessOverdue(att, Date.now())) {
        try {
          ws.close(4002, "agent liveness timeout");
        } catch {
          // already closed
        }
        continue;
      }
      const device = await this.env.DB.prepare(
        "SELECT agent_version, os FROM devices WHERE id = ? AND tenant_id = ?",
      )
        .bind(att.deviceId, att.tenantId)
        .first<{ agent_version: string; os: string | null }>();
      if (!device) continue;
      const updateScript = getBuiltInScriptForOs("update-rmm-agent", device.os);
      if (!updateScript) continue;
      if (compareVersions(device.agent_version, minVersion) >= 0) continue;
      if (compareVersions(device.agent_version, "0.10.0") < 0) continue;
      const nowMs = Date.now();
      const staleCutoff = new Date(nowMs - 60 * 1000).toISOString();
      const recentUpdate = await this.env.DB.prepare(
        `SELECT id, status, created_at FROM jobs
          WHERE tenant_id = ? AND device_id = ? AND created_by = 'system:agent-update'
          ORDER BY created_at DESC LIMIT 1`,
      )
        .bind(att.tenantId, att.deviceId)
        .first<{ id: string; status: string; created_at: string }>();
      if (recentUpdate) {
        const activeUpdate = !isTerminal(recentUpdate.status);
        if (activeUpdate) {
          const staleDispatched =
            (recentUpdate.status === "queued" || recentUpdate.status === "dispatched") &&
            recentUpdate.created_at <= staleCutoff;
          if (!staleDispatched) continue;
          await this.env.DB.prepare(
            `UPDATE jobs SET status = 'delivery_failed', error = ?, completed_at = ?
              WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched')`,
          )
            .bind(
              "Auto-update job was not acknowledged by the agent; will retry on a later nudge.",
              isoNow(),
              recentUpdate.id,
              att.tenantId,
            )
            .run();
          // An update job normally acknowledges within a second. If it did not,
          // the socket is half-open or the agent control loop is wedged. Close it
          // so presence clears and the agent (if alive) reconnects cleanly
          // instead of every retry landing on the same dead socket.
          try {
            ws.close(4002, "agent did not acknowledge update job");
          } catch {
            // already closed
          }
          continue;
        }
        // Delivery/script failures get a short cooldown so a reconnected or
        // fixed agent can update promptly; successful update attempts keep the
        // longer cooldown to avoid churn while the updater restarts the service.
        const cooldownMs =
          recentUpdate.status === "delivery_failed" || recentUpdate.status === "failed"
            ? 2 * 60 * 1000
            : 30 * 60 * 1000;
        const createdAtMs = Date.parse(recentUpdate.created_at);
        if (Number.isFinite(createdAtMs) && nowMs - createdAtMs < cooldownMs) continue;
      }
      const activeOtherJob = await this.env.DB.prepare(
        `SELECT id FROM jobs
          WHERE tenant_id = ? AND device_id = ?
            AND created_by IS NOT 'system:agent-update'
            AND status NOT IN ('succeeded','failed','timed_out','cancelled','delivery_failed')
          LIMIT 1`,
      )
        .bind(att.tenantId, att.deviceId)
        .first<{ id: string }>();
      if (activeOtherJob) continue;

      const jobId = `job_${crypto.randomUUID()}`;
      const createdAt = isoNow();
      const job: ProtocolJob = {
        id: jobId,
        tenantId: att.tenantId,
        deviceId: att.deviceId,
        kind: "command",
        engine: updateScript.engine,
        script: updateScript.script,
        timeoutSeconds: updateScript.timeoutSeconds,
        createdAt,
      };
      await this.env.DB.prepare(
        `INSERT INTO jobs
           (id, tenant_id, device_id, kind, engine, script, timeout_seconds, status, created_by, created_at)
         VALUES (?, ?, ?, 'command', ?, ?, ?, 'queued', 'system:agent-update', ?)`,
      )
        .bind(
          jobId,
          att.tenantId,
          att.deviceId,
          updateScript.engine,
          await sealText(this.env, updateScript.script),
          updateScript.timeoutSeconds,
          createdAt,
        )
        .run();
      const result = await this.dispatchJob(job);
      if (result.delivered) {
        dispatched += 1;
      } else {
        await this.env.DB.prepare(
          `UPDATE jobs SET status = 'delivery_failed', error = ?, completed_at = ?
            WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
        )
          .bind("Agent connection closed before auto-update could be dispatched.", isoNow(), jobId, att.tenantId)
          .run();
      }
    }
    return { dispatched };
  }

  // RPC: force an agent to reconnect after its device moved to another tenant.
  async evictDevice(deviceId: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att?.kind === "agent" && att.deviceId === deviceId) {
        try {
          ws.close(4003, "Device moved to another workspace");
        } catch {
          // already gone
        }
      } else if (att?.kind === "terminal" && att.deviceId === deviceId) {
        try {
          ws.close(4003, "Device moved to another workspace");
        } catch {
          // already gone
        }
      }
    }
  }

  /** RPC: ask an online agent to start an on-demand remote VNC session. */
  async startRemoteSession(session: RemoteSessionStart & { deviceId: string; tenantId: string }): Promise<{ delivered: boolean }> {
    const target = this.findAgentSocket(session.deviceId, session.tenantId);
    if (!target) return { delivered: false };
    try {
      target.send(
        JSON.stringify({
          type: "remote_session",
          session: {
            id: session.id,
            relayUrl: session.relayUrl,
            token: session.token,
            expiresAt: session.expiresAt,
          },
        }),
      );
      return { delivered: true };
    } catch {
      return { delivered: false };
    }
  }

  private async handleRemoteSessionStatus(att: AgentAttachment, msg: RemoteSessionStatusMessage): Promise<void> {
    if (msg.status === "started") {
      if (msg.fingerprint) {
        try {
          await this.env.DB.prepare(
            `UPDATE remote_sessions SET tls_fingerprint = ?
              WHERE id = ? AND tenant_id = ? AND status NOT IN ('ended', 'expired', 'failed')`,
          )
            .bind(msg.fingerprint.toLowerCase(), msg.sessionId, att.tenantId)
            .run();
        } catch (error) {
          console.warn("Gateway: failed to record remote session TLS fingerprint", error);
        }
      }
      return;
    }
    if (msg.status === "failed") {
      const now = isoNow();
      const message = (msg.message ?? "Agent failed to start remote session.").slice(0, 300);
      try {
        // The relay marks the session "ended" with "Server disconnected." as
        // soon as GoVNCServer exits; let the agent's specific failure reason
        // replace that generic reason so the portal can explain what happened.
        await this.env.DB.prepare(
          `UPDATE remote_sessions
              SET status = 'failed',
                  ended_at = COALESCE(ended_at, ?),
                  ended_reason = CASE
                    WHEN status = 'ended' AND (ended_reason IS NULL OR ended_reason = 'Server disconnected.') THEN ?
                    ELSE COALESCE(ended_reason, ?)
                  END
            WHERE id = ? AND tenant_id = ?
              AND (status NOT IN ('ended', 'expired', 'failed')
                   OR (status = 'ended' AND (ended_reason IS NULL OR ended_reason = 'Server disconnected.')))`,
        )
          .bind(now, message, message, msg.sessionId, att.tenantId)
          .run();
      } catch (error) {
        console.warn("Gateway: failed to record remote session failure", error);
      }
      try {
        await this.env.REMOTE_SESSION.get(this.env.REMOTE_SESSION.idFromName(msg.sessionId)).endSession(
          msg.sessionId,
          "agent_failed",
        );
      } catch {
        // DO may not exist if the session failed before connecting.
      }
    }
  }

  /**
   * RPC: list the endpoint's fixed C:\rmm drop folder. The agent answers over
   * the control socket; a short timeout covers offline/older agents.
   */
  async listDeviceFiles(tenantId: string, deviceId: string, requestId: string): Promise<DeviceFileEntry[]> {
    const target = this.findAgentSocket(deviceId, tenantId);
    if (!target) {
      throw new Error("Device is offline; listing files requires a live agent connection.");
    }
    return await new Promise<DeviceFileEntry[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingFileLists.has(requestId)) return;
        this.pendingFileLists.delete(requestId);
        reject(
          new Error(
            "The agent did not respond to the file listing request. Update the endpoint agent to 0.13.0 or later and try again.",
          ),
        );
      }, 10_000);
      this.pendingFileLists.set(requestId, { deviceId, tenantId, resolve, reject, timer });
      try {
        target.send(JSON.stringify({ type: "file_list_request", requestId }));
      } catch {
        clearTimeout(timer);
        this.pendingFileLists.delete(requestId);
        reject(new Error("Agent connection closed before the file listing request could be sent."));
      }
    });
  }

  private resolveFileList(msg: DeviceFileListResponseMessage): void {
    const pending = this.pendingFileLists.get(msg.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingFileLists.delete(msg.requestId);
    if (msg.error) pending.reject(new Error(msg.error));
    else pending.resolve(msg.files ?? []);
  }

  private rejectPendingFileLists(deviceId: string, message: string): void {
    for (const [requestId, pending] of this.pendingFileLists) {
      if (pending.deviceId !== deviceId) continue;
      clearTimeout(pending.timer);
      this.pendingFileLists.delete(requestId);
      pending.reject(new Error(message));
    }
  }

  /** RPC: push a queued device file transfer to the connected agent. */
  async dispatchFileTransfer(
    tenantId: string,
    transferId: string,
  ): Promise<{ delivered: boolean; reason?: string }> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM device_file_transfers WHERE id = ? AND tenant_id = ?",
    )
      .bind(transferId, tenantId)
      .first<DeviceFileTransferRow>();
    if (!row) return { delivered: false, reason: "File transfer not found." };
    if (row.status !== "queued") {
      return { delivered: false, reason: "File transfer is already dispatched or finished." };
    }
    const now = isoNow();
    if (row.expires_at <= now) {
      await this.env.DB.prepare(
        `UPDATE device_file_transfers
            SET status = 'expired', message = 'File transfer request expired.', completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
      )
        .bind(now, now, row.id, tenantId)
        .run();
      if (row.r2_key) await this.env.OUTPUTS.delete(row.r2_key).catch(() => undefined);
      return { delivered: false, reason: "File transfer request expired." };
    }
    const target = this.findAgentSocket(row.device_id, tenantId);
    if (!target) {
      return { delivered: false, reason: "Device is offline; file transfer requires a live agent connection." };
    }
    const claimed = await this.env.DB.prepare(
      `UPDATE device_file_transfers
          SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
    )
      .bind(now, now, row.id, tenantId)
      .run();
    if ((claimed.meta.changes ?? 0) === 0) {
      return { delivered: false, reason: "File transfer is already dispatched or finished." };
    }
    try {
      target.send(
        JSON.stringify({
          type: "file_transfer",
          transferId: row.id,
          direction: row.direction,
          fileName: row.file_name,
          ...(row.size_bytes > 0 ? { sizeBytes: row.size_bytes } : {}),
          ...(row.sha256 ? { sha256: row.sha256 } : {}),
        }),
      );
    } catch {
      const failedAt = isoNow();
      await this.env.DB.prepare(
        `UPDATE device_file_transfers
            SET status = 'failed', message = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('dispatched', 'running')`,
      )
        .bind("Agent connection closed before the file transfer could be sent.", failedAt, failedAt, row.id, tenantId)
        .run();
      if (row.r2_key) await this.env.OUTPUTS.delete(row.r2_key).catch(() => undefined);
      return { delivered: false, reason: "Agent connection closed before the file transfer could be sent." };
    }
    return { delivered: true };
  }

  private async handleFileTransferStatus(
    att: AgentAttachment,
    msg: DeviceFileTransferStatusMessage,
  ): Promise<void> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM device_file_transfers WHERE id = ? AND tenant_id = ? AND device_id = ?",
    )
      .bind(msg.transferId, att.tenantId, att.deviceId)
      .first<DeviceFileTransferRow>();
    if (!row) return;
    if (["succeeded", "failed", "expired", "interrupted", "ready"].includes(row.status)) return;

    const now = isoNow();
    const message = (msg.message ?? "").trim().slice(0, 500) || null;
    const sha256 = msg.sha256 ?? row.sha256;
    const sizeBytes = msg.sizeBytes ?? row.size_bytes;
    if (msg.status === "running") {
      await this.env.DB.prepare(
        `UPDATE device_file_transfers
            SET status = 'running', started_at = COALESCE(started_at, ?), message = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched')`,
      )
        .bind(now, message ?? "Transferring file.", now, row.id, att.tenantId)
        .run();
      return;
    }
    if (msg.status === "failed") {
      await this.env.DB.prepare(
        `UPDATE device_file_transfers
            SET status = 'failed', message = ?, started_at = COALESCE(started_at, ?),
                completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched', 'running')`,
      )
        .bind(message ?? "File transfer failed.", now, now, now, row.id, att.tenantId)
        .run();
      if (row.r2_key) await this.env.OUTPUTS.delete(row.r2_key).catch(() => undefined);
      return;
    }

    if (row.direction === "download") {
      await this.env.DB.prepare(
        `UPDATE device_file_transfers
            SET status = 'ready', size_bytes = ?, sha256 = ?, message = ?,
                started_at = COALESCE(started_at, ?), completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched', 'running')`,
      )
        .bind(
          sizeBytes,
          sha256,
          message ?? "File ready to download.",
          now,
          now,
          now,
          row.id,
          att.tenantId,
        )
        .run();
      return;
    }

    await this.env.DB.prepare(
      `UPDATE device_file_transfers
          SET status = 'succeeded', size_bytes = ?, sha256 = ?, message = ?,
              started_at = COALESCE(started_at, ?), completed_at = COALESCE(completed_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched', 'running')`,
    )
      .bind(
        sizeBytes,
        sha256,
        message ?? (row.direction === "delete" ? "File deleted." : "File saved to the endpoint."),
        now,
        now,
        now,
        row.id,
        att.tenantId,
      )
      .run();
    if (row.r2_key) {
      try {
        await this.env.OUTPUTS.delete(row.r2_key);
        await this.env.DB.prepare(
          "UPDATE device_file_transfers SET r2_key = NULL WHERE id = ? AND tenant_id = ?",
        )
          .bind(row.id, att.tenantId)
          .run();
      } catch (error) {
        console.warn("Gateway: failed to delete completed file transfer object", error);
      }
    }
  }

  /** RPC: push a job to a connected agent. Returns delivered=false when offline. */
  async dispatchJob(job: ProtocolJob): Promise<{ delivered: boolean }> {
    const target = this.ctx
      .getWebSockets()
      .find((ws) => {
        const att = this.attachment(ws);
        return att?.kind === "agent" && att.deviceId === job.deviceId && att.tenantId === job.tenantId && ws.readyState === 1;
      });

    if (!target) return { delivered: false };

    const now = isoNow();
    const updated = await this.env.DB.prepare(
      "UPDATE jobs SET status = 'dispatched', dispatched_at = ? WHERE id = ? AND tenant_id = ? AND status = 'queued'",
    )
      .bind(now, job.id, job.tenantId)
      .run();
    if ((updated.meta.changes ?? 0) === 0) return { delivered: false };

    // Agents 0.7-0.15 compare job.tenantId with the tenant stored in their
    // enrollment identity. Moving a device to another workspace (platform
    // admin) changes the DB tenant without re-enrolling the endpoint, so a
    // moved device would silently ignore every pushed job. Tenant ownership is
    // already enforced server-side by the authenticated socket + job row; omit
    // the tenant hint on the wire and sign that exact wire payload instead.
    const wireJob: ProtocolJob = { ...job, tenantId: "" };
    let signature: string;
    try {
      signature = signJob(this.env, wireJob);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not sign job for dispatch.";
      console.error("Gateway: job signing failed", error);
      const failed = await this.markDeliveryFailed(job.id, job.tenantId, message);
      if (failed) this.broadcast(job.tenantId, { type: "job.update", job: failed });
      return { delivered: false };
    }

    try {
      target.send(JSON.stringify({ type: "job", protocolVersion: PROTOCOL_VERSION, job: wireJob, signature }));
    } catch {
      const failed = await this.markDeliveryFailed(job.id, job.tenantId, "Agent connection closed while dispatching");
      if (failed) this.broadcast(job.tenantId, { type: "job.update", job: failed });
      return { delivered: false };
    }

    const row = await this.getJobRow(job.id);
    if (row) {
      const view = await decryptJobRow(this.env, row);
      this.broadcast(view.tenantId, { type: "job.update", job: view });
      return { delivered: true };
    }
    return { delivered: false };
  }

  /**
   * RPC: ask a connected agent to cancel a running job. Jobs not yet started
   * can be canceled immediately; running jobs require a live agent socket
   * (agent 0.6.0+ understands the cancel frame).
   */
  async cancelJob(tenantId: string, jobId: string): Promise<{ delivered: boolean; reason?: string }> {
    const row = await this.getJobRow(jobId);
    if (!row || row.tenant_id !== tenantId) return { delivered: false, reason: "Job not found." };
    if (isTerminal(row.status)) return { delivered: false, reason: "Job already finished." };

    const now = isoNow();
    const target = this.findAgentSocket(row.device_id, tenantId);
    if (!target) {
      if (row.status === "queued" || row.status === "dispatched") {
        const updated = await this.env.DB.prepare(
          `UPDATE jobs
              SET status = 'cancelled', cancel_requested_at = ?, completed_at = ?, error = ?
            WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched')`,
        )
          .bind(now, now, "Canceled before the agent started the command.", jobId, tenantId)
          .run();
        if ((updated.meta.changes ?? 0) > 0) {
          const job = await this.reloadJob(jobId);
          if (job) this.broadcast(tenantId, { type: "job.update", job });
          return { delivered: true };
        }
        return { delivered: false, reason: "Job already finished." };
      }
      return { delivered: false, reason: "Device is offline; a running script cannot be canceled until the agent reconnects." };
    }

    const updated = await this.env.DB.prepare(
      `UPDATE jobs
          SET status = 'cancelling', cancel_requested_at = ?
        WHERE id = ? AND tenant_id = ? AND device_id = ?
          AND status NOT IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'delivery_failed')`,
    )
      .bind(now, jobId, tenantId, row.device_id)
      .run();
    if ((updated.meta.changes ?? 0) === 0) return { delivered: false, reason: "Job already finished." };

    try {
      target.send(JSON.stringify({ type: "cancel", jobId }));
    } catch {
      return { delivered: false, reason: "Agent connection closed before the cancel could be sent." };
    }
    const job = await this.reloadJob(jobId);
    if (job) this.broadcast(tenantId, { type: "job.update", job });
    return { delivered: true };
  }

  private findAgentSocket(deviceId: string, tenantId: string): WebSocket | null {
    const nowMs = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (
        att?.kind === "agent" &&
        att.deviceId === deviceId &&
        att.tenantId === tenantId &&
        ws.readyState === 1 &&
        !agentLivenessOverdue(att, nowMs)
      ) {
        return ws;
      }
    }
    return null;
  }

  /** RPC: device ids whose agent control socket is currently attached and live. */
  async getOnlineDeviceIds(): Promise<string[]> {
    const ids = new Set<string>();
    const nowMs = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att?.kind === "agent" && ws.readyState === 1 && !agentLivenessOverdue(att, nowMs)) {
        ids.add(att.deviceId);
      }
    }
    return [...ids];
  }

  /**
   * RPC: refresh target versions for every connected agent and push its
   * desired software state. Called after catalog/deployment changes.
   */
  async refreshAllSoftware(): Promise<{ pushed: number }> {
    let pushed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att?.kind !== "agent" || ws.readyState !== 1) continue;
      try {
        await this.refreshAndPushSoftware(att, ws);
        pushed += 1;
      } catch (error) {
        console.error("Gateway: software refresh failed for device", att.deviceId, error);
      }
    }
    return { pushed };
  }

  /** RPC: ask a connected agent to rescan its installed-software inventory. */
  async requestSoftwareInventoryScan(
    tenantId: string,
    deviceId: string,
  ): Promise<{ delivered: boolean; reason?: string }> {
    const target = this.findAgentSocket(deviceId, tenantId);
    if (!target) return { delivered: false, reason: "Device is offline; software inventory scan requires a live agent connection." };
    try {
      target.send(JSON.stringify({ type: "software_inventory_scan" }));
      return { delivered: true };
    } catch {
      return { delivered: false, reason: "Agent connection closed before the software inventory scan request could be sent." };
    }
  }

  /** RPC: notify console sockets that a device's software inventory changed. */
  async broadcastSoftwareInventory(tenantId: string, deviceId: string): Promise<void> {
    this.broadcast(tenantId, { type: "software.inventory", deviceId });
  }

  /** RPC: notify console sockets that a software uninstall operation changed. */
  async broadcastSoftwareUninstall(tenantId: string, deviceId: string, operationId: string): Promise<void> {
    this.broadcast(tenantId, { type: "software.uninstall", operationId, deviceId });
  }

  /** RPC: push a queued software uninstall operation to the device agent. */
  async dispatchSoftwareUninstall(
    tenantId: string,
    operationId: string,
  ): Promise<{ delivered: boolean; reason?: string }> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM software_uninstall_operations WHERE id = ? AND tenant_id = ?",
    )
      .bind(operationId, tenantId)
      .first<SoftwareUninstallOperationRow>();
    if (!row) return { delivered: false, reason: "Software uninstall operation not found." };
    if (row.status !== "queued") return { delivered: false, reason: "Software uninstall operation is already dispatched or finished." };

    const target = this.findAgentSocket(row.device_id, tenantId);
    if (!target) return { delivered: false, reason: "Device is offline; software uninstall requires a live agent connection." };

    const now = isoNow();
    const claimed = await this.env.DB.prepare(
      `UPDATE software_uninstall_operations
          SET status = 'dispatched', dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
    )
      .bind(now, now, row.id, tenantId)
      .run();
    if ((claimed.meta.changes ?? 0) === 0) {
      return { delivered: false, reason: "Software uninstall operation is already dispatched or finished." };
    }

    try {
      target.send(
        JSON.stringify({
          type: "software_uninstall",
          operationId: row.id,
          registryScope: row.registry_scope,
          registryKey: row.registry_key,
        }),
      );
    } catch {
      await this.env.DB.prepare(
        `UPDATE software_uninstall_operations
            SET status = 'failed', message = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'dispatched'`,
      )
        .bind("Agent connection closed before the software uninstall request could be sent.", now, now, row.id, tenantId)
        .run();
      this.broadcast(tenantId, { type: "software.uninstall", operationId: row.id, deviceId: row.device_id });
      return { delivered: false, reason: "Agent connection closed before the software uninstall request could be sent." };
    }

    this.broadcast(tenantId, { type: "software.uninstall", operationId: row.id, deviceId: row.device_id });
    return { delivered: true };
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = this.attachment(ws);
    if (!att) return;

    let data: unknown;
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      data = JSON.parse(text);
    } catch {
      return;
    }

    if (att.kind === "console") return;
    if (att.kind === "terminal") {
      this.handleTerminalClientFrame(att, ws, data);
      return;
    }

    const parsed = agentToServerMessageSchema.safeParse(data);
    if (!parsed.success) {
      console.warn("Gateway: rejected agent frame", parsed.error.issues[0]?.message);
      return;
    }

    const msg = parsed.data;
    if (msg.type === "hello") {
      await this.handleHello(att, msg, ws);
      return;
    }
    if (msg.type === "pong") {
      await this.handlePong(att, ws, msg);
      return;
    }
    if (msg.type === "agent_update_status") {
      await this.handleAgentUpdateStatus(att, msg);
      return;
    }
    if (msg.type === "software_status") {
      await this.handleSoftwareStatus(att, msg);
      return;
    }
    if (msg.type === "software_uninstall_status") {
      await this.handleSoftwareUninstallStatus(att, msg);
      return;
    }
    if (msg.type === "remote_session_status") {
      await this.handleRemoteSessionStatus(att, msg);
      return;
    }
    if (msg.type === "terminal_opened" || msg.type === "terminal_output" || msg.type === "terminal_exit") {
      this.routeTerminalFromAgent(att, msg);
      return;
    }
    if (msg.type === "file_list_response") {
      this.resolveFileList(msg);
      return;
    }
    if (msg.type === "file_transfer_status") {
      await this.handleFileTransferStatus(att, msg);
      return;
    }
    if (msg.type === "patch_operation_status") {
      await this.handlePatchOperationStatus(att, msg);
      return;
    }

    const row = await this.getJobRow(msg.jobId);
    if (!row || row.device_id !== att.deviceId || row.tenant_id !== att.tenantId) {
      console.warn("Gateway: ignoring frame for unknown or foreign job", msg.jobId);
      return;
    }

    if (msg.type === "ack") {
      await this.handleAck(row, msg.phase, msg.at, msg.engine);
    } else if (msg.type === "output") {
      if (isTerminal(row.status)) return;
      this.broadcast(att.tenantId, {
        type: "job.output",
        jobId: row.id,
        deviceId: row.device_id,
        seq: msg.seq,
        stream: msg.stream,
        data: stripAnsi(msg.data),
      });
    } else if (msg.type === "exit") {
      await this.handleExit(row, msg);
    }
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    const att = this.attachment(ws);
    if (!att) return;
    if (att.kind === "terminal") {
      const agent = this.findAgentSocket(att.deviceId, att.tenantId);
      if (agent) {
        try {
          agent.send(JSON.stringify({ type: "terminal_close", terminalId: att.terminalId }));
        } catch {
          // Agent socket already gone.
        }
      }
      return;
    }
    if (att.kind !== "agent") return;

    this.notifyTerminalsDisconnected(att);

    const hasReplacement = this.ctx
      .getWebSockets()
      .some((other) => {
        if (other === ws) return false;
        const otherAtt = this.attachment(other);
        return otherAtt?.kind === "agent" && otherAtt.deviceId === att.deviceId && other.readyState === 1;
      });
    if (hasReplacement) return;

    this.rejectPendingFileLists(att.deviceId, "Agent disconnected before answering the file listing request.");
    await this.interruptFileTransfers(att, "Agent disconnected before the file transfer completed.");

    const now = isoNow();
    await this.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ? AND tenant_id = ?")
      .bind(now, att.deviceId, att.tenantId)
      .run();

    try {
      const interrupted = await this.env.DB.prepare(
        `UPDATE software_uninstall_operations
            SET status = 'interrupted', message = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE tenant_id = ? AND device_id = ? AND status IN ('queued', 'dispatched', 'running')
          RETURNING id`,
      )
        .bind("Agent disconnected before reporting software uninstall completion.", now, now, att.tenantId, att.deviceId)
        .all<{ id: string }>();
      for (const operation of interrupted.results ?? []) {
        this.broadcast(att.tenantId, {
          type: "software.uninstall",
          operationId: operation.id,
          deviceId: att.deviceId,
        });
      }
    } catch (error) {
      console.warn("Gateway: failed to interrupt software uninstall operations on disconnect", error);
    }

    this.broadcast(att.tenantId, { type: "device.presence", deviceId: att.deviceId, online: false, at: now });
  }

  private async interruptFileTransfers(att: AgentAttachment, message: string): Promise<void> {
    const now = isoNow();
    try {
      const interruptedFiles = await this.env.DB.prepare(
        `UPDATE device_file_transfers
            SET status = 'interrupted', message = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE tenant_id = ? AND device_id = ? AND status IN ('queued', 'dispatched', 'running')
          RETURNING id, r2_key`,
      )
        .bind(message, now, now, att.tenantId, att.deviceId)
        .all<{ id: string; r2_key: string | null }>();
      for (const transfer of interruptedFiles.results ?? []) {
        if (transfer.r2_key) await this.env.OUTPUTS.delete(transfer.r2_key).catch(() => undefined);
      }
      if ((interruptedFiles.results ?? []).length > 0) {
        await this.env.DB.prepare(
          `UPDATE device_file_transfers SET r2_key = NULL
            WHERE tenant_id = ? AND device_id = ? AND status = 'interrupted' AND r2_key IS NOT NULL`,
        )
          .bind(att.tenantId, att.deviceId)
          .run();
      }
    } catch (error) {
      console.warn("Gateway: failed to interrupt file transfers on disconnect", error);
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.warn("Gateway: websocket error", error);
    try {
      ws.close(1011, "websocket error");
    } catch {
      // ignore
    }
  }

  private attachment(ws: WebSocket): Attachment | null {
    try {
      return (ws.deserializeAttachment() as Attachment | null) ?? null;
    } catch {
      return null;
    }
  }

  private broadcast(tenantId: string, event: GatewayEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att?.kind !== "console" || att.tenantId !== tenantId || ws.readyState !== 1) continue;
      try {
        ws.send(payload);
      } catch {
        // Dead console sockets are cleaned up by their close handler.
      }
    }
  }

  private async getJobRow(jobId: string): Promise<JobRow | null> {
    return (
      (await this.env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(jobId).first<JobRow>()) ?? null
    );
  }

  private async reloadJob(jobId: string): Promise<JobView | null> {
    const row = await this.getJobRow(jobId);
    return row ? await decryptJobRow(this.env, row) : null;
  }

  private async handleHello(att: AgentAttachment, msg: AgentHelloMessage, ws: WebSocket): Promise<void> {
    const now = isoNow();
    const current = this.attachment(ws);
    const base = current?.kind === "agent" ? current : att;
    ws.serializeAttachment({
      ...base,
      agentVersion: msg.agentVersion,
      protocolVersion: msg.protocolVersion,
      lastPingAt: undefined,
      lastPongAt: undefined,
    });
    const lanIp = msg.capabilities.lanIp?.trim() || null;
    await this.env.DB.prepare(
      `UPDATE devices
          SET agent_version = ?, hostname = ?, os = ?, os_version = ?, arch = ?, protocol_version = ?,
              capabilities = ?, lan_ip = COALESCE(?, lan_ip), last_seen_at = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(
        msg.agentVersion,
        msg.hostname,
        msg.os,
        msg.capabilities.osVersion ?? null,
        msg.arch,
        msg.protocolVersion,
        JSON.stringify(msg.capabilities),
        lanIp,
        now,
        now,
        att.deviceId,
        att.tenantId,
      )
      .run();

    try {
      // Device OS/build changes can alter smart group membership, so reconcile
      // policy-sourced software rows before computing the desired manifest.
      await reconcileSoftwarePolicies(this.env, att.tenantId);
    } catch (error) {
      console.error("Gateway: failed to reconcile software policies on hello", error);
    }

    try {
      await this.refreshAndPushSoftware(att, ws);
    } catch (error) {
      console.error("Gateway: failed to push initial software state", error);
    }

    try {
      await this.pushMonitoringPolicy(att, ws);
    } catch (error) {
      console.error("Gateway: failed to push monitoring policy", error);
    }
  }

  /** Record a liveness pong and throttle D1 last_seen writes to once per 5 min. */
  private async handlePong(att: AgentAttachment, ws: WebSocket, _msg: AgentPongMessage): Promise<void> {
    const now = isoNow();
    const current = this.attachment(ws);
    const base = current?.kind === "agent" ? current : att;
    const lastWriteMs = Date.parse(base.lastSeenWriteAt ?? "");
    const shouldWrite =
      !Number.isFinite(lastWriteMs) || Date.now() - lastWriteMs >= AGENT_LAST_SEEN_WRITE_INTERVAL_MS;
    ws.serializeAttachment({
      ...base,
      lastPongAt: now,
      ...(shouldWrite ? { lastSeenWriteAt: now } : {}),
    });
    if (!shouldWrite) return;
    try {
      await this.env.DB.prepare(
        "UPDATE devices SET last_seen_at = ? WHERE id = ? AND tenant_id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)",
      )
        .bind(now, att.deviceId, att.tenantId, now)
        .run();
    } catch (error) {
      console.warn("Gateway: failed to refresh device last_seen_at on pong", error);
    }
  }

  /** Persist the agent's automatic update diagnostics for the device page. */
  private async handleAgentUpdateStatus(att: AgentAttachment, msg: AgentUpdateStatusMessage): Promise<void> {
    const latest = msg.latestVersion?.trim().slice(0, 64) || null;
    const message = msg.message?.trim().slice(0, 500) || null;
    const checkedAt =
      msg.checkedAt && Number.isFinite(Date.parse(msg.checkedAt))
        ? new Date(msg.checkedAt).toISOString()
        : isoNow();
    try {
      await this.env.DB.prepare(
        `UPDATE devices
            SET agent_update_status = ?, agent_update_latest_version = ?,
                agent_update_message = ?, agent_update_checked_at = ?
          WHERE id = ? AND tenant_id = ?`,
      )
        .bind(msg.status, latest, message, checkedAt, att.deviceId, att.tenantId)
        .run();
    } catch (error) {
      console.warn("Gateway: failed to store agent update status", error);
    }
  }

  private async pushMonitoringPolicy(att: AgentAttachment, ws: WebSocket): Promise<void> {
    const policy = await loadAgentMonitoringPolicy(this.env, att.tenantId, att.deviceId);
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: "monitoring_policy", policy }));
  }

  /** Push the current monitoring policy and targeted checks to every connected agent in a tenant. */
  async refreshMonitoringPolicy(tenantId: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att?.kind !== "agent" || att.tenantId !== tenantId || ws.readyState !== 1) continue;
      try {
        const policy = await loadAgentMonitoringPolicy(this.env, tenantId, att.deviceId);
        ws.send(JSON.stringify({ type: "monitoring_policy", policy }));
      } catch {
        // Closed sockets are cleaned up by their close handler.
      }
    }
  }

  private async getSoftwareRelease(appId: string): Promise<SoftwareReleaseRow | null> {
    return (
      (await this.env.DB.prepare("SELECT * FROM software_releases WHERE app_id = ?")
        .bind(appId)
        .first<SoftwareReleaseRow>()) ?? null
    );
  }

  /**
   * Ensure auto-install apps (PowerShell 7) are desired, retarget eligible
   * desired apps to the latest release according to staged rollout delays, and
   * push the eligible manifest to the agent. Ineligible (staged) apps are
   * withheld from the manifest until their delay elapses.
   */
  private async refreshAndPushSoftware(att: AgentAttachment, ws: WebSocket): Promise<void> {
    const now = isoNow();
    const nowMs = Date.parse(now);

    for (const definition of autoInstallApps()) {
      const release = await this.getSoftwareRelease(definition.id);
      if (!release) continue;
      await this.env.DB.prepare(
        `INSERT OR IGNORE INTO device_software
           (tenant_id, device_id, app_id, target_version, status, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 'auto', ?, ?)`,
      )
        .bind(att.tenantId, att.deviceId, definition.id, release.version, now, now)
        .run();
    }

    const joined = await this.env.DB.prepare(
      `SELECT ds.*, sr.version AS release_version, sr.download_url, sr.sha256,
              sr.updated_at AS release_updated_at
         FROM device_software ds
         JOIN software_releases sr ON sr.app_id = ds.app_id
        WHERE ds.tenant_id = ? AND ds.device_id = ?
        ORDER BY ds.app_id`,
    )
      .bind(att.tenantId, att.deviceId)
      .all<DeviceSoftwareJoinedRow>();

    const rows = joined.results ?? [];
    const eligibleRows: DeviceSoftwareJoinedRow[] = [];
    for (const row of rows) {
      const eligible = isSoftwareRolloutEligible(
        nowMs,
        row.release_updated_at,
        Number(row.rollout_delay_hours ?? 0),
        row.rollout_not_before_at,
      );
      if (!eligible) continue;

      if (row.target_version !== row.release_version || row.rollout_not_before_at) {
        await this.env.DB.prepare(
          `UPDATE device_software
              SET target_version = ?, rollout_not_before_at = NULL, updated_at = ?
            WHERE tenant_id = ? AND device_id = ? AND app_id = ?`,
        )
          .bind(row.release_version, now, att.tenantId, att.deviceId, row.app_id)
          .run();
        row.target_version = row.release_version;
        row.rollout_not_before_at = null;
        row.updated_at = now;
        this.broadcast(att.tenantId, { type: "software.update", software: rowToSoftwareView(row) });
      }
      eligibleRows.push(row);

      if (
        (row.status === "installed" || row.status === "reboot_required") &&
        (!row.installed_version || compareVersions(row.installed_version, row.release_version) < 0)
      ) {
        await this.env.DB.prepare(
          "UPDATE device_software SET status = 'update_available', message = NULL, updated_at = ? WHERE tenant_id = ? AND device_id = ? AND app_id = ?",
        )
          .bind(now, att.tenantId, att.deviceId, row.app_id)
          .run();
        row.status = "update_available";
        row.message = null;
        row.updated_at = now;
        this.broadcast(att.tenantId, { type: "software.update", software: rowToSoftwareView(row) });
      }
    }

    const customManifests = new Map<string, CustomPackageManifestRow>();
    if (eligibleRows.some((row) => !getSoftwareDefinition(row.app_id))) {
      const customRows = await this.env.DB.prepare(
        `SELECT p.id AS package_id, p.name AS package_name, p.publisher, p.description, p.detection_name,
                p.signer_contains, v.id AS version_id, v.version, v.installer_type, v.install_args, v.sha256
           FROM software_packages p
           JOIN software_package_versions v ON v.package_id = p.id AND v.tenant_id = p.tenant_id
          WHERE p.tenant_id = ?`,
      )
        .bind(att.tenantId)
        .all<CustomPackageManifestRow>();
      for (const item of customRows.results ?? []) {
        customManifests.set(`${item.package_id}\u0000${item.version}`, item);
      }
    }

    const apps: SoftwareApp[] = [];
    for (const row of eligibleRows) {
      const definition = getSoftwareDefinition(row.app_id);
      if (definition) {
        apps.push({
          appId: definition.id,
          name: definition.name,
          version: row.release_version,
          downloadUrl: row.download_url,
          installerType: definition.installerType,
          installArgs: definition.installArgs,
          ...(definition.detectionPattern ? { detectionPattern: definition.detectionPattern } : {}),
          ...(definition.executable ? { executable: definition.executable } : {}),
          ...(definition.signerContains ? { signerContains: definition.signerContains } : {}),
          sha256: row.sha256,
        });
        continue;
      }
      const custom = customManifests.get(`${row.app_id}\u0000${row.release_version}`);
      if (!custom || !row.download_url.startsWith("/api/software/packages/versions/")) continue;
      const origin = (this.env.AGENT_ORIGIN ?? this.env.BETTER_AUTH_URL ?? "").trim().replace(/\/+$/, "");
      if (!origin) {
        console.warn("Gateway: cannot build custom package download URL (missing AGENT_ORIGIN)");
        continue;
      }
      const token = await mintSoftwareDownloadToken(this.env.REALTIME_TICKET_SECRET, {
        versionId: custom.version_id,
        tenantId: att.tenantId,
        deviceId: att.deviceId,
      });
      apps.push({
        appId: custom.package_id,
        name: custom.package_name,
        version: row.release_version,
        downloadUrl: `${origin}${row.download_url}?token=${encodeURIComponent(token)}`,
        installerType: custom.installer_type === "exe" ? "exe" : "msi",
        installArgs: custom.install_args ?? "",
        detectionNameContains: custom.detection_name,
        ...(custom.signer_contains ? { signerContains: custom.signer_contains } : {}),
        sha256: custom.sha256,
      });
    }

    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: "software", apps }));
  }

  private async handleSoftwareStatus(att: AgentAttachment, msg: SoftwareStatusMessage): Promise<void> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM device_software WHERE tenant_id = ? AND device_id = ? AND app_id = ?",
    )
      .bind(att.tenantId, att.deviceId, msg.appId)
      .first<DeviceSoftwareRow>();
    if (!row) return;

    const now = isoNow();
    let status = row.status;
    let installed = msg.installedVersion?.trim() || row.installed_version;
    let progress = row.progress;
    let message = row.message;
    let updatedAt = now;
    const matchesTarget = msg.targetVersion === row.target_version;

    switch (msg.phase) {
      case "downloading":
      case "verifying":
      case "installing":
        if (matchesTarget) {
          status = msg.phase;
          if (msg.progress !== undefined) progress = msg.progress;
          if (msg.phase === "downloading") message = "Downloading installer…";
          else if (msg.phase === "verifying") message = "Verifying installer…";
          else {
            message = "Installing…";
            progress = null;
          }
        } else {
          updatedAt = row.updated_at;
        }
        break;
      case "failed":
        if (matchesTarget) {
          status = "failed";
          message = msg.message ?? "Installation failed";
          progress = null;
        } else {
          updatedAt = row.updated_at;
        }
        break;
      case "installed":
        progress = 100;
        if (installed && compareVersions(installed, row.target_version) >= 0) {
          status = "installed";
          message = msg.message ?? null;
        } else if (installed) {
          status = "update_available";
          message = msg.message ?? null;
        } else {
          updatedAt = row.updated_at;
        }
        break;
      case "reboot_required":
        status = "reboot_required";
        progress = 100;
        message = msg.message ?? "Reboot required to complete installation";
        break;
    }

    await this.env.DB.prepare(
      `UPDATE device_software
          SET installed_version = ?, status = ?, progress = ?, message = ?, updated_at = ?
        WHERE tenant_id = ? AND device_id = ? AND app_id = ?`,
    )
      .bind(installed, status, progress, message, updatedAt, att.tenantId, att.deviceId, msg.appId)
      .run();

    const fresh = await this.env.DB.prepare(
      "SELECT * FROM device_software WHERE tenant_id = ? AND device_id = ? AND app_id = ?",
    )
      .bind(att.tenantId, att.deviceId, msg.appId)
      .first<DeviceSoftwareRow>();
    if (fresh) this.broadcast(att.tenantId, { type: "software.update", software: rowToSoftwareView(fresh) });
  }

  private async handleSoftwareUninstallStatus(
    att: AgentAttachment,
    msg: SoftwareUninstallStatusMessage,
  ): Promise<void> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM software_uninstall_operations WHERE id = ? AND tenant_id = ?",
    )
      .bind(msg.operationId, att.tenantId)
      .first<SoftwareUninstallOperationRow>();
    if (!row || row.device_id !== att.deviceId) return;
    if (row.status === "succeeded" || row.status === "failed" || row.status === "verification_failed" || row.status === "interrupted" || row.status === "cancelled") {
      return;
    }

    const now = isoNow();
    if (msg.status === "running") {
      await this.env.DB.prepare(
        `UPDATE software_uninstall_operations
            SET status = 'running', stage = ?, message = ?, started_at = COALESCE(started_at, ?),
                dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?
          WHERE id = ? AND tenant_id = ? AND device_id = ?
            AND status IN ('queued', 'dispatched', 'running')`,
      )
        .bind(msg.stage || row.stage, msg.message ?? row.message, now, now, now, row.id, row.tenant_id, row.device_id)
        .run();
      this.broadcast(att.tenantId, { type: "software.uninstall", operationId: row.id, deviceId: row.device_id });
      return;
    }

    const terminalStatus = msg.status;
    await this.env.DB.prepare(
      `UPDATE software_uninstall_operations
          SET status = ?, stage = ?, message = ?, removed = ?, reboot_required = ?,
              started_at = COALESCE(started_at, ?), dispatched_at = COALESCE(dispatched_at, ?),
              completed_at = COALESCE(completed_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND device_id = ?
          AND status IN ('queued', 'dispatched', 'running')`,
    )
      .bind(
        terminalStatus,
        msg.stage || terminalStatus,
        msg.message ?? null,
        msg.removed ? 1 : 0,
        msg.rebootRequired ? 1 : 0,
        now,
        now,
        now,
        now,
        row.id,
        row.tenant_id,
        row.device_id,
      )
      .run();

    this.broadcast(att.tenantId, { type: "software.uninstall", operationId: row.id, deviceId: row.device_id });
    try {
      await this.env.DB.prepare(
        `INSERT INTO audit_events
           (id, tenant_id, actor_user_id, action, target_type, target_id, metadata_json, created_at)
         VALUES (?, ?, NULL, ?, 'software_uninstall_operation', ?, ?, ?)`,
      )
        .bind(
          `aud_${crypto.randomUUID()}`,
          att.tenantId,
          terminalStatus === "succeeded" ? "software.uninstall_succeeded" : "software.uninstall_failed",
          row.id,
          await sealText(
            this.env,
            JSON.stringify({
              operationId: row.id,
              deviceId: row.device_id,
              inventoryId: row.inventory_id,
              displayName: row.display_name,
              status: terminalStatus,
              stage: msg.stage || terminalStatus,
              removed: Boolean(msg.removed),
              rebootRequired: Boolean(msg.rebootRequired),
              message: msg.message ?? null,
            }),
          ),
          now,
        )
        .run();
    } catch (error) {
      console.warn("Gateway: failed to audit software uninstall completion", error);
    }
  }

  private async handleAck(row: JobRow, phase: "received" | "started", at: string, engine?: string): Promise<void> {
    if (isTerminal(row.status)) return;
    const now = isoNow();
    const eventAt = Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : now;

    if (phase === "received") {
      await this.env.DB.prepare(
        `UPDATE jobs
            SET status = CASE WHEN status IN ('queued', 'dispatched') THEN 'received' ELSE status END,
                acked_at = COALESCE(acked_at, ?),
                dispatched_at = COALESCE(dispatched_at, ?)
          WHERE id = ? AND tenant_id = ? AND device_id = ?`,
      )
        .bind(eventAt, eventAt, row.id, row.tenant_id, row.device_id)
        .run();
    } else {
      await this.env.DB.prepare(
        `UPDATE jobs
            SET status = 'running',
                acked_at = COALESCE(acked_at, ?),
                started_at = COALESCE(started_at, ?),
                dispatched_at = COALESCE(dispatched_at, ?),
                engine_used = COALESCE(engine_used, ?)
          WHERE id = ? AND tenant_id = ? AND device_id = ?
            AND status NOT IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'delivery_failed')`,
      )
        .bind(eventAt, eventAt, eventAt, engine ?? null, row.id, row.tenant_id, row.device_id)
        .run();
    }

    const job = await this.reloadJob(row.id);
    if (job) this.broadcast(job.tenantId, { type: "job.update", job });
  }

  private async handleExit(row: JobRow, msg: AgentExitMessage): Promise<void> {
    if (isTerminal(row.status)) return;
    const now = isoNow();
    const status = msg.canceled ? "cancelled" : msg.timedOut ? "timed_out" : msg.exitCode === 0 ? "succeeded" : "failed";
    const error = msg.error ?? (msg.canceled ? "Canceled by operator" : msg.timedOut ? "Command timed out" : null);
    const cleanOutput = stripAnsi(msg.output);

    // Keep only a bounded preview in D1; store larger outputs in R2 so job
    // rows do not grow the control database.
    let output = cleanOutput;
    let outputR2Key: string | null = null;
    if (new TextEncoder().encode(cleanOutput).length > JOB_OUTPUT_PREVIEW_BYTES) {
      const key = `${row.tenant_id}/jobs/${row.id}.txt`;
      try {
        await this.env.OUTPUTS.put(key, await sealText(this.env, cleanOutput), {
          httpMetadata: { contentType: "text/plain; charset=utf-8" },
        });
        outputR2Key = key;
        output = truncateUtf8(cleanOutput, JOB_OUTPUT_PREVIEW_BYTES);
      } catch (putError) {
        console.warn("Gateway: failed to store full job output in R2; using bounded D1 output", putError);
        output = truncateUtf8(cleanOutput, MAX_OUTPUT_BYTES);
      }
    }
    output = await sealText(this.env, output);

    await this.env.DB.prepare(
      `UPDATE jobs
          SET status = ?, exit_code = ?, output = ?, output_r2_key = ?, error = ?, duration_ms = ?,
              completed_at = COALESCE(completed_at, ?),
              started_at = COALESCE(started_at, ?),
              acked_at = COALESCE(acked_at, ?),
              dispatched_at = COALESCE(dispatched_at, ?)
        WHERE id = ? AND tenant_id = ? AND device_id = ?`,
    )
      .bind(
        status,
        msg.exitCode,
        output,
        outputR2Key,
        error,
        msg.durationMs,
        now,
        now,
        now,
        now,
        row.id,
        row.tenant_id,
        row.device_id,
      )
      .run();

    const job = await this.reloadJob(row.id);
    if (job) this.broadcast(job.tenantId, { type: "job.exit", job });
  }

  private async markDeliveryFailed(jobId: string, tenantId: string, error: string): Promise<JobView | null> {
    const now = isoNow();
    await this.env.DB.prepare(
      `UPDATE jobs SET status = 'delivery_failed', error = ?, completed_at = ?, dispatched_at = COALESCE(dispatched_at, ?)
        WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched')`,
    )
      .bind(error, now, now, jobId, tenantId)
      .run();
    return this.reloadJob(jobId);
  }
}

function isTerminal(status: string): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled" ||
    status === "delivery_failed"
  );
}

function truncateUtf8(value: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(value);
  if (encoded.length <= maxBytes) return value;
  return new TextDecoder("utf-8", { fatal: false }).decode(encoded.slice(0, maxBytes)) + "\n… output truncated";
}
