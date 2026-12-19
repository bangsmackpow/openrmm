import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { isAdminRole, requireMember, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { REPORT_LABELS, REPORT_TYPES, type ReportExportResult } from "#/lib/reports";
import { buildExportCsv, loadReportsData, reportFilename } from "#/server/reports/data";
import {
  loadReportSchedulePageState,
} from "#/server/reports/scheduled";

export type {
  DevicePostureView,
  ReportScheduleView,
  ReportExportResult,
  ReportsPageData,
  ReportsSummary,
  ReportsTopApplication,
  ReportsTopFinding,
} from "#/lib/reports";

export const getReportsPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  const canAdmin = isAdminRole(ctx.role);
  const [data, scheduleState] = await Promise.all([
    loadReportsData(ctx.tenant.id),
    canAdmin
      ? loadReportSchedulePageState(env, ctx.tenant.id)
      : Promise.resolve({ schedules: [], emailConfigured: false }),
  ]);
  return {
    ...data,
    canAdmin,
    schedules: scheduleState.schedules,
    scheduledReportEmailsConfigured: scheduleState.emailConfigured,
  };
});

export const exportReportFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ type: z.enum(REPORT_TYPES) }).parse(data))
  .handler(async ({ data }): Promise<ReportExportResult> => {
    const ctx = await requireMember();
    const { csv, rowCount } = await buildExportCsv(ctx.tenant.id, data.type);
    const now = new Date();
    const generatedAt = isoNow();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "report.exported",
      targetType: "report",
      targetId: data.type,
      metadata: { report: REPORT_LABELS[data.type], rowCount },
    });
    return {
      type: data.type,
      filename: reportFilename(data.type, now),
      csv,
      rowCount,
      generatedAt,
    };
  });
