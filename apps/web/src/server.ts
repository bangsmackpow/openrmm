import handler from "@tanstack/react-start/server-entry";
import {
  handleAgentApi,
  handleAgentRemoteConnect,
  handleRealtimeConnect,
  handleRemoteViewerConnect,
  handleTerminalConnect,
} from "#/server/gateway/agent-api";
import { runMonitoringTick } from "#/server/monitoring/tick";
import { runPatchPolicyTick } from "#/server/patches/policy-tick";
import { runPatchTick } from "#/server/patches/tick";
import { runSecurityPostureTick } from "#/server/security/posture-tick";
import { runRetentionCleanup } from "#/server/security/retention";
import { refreshSoftwareCatalogAndNotify } from "#/server/software/sync";
import { handleDeviceFileBrowserRequest } from "#/server/files/routes";
import { reconcileDeviceFileTransfers } from "#/server/files/sweep";
import { handleSoftwarePackageDownload, handleSoftwarePackageUpload } from "#/server/software/package-routes";
import { runSoftwareTick } from "#/server/software/tick";
import { runScheduledReportsTick } from "#/server/reports/scheduled";
import { reconcileRemoteSessions } from "#/server/remote/sweep";
import { handleHealthRequest, runTrackedTick } from "#/server/observability/ticks";
import { runVulnerabilityTick } from "#/server/vulnerabilities/assess";
import { runThirdPartyTick } from "#/server/vulnerabilities/nvd";
export { Gateway } from "#/server/gateway/do";
export { RemoteSession } from "#/server/gateway/remote-session";

const CATALOG_CRON = "23 */6 * * *";
const THIRD_PARTY_CRON = "11 * * * *";
/** Older online agents (>=0.10.0, which support `rmm-agent update`) are nudged by cron. */
const MIN_AGENT_VERSION = "0.14.0";

