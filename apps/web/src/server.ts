import handler from "@tanstack/react-start/server-entry";
import { handleAgentApi, handleRealtimeConnect } from "#/server/gateway/agent-api";
export { Gateway } from "#/server/gateway/do";

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/agent/v1/")) {
      const env = (await import("cloudflare:workers")).env;
      return handleAgentApi(request, env);
    }
    if (url.pathname === "/realtime/connect") {
      const env = (await import("cloudflare:workers")).env;
      return handleRealtimeConnect(request, env);
    }

    // TanStack Start reads its own bindings from cloudflare:workers.
    return handler.fetch(request);
  },
} satisfies ExportedHandler<Env>;
