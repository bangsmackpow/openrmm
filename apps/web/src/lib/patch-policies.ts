import type { PatchUpdate } from "@rmm/protocol";
import {
  isCriticalPatchUpdate,
  isSecurityPatchUpdate,
  type StoredPatchUpdate,
} from "#/server/patches/shared";
import {
  policyTargetIncludes,
  policyTargetSpecificity,
  type PolicyTargetDevice,
  type PolicyTargetLike,
} from "./policy-targets";

export const PATCH_UPDATE_SCOPES = ["security_critical", "all_non_driver"] as const;
export type PatchUpdateScope = (typeof PATCH_UPDATE_SCOPES)[number];

export const PATCH_UPDATE_SCOPE_LABELS: Record<PatchUpdateScope, string> = {
  security_critical: "Security & critical updates",
  all_non_driver: "All non-driver updates",
};

export const PATCH_REBOOT_MODES = ["never", "if_required"] as const;
export type PatchRebootMode = (typeof PATCH_REBOOT_MODES)[number];

export const PATCH_POLICY_DAY_MS = 24 * 60 * 60 * 1000;
export const PATCH_POLICY_MAX_DEFERRAL_DAYS = 30;
export const PATCH_POLICY_MAX_DEADLINE_DAYS = 90;
export const PATCH_POLICY_MAX_PRECEDENCE = 999;
export const PATCH_POLICY_DEFAULT_PRECEDENCE = 100;
export const PATCH_MAINTENANCE_DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const PATCH_MAINTENANCE_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Tokyo",
  "Australia/Sydney",
] as const;

export interface PatchPolicyRecord extends PolicyTargetLike {
  id: string;
  name: string;
  enabled: boolean;
  precedence: number;
  deferralDays: number;
  updateScope: PatchUpdateScope;
  rebootMode: PatchRebootMode;
  /** Day numbers 0=Sunday..6=Saturday when auto-install may run; empty = every day. */
  maintenanceDays: number[];
  maintenanceStartMinute: number | null;
  maintenanceEndMinute: number | null;
  maintenanceTimezone: string;
  /** 0 = use the workspace patch deadline setting. */
  deadlineDays: number;
  createdAt: string;
  updatedAt: string;
}

export interface PatchPolicyView extends PatchPolicyRecord {
  targetLabel: string;
  matchedDeviceCount: number;
}

export function normalizePatchUpdateScope(value: string): PatchUpdateScope | null {
  return (PATCH_UPDATE_SCOPES as readonly string[]).includes(value) ? (value as PatchUpdateScope) : null;
}

export function normalizePatchRebootMode(value: string): PatchRebootMode | null {
  return (PATCH_REBOOT_MODES as readonly string[]).includes(value) ? (value as PatchRebootMode) : null;
}

/** Parses "1,3,5" or number[] into sorted unique weekday numbers 0..6. */
export function normalizeMaintenanceDays(value: string | readonly number[] | null | undefined): number[] {
  const raw: Array<string | number> =
    typeof value === "string" ? value.split(",") : value == null ? [] : [...value];
  const set = new Set<number>();
  for (const entry of raw) {
    const parsed = typeof entry === "number" ? entry : Number(String(entry).trim());
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 6) continue;
    set.add(parsed);
  }
  return [...set].sort((left, right) => left - right);
}

export function formatMaintenanceDays(days: readonly number[]): string {
  return normalizeMaintenanceDays(days).join(",");
}

export function normalizeMaintenanceMinute(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < 0 || rounded > 1439) return null;
  return rounded;
}

export function isValidTimezone(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function normalizeMaintenanceTimezone(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim();
  return trimmed && isValidTimezone(trimmed) ? trimmed : "UTC";
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** Returns local weekday (0=Sun) and minute-of-day for an instant in an IANA zone. */
export function zonedTimeParts(
  nowMs: number,
  timeZone: string,
): { day: number; minuteOfDay: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: normalizeMaintenanceTimezone(timeZone),
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === "weekday") day = WEEKDAY_INDEX[part.value] ?? 0;
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
  }
  return { day, minuteOfDay: (Number.isFinite(hour) ? hour : 0) * 60 + (Number.isFinite(minute) ? minute : 0) };
}

export interface MaintenanceWindowFields {
  maintenanceDays: readonly number[];
  maintenanceStartMinute: number | null;
  maintenanceEndMinute: number | null;
  maintenanceTimezone: string;
}

export function hasMaintenanceWindow(
  policy: Pick<MaintenanceWindowFields, "maintenanceStartMinute" | "maintenanceEndMinute">,
): boolean {
  return (
    normalizeMaintenanceMinute(policy.maintenanceStartMinute) !== null &&
    normalizeMaintenanceMinute(policy.maintenanceEndMinute) !== null &&
    policy.maintenanceStartMinute !== policy.maintenanceEndMinute
  );
}

/**
 * True when the instant falls inside the policy's local-time maintenance
 * window. No configured window means always allowed. Supports windows that
 * cross midnight (for example 22:00-02:00): the end side belongs to the day
 * after the start day.
 */
export function isWithinMaintenanceWindow(
  nowMs: number,
  policy: Pick<PatchPolicyRecord, "maintenanceDays" | "maintenanceStartMinute" | "maintenanceEndMinute" | "maintenanceTimezone">,
): boolean {
  const start = normalizeMaintenanceMinute(policy.maintenanceStartMinute);
  const end = normalizeMaintenanceMinute(policy.maintenanceEndMinute);
  if (start === null || end === null || start === end) return true;
  const days = normalizeMaintenanceDays(policy.maintenanceDays);
  const restrictedDays = days.length > 0;
  const hasDay = (day: number) => !restrictedDays || days.includes(day);
  const { day, minuteOfDay } = zonedTimeParts(nowMs, policy.maintenanceTimezone);
  if (start < end) {
    return hasDay(day) && minuteOfDay >= start && minuteOfDay < end;
  }
  if (minuteOfDay >= start) return hasDay(day);
  if (minuteOfDay < end) return hasDay((day + 6) % 7);
  return false;
}

