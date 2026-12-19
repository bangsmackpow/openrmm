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
export const PATCH_POLICY_MAX_PRECEDENCE = 999;
export const PATCH_POLICY_DEFAULT_PRECEDENCE = 100;

export interface PatchPolicyRecord extends PolicyTargetLike {
  id: string;
  name: string;
  enabled: boolean;
  precedence: number;
  deferralDays: number;
  updateScope: PatchUpdateScope;
  rebootMode: PatchRebootMode;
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
