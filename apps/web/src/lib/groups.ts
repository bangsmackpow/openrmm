export type GroupKind = "static" | "smart";
export type ResolvedGroupKind = GroupKind | "predefined";

export const GROUP_RULE_FIELDS = [
  "os",
  "osName",
  "osVersion",
  "siteId",
  "hostname",
  "name",
  "arch",
  "agentVersion",
] as const;
export type GroupRuleField = (typeof GROUP_RULE_FIELDS)[number];

export const GROUP_RULE_FIELD_LABELS: Record<GroupRuleField, string> = {
  os: "OS family",
  osName: "OS name",
  osVersion: "OS version",
  siteId: "Site",
  hostname: "Hostname",
  name: "Device name",
  arch: "Architecture",
  agentVersion: "Agent version",
};

export const GROUP_RULE_OPS = ["equals", "contains", "starts_with"] as const;
export type GroupRuleOp = (typeof GROUP_RULE_OPS)[number];

export const GROUP_RULE_OP_LABELS: Record<GroupRuleOp, string> = {
  equals: "equals",
  contains: "contains",
  starts_with: "starts with",
};

export interface GroupRule {
  field: GroupRuleField;
  op: GroupRuleOp;
  value: string;
}

export interface SmartGroupRules {
  match: "all" | "any";
  rules: GroupRule[];
}

export interface GroupDevice {
  id: string;
  name: string;
  hostname: string;
  os: string;
  osVersion: string | null;
  arch: string;
  agentVersion: string;
  siteId: string | null;
  siteName: string | null;
  osCaption: string | null;
}

export interface DeviceGroupView {
  id: string;
  name: string;
  description: string | null;
  kind: ResolvedGroupKind;
  predefined: boolean;
  predefinedKey: string | null;
  rules: SmartGroupRules | null;
  memberIds: string[];
  createdAt: string | null;
  updatedAt: string | null;
  createdBy: string | null;
  /** Present on smart groups so the UI can show invalid/legacy rule state. */
  rulesError?: string | null;
}

export interface PredefinedOsGroup {
  id: string;
  key: string;
  name: string;
  description: string;
}

/** Stable code-defined groups; membership is evaluated from device OS data. */
export const PREDEFINED_OS_GROUPS: readonly PredefinedOsGroup[] = [
  {
    id: "sys:os-windows",
    key: "windows",
    name: "All Windows",
    description: "Every Windows endpoint in the workspace.",
  },
  {
    id: "sys:os-linux",
    key: "linux",
    name: "All Linux",
    description: "Every Linux endpoint in the workspace.",
  },
  {
    id: "sys:os-macos",
    key: "darwin",
    name: "All macOS",
    description: "Every macOS endpoint in the workspace.",
  },
  {
    id: "sys:os-windows-11",
    key: "windows-11",
    name: "Windows 11",
    description: "Windows 11 client endpoints (build 22000+ or Windows 11 caption).",
  },
  {
    id: "sys:os-windows-10",
    key: "windows-10",
    name: "Windows 10",
    description: "Windows 10 client endpoints (builds 10240-19045).",
  },
  {
    id: "sys:os-windows-7",
    key: "windows-7",
    name: "Windows 7",
    description: "Windows 7 endpoints (version 6.1).",
  },
  {
    id: "sys:os-windows-server-2025",
    key: "windows-server-2025",
    name: "Windows Server 2025",
    description: "Windows Server 2025 endpoints.",
  },
  {
    id: "sys:os-windows-server-2022",
    key: "windows-server-2022",
    name: "Windows Server 2022",
    description: "Windows Server 2022 endpoints (build 20348 or Server 2022 caption).",
  },
  {
    id: "sys:os-windows-server-2019",
    key: "windows-server-2019",
    name: "Windows Server 2019",
    description: "Windows Server 2019 endpoints (build 17763 or Server 2019 caption).",
  },
  {
    id: "sys:os-windows-server-2016",
    key: "windows-server-2016",
    name: "Windows Server 2016",
    description: "Windows Server 2016 endpoints (build 14393 or Server 2016 caption).",
  },
];

export const OS_NAME_OPTIONS = [
  { value: "windows-11", label: "Windows 11" },
  { value: "windows-10", label: "Windows 10" },
  { value: "windows-7", label: "Windows 7" },
  { value: "windows-server-2025", label: "Windows Server 2025" },
  { value: "windows-server-2022", label: "Windows Server 2022" },
  { value: "windows-server-2019", label: "Windows Server 2019" },
  { value: "windows-server-2016", label: "Windows Server 2016" },
  { value: "windows-other", label: "Other Windows" },
  { value: "linux", label: "Linux" },
  { value: "darwin", label: "macOS" },
] as const;

