import {
  normalizeMaintenanceDays,
  normalizeMaintenanceMinute,
  normalizeMaintenanceTimezone,
  normalizePatchRebootMode,
  normalizePatchUpdateScope,
  selectEffectivePatchPolicy,
  type PatchPolicyRecord,
} from "#/lib/patch-policies";
import { normalizePolicyTargetType } from "#/lib/policy-targets";
import { loadTenantGroups, type DeviceGroupView, type GroupDevice } from "#/server/groups";

export interface PatchPolicyRow {
  id: string;
  tenant_id: string;
  name: string;
  target_type: string;
  target_id: string | null;
  enabled: number;
  precedence: number;
  deferral_days: number;
  update_scope: string;
  reboot_mode: string;
  maintenance_days: string | null;
  maintenance_start_minute: number | null;
  maintenance_end_minute: number | null;
  maintenance_timezone: string | null;
  deadline_days: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export function rowToPatchPolicyRecord(row: PatchPolicyRow): PatchPolicyRecord {
  return {
    id: row.id,
    name: row.name,
    targetType: normalizePolicyTargetType(row.target_type) ?? "all",
    targetId: row.target_id,
    enabled: Boolean(row.enabled),
    precedence: row.precedence,
    deferralDays: row.deferral_days,
    updateScope: normalizePatchUpdateScope(row.update_scope) ?? "security_critical",
    rebootMode: normalizePatchRebootMode(row.reboot_mode) ?? "never",
    maintenanceDays: normalizeMaintenanceDays(row.maintenance_days),
    maintenanceStartMinute: normalizeMaintenanceMinute(row.maintenance_start_minute),
    maintenanceEndMinute: normalizeMaintenanceMinute(row.maintenance_end_minute),
    maintenanceTimezone: normalizeMaintenanceTimezone(row.maintenance_timezone),
    deadlineDays: Math.max(0, Math.round(Number(row.deadline_days ?? 0) || 0)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function loadPatchPolicyRows(env: Env, tenantId: string): Promise<PatchPolicyRow[]> {
  const rows = await env.DB.prepare(
    `SELECT * FROM patch_policies
      WHERE tenant_id = ?
      ORDER BY precedence DESC, name COLLATE NOCASE`,
  )
    .bind(tenantId)
    .all<PatchPolicyRow>();
  return rows.results ?? [];
}

export interface PatchPolicyContext {
  devices: GroupDevice[];
  groups: DeviceGroupView[];
  policies: PatchPolicyRecord[];
  effectiveByDeviceId: Map<string, PatchPolicyRecord | null>;
}

/** Loads patch policies plus live group membership and the effective policy per device. */
export async function loadPatchPolicyContext(env: Env, tenantId: string): Promise<PatchPolicyContext> {
  const [{ groups, devices }, rows] = await Promise.all([
    loadTenantGroups(tenantId, undefined, env.DB),
    loadPatchPolicyRows(env, tenantId),
  ]);
  const policies = rows.map(rowToPatchPolicyRecord);
  const groupMemberIds = new Map<string, string[]>(groups.map((group) => [group.id, group.memberIds]));
  const effectiveByDeviceId = new Map<string, PatchPolicyRecord | null>();
  for (const device of devices) {
    effectiveByDeviceId.set(device.id, selectEffectivePatchPolicy(policies, device, groupMemberIds));
  }
  return { devices, groups, policies, effectiveByDeviceId };
}
