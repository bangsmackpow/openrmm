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
  Pencil,
  RefreshCw,
  Server,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useAppAccess } from "#/lib/access-client";
import { friendlyError, formatDateTime, formatRelativeTime, stageMs } from "#/lib/format";
import {
  getMonitoringPageFn,
  resolveAlertFn,
  updateMonitoringPolicyFn,
  type AlertView,
  type MonitoringPageData,
} from "#/server/functions/monitoring";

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

interface MonitoringPolicyForm {
  cpuPercent: string;
  memoryPercent: string;
  streakSamples: string;
  diskFreePercent: string;
  diskFreeGib: string;
  collectSystemEvents: boolean;
  collectApplicationEvents: boolean;
  collectSecurityEvents: boolean;
  collectDefenderEvents: boolean;
  collectionIntervalSeconds: string;
  rollupIntervalSeconds: string;
  submitting: boolean;
  error: string | null;
}

function policyToForm(policy: MonitoringPageData["policy"]): MonitoringPolicyForm {
  return {
    cpuPercent: String(policy.cpuPercent),
    memoryPercent: String(policy.memoryPercent),
    streakSamples: String(policy.streakSamples),
    diskFreePercent: String(policy.diskFreePercent),
    diskFreeGib: String(Number((policy.diskFreeBytes / 1024 ** 3).toFixed(2))),
    collectSystemEvents: policy.collectSystemEvents,
    collectApplicationEvents: policy.collectApplicationEvents,
    collectSecurityEvents: policy.collectSecurityEvents,
    collectDefenderEvents: policy.collectDefenderEvents,
    collectionIntervalSeconds: String(policy.collectionIntervalSeconds),
    rollupIntervalSeconds: String(policy.rollupIntervalSeconds),
    submitting: false,
    error: null,
  };
}

