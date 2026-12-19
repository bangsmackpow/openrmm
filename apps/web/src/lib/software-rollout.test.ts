import { describe, expect, it } from "vitest";
import {
  effectiveRolloutDelayHours,
  isSoftwareRolloutEligible,
  normalizeRolloutDelayHours,
  softwareRolloutNotBeforeAt,
} from "./software-rollout";

describe("software rollout rings", () => {
  const released = "2026-12-19T06:00:00.000Z";
  const releasedMs = Date.parse(released);

  it("computes deferred eligibility timestamps", () => {
    expect(softwareRolloutNotBeforeAt(released, 0)).toBeNull();
    expect(softwareRolloutNotBeforeAt(released, 24)).toBe("2026-12-20T06:00:00.000Z");
    expect(softwareRolloutNotBeforeAt("invalid", 24)).toBeNull();
  });

  it("holds releases inside the delay window and allows them afterwards", () => {
    expect(isSoftwareRolloutEligible(releasedMs + 23 * 3600_000, released, 24)).toBe(false);
    expect(isSoftwareRolloutEligible(releasedMs + 24 * 3600_000, released, 24)).toBe(true);
    expect(isSoftwareRolloutEligible(releasedMs + 1, released, 0)).toBe(true);
    expect(isSoftwareRolloutEligible(releasedMs + 23 * 3600_000, released, 24, "2026-12-20T08:00:00.000Z")).toBe(false);
  });

  it("uses the shortest matching ring delay and clamps values", () => {
    expect(effectiveRolloutDelayHours(48, 6)).toBe(6);
    expect(effectiveRolloutDelayHours(null, 12)).toBe(0);
    expect(normalizeRolloutDelayHours(-5)).toBe(0);
    expect(normalizeRolloutDelayHours(5000)).toBe(24 * 14);
    expect(normalizeRolloutDelayHours(Number.NaN)).toBe(0);
  });
});