export function formatMinuteOfDay(minute: number | null | undefined): string {
  const normalized = normalizeMaintenanceMinute(minute);
  if (normalized === null) return "";
  const hours = String(Math.floor(normalized / 60)).padStart(2, "0");
  const minutes = String(normalized % 60).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function parseTimeInputToMinute(value: string | null | undefined): number | null {
  const match = (value ?? "").trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function describeMaintenanceWindow(
  policy: Pick<PatchPolicyRecord, "maintenanceDays" | "maintenanceStartMinute" | "maintenanceEndMinute" | "maintenanceTimezone">,
): string {
  if (!hasMaintenanceWindow(policy)) return "Any time";
  const days = normalizeMaintenanceDays(policy.maintenanceDays);
  const dayLabel = days.length === 0 ? "Every day" : days.map((day) => PATCH_MAINTENANCE_DAY_LABELS[day]).join(", ");
  return `${dayLabel} ${formatMinuteOfDay(policy.maintenanceStartMinute)}-${formatMinuteOfDay(policy.maintenanceEndMinute)} ${normalizeMaintenanceTimezone(policy.maintenanceTimezone)}`;
}

/** Policy deadline overrides the workspace default when greater than zero. */
export function effectivePatchDeadlineDays(workspaceDays: number, policyDays: number): number {
  const policyValue = Number.isFinite(policyDays) ? Math.max(0, Math.round(policyDays)) : 0;
  if (policyValue > 0) return policyValue;
  const workspaceValue = Number.isFinite(workspaceDays) ? Math.max(0, Math.round(workspaceDays)) : 0;
  return workspaceValue;
}

/** True when a missing security/critical update has been missing past the deadline. */
export function patchUpdateIsOverdue(
  update: Pick<StoredPatchUpdate, "firstSeenAt">,
  fallbackSeenAt: string | null | undefined,
  deadlineDays: number,
  nowMs: number,
): boolean {
  if (deadlineDays <= 0) return false;
  const firstSeenAt = resolveUpdateFirstSeenAt(update, fallbackSeenAt);
  if (!firstSeenAt) return false;
  const elapsed = nowMs - Date.parse(firstSeenAt);
  if (!Number.isFinite(elapsed)) return false;
  return elapsed >= deadlineDays * PATCH_POLICY_DAY_MS;
}

/** Drivers are never auto-installed by a policy. */
export function patchPolicyMatchesUpdate(update: PatchUpdate, scope: PatchUpdateScope): boolean {
  if (update.isDriver) return false;
  if (scope === "all_non_driver") return true;
  return isSecurityPatchUpdate(update) || isCriticalPatchUpdate(update);
}

/**
 * Returns the earliest known timestamp for a missing update: its own first-seen
 * timestamp when present, otherwise the device scan time as a conservative
 * fallback for inventories stored before first-seen tracking existed.
 */
export function resolveUpdateFirstSeenAt(
  update: Pick<StoredPatchUpdate, "firstSeenAt">,
  fallbackSeenAt: string | null | undefined,
): string | null {
  for (const candidate of [update.firstSeenAt, fallbackSeenAt]) {
    if (!candidate) continue;
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

export function patchUpdateIsEligible(
  update: StoredPatchUpdate,
  policy: Pick<PatchPolicyRecord, "updateScope" | "deferralDays">,
  nowMs: number,
  fallbackSeenAt: string | null | undefined,
): boolean {
  if (!patchPolicyMatchesUpdate(update, policy.updateScope)) return false;
  const firstSeenAt = resolveUpdateFirstSeenAt(update, fallbackSeenAt);
  if (!firstSeenAt) return false;
  const elapsed = nowMs - Date.parse(firstSeenAt);
  if (!Number.isFinite(elapsed)) return false;
  return elapsed >= Math.max(0, policy.deferralDays) * PATCH_POLICY_DAY_MS;
}

/** Security/critical updates first, then other updates, preserving scan order within a tier. */
export function sortPatchUpdatesByPriority(updates: readonly StoredPatchUpdate[]): StoredPatchUpdate[] {
  const rank = (update: StoredPatchUpdate) =>
    isCriticalPatchUpdate(update) ? 0 : isSecurityPatchUpdate(update) ? 1 : 2;
  return [...updates]
    .map((update, index) => ({ update, index }))
    .sort((left, right) => rank(left.update) - rank(right.update) || left.index - right.index)
    .map((entry) => entry.update);
}

export function selectEffectivePatchPolicy<T extends PatchPolicyRecord>(
  policies: readonly T[],
  device: PolicyTargetDevice,
  groupMemberIds: ReadonlyMap<string, readonly string[]>,
): T | null {
  const matches = policies.filter(
    (policy) => policy.enabled && policyTargetIncludes(policy, device, groupMemberIds),
  );
  if (matches.length === 0) return null;
  matches.sort((left, right) => {
    if (left.precedence !== right.precedence) return right.precedence - left.precedence;
    const specificity =
      policyTargetSpecificity(right.targetType) - policyTargetSpecificity(left.targetType);
    if (specificity !== 0) return specificity;
    const updated =
      (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0);
    if (updated !== 0) return updated;
    return left.id.localeCompare(right.id);
  });
  return matches[0] ?? null;
}
