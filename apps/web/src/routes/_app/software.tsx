import { createFileRoute } from "@tanstack/react-router";
import {
  Check,
  CircleAlert,
  Download,
  Flame,
  Globe,
  LoaderCircle,
  RefreshCw,
  SquareTerminal,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { friendlyError, formatRelativeTime } from "#/lib/format";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import {
  deploySoftwareFn,
  getSoftwarePageFn,
  refreshSoftwareCatalogFn,
  type SoftwareAppView,
  type SoftwareDeploymentView,
} from "#/server/functions/software";

export const Route = createFileRoute("/_app/software")({
  loader: () => getSoftwarePageFn(),
  component: SoftwarePage,
});

const ACTIVE_STATUSES = new Set(["pending", "downloading", "verifying", "installing"]);

function isActive(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

function statusLabel(deployment: SoftwareDeploymentView): string {
  switch (deployment.status) {
    case "pending":
      return "Queued";
    case "downloading":
      return deployment.progress !== null ? `Downloading ${deployment.progress}%` : "Downloading";
    case "verifying":
      return "Verifying";
    case "installing":
      return "Installing";
    case "installed":
      return "Installed";
    case "update_available":
      return "Update available";
    case "failed":
      return "Failed";
    case "reboot_required":
      return "Reboot required";
    default:
      return deployment.status;
  }
}

function statusBadgeClass(status: string): string {
  if (status === "installed") return "badge badge-ok";
  if (status === "failed") return "badge badge-fail";
  if (status === "update_available" || status === "reboot_required") return "badge badge-warn";
  if (isActive(status)) return "badge badge-run";
  return "badge badge-muted";
}

function versionLine(deployment: SoftwareDeploymentView): string {
  const installed = deployment.installedVersion;
  const target = deployment.targetVersion;
  if (!installed) return `Not installed → v${target}`;
  if (installed === target) return `v${installed}`;
  if (deployment.status === "update_available" || isActive(deployment.status)) {
    return `v${installed} → v${target}`;
  }
  return `v${installed}`;
}

function AppIcon({ appId }: { appId: string }) {
  if (appId === "chrome") {
    return (
      <span className="grid h-9 w-9 flex-none place-items-center rounded-xl border border-amber-400/25 bg-amber-400/10 text-amber-300">
        <Globe className="h-4.5 w-4.5" />
      </span>
    );
  }
  if (appId === "firefox") {
    return (
      <span className="grid h-9 w-9 flex-none place-items-center rounded-xl border border-orange-400/25 bg-orange-400/10 text-orange-300">
        <Flame className="h-4.5 w-4.5" />
      </span>
    );
  }
  return (
    <span className="grid h-9 w-9 flex-none place-items-center rounded-xl border border-brand-400/25 bg-brand-400/10 text-brand-300">
      <SquareTerminal className="h-4.5 w-4.5" />
    </span>
  );
}

function SoftwarePage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState(initial);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [deploying, setDeploying] = useState<string | null>(null);
  const [deployErrors, setDeployErrors] = useState<Record<string, string>>({});
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const scheduledRefresh = useRef<number | null>(null);

  async function refreshPage(showError = false) {
    try {
      const next = await getSoftwarePageFn();
      setData(next);
    } catch (cause) {
      if (showError) {
        setSyncNotice({ tone: "error", text: friendlyError(cause) });
      }
    }
  }

  function scheduleRefresh() {
    if (scheduledRefresh.current) return;
    scheduledRefresh.current = window.setTimeout(() => {
      scheduledRefresh.current = null;
      void refreshPage();
    }, 300);
  }

  useEffect(() => {
    setHydrated(true);
    const timer = window.setInterval(() => void refreshPage(), 5000);
    return () => {
      window.clearInterval(timer);
      if (scheduledRefresh.current) window.clearTimeout(scheduledRefresh.current);
    };
  }, []);

  useGatewayEvents((event) => {
    if (event.type === "software.update" || event.type === "device.presence") {
      scheduleRefresh();
    }
  });

  async function handleRefreshCatalog() {
    setRefreshingCatalog(true);
    setSyncNotice(null);
    try {
      const response = await refreshSoftwareCatalogFn();
      setData(response.page);
      const { changed, errors } = response.result;
      const failedNames = Object.keys(errors);
      if (failedNames.length > 0) {
        const details = failedNames.map((id) => `${id}: ${errors[id]}`).join("; ");
        setSyncNotice({
          tone: changed.length > 0 ? "warn" : "error",
          text:
            changed.length > 0
              ? `Updated ${changed.join(", ")}, but some feeds failed — ${details}`
              : `Could not refresh any feed. Previous versions were kept — ${details}`,
        });
      } else if (changed.length > 0) {
        setSyncNotice({ tone: "ok", text: `Catalog updated: ${changed.join(", ")}. Managed devices will be retargeted.` });
      } else {
        setSyncNotice({ tone: "ok", text: "All catalog apps are already on the latest release." });
      }
    } catch (cause) {
      setSyncNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setRefreshingCatalog(false);
    }
  }

  async function handleDeploy(app: SoftwareAppView) {
    const target = selected[app.id];
    if (!target) return;
    setDeploying(app.id);
    setDeployErrors((previous) => ({ ...previous, [app.id]: "" }));
    try {
      const page =
        target === "__all__"
          ? await deploySoftwareFn({ data: { appId: app.id, allDevices: true } })
          : await deploySoftwareFn({ data: { appId: app.id, deviceIds: [target] } });
      setData(page);
      setSelected((previous) => ({ ...previous, [app.id]: "" }));
    } catch (cause) {
      setDeployErrors((previous) => ({ ...previous, [app.id]: friendlyError(cause) }));
    } finally {
      setDeploying(null);
    }
  }

  const totals = useMemo(() => {
    let managed = 0;
    let installed = 0;
    for (const app of data.apps) {
      managed += app.deployments.length;
      installed += app.deployments.filter((deployment) => deployment.status === "installed").length;
    }
    return { managed, installed };
  }, [data.apps]);

  return (
    <div className="fade-in space-y-6" data-page="software" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Deploy + update</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Software</h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-mist-500">
            Install software by policy and keep it current through the same pipeline. If OpenRMM deployed it, OpenRMM
            updates it when a newer release is approved in the catalog.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="hidden items-center gap-2 text-xs text-mist-500 sm:flex">
            <span className="dot dot-on" /> {totals.installed} of {totals.managed} deployments current
          </span>
          <button
            type="button"
            onClick={() => void handleRefreshCatalog()}
            disabled={refreshingCatalog}
            className="btn"
          >
            {refreshingCatalog ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {refreshingCatalog ? "Checking vendor feeds…" : "Refresh versions"}
          </button>
        </div>
      </header>

      {syncNotice && (
        <div
          role="status"
          className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm ${
            syncNotice.tone === "ok"
              ? "border-emerald-400/20 bg-emerald-400/[0.07] text-emerald-100"
              : syncNotice.tone === "warn"
                ? "border-amber-400/20 bg-amber-400/[0.07] text-amber-100"
                : "border-red-400/25 bg-red-400/10 text-red-200"
          }`}
        >
          {syncNotice.tone === "ok" ? (
            <Check className="mt-0.5 h-4 w-4 flex-none text-emerald-300" />
          ) : (
            <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" />
          )}
          <span className="leading-relaxed">{syncNotice.text}</span>
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-3">
        {data.apps.map((app) => {
          const installedCount = app.deployments.filter((deployment) => deployment.status === "installed").length;
          const failure = deployErrors[app.id];
          const busy = deploying === app.id;
          return (
            <section key={app.id} data-app-id={app.id} className="panel flex min-w-0 flex-col overflow-hidden">
              <div className="border-b border-white/[0.06] p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <AppIcon appId={app.id} />
                    <div className="min-w-0">
                      <h2 className="truncate text-[15px] font-semibold text-mist-100">{app.name}</h2>
                      <p className="mt-0.5 truncate text-xs text-mist-500">
                        {app.publisher} · {app.channel}
                      </p>
                    </div>
                  </div>
                  {app.autoInstall && (
                    <span className="badge badge-ok flex-none" title="Installed automatically on every enrolled endpoint">
                      <Check className="h-3 w-3" /> Auto
                    </span>
                  )}
                </div>

                <p className="mt-3.5 text-xs leading-relaxed text-mist-500">{app.description}</p>

                <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-black/20 px-3.5 py-2.5">
                  <div className="min-w-0">
                    <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Latest version</p>
                    <p className="mt-0.5 truncate font-mono text-[13px] font-semibold text-mist-100">
                      {app.latestVersion ? `v${app.latestVersion}` : "Not synced"}
                    </p>
                  </div>
                  <span className="badge badge-run flex-none">Auto-update</span>
                </div>
              </div>

              <div className="flex flex-1 flex-col gap-4 p-5">
                <div>
                  <label htmlFor={`deploy-target-${app.id}`} className="label">
                    Deploy to
                  </label>
                  <div className="flex gap-2">
                    <select
                      id={`deploy-target-${app.id}`}
                      className="input min-w-0 flex-1 py-1.5 text-xs"
                      value={selected[app.id] ?? ""}
                      disabled={data.devices.length === 0 || busy}
                      onChange={(event) =>
                        setSelected((previous) => ({ ...previous, [app.id]: event.target.value }))
                      }
                    >
                      <option value="" disabled>
                        {data.devices.length === 0 ? "No devices enrolled" : "Choose device…"}
                      </option>
                      <option value="__all__">All enrolled devices ({data.devices.length})</option>
                      {data.devices.map((device) => (
                        <option key={device.id} value={device.id}>
                          {device.name}
                          {device.online ? "" : " · offline"}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!selected[app.id] || busy || !app.latestVersion}
                      onClick={() => void handleDeploy(app)}
                    >
                      {busy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                      Deploy
                    </button>
                  </div>
                  <p className="mt-2 text-[11px] leading-relaxed text-mist-500">
                    Online devices receive the desired state immediately; offline devices apply it when they reconnect.
                    {app.autoInstall ? " PowerShell 7 is already queued for every endpoint." : ""}
                  </p>
                  {failure && (
                    <div
                      role="alert"
                      className="mt-3 flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200"
                    >
                      <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                      <span>{failure}</span>
                    </div>
                  )}
                </div>

                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Devices</p>
                    <span className="text-[11px] text-mist-500">
                      {app.deployments.length === 0 ? "Not deployed" : `${installedCount} / ${app.deployments.length} installed`}
                    </span>
                  </div>

                  {app.deployments.length === 0 ? (
                    <div className="mt-2.5 flex flex-1 items-center justify-center rounded-xl border border-dashed border-white/10 bg-black/10 px-4 py-7 text-center">
                      <p className="max-w-[240px] text-xs leading-relaxed text-mist-500">
                        {app.autoInstall && data.devices.length > 0
                          ? "Enrolled devices receive this automatically on their next connection."
                          : "Not deployed to any device yet. Pick a target above and click Deploy."}
                      </p>
                    </div>
                  ) : (
                    <ul className="mt-2.5 max-h-[330px] space-y-2 overflow-y-auto pr-1">
                      {app.deployments.map((deployment) => (
                        <li
                          key={deployment.deviceId}
                          className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="flex items-center gap-2 text-[12.5px] font-semibold text-mist-100">
                                <span className={`dot h-1.5 w-1.5 ${deployment.online ? "dot-on" : "dot-off"}`} />
                                <span className="truncate">{deployment.deviceName}</span>
                              </p>
                              <p className="mt-1 truncate font-mono text-[11px] text-mist-500" suppressHydrationWarning>
                                {versionLine(deployment)} · {formatRelativeTime(deployment.updatedAt)}
                              </p>
                            </div>
                            <span className={`${statusBadgeClass(deployment.status)} flex-none`}>
                              {isActive(deployment.status) && (
                                <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
                              )}
                              {statusLabel(deployment)}
                            </span>
                          </div>

                          {isActive(deployment.status) &&
                            deployment.status === "downloading" &&
                            deployment.progress !== null && (
                              <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                                <div
                                  className="h-full rounded-full bg-brand-400 transition-[width] duration-500"
                                  style={{ width: `${Math.max(2, Math.min(100, deployment.progress))}%` }}
                                />
                              </div>
                            )}

                          {deployment.message && (
                            <p
                              className={`mt-2 break-words text-[11px] leading-relaxed ${
                                deployment.status === "failed"
                                  ? "text-red-300"
                                  : deployment.status === "reboot_required"
                                    ? "text-amber-200"
                                    : "text-mist-500"
                              }`}
                            >
                              {deployment.message}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </section>
          );
        })}
      </div>

      <p className="text-[11px] leading-relaxed text-mist-500">
        The catalog refreshes from vendor release feeds automatically every six hours. Vendors can publish a new
        release at any time; click <strong className="font-semibold text-mist-300">Refresh versions</strong> to check
        now. Installation and updates run only on endpoints where the app is deployed here.
      </p>
    </div>
  );
}
