import { useState } from "react";
import { Link, createFileRoute } from "@tanstack/react-router";
import {
  BarChart3,
  CalendarClock,
  CircleAlert,
  Download,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { formatDateTime, formatRelativeTime, friendlyError } from "#/lib/format";
import {
  DEVICE_POSTURE_LABELS,
  DEVICE_POSTURE_RANK,
  devicePostureBadgeClass,
  type DevicePostureLevel,
} from "#/lib/posture";
import {
  REPORT_LABELS,
  REPORT_TYPES,
  type ReportScheduleView,
  type ReportType,
  type ReportsPageData,
} from "#/lib/reports";
import {
  REPORT_SCHEDULE_FREQUENCIES,
  REPORT_SCHEDULE_REPORT_TYPES,
  REPORT_SCHEDULE_WEEKDAYS,
  reportScheduleReportLabel,
  type ReportScheduleFrequency,
  type ReportScheduleReportType,
} from "#/lib/report-schedules";
import { exportReportFn, getReportsPageFn } from "#/server/functions/reports";
import {
  createReportScheduleFn,
  deleteReportScheduleFn,
  sendReportScheduleNowFn,
  setReportScheduleEnabledFn,
  updateReportScheduleFn,
} from "#/server/functions/report-schedules";

export const Route = createFileRoute("/_app/reports")({
  loader: () => getReportsPageFn(),
  component: ReportsPage,
});

function SummaryCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="panel px-4 py-3.5">
      <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">{label}</p>
      <p className="mt-1.5 text-xl font-semibold tabular-nums text-mist-100">{value}</p>
      <p className="mt-1 text-[11px] text-mist-500">{detail}</p>
    </div>
  );
}

function postureCountsText(counts: Record<DevicePostureLevel, number>): string {
  return (["critical", "at_risk", "needs_attention", "healthy", "unknown"] as DevicePostureLevel[])
    .filter((level) => counts[level] > 0)
    .map((level) => `${counts[level]} ${DEVICE_POSTURE_LABELS[level].toLowerCase()}`)
    .join(", ") || "No devices yet";
}

