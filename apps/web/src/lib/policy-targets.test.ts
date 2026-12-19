import { describe, expect, it } from "vitest";
import {
  describePolicyTarget,
  policyTargetIncludes,
  policyTargetSpecificity,
  resolvePolicyTargetDeviceIds,
} from "./policy-targets";

const devices = [
  { id: "dev_1", siteId: "site_1" },
  { id: "dev_2", siteId: "site_2" },
  { id: "dev_3", siteId: null },
];

const groupMemberIds = new Map<string, string[]>([
  ["sys:os-windows", ["dev_1", "dev_3"]],
  ["grp_smart", ["dev_2"]],
]);

describe("policy targets", () => {
  it("resolves all, site, group, and device targets", () => {
    expect(resolvePolicyTargetDeviceIds({ targetType: "all", targetId: null }, devices, groupMemberIds)).toEqual([
      "dev_1",
      "dev_2",
      "dev_3",
    ]);
    expect(resolvePolicyTargetDeviceIds({ targetType: "site", targetId: "site_1" }, devices, groupMemberIds)).toEqual([
      "dev_1",
    ]);
    expect(
      resolvePolicyTargetDeviceIds({ targetType: "group", targetId: "sys:os-windows" }, devices, groupMemberIds),
    ).toEqual(["dev_1", "dev_3"]);
    expect(resolvePolicyTargetDeviceIds({ targetType: "device", targetId: "dev_2" }, devices, groupMemberIds)).toEqual([
      "dev_2",
    ]);
  });

  it("does not match missing targets", () => {
    expect(policyTargetIncludes({ targetType: "site", targetId: "site_missing" }, devices[0], groupMemberIds)).toBe(false);
    expect(
      policyTargetIncludes({ targetType: "group", targetId: "grp_missing" }, devices[0], groupMemberIds),
    ).toBe(false);
    expect(
      policyTargetIncludes({ targetType: "device", targetId: "dev_missing" }, devices[0], groupMemberIds),
    ).toBe(false);
    expect(policyTargetIncludes({ targetType: "site", targetId: null }, devices[0], groupMemberIds)).toBe(false);
  });

  it("ranks specificity from device down to all devices", () => {
    expect(policyTargetSpecificity("device")).toBeGreaterThan(policyTargetSpecificity("group"));
    expect(policyTargetSpecificity("group")).toBeGreaterThan(policyTargetSpecificity("site"));
    expect(policyTargetSpecificity("site")).toBeGreaterThan(policyTargetSpecificity("all"));
  });

  it("describes labels and falls back for deleted targets", () => {
    const names = {
      sites: new Map([["site_1", "Main Office"]]),
      groups: new Map([["grp_smart", "Workstations"]]),
      devices: new Map([["dev_1", "FD-01"]]),
    };
    expect(describePolicyTarget("all", null, names)).toBe("All devices");
    expect(describePolicyTarget("site", "site_1", names)).toBe("Main Office");
    expect(describePolicyTarget("group", "grp_smart", names)).toBe("Workstations");
    expect(describePolicyTarget("device", "dev_1", names)).toBe("FD-01");
    expect(describePolicyTarget("site", "site_deleted", names)).toBe("Deleted site");
    expect(describePolicyTarget("group", "grp_deleted", names)).toBe("Deleted group");
    expect(describePolicyTarget("device", "dev_deleted", names)).toBe("Deleted device");
  });
});