/** Best-effort OS-name classification from agent version + patch-scan caption. */
export function classifyOs(device: Pick<GroupDevice, "os" | "osVersion" | "osCaption">): string {
  const os = (device.os ?? "").trim().toLowerCase();
  if (!os.includes("windows")) return os || "unknown";
  const caption = (device.osCaption ?? "").trim().toLowerCase();
  if (caption) {
    if (caption.includes("server")) {
      if (caption.includes("2025")) return "windows-server-2025";
      if (caption.includes("2022")) return "windows-server-2022";
      if (caption.includes("2019")) return "windows-server-2019";
      if (caption.includes("2016")) return "windows-server-2016";
      if (caption.includes("2012")) return "windows-server-2012";
      if (caption.includes("2008")) return "windows-server-2008";
    }
    if (caption.includes("windows 11")) return "windows-11";
    if (caption.includes("windows 10")) return "windows-10";
    if (caption.includes("windows 8")) return "windows-8";
    if (caption.includes("windows 7")) return "windows-7";
  }
  const versionText = (device.osVersion ?? "").toLowerCase();
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(versionText);
  const major = match ? Number(match[1]) : NaN;
  const minor = match ? Number(match[2]) : NaN;
  const build = match && match[3] ? Number(match[3]) : null;
  if (major === 6 && minor === 1) return "windows-7";
  if (major === 6 && (minor === 2 || minor === 3)) return "windows-8";
  if (major === 10 && minor === 0) {
    if (build === 14393) return "windows-server-2016";
    if (build === 17763) return "windows-server-2019";
    if (build === 20348) return "windows-server-2022";
    if (build !== null && build >= 22000) return "windows-11";
    if (build !== null && build >= 10240) return "windows-10";
  }
  if (versionText.includes("server 2025")) return "windows-server-2025";
  if (versionText.includes("server 2022")) return "windows-server-2022";
  if (versionText.includes("server 2019")) return "windows-server-2019";
  if (versionText.includes("server 2016")) return "windows-server-2016";
  if (versionText.includes("windows 11")) return "windows-11";
  if (versionText.includes("windows 10")) return "windows-10";
  if (versionText.includes("windows 7")) return "windows-7";
  return "windows-other";
}

export function osNameLabel(key: string): string {
  return OS_NAME_OPTIONS.find((option) => option.value === key)?.label ?? key;
}

export function normalizeSmartRules(value: unknown): SmartGroupRules | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as { match?: unknown; rules?: unknown };
  if (candidate.match !== "all" && candidate.match !== "any") return null;
  if (!Array.isArray(candidate.rules) || candidate.rules.length === 0) return null;
  const rules: GroupRule[] = [];
  for (const item of candidate.rules) {
    if (!item || typeof item !== "object") return null;
    const rule = item as { field?: unknown; op?: unknown; value?: unknown };
    if (
      typeof rule.field !== "string" ||
      !(GROUP_RULE_FIELDS as readonly string[]).includes(rule.field) ||
      typeof rule.op !== "string" ||
      !(GROUP_RULE_OPS as readonly string[]).includes(rule.op) ||
      typeof rule.value !== "string" ||
      !rule.value.trim()
    ) {
      return null;
    }
    rules.push({
      field: rule.field as GroupRuleField,
      op: rule.op as GroupRuleOp,
      value: rule.value.trim(),
    });
  }
  return { match: candidate.match, rules };
}

export function parseSmartRules(json: string | null | undefined): SmartGroupRules | null {
  if (!json) return null;
  try {
    return normalizeSmartRules(JSON.parse(json) as unknown);
  } catch {
    return null;
  }
}

function ruleActualValue(device: GroupDevice, field: GroupRuleField): string {
  switch (field) {
    case "os":
      return device.os.trim().toLowerCase();
    case "osName":
      return classifyOs(device);
    case "osVersion":
      return (device.osVersion ?? "").trim().toLowerCase();
    case "siteId":
      return (device.siteId ?? "").trim().toLowerCase();
    case "hostname":
      return device.hostname.trim().toLowerCase();
    case "name":
      return device.name.trim().toLowerCase();
    case "arch":
      return device.arch.trim().toLowerCase();
    case "agentVersion":
      return device.agentVersion.trim().toLowerCase();
  }
}

export function deviceMatchesRule(device: GroupDevice, rule: GroupRule): boolean {
  const actual = ruleActualValue(device, rule.field);
  const expected = rule.value.trim().toLowerCase();
  if (!expected) return false;
  switch (rule.op) {
    case "equals":
      return actual === expected;
    case "contains":
      return actual.includes(expected);
    case "starts_with":
      return actual.startsWith(expected);
  }
}

export function deviceMatchesSmartRules(device: GroupDevice, rules: SmartGroupRules | null): boolean {
  if (!rules || rules.rules.length === 0) return false;
  return rules.match === "all"
    ? rules.rules.every((rule) => deviceMatchesRule(device, rule))
    : rules.rules.some((rule) => deviceMatchesRule(device, rule));
}

export function deviceMatchesPredefined(device: GroupDevice, key: string): boolean {
  if (key === "windows") return device.os.trim().toLowerCase().includes("windows");
  return classifyOs(device) === key;
}

export function describeSmartRules(rules: SmartGroupRules | null): string {
  if (!rules) return "No rules configured";
  const joiner = rules.match === "all" ? " AND " : " OR ";
  return rules.rules
    .map((rule) => {
      const fieldLabel = GROUP_RULE_FIELD_LABELS[rule.field];
      const value = rule.field === "osName" ? osNameLabel(rule.value) : rule.value;
      return `${fieldLabel} ${GROUP_RULE_OP_LABELS[rule.op]} "${value}"`;
    })
    .join(joiner);
}
