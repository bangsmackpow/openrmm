import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import {
  REPORT_SCHEDULE_FREQUENCIES,
  REPORT_SCHEDULE_REPORT_TYPES,
} from "#/lib/report-schedules";
import { parseAlertRecipientList } from "#/lib/settings";
import {
  loadReportSchedulePageState,
  loadReportScheduleRow,
  normalizeScheduleRecipients,
  runScheduleNow,
} from "#/server/reports/scheduled";

export type { ReportSchedulePageState } from "#/server/reports/scheduled";

async function assertUniqueScheduleName(tenantId: string, name: string, excludeId?: string): Promise<void> {
  const duplicate = await env.DB.prepare(
    `SELECT id FROM report_schedules
      WHERE tenant_id = ? AND lower(name) = lower(?) AND (? IS NULL OR id != ?)
      LIMIT 1`,
  )
    .bind(tenantId, name, excludeId ?? null, excludeId ?? "")
    .first<{ id: string }>();
  if (duplicate) throw new Error(`A scheduled report named "${name}" already exists in this workspace.`);
}

function normalizeScheduleRecipientInput(value: string | null | undefined): string | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  const parsed = parseAlertRecipientList(raw);
  if (parsed.length === 0) throw new Error("Enter at least one valid recipient email address, or leave blank to use workspace alert recipients.");
  if (parsed.length > 20) throw new Error("Enter at most 20 recipients for a scheduled report.");
  return normalizeScheduleRecipients(raw);
}

const scheduleFieldsSchema = z.object({
  name: z.string().trim().min(2).max(80),
  reportType: z.enum(REPORT_SCHEDULE_REPORT_TYPES),
  frequency: z.enum(REPORT_SCHEDULE_FREQUENCIES),
  weekday: z.number().int().min(0).max(6).default(1),
  hourUtc: z.number().int().min(0).max(23),
  minuteUtc: z.number().int().min(0).max(59).default(0),
  recipientEmails: z.string().trim().max(2000).nullable().optional(),
  enabled: z.boolean().default(true),
});

export const createReportScheduleFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => scheduleFieldsSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const name = data.name.trim();
    await assertUniqueScheduleName(ctx.tenant.id, name);
    const recipients = normalizeScheduleRecipientInput(data.recipientEmails);
    const id = `rpt_${randomUUID()}`;
    const now = isoNow();
    await env.DB.prepare(
      `INSERT INTO report_schedules
         (id, tenant_id, name, report_type, frequency, weekday, hour_utc, minute_utc,
          recipient_emails, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        ctx.tenant.id,
        name,
        data.reportType,
        data.frequency,
        data.weekday,
        data.hourUtc,
        data.minuteUtc,
        recipients,
        data.enabled ? 1 : 0,
        ctx.user.id,
        now,
        now,
      )
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "report.schedule_created",
      targetType: "report_schedule",
      targetId: id,
      metadata: {
        name,
        reportType: data.reportType,
        frequency: data.frequency,
        weekday: data.weekday,
        hourUtc: data.hourUtc,
        minuteUtc: data.minuteUtc,
        recipientEmails: recipients,
        enabled: data.enabled,
      },
    });
    return { scheduleId: id, page: await loadReportSchedulePageState(env, ctx.tenant.id) };
  });

const updateScheduleSchema = scheduleFieldsSchema.extend({
  scheduleId: z.string().min(1),
});

export const updateReportScheduleFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updateScheduleSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await loadReportScheduleRow(env, ctx.tenant.id, data.scheduleId);
    if (!existing) throw new Error("Scheduled report not found in this workspace.");
    const name = data.name.trim();
    await assertUniqueScheduleName(ctx.tenant.id, name, data.scheduleId);
    const recipients = normalizeScheduleRecipientInput(data.recipientEmails);
    const now = isoNow();
    await env.DB.prepare(
      `UPDATE report_schedules
          SET name = ?, report_type = ?, frequency = ?, weekday = ?, hour_utc = ?, minute_utc = ?,
              recipient_emails = ?, enabled = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(
        name,
        data.reportType,
        data.frequency,
        data.weekday,
        data.hourUtc,
        data.minuteUtc,
        recipients,
        data.enabled ? 1 : 0,
        now,
        data.scheduleId,
        ctx.tenant.id,
      )
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "report.schedule_updated",
      targetType: "report_schedule",
      targetId: data.scheduleId,
      metadata: {
        previousName: existing.name,
        name,
        reportType: data.reportType,
        frequency: data.frequency,
        weekday: data.weekday,
        hourUtc: data.hourUtc,
        minuteUtc: data.minuteUtc,
        recipientEmails: recipients,
        enabled: data.enabled,
      },
    });
    return { scheduleId: data.scheduleId, page: await loadReportSchedulePageState(env, ctx.tenant.id) };
  });

export const setReportScheduleEnabledFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ scheduleId: z.string().min(1), enabled: z.boolean() }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await loadReportScheduleRow(env, ctx.tenant.id, data.scheduleId);
    if (!existing) throw new Error("Scheduled report not found in this workspace.");
    if (Boolean(existing.enabled) !== data.enabled) {
      const now = isoNow();
      await env.DB.prepare(
        "UPDATE report_schedules SET enabled = ?, updated_at = ? WHERE id = ? AND tenant_id = ?",
      )
        .bind(data.enabled ? 1 : 0, now, data.scheduleId, ctx.tenant.id)
        .run();
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "report.schedule_updated",
        targetType: "report_schedule",
        targetId: data.scheduleId,
        metadata: { name: existing.name, previousEnabled: Boolean(existing.enabled), enabled: data.enabled },
      });
    }
    return { page: await loadReportSchedulePageState(env, ctx.tenant.id) };
  });

export const deleteReportScheduleFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ scheduleId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await loadReportScheduleRow(env, ctx.tenant.id, data.scheduleId);
    if (!existing) throw new Error("Scheduled report not found in this workspace.");
    await env.DB.prepare("DELETE FROM report_schedules WHERE id = ? AND tenant_id = ?")
      .bind(data.scheduleId, ctx.tenant.id)
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "report.schedule_deleted",
      targetType: "report_schedule",
      targetId: data.scheduleId,
      metadata: { name: existing.name, reportType: existing.report_type, frequency: existing.frequency },
    });
    return { deleted: true, page: await loadReportSchedulePageState(env, ctx.tenant.id) };
  });

export const sendReportScheduleNowFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ scheduleId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const { result, state } = await runScheduleNow(env, ctx.tenant.id, data.scheduleId, ctx.user.id);
    return { result, page: state };
  });
