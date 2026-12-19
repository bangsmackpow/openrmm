/**
 * Pure helpers for staged software deployment ("rollout rings"). A policy sets
 * rollout_delay_hours; a catalog release's updated_at is its publication time.
 * Eligible rows receive the latest release; ineligible rows are withheld.
 */
export function softwareRolloutNotBeforeAt(releaseUpdatedAt: string, delayHours: number): string | null {
  const hours = Number.isFinite(delayHours) ? Math.max(0, Math.trunc(delayHours)) : 0;
  if (hours === 0) return null;
  const releaseMs = Date.parse(releaseUpdatedAt);
  if (!Number.isFinite(releaseMs)) return null;
  return new Date(releaseMs + hours * 60 * 60 * 1000).toISOString();
}

export function isSoftwareRolloutEligible(
  nowMs: number,
  releaseUpdatedAt: string,
  delayHours: number,
  notBeforeAt?: string | null,
): boolean {
  const hours = Number.isFinite(delayHours) ? Math.max(0, Math.trunc(delayHours)) : 0;
  const releaseMs = Date.parse(releaseUpdatedAt);
  if (hours > 0 && Number.isFinite(releaseMs) && nowMs < releaseMs + hours * 60 * 60 * 1000) return false;
  if (notBeforeAt) {
    const notBeforeMs = Date.parse(notBeforeAt);
    if (Number.isFinite(notBeforeMs) && nowMs < notBeforeMs) return false;
  }
  return true;
}

/** Merges matching policy delays by taking the shortest (fastest ring wins). */
export function effectiveRolloutDelayHours(existing: number | null | undefined, candidate: number | null | undefined): number {
  const a = normalizeRolloutDelayHours(existing);
  const b = normalizeRolloutDelayHours(candidate);
  return Math.min(a, b);
}

export function normalizeRolloutDelayHours(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(24 * 14, Math.max(0, Math.trunc(value)));
}