function websocketOriginOf(value: string | undefined): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    return `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;
  } catch {
    return "";
  }
}

function contentSecurityPolicy(env: Env, request: Request): string {
  const connect = new Set<string>(["'self'"]);
  for (const raw of [env.AGENT_ORIGIN, env.BETTER_AUTH_URL]) {
    const value = (raw ?? "").trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      connect.add(url.origin);
      const ws = websocketOriginOf(url.origin);
      if (ws) connect.add(ws);
    } catch {
      // Ignore malformed optional origins.
    }
  }
  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline'",
    `connect-src ${[...connect].join(" ")}`,
    "worker-src 'self' blob:",
  ];
  if (new URL(request.url).protocol === "https:") directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

function withSecurityHeaders(response: Response, request: Request, env: Env): Response {
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  headers.set("Content-Security-Policy", contentSecurityPolicy(env, request));
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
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
    if (url.pathname === "/api/health" && request.method === "GET") {
      const workerEnv = (await import("cloudflare:workers")).env;
      return withSecurityHeaders(await handleHealthRequest(workerEnv), request, workerEnv);
    }
    if (url.pathname === "/api/software/packages/upload" && request.method === "POST") {
      const workerEnv = (await import("cloudflare:workers")).env;
      return withSecurityHeaders(await handleSoftwarePackageUpload(request, workerEnv), request, workerEnv);
    }
    if (
      url.pathname.startsWith("/api/software/packages/versions/") &&
      url.pathname.endsWith("/download") &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      const workerEnv = (await import("cloudflare:workers")).env;
      return withSecurityHeaders(await handleSoftwarePackageDownload(request, workerEnv), request, workerEnv);
    }
    if (url.pathname.startsWith("/api/devices/") && url.pathname.includes("/files/")) {
      const workerEnv = (await import("cloudflare:workers")).env;
      const handled = await handleDeviceFileBrowserRequest(request, workerEnv);
      if (handled) return withSecurityHeaders(handled, request, workerEnv);
    }

    // TanStack Start reads its own bindings from cloudflare:workers.
    const workerEnv = (await import("cloudflare:workers")).env;
    const response = await handler.fetch(request);
    return withSecurityHeaders(response, request, workerEnv);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === CATALOG_CRON) {
      ctx.waitUntil(
        runTrackedTick(env, "software-catalog", () => refreshSoftwareCatalogAndNotify(env))
          .then((result) => {
            console.log("software catalog sync", JSON.stringify(result));
          })
          .catch((error) => {
            console.error("software catalog sync failed", error);
          }),
      );
      ctx.waitUntil(
        runTrackedTick(env, "vulnerability-os", () => runVulnerabilityTick(env, { force: false }))
          .then((result) => {
            console.log(
              "vulnerability sync",
              JSON.stringify({
                releaseNumber: result.releaseNumber,
                advisoryCount: result.advisoryCount,
                evaluatedDevices: result.evaluatedDevices,
                findingsWritten: result.findingsWritten,
                errors: result.errors,
              }),
            );
          })
          .catch((error) => {
            console.error("vulnerability sync failed", error);
          }),
      );
      return;
    }
    if (controller.cron === THIRD_PARTY_CRON) {
      ctx.waitUntil(
        runTrackedTick(env, "third-party-nvd", () => runThirdPartyTick(env, { force: false, maxProducts: 1 }))
          .then((result) => {
            console.log(
              "third-party vulnerability sync",
              JSON.stringify({
                products: result.products,
                evaluatedDevices: result.evaluatedDevices,
                findingsWritten: result.findingsWritten,
                resolved: result.resolved,
                errors: result.errors,
              }),
            );
          })
          .catch((error) => {
            console.error("third-party vulnerability sync failed", error);
          }),
      );
      return;
    }
    const scheduledMs = Number.isFinite(controller.scheduledTime) ? controller.scheduledTime : Date.now();
    ctx.waitUntil(
      runTrackedTick(env, "monitoring", () => runMonitoringTick(env))
        .then((result) => {
          console.log("monitoring tick", JSON.stringify(result));
        })
        .catch((error) => {
          console.error("monitoring tick failed", error);
        }),
    );
    ctx.waitUntil(
      runTrackedTick(env, "agent-update-nudge", () =>
        env.GATEWAY.get(env.GATEWAY.idFromName("global")).nudgeOutdatedAgents(MIN_AGENT_VERSION),
      )
        .then((result) => {
          if (result.dispatched > 0) {
            console.log("agent update nudge", JSON.stringify({ minVersion: MIN_AGENT_VERSION, ...result }));
          }
        })
        .catch((error) => {
          console.error("agent update nudge failed", error);
        }),
    );
    ctx.waitUntil(
      runTrackedTick(env, "patch", () => runPatchTick(env))
        .then((result) => {
          if (result.dispatched || result.markedWaiting || result.markedMissed || result.markedInterrupted) {
            console.log("patch tick", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("patch tick failed", error);
        }),
    );
    ctx.waitUntil(
      runTrackedTick(env, "patch-policy", () => runPatchPolicyTick(env))
        .then((result) => {
          if (result.dispatched > 0) console.log("patch policy tick", JSON.stringify(result));
        })
        .catch((error) => {
          console.error("patch policy tick failed", error);
        }),
    );
    ctx.waitUntil(
      runTrackedTick(env, "software", () => runSoftwareTick(env))
        .then((result) => {
          if (result.markedInterrupted > 0 || result.rolloutPromoted > 0) {
            console.log("software tick", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("software tick failed", error);
        }),
    );
    ctx.waitUntil(
      runTrackedTick(env, "scheduled-reports", () => runScheduledReportsTick(env, scheduledMs))
        .then((result) => {
          if (result.sent > 0 || result.failed > 0) {
            console.log("scheduled reports tick", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("scheduled reports tick failed", error);
        }),
    );
    ctx.waitUntil(
      runTrackedTick(env, "remote-sessions", () => reconcileRemoteSessions(env, scheduledMs))
        .then((result) => {
          if (result.expired > 0 || result.startupFailed > 0) {
            console.log("remote session sweep", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("remote session sweep failed", error);
        }),
    );
    ctx.waitUntil(
      runTrackedTick(env, "device-files", () => reconcileDeviceFileTransfers(env, scheduledMs))
        .then((result) => {
          if (result.expired > 0 || result.cleaned > 0) {
            console.log("device file sweep", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("device file sweep failed", error);
        }),
    );
    if (new Date(scheduledMs).getUTCMinutes() % 5 === 0) {
      ctx.waitUntil(
        runTrackedTick(env, "security-posture", () => runSecurityPostureTick(env, scheduledMs))
          .then((result) => {
            if (result.patchOverdueDevices || result.vulnerabilitySlaDevices || result.resolvedAlerts) {
              console.log("security posture tick", JSON.stringify(result));
            }
          })
          .catch((error) => {
            console.error("security posture tick failed", error);
          }),
      );
    }
    if (new Date(scheduledMs).getUTCMinutes() === 17) {
      ctx.waitUntil(
        runTrackedTick(env, "retention", () => runRetentionCleanup(env))
          .then((result) => {
            if (
              result.jobs ||
              result.auditEvents ||
              result.rateLimitRows ||
              result.sessions ||
              result.verifications
            ) {
              console.log("retention cleanup", JSON.stringify(result));
            }
          })
          .catch((error) => {
            console.error("retention cleanup failed", error);
          }),
      );
    }
  },
} satisfies ExportedHandler<Env>;