function ReportsPage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState<ReportsPageData>(initial);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState<ReportType | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [scheduleBusy, setScheduleBusy] = useState<string | null>(null);
  const [scheduleNotice, setScheduleNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [scheduleForm, setScheduleForm] = useState<{
    scheduleId: string | null;
    name: string;
    reportType: ReportScheduleReportType;
    frequency: ReportScheduleFrequency;
    weekday: number;
    hourUtc: string;
    minuteUtc: string;
    recipientEmails: string;
    enabled: boolean;
    submitting: boolean;
    error: string | null;
  } | null>(null);

  async function refresh() {
    setRefreshing(true);
    setError(null);
    try {
      setData(await getReportsPageFn());
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setRefreshing(false);
    }
  }

  function openCreateSchedule() {
    setScheduleNotice(null);
    setScheduleForm({
      scheduleId: null,
      name: "",
      reportType: "all",
      frequency: "weekly",
      weekday: 1,
      hourUtc: "6",
      minuteUtc: "0",
      recipientEmails: "",
      enabled: true,
      submitting: false,
      error: null,
    });
  }

  function openEditSchedule(schedule: ReportScheduleView) {
    setScheduleNotice(null);
    setScheduleForm({
      scheduleId: schedule.id,
      name: schedule.name,
      reportType: (REPORT_SCHEDULE_REPORT_TYPES as readonly string[]).includes(schedule.reportType)
        ? (schedule.reportType as ReportScheduleReportType)
        : "all",
      frequency: (REPORT_SCHEDULE_FREQUENCIES as readonly string[]).includes(schedule.frequency)
        ? (schedule.frequency as ReportScheduleFrequency)
        : "weekly",
      weekday: schedule.weekday,
      hourUtc: String(schedule.hourUtc),
      minuteUtc: String(schedule.minuteUtc),
      recipientEmails: schedule.recipientEmails ?? "",
      enabled: schedule.enabled,
      submitting: false,
      error: null,
    });
  }

  async function submitSchedule(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!scheduleForm || scheduleForm.submitting) return;
    const name = scheduleForm.name.trim();
    const hour = Number(scheduleForm.hourUtc);
    const minute = Number(scheduleForm.minuteUtc);
    if (name.length < 2) {
      setScheduleForm((previous) => (previous ? { ...previous, error: "Enter a schedule name (2-80 characters)." } : previous));
      return;
    }
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      setScheduleForm((previous) =>
        previous ? { ...previous, error: "Enter a valid UTC hour (0-23) and minute (0-59)." } : previous,
      );
      return;
    }
    setScheduleForm((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    try {
      const payload = {
        name,
        reportType: scheduleForm.reportType,
        frequency: scheduleForm.frequency,
        weekday: scheduleForm.frequency === "daily" ? 1 : scheduleForm.weekday,
        hourUtc: hour,
        minuteUtc: minute,
        recipientEmails: scheduleForm.recipientEmails.trim() || null,
        enabled: scheduleForm.enabled,
      };
      const response = scheduleForm.scheduleId
        ? await updateReportScheduleFn({ data: { scheduleId: scheduleForm.scheduleId, ...payload } })
        : await createReportScheduleFn({ data: payload });
      setData((previous) => ({
        ...previous,
        schedules: response.page.schedules,
        scheduledReportEmailsConfigured: response.page.emailConfigured,
      }));
      setScheduleNotice({
        tone: "ok",
        text: scheduleForm.scheduleId ? `Scheduled report "${name}" updated.` : `Scheduled report "${name}" created.`,
      });
      setScheduleForm(null);
    } catch (cause) {
      setScheduleForm((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  async function toggleSchedule(schedule: ReportScheduleView) {
    if (scheduleBusy) return;
    setScheduleBusy(`toggle:${schedule.id}`);
    setScheduleNotice(null);
    try {
      const response = await setReportScheduleEnabledFn({
        data: { scheduleId: schedule.id, enabled: !schedule.enabled },
      });
      setData((previous) => ({
        ...previous,
        schedules: response.page.schedules,
        scheduledReportEmailsConfigured: response.page.emailConfigured,
      }));
      setScheduleNotice({ tone: "ok", text: `Scheduled report "${schedule.name}" ${schedule.enabled ? "disabled" : "enabled"}.` });
    } catch (cause) {
      setScheduleNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setScheduleBusy(null);
    }
  }

  async function removeSchedule(schedule: ReportScheduleView) {
    if (scheduleBusy) return;
    if (!window.confirm(`Delete scheduled report "${schedule.name}"? Future deliveries will stop.`)) return;
    setScheduleBusy(`delete:${schedule.id}`);
    setScheduleNotice(null);
    try {
      const response = await deleteReportScheduleFn({ data: { scheduleId: schedule.id } });
      setData((previous) => ({
        ...previous,
        schedules: response.page.schedules,
        scheduledReportEmailsConfigured: response.page.emailConfigured,
      }));
      setScheduleNotice({ tone: "ok", text: `Scheduled report "${schedule.name}" deleted.` });
    } catch (cause) {
      setScheduleNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setScheduleBusy(null);
    }
  }

  async function sendScheduleNow(schedule: ReportScheduleView) {
    if (scheduleBusy) return;
    setScheduleBusy(`send:${schedule.id}`);
    setScheduleNotice(null);
    try {
      const response = await sendReportScheduleNowFn({ data: { scheduleId: schedule.id } });
      setData((previous) => ({
        ...previous,
        schedules: response.page.schedules,
        scheduledReportEmailsConfigured: response.page.emailConfigured,
      }));
      setScheduleNotice({
        tone: response.result.sent ? "ok" : "error",
        text: response.result.sent
          ? `Sent "${schedule.name}" with ${response.result.attachmentCount} CSV attachment(s) to ${response.result.recipientCount} recipient(s).`
          : `Could not send "${schedule.name}": ${response.result.error ?? "unknown error"}`,
      });
    } catch (cause) {
      setScheduleNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setScheduleBusy(null);
    }
  }

  async function handleExport(type: ReportType) {
    setExporting(type);
    setError(null);
    setNotice(null);
    try {
      const result = await exportReportFn({ data: { type } });
      const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = result.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      setNotice(`Exported ${result.rowCount} row(s) to ${result.filename}.`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setExporting(null);
    }
  }

  const summary = data.summary;
  const sortedDevices = [...data.devices].sort(
    (left, right) =>
      DEVICE_POSTURE_RANK[left.posture] - DEVICE_POSTURE_RANK[right.posture] ||
      right.overdueSecurity - left.overdueSecurity ||
      right.openCritical - left.openCritical ||
      left.deviceName.localeCompare(right.deviceName, undefined, { sensitivity: "base" }),
  );

  return (
    <div className="fade-in space-y-6" data-page="reports">
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Security posture & reporting</p>
          <h1 className="mt-1.5 flex items-center gap-2.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            <BarChart3 className="h-6 w-6 text-brand-300" /> Reports
          </h1>
          <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-mist-500">
            One view of patch compliance, vulnerability remediation progress, and each device&apos;s combined risk so you
            know which endpoints need attention first. Exports are tenant-scoped CSV files.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-mist-500" suppressHydrationWarning>
            Generated {formatRelativeTime(data.generatedAt)}
          </span>
          <button type="button" className="btn btn-sm" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Refresh
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200">
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-4 py-3 text-sm text-emerald-100">
          {notice}
        </div>
      )}

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <SummaryCard
          label="Patch compliance"
          value={`${summary.patchCompliancePercent}%`}
          detail={`${summary.patchCompliantDevices} of ${summary.totalDevices} device(s) have no missing security updates; ${summary.scannedDevices} scanned`}
        />
        <SummaryCard
          label="Open CVEs"
          value={String(summary.openFindings)}
          detail={`${summary.openOsFindings} OS / ${summary.openApplicationFindings} app; ${summary.openCritical} critical, ${summary.openImportant} important, ${summary.exploitedOpen} exploited; ${summary.assessedDevices} device(s) assessed`}
        />
        <SummaryCard
          label="Remediation rate (30d)"
          value={`${summary.remediationRatePercent}%`}
          detail={`${summary.resolvedLast30Days} finding(s) resolved in 30 days; ${summary.acceptedRiskOpen} accepted-risk open`}
        />
        <SummaryCard
          label="Patch operations (30d)"
          value={`${summary.patchOperationsLast30Days}`}
          detail={`${summary.patchOperationSuccessRatePercent}% succeeded; ${postureCountsText(summary.postureCounts)}`}
        />
      </section>

      <section className="panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-mist-100">Export reports</h2>
            <p className="mt-0.5 text-xs text-mist-500">CSV downloads include only this workspace&apos;s data and are recorded in the audit log.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {REPORT_TYPES.map((type) => (
              <button
                key={type}
                type="button"
                className="btn btn-sm"
                onClick={() => void handleExport(type)}
                disabled={exporting !== null}
                data-testid={`report-export-${type}`}
              >
                {exporting === type ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {REPORT_LABELS[type]}
              </button>
            ))}
          </div>
        </div>
      </section>

      {data.canAdmin && (
        <section className="panel overflow-hidden" data-testid="reports-scheduled">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] px-4 py-3.5">
            <div className="flex items-center gap-2">
              <CalendarClock className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Scheduled report delivery</h2>
                <p className="mt-0.5 text-xs leading-relaxed text-mist-500">
                  Email CSV reports automatically on a UTC schedule. A minute cron sends each slot once within a
                  15-minute grace window and records delivery status and audit events.
                </p>
              </div>
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={openCreateSchedule} data-testid="schedule-new">
              <Plus className="h-3.5 w-3.5" /> New schedule
            </button>
          </div>
          {!data.scheduledReportEmailsConfigured && (
            <div className="border-b border-amber-400/20 bg-amber-400/[0.07] px-4 py-2.5 text-[11.5px] leading-relaxed text-amber-100">
              Email delivery is not fully configured (Cloudflare EMAIL binding plus ALERT_EMAIL_FROM or AUTH_EMAIL_FROM
              is required). Schedules can be saved, but sends will fail until sender settings are configured.
            </div>
          )}
          {scheduleNotice && (
            <div
              role={scheduleNotice.tone === "error" ? "alert" : "status"}
              className={`flex items-start justify-between gap-3 border-b px-4 py-2.5 text-[11.5px] leading-relaxed ${
                scheduleNotice.tone === "error"
                  ? "border-red-400/20 bg-red-400/10 text-red-200"
                  : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100"
              }`}
            >
              <span>{scheduleNotice.text}</span>
              <button type="button" onClick={() => setScheduleNotice(null)} aria-label="Dismiss schedule notice">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {data.schedules.length === 0 ? (
            <p className="px-4 py-7 text-center text-xs text-mist-500">
              No scheduled reports yet. Create one to deliver posture, patch, vulnerability, or software CSV reports by
              email automatically.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1020px] text-left text-xs">
                <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">Schedule</th>
                    <th className="px-3 py-2.5 font-semibold">Reports</th>
                    <th className="px-3 py-2.5 font-semibold">Cadence</th>
                    <th className="px-3 py-2.5 font-semibold">Recipients</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    <th className="px-3 py-2.5 font-semibold">Last run</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.schedules.map((schedule) => (
                    <tr key={schedule.id} className="border-t border-white/[0.05] align-top" data-schedule-id={schedule.id}>
                      <td className="px-4 py-3">
                        <p className="font-semibold text-mist-100">{schedule.name}</p>
                        <p className="mt-0.5 text-[10.5px] text-mist-500">Created {formatDateTime(schedule.createdAt)}</p>
                      </td>
                      <td className="px-3 py-3 text-mist-300">{schedule.reportLabel}</td>
                      <td className="px-3 py-3 text-mist-300">{schedule.scheduleLabel}</td>
                      <td className="max-w-[220px] break-words px-3 py-3 text-[11px] text-mist-400">
                        {schedule.recipientEmails ?? "Workspace alert recipients"}
                      </td>
                      <td className="px-3 py-3">
                        <span className={`badge ${schedule.enabled ? (schedule.lastStatus === "failed" ? "badge-warn" : "badge-ok") : "badge-muted"}`}>
                          {schedule.enabled ? "Enabled" : "Disabled"}
                        </span>
                        {schedule.lastStatus && (
                          <p className={`mt-1 text-[10.5px] ${schedule.lastStatus === "failed" ? "text-red-300" : "text-emerald-300"}`}>
                            Last {schedule.lastStatus}
                          </p>
                        )}
                        {schedule.lastError && (
                          <p className="mt-0.5 max-w-[200px] break-words text-[10.5px] text-red-300" title={schedule.lastError}>
                            {schedule.lastError}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 text-[11px] text-mist-500" suppressHydrationWarning>
                        {schedule.lastRunAt ? formatRelativeTime(schedule.lastRunAt) : "Never"}
                        {schedule.lastAttemptAt && !schedule.lastRunAt && (
                          <span className="block" suppressHydrationWarning>
                            Attempted {formatRelativeTime(schedule.lastAttemptAt)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void sendScheduleNow(schedule)}
                            disabled={scheduleBusy !== null}
                            data-testid={`schedule-send-${schedule.id}`}
                            title="Send this scheduled report now"
                          >
                            {scheduleBusy === `send:${schedule.id}` ? (
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Send className="h-3.5 w-3.5" />
                            )}
                            Send now
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => openEditSchedule(schedule)}
                            disabled={scheduleBusy !== null}
                            data-testid={`schedule-edit-${schedule.id}`}
                          >
                            <Pencil className="h-3.5 w-3.5" /> Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void toggleSchedule(schedule)}
                            disabled={scheduleBusy !== null}
                            data-testid={`schedule-toggle-${schedule.id}`}
                          >
                            {scheduleBusy === `toggle:${schedule.id}` ? (
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            ) : null}
                            {schedule.enabled ? "Disable" : "Enable"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm text-red-200"
                            onClick={() => void removeSchedule(schedule)}
                            disabled={scheduleBusy !== null}
                            data-testid={`schedule-delete-${schedule.id}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" /> Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {scheduleForm && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/65 p-4" role="dialog" aria-modal="true">
          <div className="panel w-full max-w-lg p-5" data-testid="report-schedule-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Scheduled report</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">
                  {scheduleForm.scheduleId ? "Edit schedule" : "New schedule"}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setScheduleForm(null)}
                disabled={scheduleForm.submitting}
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                aria-label="Close schedule dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={submitSchedule} className="mt-4 space-y-3">
              <div>
                <label htmlFor="schedule-name" className="label">Name</label>
                <input
                  id="schedule-name"
                  className="input"
                  maxLength={80}
                  value={scheduleForm.name}
                  onChange={(event) =>
                    setScheduleForm((previous) => (previous ? { ...previous, name: event.target.value } : previous))
                  }
                  placeholder="Weekly security posture"
                  data-testid="report-schedule-name"
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="schedule-report-type" className="label">Reports</label>
                  <select
                    id="schedule-report-type"
                    className="input"
                    value={scheduleForm.reportType}
                    onChange={(event) =>
                      setScheduleForm((previous) =>
                        previous ? { ...previous, reportType: event.target.value as ReportScheduleReportType } : previous,
                      )
                    }
                    data-testid="report-schedule-report-type"
                  >
                    {REPORT_SCHEDULE_REPORT_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {reportScheduleReportLabel(type)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="schedule-frequency" className="label">Cadence</label>
                  <select
                    id="schedule-frequency"
                    className="input"
                    value={scheduleForm.frequency}
                    onChange={(event) =>
                      setScheduleForm((previous) =>
                        previous ? { ...previous, frequency: event.target.value as ReportScheduleFrequency } : previous,
                      )
                    }
                    data-testid="report-schedule-frequency"
                  >
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                  </select>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-4">
                <div>
                  <label htmlFor="schedule-weekday" className="label">Weekday (UTC)</label>
                  <select
                    id="schedule-weekday"
                    className="input"
                    value={scheduleForm.weekday}
                    disabled={scheduleForm.frequency === "daily"}
                    onChange={(event) =>
                      setScheduleForm((previous) =>
                        previous ? { ...previous, weekday: Number(event.target.value) } : previous,
                      )
                    }
                    data-testid="report-schedule-weekday"
                  >
                    {REPORT_SCHEDULE_WEEKDAYS.map((day) => (
                      <option key={day.value} value={day.value}>{day.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="schedule-hour" className="label">Hour (UTC)</label>
                  <input
                    id="schedule-hour"
                    type="number"
                    min={0}
                    max={23}
                    className="input"
                    value={scheduleForm.hourUtc}
                    onChange={(event) =>
                      setScheduleForm((previous) => (previous ? { ...previous, hourUtc: event.target.value } : previous))
                    }
                    data-testid="report-schedule-hour"
                  />
                </div>
                <div>
                  <label htmlFor="schedule-minute" className="label">Minute</label>
                  <input
                    id="schedule-minute"
                    type="number"
                    min={0}
                    max={59}
                    className="input"
                    value={scheduleForm.minuteUtc}
                    onChange={(event) =>
                      setScheduleForm((previous) => (previous ? { ...previous, minuteUtc: event.target.value } : previous))
                    }
                    data-testid="report-schedule-minute"
                  />
                </div>
                <div className="flex items-end">
                  <label className="flex items-center gap-2 text-xs text-mist-300">
                    <input
                      type="checkbox"
                      checked={scheduleForm.enabled}
                      onChange={(event) =>
                        setScheduleForm((previous) => (previous ? { ...previous, enabled: event.target.checked } : previous))
                      }
                    />
                    Enabled
                  </label>
                </div>
              </div>
              <div>
                <label htmlFor="schedule-recipients" className="label">Recipient emails (optional)</label>
                <input
                  id="schedule-recipients"
                  className="input"
                  value={scheduleForm.recipientEmails}
                  onChange={(event) =>
                    setScheduleForm((previous) => (previous ? { ...previous, recipientEmails: event.target.value } : previous))
                  }
                  placeholder="Leave blank to use workspace alert recipients"
                  data-testid="report-schedule-recipients"
                />
                <p className="mt-1 text-[11px] leading-relaxed text-mist-500">
                  Comma-separated, up to 20 addresses. Blank uses Workspace settings alert recipients, then the Worker
                  ALERT_EMAIL_TO fallback. Schedules use UTC and deliver CSV report attachments.
                </p>
              </div>
              {scheduleForm.error && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                  <span>{scheduleForm.error}</span>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button type="button" className="btn btn-sm" onClick={() => setScheduleForm(null)} disabled={scheduleForm.submitting}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={scheduleForm.submitting} data-testid="report-schedule-save">
                  {scheduleForm.submitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                  {scheduleForm.scheduleId ? "Save changes" : "Create schedule"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-[1.55fr_1fr]">
        <section className="panel overflow-hidden">
          <div className="border-b border-white/[0.07] px-4 py-3">
            <h2 className="text-sm font-semibold text-mist-100">Device security posture</h2>
            <p className="mt-0.5 text-xs text-mist-500">
              Riskiest devices first: critical = exploited/critical CVE or overdue security update; at risk = missing security update or important CVE.
            </p>
          </div>
          {sortedDevices.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-mist-500">No enrolled devices yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">Device</th>
                    <th className="px-4 py-2.5 font-semibold">Posture</th>
                    <th className="px-4 py-2.5 font-semibold">Patch</th>
                    <th className="px-4 py-2.5 font-semibold">CVEs</th>
                    <th className="px-4 py-2.5 font-semibold">Policy / deadline</th>
                    <th className="px-4 py-2.5 font-semibold">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedDevices.map((device) => (
                    <tr key={device.deviceId} className="border-t border-white/[0.05] align-top">
                      <td className="px-4 py-3">
                        <Link
                          to="/devices/$deviceId"
                          params={{ deviceId: device.deviceId }}
                          className="font-semibold text-mist-100 no-underline hover:text-brand-300"
                        >
                          {device.deviceName}
                        </Link>
                        <p className="mt-0.5 text-[11px] text-mist-500">
                          {device.siteName ?? "No site"} - {device.online ? "Online" : "Offline"}
                        </p>
                        <p className="mt-0.5 text-[11px] text-mist-500">Agent {device.agentVersion}</p>
                      </td>
                      <td className="px-4 py-3">
                        <span className={devicePostureBadgeClass(device.posture)}>{DEVICE_POSTURE_LABELS[device.posture]}</span>
                      </td>
                      <td className="px-4 py-3 tabular-nums text-mist-300">
                        {device.patchScanned ? (
                          <>
                            <p>
                              {device.missingSecurity} security ({device.missingCritical} critical) / {device.missingTotal} total
                            </p>
                            <p className="mt-0.5 text-[11px] text-mist-500">
                              {device.overdueSecurity > 0 ? `${device.overdueSecurity} overdue` : "Not overdue"}
                              {device.rebootRequired ? " - reboot required" : ""}
                            </p>
                          </>
                        ) : device.patchError ? (
                          <span className="text-amber-200">Scan error: {device.patchError}</span>
                        ) : (
                          <span className="text-mist-500">Not scanned</span>
                        )}
                      </td>
                      <td className="px-4 py-3 tabular-nums text-mist-300">
                        {device.openCritical + device.openImportant + device.acceptedRiskOpen > 0 ? (
                          <>
                            <p>
                              {device.openCritical} crit / {device.openImportant} imp
                            </p>
                            <p className="mt-0.5 text-[11px] text-mist-500">
                              {device.exploitedOpen > 0 ? `${device.exploitedOpen} exploited` : "None exploited"}
                              {device.acceptedRiskOpen > 0 ? ` - ${device.acceptedRiskOpen} accepted` : ""}
                            </p>
                            <p className="mt-0.5 text-[10.5px] text-mist-500">
                              OS: {device.openOs} - Apps: {device.openApplication}
                            </p>
                          </>
                        ) : (
                          <span className="text-mist-500">{device.vulnAssessed ? "None open" : "Not assessed"}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-mist-300">
                        <p>{device.effectivePolicyName ?? "No patch policy"}</p>
                        <p className="mt-0.5 text-[11px] text-mist-500">
                          {device.deadlineDays > 0 ? `${device.deadlineDays}-day deadline` : "Deadline disabled"}
                        </p>
                        {device.scannedAt && (
                          <p className="mt-0.5 text-[11px] text-mist-500">Scanned {formatDateTime(device.scannedAt)}</p>
                        )}
                      </td>
                      <td className="max-w-[260px] px-4 py-3 text-[11px] leading-relaxed text-mist-400">
                        {device.reasons.length > 0 ? device.reasons.join("; ") : "No open issues"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel overflow-hidden">
          <div className="border-b border-white/[0.07] px-4 py-3">
            <h2 className="text-sm font-semibold text-mist-100">Top open CVEs by affected devices</h2>
            <p className="mt-0.5 text-xs text-mist-500">Accepted-risk findings are excluded.</p>
          </div>
          {data.topFindings.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-mist-500">No open critical/important findings to rank.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">CVE</th>
                    <th className="px-4 py-2.5 font-semibold">Severity</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Devices</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topFindings.map((finding) => (
                    <tr key={finding.cveNumber} className="border-t border-white/[0.05] align-top">
                      <td className="px-4 py-2.5">
                        <p className="font-mono font-semibold text-mist-100">{finding.cveNumber}</p>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-mist-400" title={finding.title}>
                          {finding.title}
                        </p>
                        {finding.exploited && <span className="mt-1 inline-block badge badge-fail">Exploited</span>}
                      </td>
                      <td className="px-4 py-2.5 text-mist-300">{finding.severity ?? "Unknown"}</td>
                      <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-mist-100">{finding.affectedDevices}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <section className="panel overflow-hidden" data-testid="reports-top-applications">
        <div className="border-b border-white/[0.07] px-4 py-3">
          <h2 className="text-sm font-semibold text-mist-100">Top vulnerable applications by affected devices</h2>
          <p className="mt-0.5 text-xs text-mist-500">
            Third-party findings from supported managed catalog apps matched against NVD advisories.
          </p>
        </div>
        {data.topApplications.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-mist-500">No open third-party application findings to rank.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
                <tr>
                  <th className="px-4 py-2.5 font-semibold">Application</th>
                  <th className="px-4 py-2.5 font-semibold">Vendor</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Devices</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Open</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Critical / Important</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Accepted risk</th>
                </tr>
              </thead>
              <tbody>
                {data.topApplications.map((application) => (
                  <tr key={application.productKey} className="border-t border-white/[0.05] align-top">
                    <td className="px-4 py-2.5">
                      <p className="font-semibold text-mist-100">{application.productName}</p>
                      <p className="mt-0.5 font-mono text-[10px] text-mist-500">{application.productKey}</p>
                    </td>
                    <td className="px-4 py-2.5 text-mist-300">{application.vendor ?? "-"}</td>
                    <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-mist-100">
                      {application.affectedDevices}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-mist-200">{application.openTotal}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-mist-200">
                      {application.openCritical} / {application.openImportant}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-mist-400">{application.acceptedRiskOpen}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
