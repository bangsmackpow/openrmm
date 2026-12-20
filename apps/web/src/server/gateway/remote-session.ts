import { DurableObject } from "cloudflare:workers";
import { isoNow } from "./shared";

type RelayRole = "server" | "viewer";

interface SocketLike extends WebSocket {
  accept(): void;
}

const MAX_PENDING_SERVER_BYTES = 256 * 1024;

/**
 * One Durable Object instance per remote-access session. It relays raw RFB
 * bytes over binary WebSockets between the on-demand GoVNC server process on
 * the endpoint and the operator's GoVNC viewer. Nothing is persisted besides
 * session state transitions; the socket handlers intentionally use the standard
 * WebSocket API so the relay stays alive only for the session's lifetime.
 */
export class RemoteSession extends DurableObject<Env> {
  private serverSocket: WebSocket | null = null;
  private viewerSocket: WebSocket | null = null;
  private pendingServerMessages: Array<string | ArrayBuffer> = [];
  private pendingServerBytes = 0;
  private sessionId: string | null = null;
  private ending = false;

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const role = request.headers.get("x-rmm-remote-role") as RelayRole | null;
    const sessionId = request.headers.get("x-rmm-session-id")?.trim();
    if ((role !== "server" && role !== "viewer") || !sessionId) {
      return new Response("Missing remote session context", { status: 400 });
    }
    this.sessionId = sessionId;
    this.ending = false;

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1] as SocketLike;
    server.accept();

    if (role === "server") {
      await this.attachServer(server, sessionId);
    } else {
      await this.attachViewer(server, sessionId);
    }
    const protocol = request.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
    const responseHeaders = new Headers();
    if (protocol) responseHeaders.set("Sec-WebSocket-Protocol", protocol);
    return new Response(null, { status: 101, webSocket: client, headers: responseHeaders });
  }

  private async attachServer(socket: WebSocket, sessionId: string): Promise<void> {
    if (this.serverSocket) {
      try {
        this.serverSocket.close(4001, "replaced");
      } catch {
        // ignore
      }
    }
    this.serverSocket = socket;
    this.pendingServerMessages = [];
    this.pendingServerBytes = 0;

    socket.addEventListener("message", (event: MessageEvent) => {
      if (this.ending) return;
      const data = event.data as string | ArrayBuffer;
      if (this.viewerSocket && this.viewerSocket.readyState === 1) {
        try {
          this.viewerSocket.send(data);
        } catch {
          // viewer close handler ends the session
        }
        return;
      }
      const size = typeof data === "string" ? data.length : data.byteLength;
      if (this.pendingServerBytes + size > MAX_PENDING_SERVER_BYTES) {
        this.closeSocket(socket);
        void this.finish("failed", "Server sent too much data before the viewer connected.");
        return;
      }
      this.pendingServerMessages.push(data);
      this.pendingServerBytes += size;
    });
    const onClose = () => {
      if (this.serverSocket === socket) this.serverSocket = null;
      if (!this.ending) void this.finish("ended", "Server disconnected.");
    };
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onClose);

    await this.updateStatus("starting", sessionId);
    await this.armExpiry(sessionId);
  }

  private async armExpiry(sessionId: string): Promise<void> {
    try {
      const row = await this.env.DB.prepare("SELECT expires_at FROM remote_sessions WHERE id = ?")
        .bind(sessionId)
        .first<{ expires_at: string }>();
      const expiresAt = row ? Date.parse(row.expires_at) : Date.now() + 30 * 60 * 1000;
      if (Number.isFinite(expiresAt)) {
        await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, expiresAt));
      }
    } catch (error) {
      console.warn("RemoteSession: failed to set expiry alarm", error);
    }
  }

  private async attachViewer(socket: WebSocket, sessionId: string): Promise<void> {
    if (this.viewerSocket) {
      try {
        this.viewerSocket.close(4002, "replaced by a newer viewer");
      } catch {
        // ignore
      }
    }
    this.viewerSocket = socket;

    const pending = this.pendingServerMessages;
    this.pendingServerMessages = [];
    this.pendingServerBytes = 0;
    for (const message of pending) {
      try {
        socket.send(message);
      } catch {
        break;
      }
    }

    socket.addEventListener("message", (event: MessageEvent) => {
      if (this.ending) return;
      if (this.serverSocket && this.serverSocket.readyState === 1) {
        try {
          this.serverSocket.send(event.data as string | ArrayBuffer);
        } catch {
          // server close handler ends the session
        }
      }
    });
    const onClose = () => {
      if (this.viewerSocket === socket) this.viewerSocket = null;
      if (!this.ending) {
        // Closing the server socket makes GoVNCServer exit immediately.
        this.closeSocket(this.serverSocket);
        void this.finish("ended", "Viewer disconnected.");
      }
    };
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onClose);

    const now = isoNow();
    await this.env.DB.prepare(
      `UPDATE remote_sessions
          SET status = 'active', started_at = COALESCE(started_at, ?)
        WHERE id = ? AND status NOT IN ('ended', 'expired', 'failed')`,
    )
      .bind(now, sessionId)
      .run();

    await this.armExpiry(sessionId);
  }

  private async updateStatus(status: string, sessionId: string): Promise<void> {
    try {
      await this.env.DB.prepare(
        `UPDATE remote_sessions
            SET status = CASE WHEN status IN ('ended', 'expired', 'failed') THEN status ELSE ? END
          WHERE id = ?`,
      )
        .bind(status, sessionId)
        .run();
    } catch (error) {
      console.warn("RemoteSession: status update failed", error);
    }
  }

  private closeSocket(socket: WebSocket | null): void {
    if (!socket) return;
    try {
      if (socket.readyState === 1 || socket.readyState === 2) socket.close(1000, "session ended");
    } catch {
      // ignore
    }
  }

  private async finish(status: string, reason: string): Promise<void> {
    if (this.ending) return;
    this.ending = true;
    const sessionId = this.sessionId;
    const server = this.serverSocket;
    const viewer = this.viewerSocket;
    this.serverSocket = null;
    this.viewerSocket = null;
    this.pendingServerMessages = [];
    this.pendingServerBytes = 0;
    this.closeSocket(server);
    this.closeSocket(viewer);
    try {
      await this.ctx.storage.deleteAlarm();
    } catch {
      // ignore
    }
    if (sessionId) {
      const now = isoNow();
      try {
        await this.env.DB.prepare(
          `UPDATE remote_sessions
              SET status = CASE WHEN status IN ('ended', 'expired', 'failed') THEN status ELSE ? END,
                  ended_at = COALESCE(ended_at, ?),
                  ended_reason = COALESCE(ended_reason, ?)
            WHERE id = ?`,
        )
          .bind(status, now, reason.slice(0, 300), sessionId)
          .run();
      } catch (error) {
        console.warn("RemoteSession: failed to record end state", error);
      }
    }
  }

  /** RPC: end a session (operator ended, replaced, cleanup) closing both sockets. */
  async endSession(sessionId: string, reason = "operator_ended"): Promise<void> {
    if (!this.sessionId) this.sessionId = sessionId;
    await this.finish("ended", reason);
  }

  /** RPC: current connection state for the portal status poll. */
  async status(): Promise<{ serverConnected: boolean; viewerConnected: boolean }> {
    return {
      serverConnected: Boolean(this.serverSocket && this.serverSocket.readyState === 1),
      viewerConnected: Boolean(this.viewerSocket && this.viewerSocket.readyState === 1),
    };
  }

  async alarm(): Promise<void> {
    await this.finish("expired", "Session expired.");
  }
}
