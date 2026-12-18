import { gatewayEventSchema, type GatewayEvent } from "@rmm/protocol";
import { useEffect, useRef, useState } from "react";
import { mintRealtimeTicketFn } from "#/server/functions/devices";

/**
 * Opens an authenticated WebSocket to the gateway DO and keeps it alive with
 * capped exponential backoff. Each reconnect requests a fresh short-lived ticket.
 */
export function useGatewayEvents(onEvent: (event: GatewayEvent) => void): { connected: boolean } {
  const [connected, setConnected] = useState(false);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    let stopped = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const scheduleReconnect = () => {
      if (stopped) return;
      const base = Math.min(1000 * 2 ** attempt, 8000);
      attempt = Math.min(attempt + 1, 4);
      retryTimer = setTimeout(() => void connect(), base + Math.random() * 300);
    };

    async function connect(): Promise<void> {
      if (stopped) return;
      try {
        const { ticket, realtimeOrigin } = await mintRealtimeTicketFn();
        if (stopped) return;

        // Realtime WebSocket uses the machine/realtime origin (workers.dev in
        // production, localhost in dev) so zone security rules cannot interrupt it.
        const base = new URL(realtimeOrigin || window.location.origin, window.location.origin);
        const scheme = base.protocol === "https:" ? "wss" : "ws";
        const ws = new WebSocket(`${scheme}://${base.host}/realtime/connect`, [
          "rmm.v1",
          `rmm.ticket.${ticket}`,
        ]);
        socket = ws;

        ws.onopen = () => {
          if (stopped) return;
          attempt = 0;
          setConnected(true);
        };
        ws.onmessage = (message) => {
          try {
            const parsed = gatewayEventSchema.safeParse(JSON.parse(String(message.data)));
            if (parsed.success) onEventRef.current(parsed.data);
          } catch {
            // Ignore non-protocol frames.
          }
        };
        ws.onclose = () => {
          if (socket === ws) socket = null;
          if (stopped) return;
          setConnected(false);
          scheduleReconnect();
        };
        ws.onerror = () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        };
      } catch {
        if (stopped) return;
        setConnected(false);
        scheduleReconnect();
      }
    }

    void connect();

    return () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      try {
        socket?.close();
      } catch {
        // ignore
      }
    };
  }, []);

  return { connected };
}
