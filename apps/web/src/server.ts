import handler from "@tanstack/react-start/server-entry";
import {
  handleAgentApi,
  handleAgentRemoteConnect,
  handleRealtimeConnect,
  handleRemoteViewerConnect,
  handleTerminalConnect,
} from "#/server/gateway/agent-api";
import { runMonitoringTick } from "#/server/monitoring/tick";
import { runPatchTick } from "#/server/patches/tick";
import { refreshSoftwareCatalogAndNotify } from "#/server/software/sync";
export { Gateway } from "#/server/gateway/do";
export { RemoteSession } from "#/server/gateway/remote-session";

const CATALOG_CRON = "23 */6 * * *";

function withSecurityHeaders(response: Response, request: Request): Response {
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  if (new URL(request.url).protocol === "https:") {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/agent/v1/remote/connect") {
      const env = (await import("cloudflare:workers")).env;
      return handleAgentRemoteConnect(request, env);
    }
    if (url.pathname.startsWith("/agent/v1/")) {
      const env = (await import("cloudflare:workers")).env;
      return handleAgentApi(request, env);
    }
    if (url.pathname === "/realtime/connect") {
      const env = (await import("cloudflare:workers")).env;
      return handleRealtimeConnect(request, env);
    }
    if (url.pathname === "/remote/connect") {
      const env = (await import("cloudflare:workers")).env;
      return handleRemoteViewerConnect(request, env);
    }
    if (url.pathname === "/terminal/connect") {
      const env = (await import("cloudflare:workers")).env;
      return handleTerminalConnect(request, env);
    }

    // TanStack Start reads its own bindings from cloudflare:workers.
    const response = await handler.fetch(request);
    return withSecurityHeaders(response, request);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === CATALOG_CRON) {
      ctx.waitUntil(
        refreshSoftwareCatalogAndNotify(env)
          .then((result) => {
            console.log("software catalog sync", JSON.stringify(result));
          })
          .catch((error) => {
            console.error("software catalog sync failed", error);
          }),
      );
      return;
    }
    ctx.waitUntil(
      runMonitoringTick(env)
        .then((result) => {
          console.log("monitoring tick", JSON.stringify(result));
        })
        .catch((error) => {
          console.error("monitoring tick failed", error);
        }),
    );
    ctx.waitUntil(
      runPatchTick(env)
        .then((result) => {
          if (result.dispatched || result.markedWaiting || result.markedMissed || result.markedInterrupted) {
            console.log("patch tick", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("patch tick failed", error);
        }),
    );
  },
} satisfies ExportedHandler<Env>;
