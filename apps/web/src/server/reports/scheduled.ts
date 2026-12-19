import { parseAlertRecipientList, normalizeAlertEmailTo } from "#/lib/settings";
import { REPORT_LABELS, type ReportType } from "#/lib/reports";
import {
  isReportScheduleDue,
  reportScheduleLabel,
  reportScheduleReportLabel,
  REPORT_SCHEDULE_WEEKDAYS,
} from "#/lib/report-schedules";
import { parseSenderAddress } from "#/server/monitoring/email";
import { isoNow } from "#/server/gateway/shared";
import { buildExportCsv, loadReportsData, reportFilename } from "#/server/reports/data";
import { loadTenantSettings } from "#/server/settings";
import { writeAudit } from "#/server/authz";
import type { ReportScheduleView } from "#/lib/reports";

export interface ReportScheduleRow {
  id: string;
  tenant_id: string;
  name: string;
  report_type: string;
  frequency: string;
  weekday: number;
  hour_utc: number;
  minute_utc: number;
  recipient_emails: string | null;
  enabled: number;
  last_attempt_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReportSchedulePageState {
  schedules: ReportScheduleView[];
  emailConfigured: boolean;
}

export interface ScheduledReportSendResult {
  sent: boolean;
  messageId?: string;
  error?: string;
  reportTypes: ReportType[];
  attachmentCount: number;
  recipientCount: number;
}

export function scheduledReportEmailConfigured(env: Env): boolean {
  return Boolean(env.EMAIL && (env.ALERT_EMAIL_FROM?.trim() || env.AUTH_EMAIL_FROM?.trim()));
}

function scheduleView(row: ReportScheduleRow): ReportScheduleView {
  return {
    id: row.id,
    name: row.name,
    reportType: row.report_type,
    reportLabel: reportScheduleReportLabel(row.report_type),
    frequency: row.frequency,
    weekday: row.weekday,
    weekdayLabel: REPORT_SCHEDULE_WEEKDAYS.find((entry) => entry.value === row.weekday)?.label ?? "Monday",
    hourUtc: row.hour_utc,
    minuteUtc: row.minute_utc,
    scheduleLabel: reportScheduleLabel({
      frequency: row.frequency,
      weekday: row.weekday,
      hourUtc: row.hour_utc,
      minuteUtc: row.minute_utc,
    }),
    recipientEmails: row.recipient_emails,
    enabled: Boolean(row.enabled),
    lastAttemptAt: row.last_attempt_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function loadReportScheduleRows(env: Env, tenantId: string): Promise<ReportScheduleRow[]> {
  const rows = await env.DB.prepare(
    "SELECT * FROM report_schedules WHERE tenant_id = ? ORDER BY name COLLATE NOCASE ASC",
  )
    .bind(tenantId)
    .all<ReportScheduleRow>();
  return rows.results ?? [];
}

export async function loadReportSchedulePageState(env: Env, tenantId: string): Promise<ReportSchedulePageState> {
  const rows = await loadReportScheduleRows(env, tenantId);
  return {
    schedules: rows.map(scheduleView),
    emailConfigured: scheduledReportEmailConfigured(env),
  };
}

export async function loadReportScheduleRow(
  env: Env,
  tenantId: string,
  scheduleId: string,
): Promise<ReportScheduleRow | null> {
  return env.DB.prepare("SELECT * FROM report_schedules WHERE id = ? AND tenant_id = ?")
    .bind(scheduleId, tenantId)
    .first<ReportScheduleRow>();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function reportScheduleTypes(reportType: string): ReportType[] {
  if (reportType === "all") return ["posture-summary", "patch-compliance", "vulnerabilities", "software-inventory"];
  if (reportType in REPORT_LABELS) return [reportType as ReportType];
  return ["posture-summary"];
}

async function resolveReportRecipients(env: Env, tenantId: string, schedule: ReportScheduleRow): Promise<string[]> {
  const explicit = parseAlertRecipientList(schedule.recipient_emails);
  if (explicit.length > 0) return explicit.slice(0, 20);
  const settings = await loadTenantSettings(env, tenantId);
  const workspace = parseAlertRecipientList(settings.alertEmailTo);
  if (workspace.length > 0) return workspace.slice(0, 20);
  return parseAlertRecipientList(env.ALERT_EMAIL_TO ?? "").slice(0, 20);
}

export function normalizeScheduleRecipients(value: string | null | undefined): string | null {
  return normalizeAlertEmailTo(value ?? "");
}

export async function sendScheduledReport(
  env: Env,
  tenantId: string,
  schedule: ReportScheduleRow,
): Promise<ScheduledReportSendResult> {
  const reportTypes = reportScheduleTypes(schedule.report_type);
  const recipients = await resolveReportRecipients(env, tenantId, schedule);
  if (recipients.length === 0) {
    return {
      sent: false,
      error: "No recipients are configured for this schedule, the workspace, or the Worker fallback.",
      reportTypes,
      attachmentCount: 0,
      recipientCount: 0,
    };
  }
  if (!env.EMAIL) {
    return {
      sent: false,
      error: "Cloudflare Email binding (EMAIL) is not configured.",
      reportTypes,
      attachmentCount: 0,
      recipientCount: recipients.length,
    };
  }
  const from = env.ALERT_EMAIL_FROM?.trim() || env.AUTH_EMAIL_FROM?.trim() || "";
  if (!from) {
    return {
      sent: false,
      error: "Sender address (ALERT_EMAIL_FROM or AUTH_EMAIL_FROM) is not configured.",
      reportTypes,
      attachmentCount: 0,
      recipientCount: recipients.length,
    };
  }

  const workspace = await env.DB.prepare("SELECT name FROM organization WHERE id = ?")
    .bind(tenantId)
    .first<{ name: string }>();
  const workspaceName = workspace?.name ?? "Workspace";
  const now = new Date();
  const data = await loadReportsData(tenantId);
  const csvFiles = await Promise.all(
    reportTypes.map(async (type) => {
      const exported = await buildExportCsv(tenantId, type);
      return {
        type,
        filename: reportFilename(type, now),
        csv: exported.csv,
        rowCount: exported.rowCount,
      };
    }),
  );
  const attachments = csvFiles.map((file) => ({
    disposition: "attachment" as const,
    filename: file.filename,
    type: "text/csv; charset=utf-8",
    content: file.csv,
  }));
  const reportLabel = reportScheduleReportLabel(schedule.report_type);
  const scheduleLabel = reportScheduleLabel({
    frequency: schedule.frequency,
    weekday: schedule.weekday,
    hourUtc: schedule.hour_utc,
    minuteUtc: schedule.minute_utc,
  });
  const summary = data.summary;
  const reportsUrl = env.BETTER_AUTH_URL ? `${env.BETTER_AUTH_URL.replace(/\/+$/, "")}/reports` : "";
  const lines = [
    `Scheduled report: ${schedule.name}`,
    `Workspace: ${workspaceName}`,
    `Reports: ${reportLabel}`,
    `Schedule: ${scheduleLabel}`,
    `Generated: ${now.toISOString()}`,
    "",
    `Devices: ${summary.totalDevices} (${data.devices.filter((device) => device.online).length} online)`,
    `Patch compliance: ${summary.patchCompliancePercent}% (${summary.patchCompliantDevices}/${summary.totalDevices} compliant)`,
    `Open CVE findings: ${summary.openFindings} (${summary.openOsFindings} OS, ${summary.openApplicationFindings} app; ${summary.openCritical} critical, ${summary.openImportant} important)`,
    `Remediation rate (30d): ${summary.remediationRatePercent}% (${summary.resolvedLast30Days} resolved)`,
    `Patch operations (30d): ${summary.patchOperationsLast30Days} at ${summary.patchOperationSuccessRatePercent}% success`,
    `Open accepted-risk findings: ${summary.acceptedRiskOpen}`,
    "",
    "Attached CSV files:",
    ...csvFiles.map((file) => `- ${file.filename} (${file.rowCount} row${file.rowCount === 1 ? "" : "s"})`),
    ...(reportsUrl ? ["", `Open the console reports page: ${reportsUrl}`] : []),
  ];
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;line-height:1.5;color:#111">
<h2 style="font-size:18px;margin:0 0 8px">${escapeHtml(schedule.name)}</h2>
<p style="font-size:13px;color:#475569;margin:0 0 12px">${escapeHtml(workspaceName)} &middot; ${escapeHtml(reportLabel)} &middot; ${escapeHtml(scheduleLabel)}</p>
<table style="border-collapse:collapse;font-size:13px">
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Devices</td><td>${summary.totalDevices} (${data.devices.filter((device) => device.online).length} online)</td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Patch compliance</td><td>${summary.patchCompliancePercent}% (${summary.patchCompliantDevices}/${summary.totalDevices})</td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Open CVE findings</td><td>${summary.openFindings} (${summary.openOsFindings} OS / ${summary.openApplicationFindings} app)</td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Critical / Important</td><td>${summary.openCritical} / ${summary.openImportant}</td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Remediation rate (30d)</td><td>${summary.remediationRatePercent}% (${summary.resolvedLast30Days} resolved)</td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Accepted risk</td><td>${summary.acceptedRiskOpen}</td></tr>
</table>
<p style="font-size:13px;margin-top:14px">Attached: ${csvFiles.map((file) => `${escapeHtml(file.filename)} (${file.rowCount} rows)`).join(", ")}</p>
${reportsUrl ? `<p><a href="${escapeHtml(reportsUrl)}">Open reports</a></p>` : ""}
<p style="font-size:12px;color:#64748b">Sent by OpenRMM &middot; BuiltNetwork</p>
</div>`;

  try {
    const result = await env.EMAIL.send({
      from: parseSenderAddress(from),
      to: recipients,
      subject: `[OpenRMM] ${workspaceName}: ${schedule.name}`,
      text: lines.join("\n"),
      html,
      attachments,
    });
    return {
      sent: true,
      messageId: result?.messageId,
      reportTypes,
      attachmentCount: attachments.length,
      recipientCount: recipients.length,
    };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return {
      sent: false,
      error: message,
      reportTypes,
      attachmentCount: attachments.length,
      recipientCount: recipients.length,
    };
  }
}

async function recordScheduleRun(
  env: Env,
  schedule: ReportScheduleRow,
  result: ScheduledReportSendResult,
  actorUserId: string | null,
  trigger: "scheduled" | "manual",
): Promise<void> {
  const now = isoNow();
  await env.DB.prepare(
    `UPDATE report_schedules
        SET last_attempt_at = ?, last_run_at = ?, last_status = ?, last_error = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?`,
  )
    .bind(
      now,
      result.sent ? now : schedule.last_run_at,
      result.sent ? "sent" : "failed",
      result.sent ? null : (result.error ?? "Unknown scheduled report failure.").slice(0, 500),
      now,
      schedule.id,
      schedule.tenant_id,
    )
    .run();
  await writeAudit({
    tenantId: schedule.tenant_id,
    actorUserId,
    action: result.sent ? "report.scheduled_sent" : "report.scheduled_failed",
    targetType: "report_schedule",
    targetId: schedule.id,
    metadata: {
      name: schedule.name,
      trigger,
      reportType: schedule.report_type,
      reportTypes: result.reportTypes,
      attachmentCount: result.attachmentCount,
      recipientCount: result.recipientCount,
      ...(result.messageId ? { messageId: result.messageId } : {}),
      ...(result.error ? { error: result.error } : {}),
    },
  });
}

export async function runScheduleNow(
  env: Env,
  tenantId: string,
  scheduleId: string,
  actorUserId: string,
): Promise<{ result: ScheduledReportSendResult; state: ReportSchedulePageState }> {
  const schedule = await loadReportScheduleRow(env, tenantId, scheduleId);
  if (!schedule) throw new Error("Scheduled report not found in this workspace.");
  const result = await sendScheduledReport(env, tenantId, schedule);
  await recordScheduleRun(env, schedule, result, actorUserId, "manual");
  return { result, state: await loadReportSchedulePageState(env, tenantId) };
}

export interface ScheduledReportTickResult {
  checked: number;
  due: number;
  sent: number;
  failed: number;
}

/**
 * Minute cron: evaluates enabled report schedules in UTC, sends at most once per
 * scheduled slot within a 15-minute grace window, and records delivery status.
 */
export async function runScheduledReportsTick(
  env: Env,
  scheduledMs = Date.now(),
): Promise<ScheduledReportTickResult> {
  const result: ScheduledReportTickResult = { checked: 0, due: 0, sent: 0, failed: 0 };
  const rows = await env.DB.prepare(
    "SELECT * FROM report_schedules WHERE enabled = 1 ORDER BY tenant_id, name COLLATE NOCASE LIMIT 500",
  ).all<ReportScheduleRow>();
  for (const row of rows.results ?? []) {
    result.checked += 1;
    if (
      !isReportScheduleDue(
        {
          enabled: Boolean(row.enabled),
          frequency: row.frequency,
          weekday: row.weekday,
          hourUtc: row.hour_utc,
          minuteUtc: row.minute_utc,
        },
        scheduledMs,
        row.last_attempt_at,
      )
    ) {
      continue;
    }
    result.due += 1;
    const send = await sendScheduledReport(env, row.tenant_id, row);
    if (send.sent) result.sent += 1;
    else result.failed += 1;
    await recordScheduleRun(env, row, send, null, "scheduled");
  }
  return result;
}
