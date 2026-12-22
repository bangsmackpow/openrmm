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
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import type { MonitoringCheckKind, MonitoringCheckSeverity } from "@rmm/protocol";
import { useEffect, useMemo, useState } from "react";
import { useAppAccess } from "#/lib/access-client";
import { friendlyError, formatDateTime, formatRelativeTime, stageMs } from "#/lib/format";
import {
  MONITORING_CHECK_KIND_HELP,
  MONITORING_CHECK_KIND_LABELS,
  MONITORING_CHECK_KINDS,
  MONITORING_CHECK_PRESETS,
  MONITORING_DEFENDER_TARGETS,
  type MonitoringCheckPreset,
  type MonitoringDefenderTarget,
} from "#/lib/monitoring-checks";
import {
  applyMonitoringPresetFn,
  clearDeviceMaintenanceFn,
  deleteMonitoringCheckFn,
  getMonitoringPageFn,
  resolveAlertFn,
  saveMonitoringCheckFn,
  setDeviceMaintenanceFn,
  updateMonitoringPolicyFn,
  type AlertView,
  type MonitoringCheckView,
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

interface CheckFormState {
  checkId: string | null;
  name: string;
  kind: MonitoringCheckKind;
  target: string;
  expected: string;
  severity: MonitoringCheckSeverity;
  enabled: boolean;
  deviceId: string;
  submitting: boolean;
  error: string | null;
}

interface MaintenanceFormState {
  deviceId: string;
  deviceName: string;
  durationMinutes: string;
  reason: string;
  submitting: boolean;
  error: string | null;
}

function checkTargetPlaceholder(kind: MonitoringCheckKind): string {
  switch (kind) {
    case "service":
      return "Windows service name, e.g. Spooler";
    case "process":
      return "Windows process name, e.g. sqlservr";
    case "port":
      return "Local TCP port, e.g. 3389";
    case "http":
      return "https://example.test/health";
    case "tcp":
      return "host:port, e.g. 10.0.0.10:443";
    case "certificate":
      return "host[:port], e.g. example.test or example.test:8443";
    case "backup_file":
      return "C:\\Backups\\nightly.bak or /var/backups/nightly";
    case "scheduled_task":
      return "\\Backup\\Nightly or MyTask";
    case "defender":
      return "full";
  }
}

function defaultCheckTarget(kind: MonitoringCheckKind): string {
  return kind === "defender" ? "full" : "";
}

function defaultCheckExpected(kind: MonitoringCheckKind): string {
  switch (kind) {
    case "service":
      return "running";
    case "certificate":
      return "30";
    case "backup_file":
      return "24";
    case "defender":
      return "7";
    default:
      return "";
  }
}

function checkFormFromView(check: MonitoringCheckView): CheckFormState {
  return {
    checkId: check.id,
    name: check.name,
    kind: check.kind,
    target: check.target,
    expected: check.expected,
    severity: check.severity,
    enabled: check.enabled,
    deviceId: check.deviceId ?? "",
    submitting: false,
    error: null,
  };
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
  const [checkForm, setCheckForm] = useState<CheckFormState | null>(null);
  const [checkBusy, setCheckBusy] = useState<string | null>(null);
  const [presetOpen, setPresetOpen] = useState(false);
  const [presetDeviceId, setPresetDeviceId] = useState("");
  const [presetBusy, setPresetBusy] = useState<string | null>(null);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [maintenanceForm, setMaintenanceForm] = useState<MaintenanceFormState | null>(null);
  const [maintenanceBusy, setMaintenanceBusy] = useState<string | null>(null);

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

  function openNewCheck() {
    setNotice(null);
    setCheckForm({
      checkId: null,
      name: "",
      kind: "service",
      target: "",
      expected: "running",
      severity: "warning",
      enabled: true,
      deviceId: "",
      submitting: false,
      error: null,
    });
  }

  function openPresets() {
    setNotice(null);
    setPresetError(null);
    setPresetOpen(true);
  }

  async function addPreset(preset: MonitoringCheckPreset) {
    if (presetBusy) return;
    setPresetBusy(preset.id);
    setPresetError(null);
    setError(null);
    setNotice(null);
    try {
      const result = await applyMonitoringPresetFn({
        data: { presetId: preset.id, deviceId: presetDeviceId || null },
      });
      setData(result.page);
      setPresetOpen(false);
      const skippedText =
        result.skipped > 0 ? ` ${result.skipped} existing check${result.skipped === 1 ? "" : "s"} skipped.` : "";
      if (result.created === 0) {
        setNotice(`All ${preset.name} checks already exist; no checks added.`);
      } else {
        setNotice(
          result.warning ??
            `Added ${result.created} check${result.created === 1 ? "" : "s"} from ${preset.name}.${skippedText}`,
        );
      }
    } catch (cause) {
      setPresetError(friendlyError(cause));
    } finally {
      setPresetBusy(null);
    }
  }

  function openEditCheck(check: MonitoringCheckView) {
    setNotice(null);
    setCheckForm(checkFormFromView(check));
  }

  async function submitCheck(event: React.FormEvent) {
    event.preventDefault();
    if (!checkForm || checkForm.submitting) return;
    setCheckForm((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    try {
      const result = await saveMonitoringCheckFn({
        data: {
          checkId: checkForm.checkId ?? undefined,
          name: checkForm.name,
          kind: checkForm.kind,
          target: checkForm.target,
          expected: checkForm.expected,
          severity: checkForm.severity,
          enabled: checkForm.enabled,
          deviceId: checkForm.deviceId || null,
        },
      });
      setData(result.page);
      setCheckForm(null);
      setNotice(result.warning ?? `Monitoring check "${checkForm.name}" saved and pushed to connected agents.`);
    } catch (cause) {
      setCheckForm((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  async function toggleCheck(check: MonitoringCheckView) {
    if (checkBusy) return;
    setCheckBusy(check.id);
    setError(null);
    setNotice(null);
    try {
      const result = await saveMonitoringCheckFn({
        data: {
          checkId: check.id,
          name: check.name,
          kind: check.kind,
          target: check.target,
          expected: check.expected,
          severity: check.severity,
          enabled: !check.enabled,
          deviceId: check.deviceId,
        },
      });
      setData(result.page);
      setNotice(`${check.name} ${check.enabled ? "disabled" : "enabled"}.`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setCheckBusy(null);
    }
  }

  async function removeCheck(check: MonitoringCheckView) {
    if (checkBusy) return;
    if (!window.confirm(`Delete monitoring check "${check.name}"? Open alerts for this check will be resolved.`)) return;
    setCheckBusy(check.id);
    setError(null);
    setNotice(null);
    try {
      const result = await deleteMonitoringCheckFn({ data: { checkId: check.id } });
      setData(result.page);
      setNotice(result.warning ?? `Monitoring check "${check.name}" deleted.`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setCheckBusy(null);
    }
  }

  function openMaintenance(device: MonitoringPageData["devices"][number]) {
    setNotice(null);
    setMaintenanceForm({
      deviceId: device.id,
      deviceName: device.name,
      durationMinutes: "60",
      reason: "",
      submitting: false,
      error: null,
    });
  }

  async function submitMaintenance(event: React.FormEvent) {
    event.preventDefault();
    if (!maintenanceForm || maintenanceForm.submitting) return;
    const durationMinutes = Number(maintenanceForm.durationMinutes);
    if (!Number.isFinite(durationMinutes)) {
      setMaintenanceForm((previous) =>
        previous ? { ...previous, error: "Select a maintenance duration." } : previous,
      );
      return;
    }
    setMaintenanceForm((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    try {
      const result = await setDeviceMaintenanceFn({
        data: {
          deviceId: maintenanceForm.deviceId,
          durationMinutes,
          reason: maintenanceForm.reason.trim() || null,
        },
      });
      setData(result.page);
      setMaintenanceForm(null);
      setNotice(`Maintenance mode started for ${maintenanceForm.deviceName} until ${formatDateTime(result.endsAt)}.`);
    } catch (cause) {
      setMaintenanceForm((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  async function clearMaintenance(device: MonitoringPageData["devices"][number]) {
    if (maintenanceBusy) return;
    setMaintenanceBusy(device.id);
    setError(null);
    setNotice(null);
    try {
      const result = await clearDeviceMaintenanceFn({ data: { deviceId: device.id } });
      setData(result.page);
      setNotice(`Maintenance mode cleared for ${device.name}.`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setMaintenanceBusy(null);
    }
  }

  const openAlerts = useMemo(() => data.alerts.filter((alert) => alert.status === "open"), [data.alerts]);
  const openCheckRuleKeys = useMemo(() => new Set(openAlerts.map((alert) => alert.ruleKey)), [openAlerts]);
  const resolvedAlerts = useMemo(() => data.alerts.filter((alert) => alert.status !== "open"), [data.alerts]);
  const reportingCount = data.devices.filter((device) => device.lastSampleAt !== null).length;

  return (
    <div className="fade-in space-y-6" data-page="monitoring" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Health + alerts</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Monitoring</h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-mist-500">
            CPU, memory, and disk health on Windows, Linux, and macOS every {data.policy.collectionIntervalSeconds}{" "}
            seconds, curated Windows event logs, and alerting to your support inbox.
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
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3.5">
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
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Windows event logs</dt>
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

      <section className="panel overflow-hidden" data-testid="monitoring-checks">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3.5">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="mt-0.5 h-4 w-4 text-brand-300" />
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Endpoint checks</h2>
              <p className="mt-0.5 max-w-3xl text-xs leading-relaxed text-mist-500">
                Windows service, process, scheduled-task, and Defender checks, TLS certificate expiry and backup
                freshness, plus local port, TCP, and HTTP checks on Windows, Linux, and macOS, evaluated on each
                endpoint every collection cycle (agent 0.19.0+). Check failures open alerts and resolve automatically
                when the target recovers.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-mist-500">
              {data.checks.length} check{data.checks.length === 1 ? "" : "s"}
            </span>
            {data.canManagePolicy && (
              <>
                <button type="button" className="btn btn-sm" onClick={openPresets} data-testid="monitoring-preset-open">
                  Add preset
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={openNewCheck} data-testid="monitoring-check-new">
                  <Plus className="h-3.5 w-3.5" /> Add check
                </button>
              </>
            )}
          </div>
        </div>
        {data.checks.length === 0 ? (
          <div className="px-5 py-7 text-center text-xs leading-relaxed text-mist-500">
            No endpoint checks yet. Add a check such as the Spooler service, a TLS certificate expiry threshold, a
            backup file age, a listening port, or an HTTP health URL — or start from a SQL Server, IIS, AD DS, DNS,
            DHCP, or Hyper-V preset.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left">
              <thead>
                <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                  <th className="px-5 py-2.5">Check</th>
                  <th className="px-3 py-2.5">Target</th>
                  <th className="px-3 py-2.5">Scope</th>
                  <th className="px-3 py-2.5">Severity</th>
                  <th className="px-3 py-2.5">Status</th>
                  {data.canManagePolicy && <th className="px-5 py-2.5 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {data.checks.map((check) => {
                  const failing = openCheckRuleKeys.has("check:" + check.id);
                  const scopeName = check.deviceId
                    ? data.devices.find((device) => device.id === check.deviceId)?.name ?? "Specific device"
                    : "All endpoints";
                  return (
                    <tr key={check.id} className="border-t border-line align-top text-xs" data-testid="monitoring-check-row" data-check-id={check.id}>
                      <td className="px-5 py-3">
                        <p className="font-semibold text-mist-100">{check.name}</p>
                        <p className="mt-0.5 text-[11px] text-mist-500">{MONITORING_CHECK_KIND_LABELS[check.kind]}</p>
                      </td>
                      <td className="px-3 py-3">
                        <code className="break-all rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-mist-200">{check.target}</code>
                        {check.kind === "service" && (
                          <p className="mt-0.5 text-[11px] text-mist-500">Expected {check.expected || "running"}</p>
                        )}
                        {check.kind === "certificate" && (
                          <p className="mt-0.5 text-[11px] text-mist-500">Warn within {check.expected || "30"} days</p>
                        )}
                        {check.kind === "backup_file" && (
                          <p className="mt-0.5 text-[11px] text-mist-500">Max age {check.expected || "24"}h</p>
                        )}
                        {check.kind === "defender" && (
                          <p className="mt-0.5 text-[11px] text-mist-500">
                            {check.target === "realtime"
                              ? "Real-time protection"
                              : `Signatures ≤ ${check.expected || "7"} days`}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 text-mist-300">{scopeName}</td>
                      <td className="px-3 py-3"><span className={severityBadge(check.severity)}>{check.severity}</span></td>
                      <td className="px-3 py-3">
                        {!check.enabled ? (
                          <span className="badge badge-muted">Disabled</span>
                        ) : failing ? (
                          <span className="badge badge-fail">Failing</span>
                        ) : (
                          <span className="badge badge-ok">Enabled</span>
                        )}
                      </td>
                      {data.canManagePolicy && (
                        <td className="whitespace-nowrap px-5 py-3 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <button type="button" className="btn btn-sm" onClick={() => openEditCheck(check)}>
                              <Pencil className="h-3.5 w-3.5" /> Edit
                            </button>
                            <button type="button" className="btn btn-sm" disabled={checkBusy === check.id} onClick={() => void toggleCheck(check)}>
                              {check.enabled ? "Disable" : "Enable"}
                            </button>
                            <button type="button" className="btn btn-sm text-red-200" disabled={checkBusy === check.id} onClick={() => void removeCheck(check)}>
                              <Trash2 className="h-3.5 w-3.5" /> Delete
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel overflow-hidden">
        <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-mist-100">Alerts</h2>
            <p className="mt-0.5 text-xs text-mist-500">
              Metric, offline, and endpoint-check alerts resolve automatically; event and hardware alerts are cleared by you.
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
          <ul className="divide-y divide-line">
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
          <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Endpoint health</h2>
              <p className="mt-0.5 text-xs text-mist-500">
                Latest {data.policy.collectionIntervalSeconds}-second sample · 5-minute rollups kept 30 days · hourly history kept 90 days
              </p>
            </div>
            <Cpu className="h-4 w-4 text-mist-500" />
          </div>

          {data.devices.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs leading-relaxed text-mist-500">
              Enroll an endpoint to start collecting CPU, memory, and disk telemetry on Windows, Linux, or macOS.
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
                    <th className="px-3 py-2.5">Maintenance</th>
                    <th className="px-5 py-2.5 text-right">Sample</th>
                  </tr>
                </thead>
                <tbody>
                  {data.devices.map((device) => (
                    <tr key={device.id} className="border-t border-line align-top text-sm">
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
                        {device.activeMaintenance && (
                          <span
                            className="badge badge-warn mt-1.5"
                            data-testid="device-maintenance-badge"
                            title={device.activeMaintenance.reason ?? "Alert emails suppressed"}
                          >
                            <Wrench className="h-3 w-3" /> Maintenance until {formatDateTime(device.activeMaintenance.endsAt)}
                          </span>
                        )}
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
                      <td className="whitespace-nowrap px-3 py-3">
                        {canResolveAlerts ? (
                          device.activeMaintenance ? (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={maintenanceBusy === device.id}
                              onClick={() => void clearMaintenance(device)}
                              data-testid="device-maintenance-clear"
                            >
                              {maintenanceBusy === device.id ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
                              Clear
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => openMaintenance(device)}
                              data-testid="device-maintenance-set"
                            >
                              <Wrench className="h-3.5 w-3.5" /> Set
                            </button>
                          )
                        ) : (
                          <span className="text-[11px] text-mist-500">-</span>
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
          <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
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
            <ul className="max-h-[520px] divide-y divide-line overflow-y-auto">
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
          className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4"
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
                <p className="mt-1 text-[11px] leading-relaxed text-mist-500">
                  Event log collection applies to Windows endpoints. Linux and macOS agents report CPU, memory, disk,
                  and HTTP/TCP/port checks.
                </p>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {(
                    [
                      ["collectSystemEvents", "System", "Critical/error and selected storage warnings"],
                      ["collectApplicationEvents", "Application", "Critical/error application crashes and failures"],
                      ["collectSecurityEvents", "Security", "Audit log cleared, account lockout, selected events"],
                      ["collectDefenderEvents", "Defender", "Malware detections and protection changes"],
                    ] as const
                  ).map(([key, label, description]) => (
                    <label key={key} className="flex items-start gap-2 rounded-lg border border-line px-3 py-2 text-xs text-mist-300">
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

      {presetOpen && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true" aria-label="Monitoring check presets">
          <div className="panel max-h-[92vh] w-full max-w-2xl overflow-y-auto p-5" data-testid="monitoring-preset-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Check presets</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">Add application checks</h2>
                <p className="mt-1 text-xs leading-relaxed text-mist-500">
                  Presets add the Windows service, process, and port checks for a server role. Existing checks with the
                  same name are skipped; new checks are enabled immediately.
                </p>
              </div>
              <button type="button" className="rounded p-1 text-mist-500 hover:text-mist-100" onClick={() => setPresetOpen(false)} disabled={presetBusy !== null} aria-label="Close presets dialog">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4">
              <label htmlFor="monitoring-preset-device" className="label">Scope</label>
              <select id="monitoring-preset-device" className="input" value={presetDeviceId} data-testid="monitoring-preset-device" disabled={presetBusy !== null} onChange={(event) => setPresetDeviceId(event.target.value)}>
                <option value="">All endpoints</option>
                {data.devices.map((device) => <option key={device.id} value={device.id}>{device.name}</option>)}
              </select>
            </div>
            {presetError && (
              <div role="alert" className="mt-3 flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                <span>{presetError}</span>
              </div>
            )}
            <ul className="mt-4 space-y-2">
              {MONITORING_CHECK_PRESETS.map((preset) => (
                <li key={preset.id} className="rounded-lg border border-line bg-sunken/40 p-3" data-testid={`monitoring-preset-${preset.id}`}>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-mist-100">{preset.name}</p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-mist-500">{preset.description}</p>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {preset.checks.map((check) => (
                          <span key={check.name} className="badge badge-muted" title={`${check.kind}: ${check.target}`}>
                            {check.name}
                          </span>
                        ))}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm flex-none"
                      disabled={presetBusy !== null}
                      onClick={() => void addPreset(preset)}
                      data-testid={`monitoring-preset-add-${preset.id}`}
                    >
                      {presetBusy === preset.id ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                      Add {preset.checks.length} check{preset.checks.length === 1 ? "" : "s"}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {checkForm && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true" aria-label="Endpoint check">
          <div className="panel max-h-[92vh] w-full max-w-xl overflow-y-auto p-5" data-testid="monitoring-check-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Endpoint check</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">
                  {checkForm.checkId ? "Edit monitoring check" : "Add monitoring check"}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-mist-500">
                  Agents evaluate enabled checks on each collection cycle and report state changes as alerts.
                </p>
              </div>
              <button type="button" className="rounded p-1 text-mist-500 hover:text-mist-100" onClick={() => setCheckForm(null)} disabled={checkForm.submitting} aria-label="Close check dialog">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={submitCheck} className="mt-4 space-y-3">
              <div>
                <label htmlFor="monitoring-check-name" className="label">Check name</label>
                <input id="monitoring-check-name" className="input" value={checkForm.name} maxLength={100} placeholder="e.g. Print Spooler running" data-testid="monitoring-check-name" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, name: event.target.value, error: null } : previous)} />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="monitoring-check-kind" className="label">Check type</label>
                  <select id="monitoring-check-kind" className="input" value={checkForm.kind} data-testid="monitoring-check-kind" disabled={checkForm.submitting} onChange={(event) => { const kind = event.target.value as MonitoringCheckKind; setCheckForm((previous) => previous ? { ...previous, kind, target: defaultCheckTarget(kind), expected: defaultCheckExpected(kind), error: null } : previous); }}>
                    {MONITORING_CHECK_KINDS.map((kind) => <option key={kind} value={kind}>{MONITORING_CHECK_KIND_LABELS[kind]}</option>)}
                  </select>
                </div>
                <div>
                  <label htmlFor="monitoring-check-device" className="label">Scope</label>
                  <select id="monitoring-check-device" className="input" value={checkForm.deviceId} data-testid="monitoring-check-device" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, deviceId: event.target.value, error: null } : previous)}>
                    <option value="">All endpoints</option>
                    {data.devices.map((device) => <option key={device.id} value={device.id}>{device.name}</option>)}
                  </select>
                </div>
              </div>
              {checkForm.kind === "defender" ? (
                <div>
                  <label htmlFor="monitoring-check-target" className="label">Defender aspect</label>
                  <select id="monitoring-check-target" className="input" value={checkForm.target || "full"} data-testid="monitoring-check-target" disabled={checkForm.submitting} onChange={(event) => { const target = event.target.value as MonitoringDefenderTarget; setCheckForm((previous) => previous ? { ...previous, target, expected: target === "realtime" ? "" : previous.expected || "7", error: null } : previous); }}>
                    {MONITORING_DEFENDER_TARGETS.map((target) => <option key={target} value={target}>{target === "full" ? "Full status (antivirus, real-time, signatures)" : target === "realtime" ? "Real-time protection" : "Signature age"}</option>)}
                  </select>
                  <p className="mt-1 text-[11px] leading-relaxed text-mist-500">{MONITORING_CHECK_KIND_HELP[checkForm.kind]}</p>
                </div>
              ) : (
                <div>
                  <label htmlFor="monitoring-check-target" className="label">Target</label>
                  <input id="monitoring-check-target" className="input font-mono text-xs" value={checkForm.target} maxLength={500} placeholder={checkTargetPlaceholder(checkForm.kind)} data-testid="monitoring-check-target" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, target: event.target.value, error: null } : previous)} />
                  <p className="mt-1 text-[11px] leading-relaxed text-mist-500">{MONITORING_CHECK_KIND_HELP[checkForm.kind]}</p>
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                {checkForm.kind === "service" && (
                  <div>
                    <label htmlFor="monitoring-check-expected" className="label">Expected state</label>
                    <select id="monitoring-check-expected" className="input" value={checkForm.expected || "running"} data-testid="monitoring-check-expected" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, expected: event.target.value, error: null } : previous)}>
                      <option value="running">Running</option>
                      <option value="stopped">Stopped</option>
                    </select>
                  </div>
                )}
                {checkForm.kind === "certificate" && (
                  <div>
                    <label htmlFor="monitoring-check-expected" className="label">Warn within (days)</label>
                    <input id="monitoring-check-expected" type="number" min={1} max={3650} className="input" value={checkForm.expected} data-testid="monitoring-check-expected" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, expected: event.target.value, error: null } : previous)} />
                  </div>
                )}
                {checkForm.kind === "backup_file" && (
                  <div>
                    <label htmlFor="monitoring-check-expected" className="label">Maximum age (hours)</label>
                    <input id="monitoring-check-expected" type="number" min={1} max={8760} className="input" value={checkForm.expected} data-testid="monitoring-check-expected" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, expected: event.target.value, error: null } : previous)} />
                  </div>
                )}
                {checkForm.kind === "defender" && checkForm.target !== "realtime" && (
                  <div>
                    <label htmlFor="monitoring-check-expected" className="label">Max signature age (days)</label>
                    <input id="monitoring-check-expected" type="number" min={1} max={365} className="input" value={checkForm.expected} data-testid="monitoring-check-expected" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, expected: event.target.value, error: null } : previous)} />
                  </div>
                )}
                <div>
                  <label htmlFor="monitoring-check-severity" className="label">Alert severity</label>
                  <select id="monitoring-check-severity" className="input" value={checkForm.severity} data-testid="monitoring-check-severity" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, severity: event.target.value as MonitoringCheckSeverity, error: null } : previous)}>
                    <option value="warning">Warning</option>
                    <option value="critical">Critical</option>
                  </select>
                </div>
              </div>
              <label className="flex items-start gap-2 text-xs text-mist-300">
                <input type="checkbox" className="mt-0.5" checked={checkForm.enabled} data-testid="monitoring-check-enabled" disabled={checkForm.submitting} onChange={(event) => setCheckForm((previous) => previous ? { ...previous, enabled: event.target.checked, error: null } : previous)} />
                <span><span className="block font-semibold text-mist-200">Enabled</span><span className="mt-0.5 block text-[11px] text-mist-500">Disabled checks are not sent to agents; existing alerts resolve on save.</span></span>
              </label>
              {checkForm.error && <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200"><CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" /><span>{checkForm.error}</span></div>}
              <div className="flex justify-end gap-2">
                <button type="button" className="btn btn-sm" onClick={() => setCheckForm(null)} disabled={checkForm.submitting}>Cancel</button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={checkForm.submitting} data-testid="monitoring-check-save">
                  {checkForm.submitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                  Save check
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {maintenanceForm && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true" aria-label="Device maintenance mode">
          <div className="panel w-full max-w-md p-5" data-testid="device-maintenance-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-amber-300">Maintenance mode</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">Suppress alerts for {maintenanceForm.deviceName}</h2>
                <p className="mt-1 text-xs leading-relaxed text-mist-500">
                  While active, newly opened alerts are still recorded in the console but alert and recovery emails are
                  suppressed. Alerts resolve normally when the underlying condition clears.
                </p>
              </div>
              <button type="button" className="rounded p-1 text-mist-500 hover:text-mist-100" onClick={() => setMaintenanceForm(null)} disabled={maintenanceForm.submitting} aria-label="Close maintenance dialog">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={submitMaintenance} className="mt-4 space-y-3">
              <div>
                <label htmlFor="device-maintenance-duration" className="label">Duration</label>
                <select id="device-maintenance-duration" className="input" value={maintenanceForm.durationMinutes} data-testid="device-maintenance-duration" disabled={maintenanceForm.submitting} onChange={(event) => setMaintenanceForm((previous) => previous ? { ...previous, durationMinutes: event.target.value, error: null } : previous)}>
                  <option value="30">30 minutes</option>
                  <option value="60">1 hour</option>
                  <option value="240">4 hours</option>
                  <option value="720">12 hours</option>
                  <option value="1440">24 hours</option>
                  <option value="4320">3 days</option>
                  <option value="10080">7 days</option>
                </select>
              </div>
              <div>
                <label htmlFor="device-maintenance-reason" className="label">Reason (optional)</label>
                <input id="device-maintenance-reason" className="input" value={maintenanceForm.reason} maxLength={200} placeholder="e.g. SQL maintenance window" data-testid="device-maintenance-reason" disabled={maintenanceForm.submitting} onChange={(event) => setMaintenanceForm((previous) => previous ? { ...previous, reason: event.target.value, error: null } : previous)} />
              </div>
              {maintenanceForm.error && <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200"><CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" /><span>{maintenanceForm.error}</span></div>}
              <div className="flex justify-end gap-2">
                <button type="button" className="btn btn-sm" onClick={() => setMaintenanceForm(null)} disabled={maintenanceForm.submitting}>Cancel</button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={maintenanceForm.submitting} data-testid="device-maintenance-save">
                  {maintenanceForm.submitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                  Start maintenance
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
