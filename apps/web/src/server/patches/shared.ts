import type { PatchInstalled, PatchUpdate, PatchUpdateResult } from "@rmm/protocol";

export const PATCH_GRACE_MS = 30 * 60 * 1000;
export const PATCH_REBOOT_DELAY_SECONDS = 60;
export const PATCH_OFFLINE_INTERRUPT_MS = 5 * 60 * 1000;
export const PATCH_ONLINE_TIMEOUT_MS = 4 * 60 * 60 * 1000;
export const PATCH_MAX_TARGETS = 100;

export const PATCH_ACTIVE_STATUSES = [
  "scheduled",
  "waiting",
  "queued",
  "dispatched",
  "running",
  "cancelling",
] as const;

export const PATCH_TERMINAL_STATUSES = [
  "succeeded",
  "partial",
  "failed",
  "cancelled",
  "interrupted",
  "missed",
] as const;

export type PatchOperationStatus =
  | (typeof PATCH_ACTIVE_STATUSES)[number]
  | (typeof PATCH_TERMINAL_STATUSES)[number]
  | "cancelled";

/**
 * PatchUpdate as stored in device_patch_status.missing_json. firstSeenAt is a
 * server-side timestamp recording when the update first appeared missing on this
 * device; it drives patch policy deferral periods.
 */
export interface StoredPatchUpdate extends PatchUpdate {
  firstSeenAt?: string;
}

export interface PatchStatusRow {
  device_id: string;
  tenant_id: string;
  state: string;
  error: string | null;
  source: string;
  scanned_at: string | null;
  uploaded_at: string | null;
  os_caption: string | null;
  os_build: string | null;
  reboot_required: number;
  reboot_scheduled_at: string | null;
  missing_count: number;
  security_count: number;
  critical_count: number;
  driver_count: number;
  other_count: number;
  missing_json: string;
  recent_installed_json: string;
  updated_at: string;
}

export interface PatchOperationRow {
  id: string;
  tenant_id: string;
  device_id: string;
  device_name?: string | null;
  requested_by: string | null;
  action: string;
  status: string;
  scheduled_for: string | null;
  reboot_mode: string;
  targets_json: string;
  stage: string | null;
  progress: number | null;
  results_json: string | null;
  message: string | null;
  error: string | null;
  reboot_required: number;
  created_at: string;
  dispatched_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

export interface PatchStatusView {
  deviceId: string;
  tenantId: string;
  state: "ok" | "error";
  error: string | null;
  source: string;
  scannedAt: string | null;
  uploadedAt: string | null;
  osCaption: string | null;
  osBuild: string | null;
  rebootRequired: boolean;
  rebootScheduledAt: string | null;
  missingCount: number;
  securityCount: number;
  criticalCount: number;
  driverCount: number;
  otherCount: number;
  updates: StoredPatchUpdate[];
  recentInstalled: PatchInstalled[];
  updatedAt: string;
}

export interface PatchOperationView {
  id: string;
  tenantId: string;
  deviceId: string;
  deviceName: string | null;
  requestedBy: string | null;
  action: string;
  status: string;
  scheduledFor: string | null;
  rebootMode: "never" | "if_required";
  targets: PatchUpdate[];
  stage: string | null;
  progress: number | null;
  results: PatchUpdateResult[] | null;
  message: string | null;
  error: string | null;
  rebootRequired: boolean;
  createdAt: string;
  dispatchedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export function parseJsonArray<T>(value: string | null | undefined): T[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function rowToPatchStatusView(row: PatchStatusRow): PatchStatusView {
  return {
    deviceId: row.device_id,
    tenantId: row.tenant_id,
    state: row.state === "error" ? "error" : "ok",
    error: row.error,
    source: row.source,
    scannedAt: row.scanned_at,
    uploadedAt: row.uploaded_at,
    osCaption: row.os_caption,
    osBuild: row.os_build,
    rebootRequired: Boolean(row.reboot_required),
    rebootScheduledAt: row.reboot_scheduled_at,
    missingCount: row.missing_count,
    securityCount: row.security_count,
    criticalCount: row.critical_count,
    driverCount: row.driver_count,
    otherCount: row.other_count,
    updates: parseJsonArray<StoredPatchUpdate>(row.missing_json),
    recentInstalled: parseJsonArray<PatchInstalled>(row.recent_installed_json),
    updatedAt: row.updated_at,
  };
}

export function rowToPatchOperationView(row: PatchOperationRow): PatchOperationView {
  const results = row.results_json ? parseJsonArray<PatchUpdateResult>(row.results_json) : null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    deviceId: row.device_id,
    deviceName: row.device_name ?? null,
    requestedBy: row.requested_by,
    action: row.action,
    status: row.status,
    scheduledFor: row.scheduled_for,
    rebootMode: row.reboot_mode === "if_required" ? "if_required" : "never",
    targets: parseJsonArray<PatchUpdate>(row.targets_json),
    stage: row.stage,
    progress: row.progress,
    results,
    message: row.message,
    error: row.error,
    rebootRequired: Boolean(row.reboot_required),
    createdAt: row.created_at,
    dispatchedAt: row.dispatched_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

export function isPatchOperationActive(status: string): boolean {
  return (PATCH_ACTIVE_STATUSES as readonly string[]).includes(status);
}

export function isPatchOperationTerminal(status: string): boolean {
  return (PATCH_TERMINAL_STATUSES as readonly string[]).includes(status);
}

function categoryMatches(update: PatchUpdate, name: string): boolean {
  const target = name.toLowerCase();
  return update.categories.some((category) => category.trim().toLowerCase() === target);
}

export function isSecurityPatchUpdate(update: PatchUpdate): boolean {
  return !update.isDriver && (categoryMatches(update, "Security Updates") || Boolean(update.severity?.trim()));
}

export function isCriticalPatchUpdate(update: PatchUpdate): boolean {
  return (
    !update.isDriver &&
    (categoryMatches(update, "Critical Updates") || update.severity?.trim().toLowerCase() === "critical")
  );
}

export function computePatchCounts(updates: PatchUpdate[]): {
  missingCount: number;
  securityCount: number;
  criticalCount: number;
  driverCount: number;
  otherCount: number;
} {
  let securityCount = 0;
  let criticalCount = 0;
  let driverCount = 0;
  let otherCount = 0;
  for (const update of updates) {
    if (update.isDriver) {
      driverCount += 1;
      continue;
    }
    const security = isSecurityPatchUpdate(update);
    const critical = isCriticalPatchUpdate(update);
    if (security) securityCount += 1;
    if (critical) criticalCount += 1;
    if (!security && !critical) otherCount += 1;
  }
  return {
    missingCount: updates.length,
    securityCount,
    criticalCount,
    driverCount,
    otherCount,
  };
}
