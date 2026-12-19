import { REPORT_LABELS, REPORT_TYPES, type ReportType } from "#/lib/reports";

export const REPORT_SCHEDULE_REPORT_TYPES = ["all", ...REPORT_TYPES] as const;
export type ReportScheduleReportType = (typeof REPORT_SCHEDULE_REPORT_TYPES)[number];

export const REPORT_SCHEDULE_FREQUENCIES = ["daily", "weekly"] as const;
export type ReportScheduleFrequency = (typeof REPORT_SCHEDULE_FREQUENCIES)[number];

export const REPORT_SCHEDULE_WEEKDAYS = [
  { value: 0, label: "Sunday" },
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
] as const;

export const REPORT_SCHEDULE_GRACE_MS = 15 * 60 * 1000;

export interface ReportScheduleTiming {
  frequency: string;
  weekday: number;
  hourUtc: number;
  minuteUtc: number;
}

function clampInteger(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Returns the most recent scheduled occurrence (UTC epoch ms) at or before nowMs. */
export function reportScheduleSlotUtc(schedule: ReportScheduleTiming, nowMs: number): number {
  const hour = clampInteger(schedule.hourUtc, 0, 23, 6);
  const minute = clampInteger(schedule.minuteUtc, 0, 59, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  const now = new Date(nowMs);
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const timeOfDay = hour * 60 * 60 * 1000 + minute * 60 * 1000;
  if (schedule.frequency === "weekly") {
    const targetWeekday = clampInteger(schedule.weekday, 0, 6, 1);
    const daysSince = (now.getUTCDay() - targetWeekday + 7) % 7;
    let slot = todayStart - daysSince * dayMs + timeOfDay;
    if (slot > nowMs) slot -= 7 * dayMs;
    return slot;
  }
  let slot = todayStart + timeOfDay;
  if (slot > nowMs) slot -= dayMs;
  return slot;
}

/**
 * True when the schedule's latest slot is within the 15-minute grace window and
 * has not already been attempted for that slot. Missed slots older than the
 * grace window are skipped rather than sent out of context.
 */
export function isReportScheduleDue(
  schedule: ReportScheduleTiming & { enabled: boolean },
  nowMs: number,
  lastAttemptAt?: string | null,
  graceMs = REPORT_SCHEDULE_GRACE_MS,
): boolean {
  if (!schedule.enabled) return false;
  const slot = reportScheduleSlotUtc(schedule, nowMs);
  if (nowMs - slot > graceMs) return false;
  if (lastAttemptAt) {
    const attemptedMs = Date.parse(lastAttemptAt);
    if (Number.isFinite(attemptedMs) && attemptedMs >= slot) return false;
  }
  return true;
}

export function reportScheduleReportLabel(reportType: string): string {
  if (reportType === "all") return "All four CSV reports";
  return (REPORT_LABELS as Record<string, string>)[reportType] ?? reportType;
}

export function reportScheduleLabel(schedule: ReportScheduleTiming): string {
  const hour = String(clampInteger(schedule.hourUtc, 0, 23, 6)).padStart(2, "0");
  const minute = String(clampInteger(schedule.minuteUtc, 0, 59, 0)).padStart(2, "0");
  const time = `${hour}:${minute} UTC`;
  if (schedule.frequency !== "weekly") return `Daily at ${time}`;
  const weekday =
    REPORT_SCHEDULE_WEEKDAYS.find((entry) => entry.value === clampInteger(schedule.weekday, 0,6,1))?.label ??
    "Monday";
  return `Weekly on ${weekday} at ${time}`;
}

export function isReportType(value: string): value is ReportType {
  return (REPORT_TYPES as readonly string[]).includes(value);
}
