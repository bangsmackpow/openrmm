import { describe, expect, it } from "vitest";
import type { PatchUpdate } from "@rmm/protocol";
import type { StoredPatchUpdate } from "#/server/patches/shared";
import {
  PATCH_POLICY_DAY_MS,
  patchPolicyMatchesUpdate,
  patchUpdateIsEligible,
  selectEffectivePatchPolicy,
  sortPatchUpdatesByPriority,
  type PatchPolicyRecord,
} from "./patch-policies";

const NOW = Date.parse("2026-06-15T12:00:00.000Z");

function update(overrides: Partial<PatchUpdate> = {}): PatchUpdate {
  return {
    updateId: "u-1",
    revisionNumber: 1,
    kbIds: ["KB5030000"],
    title: "Security update",
    categories: ["Security Updates"],
    severity: "Important",
    isDriver: false,
    isDownloaded: false,
    ...overrides,
  };
}

function policy(overrides: Partial<PatchPolicyRecord> = {}): PatchPolicyRecord {
  return {
    id: "ppol_1",
    name: "Baseline",
    targetType: "all",
    targetId: null,
    enabled: true,
    precedence: 100,
    deferralDays: 0,
    updateScope: "security_critical",
    rebootMode: "never",
    maintenanceDays: [],
    maintenanceStartMinute: null,
    maintenanceEndMinute: null,
    maintenanceTimezone: "UTC",
    deadlineDays: 0,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

const devices = [
  { id: "dev_1", siteId: "site_1" },
  { id: "dev_2", siteId: "site_2" },
];

const groupMemberIds = new Map<string, string[]>([
  ["sys:os-windows", ["dev_1", "dev_2"]],
  ["grp_1", ["dev_1"]],
]);

describe("patch policy scope", () => {
  it("matches security and critical updates but never drivers", () => {
    expect(patchPolicyMatchesUpdate(update(), "security_critical")).toBe(true);
    expect(
      patchPolicyMatchesUpdate(update({ categories: ["Critical Updates"], severity: "Critical" }), "security_critical"),
    ).toBe(true);
    expect(patchPolicyMatchesUpdate(update({ categories: ["Updates"], severity: "" }), "security_critical")).toBe(false);
    expect(patchPolicyMatchesUpdate(update({ categories: ["Updates"], severity: "" }), "all_non_driver")).toBe(true);
    expect(patchPolicyMatchesUpdate(update({ isDriver: true, categories: ["Security Updates"] }), "all_non_driver")).toBe(
      false,
    );
  });
});

describe("patch policy deferral eligibility", () => {
  const seen = (ageMs: number): StoredPatchUpdate => ({
    ...update(),
    firstSeenAt: new Date(NOW - ageMs).toISOString(),
  });

  it("requires the update to have been missing for the deferral period", () => {
    const twoDaysAgo = seen(2 * PATCH_POLICY_DAY_MS);
    expect(patchUpdateIsEligible(twoDaysAgo, { updateScope: "security_critical", deferralDays: 3 }, NOW, null)).toBe(false);
    expect(patchUpdateIsEligible(twoDaysAgo, { updateScope: "security_critical", deferralDays: 2 }, NOW, null)).toBe(true);
    expect(patchUpdateIsEligible(twoDaysAgo, { updateScope: "security_critical", deferralDays: 0 }, NOW, null)).toBe(true);
  });

  it("falls back to the scan timestamp when firstSeenAt is absent", () => {
    const legacy = update();
    const scannedAt = new Date(NOW - 5 * PATCH_POLICY_DAY_MS).toISOString();
    expect(patchUpdateIsEligible(legacy, { updateScope: "security_critical", deferralDays: 3 }, NOW, scannedAt)).toBe(true);
    expect(patchUpdateIsEligible(legacy, { updateScope: "security_critical", deferralDays: 3 }, NOW, null)).toBe(false);
  });

  it("excludes drivers and out-of-scope updates", () => {
    const old = seen(10 * PATCH_POLICY_DAY_MS);
    expect(
      patchUpdateIsEligible({ ...old, isDriver: true }, { updateScope: "all_non_driver", deferralDays: 0 }, NOW, null),
    ).toBe(false);
    expect(
      patchUpdateIsEligible(
        { ...old, categories: ["Updates"], severity: "" },
        { updateScope: "security_critical", deferralDays: 0 },
        NOW,
        null,
      ),
    ).toBe(false);
  });

  it("prioritizes critical then security updates, preserving order within tiers", () => {
    const critical = { ...update({ updateId: "critical", categories: ["Critical Updates"], severity: "Critical" }) };
    const securityA = { ...update({ updateId: "sec-a" }) };
    const other = { ...update({ updateId: "other", categories: ["Updates"], severity: "" }) };
    const securityB = { ...update({ updateId: "sec-b" }) };
    expect(sortPatchUpdatesByPriority([other, securityA, critical, securityB]).map((item) => item.updateId)).toEqual([
      "critical",
      "sec-a",
      "sec-b",
      "other",
    ]);
  });
});

describe("effective patch policy precedence", () => {
  it("selects the highest precedence matching enabled policy", () => {
    const policies = [
      policy({ id: "all", targetType: "all", precedence: 100 }),
      policy({ id: "site", targetType: "site", targetId: "site_1", precedence: 200 }),
      policy({ id: "other-site", targetType: "site", targetId: "site_2", precedence: 900 }),
    ];
    expect(selectEffectivePatchPolicy(policies, devices[0], groupMemberIds)?.id).toBe("site");
    expect(selectEffectivePatchPolicy(policies, devices[1], groupMemberIds)?.id).toBe("other-site");
  });

  it("breaks equal precedence ties by specificity then recency", () => {
    const base = { precedence: 150 };
    expect(
      selectEffectivePatchPolicy(
        [
          policy({ id: "all", targetType: "all", ...base }),
          policy({ id: "site", targetType: "site", targetId: "site_1", ...base }),
          policy({ id: "group", targetType: "group", targetId: "grp_1", ...base }),
        ],
        devices[0],
        groupMemberIds,
      )?.id,
    ).toBe("group");
    expect(
      selectEffectivePatchPolicy(
        [
          policy({ id: "group", targetType: "group", targetId: "grp_1", ...base }),
          policy({ id: "device", targetType: "device", targetId: "dev_1", ...base }),
        ],
        devices[0],
        groupMemberIds,
      )?.id,
    ).toBe("device");
    expect(
      selectEffectivePatchPolicy(
        [
          policy({ id: "older", targetType: "all", updatedAt: "2026-06-01T00:00:00.000Z" }),
          policy({ id: "newer", targetType: "all", updatedAt: "2026-06-02T00:00:00.000Z" }),
        ],
        devices[0],
        groupMemberIds,
      )?.id,
    ).toBe("newer");
  });

  it("ignores disabled policies and devices with no matching policy", () => {
    const policies = [
      policy({ id: "disabled", enabled: false, precedence: 500 }),
      policy({ id: "site", targetType: "site", targetId: "site_2", precedence: 200 }),
    ];
    expect(selectEffectivePatchPolicy(policies, devices[0], groupMemberIds)).toBeNull();
    expect(selectEffectivePatchPolicy(policies, devices[1], groupMemberIds)?.id).toBe("site");
  });
});
