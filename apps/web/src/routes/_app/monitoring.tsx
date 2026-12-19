import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Activity,
  Check,
  CircleAlert,
  Clock,
  Cpu,
  Info,
  LoaderCircle,
  Mail,
  RefreshCw,
  Server,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useAppAccess } from "#/lib/access-client";
import { friendlyError, formatDateTime, formatRelativeTime, stageMs } from "#/lib/format";
import { getMonitoringPageFn, resolveAlertFn, type AlertView } from "#/server/functions/monitoring";

export const Route = createFileRoute("/_app/monitoring")({
  loader: () => getMonitoringPageFn(),
  component: MonitoringPage,
});

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  const gib = bytes / 1024 ** 3;
  if (gib >= 1024) return `${(gib / 1024).toFixed(1)} TiB`;
  if (gib >= 1) return `${gib.toFixed(1)} GiB`;
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

function severityBadge(severity: string): string {
  if (severity === "critical") return "badge badge-fail";
  if (severity === "warning") return "badge badge-warn";
  return "badge badge-run";
}

function eventLevelBadge(level: number): { className: string; label: string } {
  if (level === 1) return { className: "badge badge-fail", label: "Critical" };
  if (level === 2) return { className: "badge badge-fail", label: "Error" };
  if (level === 3) return { className: "badge badge-warn", label: "Warning" };
  return { className: "badge badge-muted", label: level === 4 ? "Info" : `Level ${level}` };
}

function percentTone(percent: number | null, warn: number, critical: number): string {
  if (percent === null) return "text-mist-500";
  if (percent >= critical) return "text-red-300";
  if (percent >= warn) return "text-amber-300";
  return "text-mist-100";
}

