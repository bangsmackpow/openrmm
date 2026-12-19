export const POLICY_TARGET_TYPES = ["all", "site", "group", "device"] as const;
export type PolicyTargetType = (typeof POLICY_TARGET_TYPES)[number];

export const POLICY_TARGET_TYPE_LABELS: Record<PolicyTargetType, string> = {
  all: "All devices",
  site: "Site",
  group: "Group",
  device: "Device",
};

export interface PolicyTargetLike {
  targetType: PolicyTargetType;
  targetId: string | null;
}

export interface PolicyTargetDevice {
  id: string;
  siteId: string | null;
}

export function normalizePolicyTargetType(value: string): PolicyTargetType | null {
  return (POLICY_TARGET_TYPES as readonly string[]).includes(value) ? (value as PolicyTargetType) : null;
}

/** Higher specificity is used only to break equal-precedence patch policy ties. */
export function policyTargetSpecificity(targetType: PolicyTargetType): number {
  switch (targetType) {
    case "device":
      return 4;
    case "group":
      return 3;
    case "site":
      return 2;
    case "all":
      return 1;
  }
}

export function policyTargetIncludes(
  target: PolicyTargetLike,
  device: PolicyTargetDevice,
  groupMemberIds: ReadonlyMap<string, readonly string[]>,
): boolean {
  switch (target.targetType) {
    case "all":
      return true;
    case "site":
      return Boolean(target.targetId) && device.siteId === target.targetId;
    case "group":
      return Boolean(target.targetId) && (groupMemberIds.get(target.targetId ?? "") ?? []).includes(device.id);
    case "device":
      return Boolean(target.targetId) && device.id === target.targetId;
  }
}

/** Expands a policy target to the ids of the devices it currently matches. */
export function resolvePolicyTargetDeviceIds(
  target: PolicyTargetLike,
  devices: readonly PolicyTargetDevice[],
  groupMemberIds: ReadonlyMap<string, readonly string[]>,
): string[] {
  return devices.filter((device) => policyTargetIncludes(target, device, groupMemberIds)).map((device) => device.id);
}

export function describePolicyTarget(
  targetType: PolicyTargetType,
  targetId: string | null,
  names: { sites: ReadonlyMap<string, string>; groups: ReadonlyMap<string, string>; devices: ReadonlyMap<string, string> },
): string {
  if (targetType === "all") return "All devices";
  const id = targetId ?? "";
  if (targetType === "site") return names.sites.get(id) ?? "Deleted site";
  if (targetType === "group") return names.groups.get(id) ?? "Deleted group";
  return names.devices.get(id) ?? "Deleted device";
}
