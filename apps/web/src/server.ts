import handler from "@tanstack/react-start/server-entry";
import { handleAgentApi, handleRealtimeConnect } from "#/server/gateway/agent-api";
import { refreshSoftwareCatalogAndNotify } from "#/server/software/sync";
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

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      refreshSoftwareCatalogAndNotify(env)
        .then((result) => {
          console.log("software catalog sync", JSON.stringify(result));
        })
        .catch((error) => {
          console.error("software catalog sync failed", error);
        }),
    );
  },
} satisfies ExportedHandler<Env>;