function MonitoringPage() {
  const initial = Route.useLoaderData();
  const access = useAppAccess();
  const canResolveAlerts = access.permissions.devices;
  const [data, setData] = useState(initial);
  const [refreshing, setRefreshing] = useState(false);
  const [resolving, setResolving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);

  async function refresh(showSpinner = false) {
    if (showSpinner) setRefreshing(true);
    try {
      const next = await getMonitoringPageFn();
      setData(next);
      if (showSpinner) setError(null);
    } catch (cause) {
      if (showSpinner) setError(friendlyError(cause));
    } finally {
      if (showSpinner) setRefreshing(false);
    }
  }

  useEffect(() => {
    setHydrated(true);
    // Telemetry arrives once a minute; poll modestly and skip hidden tabs so
    // an idle console does not generate needless Worker/D1/DO work.
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  async function handleResolve(alert: AlertView) {
    setResolving(alert.fingerprint);
    setError(null);
    try {
      const next = await resolveAlertFn({ data: { fingerprint: alert.fingerprint } });
      setData(next);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setResolving(null);
    }
  }

  const openAlerts = useMemo(() => data.alerts.filter((alert) => alert.status === "open"), [data.alerts]);
  const resolvedAlerts = useMemo(() => data.alerts.filter((alert) => alert.status !== "open"), [data.alerts]);
  const reportingCount = data.devices.filter((device) => device.lastSampleAt !== null).length;

  return (
    <div className="fade-in space-y-6" data-page="monitoring" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Health + alerts</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Monitoring</h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-mist-500">
            Endpoint health every 60 seconds, curated major Windows events, and alerting to your support inbox.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={data.counts.emailConfigured ? "badge badge-ok" : "badge badge-warn"}>
            <Mail className="h-3.5 w-3.5" />
            {data.counts.emailConfigured ? "Email alerts configured" : "Email not configured"}
          </span>
          <button type="button" onClick={() => void refresh(true)} disabled={refreshing} className="btn">
            {refreshing ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            Refresh
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200">
          {error}
        </div>
      )}

      {!data.counts.emailConfigured && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-400/20 bg-amber-400/[0.07] px-4 py-3 text-sm text-amber-100">
          <Info className="mt-0.5 h-4 w-4 flex-none text-amber-300" />
          <span className="leading-relaxed">
            Email delivery is not configured yet. Alerts are still evaluated, stored, and shown below. Add the Worker
            onboarding a sender domain in Cloudflare Email Service and setting{" "}
            <span className="font-mono text-[12px]">ALERT_EMAIL_FROM</span> and{" "}
            <span className="font-mono text-[12px]">ALERT_EMAIL_TO</span> to send notifications to the support address.
          </span>
        </div>
      )}

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-label="Monitoring summary">
        <SummaryCard
          label="Open alerts"
          icon={<CircleAlert className="h-4 w-4 text-red-300" />}
          value={data.counts.openAlerts}
          hint={
            data.counts.criticalOpenAlerts > 0
              ? `${data.counts.criticalOpenAlerts} critical · ${data.counts.openAlerts - data.counts.criticalOpenAlerts} warning`
              : "No critical alerts open"
          }
        />
        <SummaryCard
          label="Devices reporting"
          icon={<Activity className="h-4 w-4 text-brand-300" />}
          value={`${reportingCount} / ${data.counts.totalDevices}`}
          hint="Endpoints that have sent a health sample"
        />
        <SummaryCard
          label="Online now"
          icon={<Server className="h-4 w-4 text-emerald-300" />}
          value={`${data.counts.onlineDevices} / ${data.counts.totalDevices}`}
          hint="Live agent control sockets"
        />
        <SummaryCard
          label="Major events (24h)"
          icon={<Clock className="h-4 w-4 text-mist-300" />}
          value={data.counts.events24h}
          hint={`${data.counts.resolvedAlerts} resolved alerts retained`}
        />
      </section>

      <section className="panel overflow-hidden">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-mist-100">Alerts</h2>
            <p className="mt-0.5 text-xs text-mist-500">
              Metric and offline alerts resolve automatically; event and hardware alerts are cleared by you.
            </p>
          </div>
          <span className="text-[11px] text-mist-500">{openAlerts.length} open</span>
        </div>

        {data.alerts.length === 0 ? (
          <div className="px-5 py-10 text-center">
            <div className="mx-auto grid h-10 w-10 place-items-center rounded-xl border border-emerald-400/20 bg-emerald-400/10 text-emerald-300">
              <Check className="h-4 w-4" />
            </div>
            <p className="mt-3 text-sm font-medium text-mist-300">No alerts yet</p>
            <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-mist-500">
              Once an endpoint sends telemetry, thresholds and major events are evaluated here. Disk alerts fire below
              10% free or 5 GiB, CPU above 90% for 3 samples, memory above 95% for 3 samples, and devices go offline
              after 3 minutes.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-white/[0.05]">
            {[...openAlerts, ...resolvedAlerts].map((alert) => (
              <li key={alert.fingerprint} className="px-5 py-4">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={severityBadge(alert.severity)}>{alert.severity}</span>
                      <h3 className="text-sm font-semibold text-mist-100">{alert.title}</h3>
                      <Link
                        to="/devices/$deviceId"
                        params={{ deviceId: alert.deviceId }}
                        className="text-xs font-medium text-brand-300 no-underline hover:underline"
                      >
                        {alert.deviceName}
                      </Link>
                      {alert.status !== "open" && <span className="badge badge-ok">Resolved</span>}
                    </div>
                    <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-mist-300">
                      {alert.detail}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-mist-500">
                      <span>Opened {formatDateTime(alert.openedAt)}</span>
                      {alert.resolvedAt && (
                        <span>
                          Resolved {formatDateTime(alert.resolvedAt)}
                          {alert.resolvedAt && alert.openedAt
                            ? ` · open for ${formatDuration(stageMs(alert.openedAt, alert.resolvedAt))}`
                            : ""}
                        </span>
                      )}
                      {alert.lastNotifiedAt ? (
                        <span className="text-emerald-300" suppressHydrationWarning>
                          Email sent {formatRelativeTime(alert.lastNotifiedAt)}
                        </span>
                      ) : alert.notifyError ? (
                        <span className="text-amber-300" title={alert.notifyError}>
                          Email not sent
                        </span>
                      ) : null}
                    </div>
                    {alert.notifyError && (
                      <p className="mt-1 text-[11px] leading-relaxed text-amber-300/90">{alert.notifyError}</p>
                    )}
                  </div>
                  {alert.status === "open" && (
                    <button
                      type="button"
                      className="btn btn-sm flex-none"
                      disabled={!canResolveAlerts || resolving === alert.fingerprint}
                      onClick={() => void handleResolve(alert)}
                      title={canResolveAlerts ? "Mark this alert resolved" : "Resolving alerts is disabled for your role or workspace policy"}
                    >
                      {resolving === alert.fingerprint ? (
                        <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      Resolve
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="grid gap-5 2xl:grid-cols-[1.05fr_0.95fr]">
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Endpoint health</h2>
              <p className="mt-0.5 text-xs text-mist-500">Latest 60-second sample · raw metrics kept 7 days</p>
            </div>
            <Cpu className="h-4 w-4 text-mist-500" />
          </div>

          {data.devices.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs leading-relaxed text-mist-500">
              Enroll a Windows endpoint to start collecting CPU, memory, and disk telemetry.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-left">
                <thead>
                  <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                    <th className="px-5 py-2.5">Device</th>
                    <th className="px-3 py-2.5">CPU</th>
                    <th className="px-3 py-2.5">Memory</th>
                    <th className="px-3 py-2.5">Disks (free)</th>
                    <th className="px-5 py-2.5 text-right">Sample</th>
                  </tr>
                </thead>
                <tbody>
                  {data.devices.map((device) => (
                    <tr key={device.id} className="border-t border-white/[0.05] align-top text-sm">
                      <td className="px-5 py-3">
                        <Link
                          to="/devices/$deviceId"
                          params={{ deviceId: device.id }}
                          className="inline-flex items-center gap-2 font-medium text-mist-100 no-underline hover:text-brand-300"
                        >
                          <span className={`dot ${device.online ? "dot-on" : "dot-off"}`} />
                          {device.name}
                        </Link>
                        <p className="mt-1 text-[11px] text-mist-500" suppressHydrationWarning>
                          {device.lastSeenAt ? `Seen ${formatRelativeTime(device.lastSeenAt)}` : "Never connected"}
                        </p>
                      </td>
                      <td className="px-3 py-3">
                        <span className={`font-semibold tabular-nums ${percentTone(device.cpuPercent, 80, 90)}`}>
                          {device.cpuPercent === null ? "—" : `${device.cpuPercent.toFixed(1)}%`}
                        </span>
                      </td>
                      <td className="px-3 py-3">
                        <span className={`font-semibold tabular-nums ${percentTone(device.memoryUsedPercent, 85, 95)}`}>
                          {device.memoryUsedPercent === null ? "—" : `${device.memoryUsedPercent.toFixed(0)}%`}
                        </span>
                        {device.memoryTotalBytes !== null && (
                          <p className="mt-1 text-[11px] text-mist-500">
                            {formatBytes(device.memoryAvailableBytes)} free of {formatBytes(device.memoryTotalBytes)}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        {device.disks.length === 0 ? (
                          <span className="text-xs text-mist-500">—</span>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {device.disks.map((disk) => {
                              const freePercent = disk.totalBytes > 0 ? (disk.freeBytes / disk.totalBytes) * 100 : 0;
                              const low =
                                freePercent < 10 || disk.freeBytes < 5 * 1024 ** 3;
                              return (
                                <span
                                  key={disk.mount}
                                  className={`badge ${low ? "badge-warn" : "badge-muted"}`}
                                  title={`${formatBytes(disk.freeBytes)} free of ${formatBytes(disk.totalBytes)}`}
                                >
                                  {disk.mount} {freePercent.toFixed(0)}%
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </td>
                      <td
                        className="whitespace-nowrap px-5 py-3 text-right text-[11px] text-mist-500"
                        suppressHydrationWarning
                      >
                        {device.lastSampleAt ? formatRelativeTime(device.lastSampleAt) : "Waiting…"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Major events</h2>
              <p className="mt-0.5 text-xs text-mist-500">
                System/Application errors, storage warnings, Defender and selected Security events · kept 30 days
              </p>
            </div>
            <span className="text-[11px] text-mist-500">{data.events.length}</span>
          </div>

          {data.events.length === 0 ? (
            <div className="px-5 py-10 text-center">
              <p className="text-sm font-medium text-mist-300">No major events collected yet</p>
              <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-mist-500">
                Endpoints report critical/error events from System and Application, selected storage warnings, Defender
                detections, and audit-lockout/log-clear events when present.
              </p>
            </div>
          ) : (
            <ul className="max-h-[520px] divide-y divide-white/[0.05] overflow-y-auto">
              {data.events.map((event) => {
                const level = eventLevelBadge(event.level);
                return (
                  <li key={event.id} className="px-5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={level.className}>{level.label}</span>
                      <span className="font-mono text-[11px] text-mist-300">
                        {event.provider} · {event.eventId}
                      </span>
                      <Link
                        to="/devices/$deviceId"
                        params={{ deviceId: event.deviceId }}
                        className="text-[11px] font-medium text-brand-300 no-underline hover:underline"
                      >
                        {event.deviceName}
                      </Link>
                      <span className="ml-auto whitespace-nowrap text-[11px] text-mist-500" suppressHydrationWarning>
                        {formatRelativeTime(event.ts)}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-mist-500">
                      {event.channel} · {formatDateTime(event.ts)}
                    </p>
                    {event.message && (
                      <p className="mt-1.5 line-clamp-3 break-words text-xs leading-relaxed text-mist-300" title={event.message}>
                        {event.message}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <p className="text-[11px] leading-relaxed text-mist-500" suppressHydrationWarning>
        Last refreshed {formatRelativeTime(data.generatedAt)}. Alerts are evaluated when telemetry arrives; offline
        detection and retention cleanup run every minute. Email notifications are sent through Cloudflare Email Service
        when configured.
      </p>
    </div>
  );
}

function SummaryCard({
  label,
  icon,
  value,
  hint,
}: {
  label: string;
  icon: React.ReactNode;
  value: string | number;
  hint: string;
}) {
  return (
    <div className="panel p-5">
      <div className="flex items-center justify-between">
        <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-mist-500">{label}</p>
        {icon}
      </div>
      <p className="mt-3 text-[30px] font-semibold leading-none tracking-tight text-mist-100">{value}</p>
      <p className="mt-2.5 text-xs text-mist-500">{hint}</p>
    </div>
  );
}

function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  return `${(ms / 86_400_000).toFixed(1)}d`;
}