function enabledEventLogNames(policy: MonitoringPageData["policy"]): string[] {
  const names: string[] = [];
  if (policy.collectSystemEvents) names.push("System");
  if (policy.collectApplicationEvents) names.push("Application");
  if (policy.collectSecurityEvents) names.push("Security");
  if (policy.collectDefenderEvents) names.push("Defender");
  return names;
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
  const [policyForm, setPolicyForm] = useState<MonitoringPolicyForm | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
    setNotice(null);
    try {
      const next = await resolveAlertFn({ data: { fingerprint: alert.fingerprint } });
      setData(next);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setResolving(null);
    }
  }

  async function submitPolicy(event: React.FormEvent) {
    event.preventDefault();
    if (!policyForm || policyForm.submitting) return;
    const cpuPercent = Number(policyForm.cpuPercent);
    const memoryPercent = Number(policyForm.memoryPercent);
    const streakSamples = Number(policyForm.streakSamples);
    const diskFreePercent = Number(policyForm.diskFreePercent);
    const diskFreeGib = Number(policyForm.diskFreeGib);
    const collectionIntervalSeconds = Number(policyForm.collectionIntervalSeconds);
    const rollupIntervalSeconds = Number(policyForm.rollupIntervalSeconds);
    if (
      ![
        cpuPercent,
        memoryPercent,
        streakSamples,
        diskFreePercent,
        diskFreeGib,
        collectionIntervalSeconds,
        rollupIntervalSeconds,
      ].every(Number.isFinite)
    ) {
      setPolicyForm((previous) =>
        previous ? { ...previous, error: "Enter valid numbers for every policy field." } : previous,
      );
      return;
    }
    const diskFreeBytes = Math.round(diskFreeGib * 1024 ** 3);
    setPolicyForm((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    setError(null);
    setNotice(null);
    try {
      const result = await updateMonitoringPolicyFn({
        data: {
          cpuPercent,
          memoryPercent,
          streakSamples,
          diskFreePercent,
          diskFreeBytes,
          collectSystemEvents: policyForm.collectSystemEvents,
          collectApplicationEvents: policyForm.collectApplicationEvents,
          collectSecurityEvents: policyForm.collectSecurityEvents,
          collectDefenderEvents: policyForm.collectDefenderEvents,
          collectionIntervalSeconds,
          rollupIntervalSeconds,
        },
      });
      setData(result.page);
      setPolicyForm(null);
      setNotice(
        result.warning ??
          `Monitoring policy saved (revision ${result.page.policy.revision}). Connected agents will adopt it immediately.`,
      );
    } catch (cause) {
      setPolicyForm((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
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
            Endpoint health every {data.policy.collectionIntervalSeconds} seconds, curated major Windows events, and
            alerting to your support inbox.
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

      {notice && (
        <div
          role="status"
          className="rounded-xl border border-emerald-400/25 bg-emerald-400/10 px-4 py-3 text-sm text-emerald-100"
          data-testid="monitoring-policy-notice"
        >
          {notice}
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

      <section className="panel overflow-hidden" data-testid="monitoring-policy">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.06] px-4 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-mist-100">Monitoring policy</h2>
            <p className="mt-0.5 text-xs text-mist-500">
              Revision {data.policy.revision} · thresholds and event collection pushed to connected agents
              {data.canManagePolicy
                ? ". Changes apply to agents immediately and to legacy server-side evaluation on the next upload."
                : ". Only workspace Owners/Admins can change this policy."}
            </p>
          </div>
          {data.canManagePolicy && (
            <button
              type="button"
              className="btn btn-sm flex-none"
              onClick={() => {
                setNotice(null);
                setPolicyForm(policyToForm(data.policy));
              }}
              data-testid="monitoring-policy-edit"
            >
              <Pencil className="h-3.5 w-3.5" />
              Edit policy
            </button>
          )}
        </div>
        <dl className="grid gap-4 p-4 sm:grid-cols-2 xl:grid-cols-5">
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">CPU alert</dt>
            <dd className="mt-1 text-sm font-semibold text-mist-100 tabular-nums">
              ≥ {data.policy.cpuPercent}% · {data.policy.streakSamples} samples
            </dd>
          </div>
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Memory alert</dt>
            <dd className="mt-1 text-sm font-semibold text-mist-100 tabular-nums">
              ≥ {data.policy.memoryPercent}% · {data.policy.streakSamples} samples
            </dd>
          </div>
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Disk alert</dt>
            <dd className="mt-1 text-sm font-semibold text-mist-100 tabular-nums">
              &lt; {data.policy.diskFreePercent}% or &lt; {formatBytes(data.policy.diskFreeBytes)}
            </dd>
          </div>
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Intervals</dt>
            <dd className="mt-1 text-sm font-semibold text-mist-100 tabular-nums">
              {data.policy.collectionIntervalSeconds}s sample · {data.policy.rollupIntervalSeconds}s rollup
            </dd>
          </div>
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Event logs</dt>
            <dd className="mt-1 flex flex-wrap gap-1">
              {enabledEventLogNames(data.policy).length === 0 ? (
                <span className="text-xs text-mist-500">All disabled</span>
              ) : (
                enabledEventLogNames(data.policy).map((name) => (
                  <span key={name} className="badge badge-muted">
                    {name}
                  </span>
                ))
              )}
            </dd>
          </div>
        </dl>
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
              Once an endpoint sends telemetry, thresholds and major events are evaluated here. Disk alerts fire below{" "}
              {data.policy.diskFreePercent}% free or {formatBytes(data.policy.diskFreeBytes)}, CPU at or above{" "}
              {data.policy.cpuPercent}% for {data.policy.streakSamples} sample
              {data.policy.streakSamples === 1 ? "" : "s"}, memory at or above {data.policy.memoryPercent}% for{" "}
              {data.policy.streakSamples} sample{data.policy.streakSamples === 1 ? "" : "s"}, and devices go offline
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
              <p className="mt-0.5 text-xs text-mist-500">
                Latest {data.policy.collectionIntervalSeconds}-second sample · raw metrics kept 7 days
              </p>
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
        detection and retention cleanup run every minute. Email notifications and recovery notices are sent through
        Cloudflare Email Service when configured.
      </p>

      {policyForm && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/65 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Monitoring policy"
        >
          <div className="panel max-h-[92vh] w-full max-w-2xl overflow-y-auto p-5" data-testid="monitoring-policy-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Monitoring policy</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">Edit thresholds and collection</h2>
                <p className="mt-1 text-xs text-mist-500">
                  Saving bumps the policy revision and pushes it to every connected agent in this workspace.
                </p>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setPolicyForm(null)}
                disabled={policyForm.submitting}
                aria-label="Close monitoring policy dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={submitPolicy} className="mt-4 space-y-4">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Resource alerts</p>
                <div className="mt-2 grid gap-3 sm:grid-cols-3">
                  <div>
                    <label htmlFor="monitoring-policy-cpu" className="label">
                      CPU threshold (%)
                    </label>
                    <input
                      id="monitoring-policy-cpu"
                      type="number"
                      min={1}
                      max={100}
                      className="input"
                      value={policyForm.cpuPercent}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, cpuPercent: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                      data-testid="monitoring-policy-cpu"
                    />
                  </div>
                  <div>
                    <label htmlFor="monitoring-policy-memory" className="label">
                      Memory threshold (%)
                    </label>
                    <input
                      id="monitoring-policy-memory"
                      type="number"
                      min={1}
                      max={100}
                      className="input"
                      value={policyForm.memoryPercent}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, memoryPercent: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                      data-testid="monitoring-policy-memory"
                    />
                  </div>
                  <div>
                    <label htmlFor="monitoring-policy-streak" className="label">
                      Streak samples
                    </label>
                    <input
                      id="monitoring-policy-streak"
                      type="number"
                      min={1}
                      max={60}
                      className="input"
                      value={policyForm.streakSamples}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, streakSamples: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                      data-testid="monitoring-policy-streak"
                    />
                  </div>
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="monitoring-policy-disk-percent" className="label">
                      Disk free threshold (%)
                    </label>
                    <input
                      id="monitoring-policy-disk-percent"
                      type="number"
                      min={0}
                      max={100}
                      className="input"
                      value={policyForm.diskFreePercent}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, diskFreePercent: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                      data-testid="monitoring-policy-disk-percent"
                    />
                  </div>
                  <div>
                    <label htmlFor="monitoring-policy-disk-gib" className="label">
                      Minimum free disk (GiB)
                    </label>
                    <input
                      id="monitoring-policy-disk-gib"
                      type="number"
                      min={0}
                      step={0.5}
                      className="input"
                      value={policyForm.diskFreeGib}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, diskFreeGib: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                      data-testid="monitoring-policy-disk-gib"
                    />
                  </div>
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-mist-500">
                  CPU and memory open alerts after the threshold is met for the configured streak samples. Disk alerts
                  open immediately when a fixed volume falls below either threshold.
                </p>
              </div>

              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Collection</p>
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="monitoring-policy-collection" className="label">
                      Sample interval (seconds)
                    </label>
                    <input
                      id="monitoring-policy-collection"
                      type="number"
                      min={30}
                      max={300}
                      className="input"
                      value={policyForm.collectionIntervalSeconds}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, collectionIntervalSeconds: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                      data-testid="monitoring-policy-collection"
                    />
                  </div>
                  <div>
                    <label htmlFor="monitoring-policy-rollup" className="label">
                      Rollup interval (seconds)
                    </label>
                    <input
                      id="monitoring-policy-rollup"
                      type="number"
                      min={60}
                      max={3600}
                      className="input"
                      value={policyForm.rollupIntervalSeconds}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, rollupIntervalSeconds: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                      data-testid="monitoring-policy-rollup"
                    />
                  </div>
                </div>
              </div>

              <fieldset>
                <legend className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                  Windows event logs
                </legend>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {(
                    [
                      ["collectSystemEvents", "System", "Critical/error and selected storage warnings"],
                      ["collectApplicationEvents", "Application", "Critical/error application crashes and failures"],
                      ["collectSecurityEvents", "Security", "Audit log cleared, account lockout, selected events"],
                      ["collectDefenderEvents", "Defender", "Malware detections and protection changes"],
                    ] as const
                  ).map(([key, label, description]) => (
                    <label key={key} className="flex items-start gap-2 rounded-lg border border-white/[0.06] px-3 py-2 text-xs text-mist-300">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={policyForm[key]}
                        onChange={(event) =>
                          setPolicyForm((previous) =>
                            previous ? { ...previous, [key]: event.target.checked, error: null } : previous,
                          )
                        }
                        disabled={policyForm.submitting}
                        data-testid={`monitoring-policy-${key}`}
                      />
                      <span>
                        <span className="block font-semibold text-mist-200">{label}</span>
                        <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">{description}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>

              {policyForm.error && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                  <span>{policyForm.error}</span>
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setPolicyForm(null)}
                  disabled={policyForm.submitting}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={policyForm.submitting}
                  data-testid="monitoring-policy-save"
                >
                  {policyForm.submitting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : null}
                  Save policy
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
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
