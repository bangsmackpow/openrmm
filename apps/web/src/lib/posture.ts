export type DevicePostureLevel = "critical" | "at_risk" | "needs_attention" | "healthy" | "unknown";

export const DEVICE_POSTURE_LABELS: Record<DevicePostureLevel, string> = {
  critical: "Critical",
  at_risk: "At risk",
  needs_attention: "Needs attention",
  healthy: "Healthy",
  unknown: "Unknown",
};

export const DEVICE_POSTURE_RANK: Record<DevicePostureLevel, number> = {
  critical: 0,
  at_risk: 1,
  needs_attention: 2,
  unknown: 3,
  healthy: 4,
};

export function devicePostureBadgeClass(level: DevicePostureLevel): string {
  switch (level) {
    case "critical":
      return "badge badge-fail";
    case "at_risk":
      return "badge badge-warn";
    case "needs_attention":
      return "badge badge-run";
    case "healthy":
      return "badge badge-ok";
    default:
      return "badge badge-muted";
  }
}

export interface DevicePostureInput {
  patchScanned: boolean;
  patchError: boolean;
  missingSecurity: number;
  missingCritical: number;
  overdueSecurity: number;
  overdueCritical: number;
  vulnAssessed: boolean;
  vulnStatus: string;
  /** Open findings excluding accepted-risk items. */
  openCritical: number;
  openImportant: number;
  exploitedOpen: number;
  acceptedRiskOpen: number;
}

export interface DevicePostureResult {
  level: DevicePostureLevel;
  reasons: string[];
}

/**
 * Combines Windows patch state and vulnerability findings into one per-device
 * posture level so operators can see the riskiest endpoints first. Critical
 * means exploitable/critical CVEs or overdue security updates; at-risk means
 * missing security updates or important CVEs; needs-attention covers scan gaps,
 * patch errors, and accepted-risk exceptions.
 */
export function classifyDevicePosture(input: DevicePostureInput): DevicePostureResult {
  const reasons: string[] = [];
  let level: DevicePostureLevel = "healthy";

  if (input.exploitedOpen > 0) reasons.push(`${input.exploitedOpen} exploited CVE${input.exploitedOpen === 1 ? "" : "s"} open`);
  if (input.openCritical > 0) reasons.push(`${input.openCritical} critical CVE${input.openCritical === 1 ? "" : "s"} open`);
  if (input.overdueSecurity > 0) {
    reasons.push(
      `${input.overdueSecurity} security update${input.overdueSecurity === 1 ? "" : "s"} past deadline${
        input.overdueCritical > 0 ? ` (${input.overdueCritical} critical)` : ""
      }`,
    );
  }
  if (reasons.length > 0) {
    level = "critical";
  } else {
    if (input.missingSecurity > 0) {
      reasons.push(
        `${input.missingSecurity} missing security update${input.missingSecurity === 1 ? "" : "s"}${
          input.missingCritical > 0 ? ` (${input.missingCritical} critical)` : ""
        }`,
      );
    }
    if (input.openImportant > 0) {
      reasons.push(`${input.openImportant} important CVE${input.openImportant === 1 ? "" : "s"} open`);
    }
    if (reasons.length > 0) {
      level = "at_risk";
    } else {
      if (input.patchError) reasons.push("Latest patch scan failed");
      else if (!input.patchScanned) reasons.push("No Windows Update scan yet");
      if (!input.vulnAssessed) reasons.push("No vulnerability assessment yet");
      if (input.acceptedRiskOpen > 0) {
        reasons.push(`${input.acceptedRiskOpen} accepted-risk finding${input.acceptedRiskOpen === 1 ? "" : "s"}`);
      }
      if (reasons.length > 0) {
        level = input.patchScanned || input.vulnAssessed ? "needs_attention" : "unknown";
      }
    }
  }
  return { level, reasons };
}

export type CsvValue = string | number | boolean | null | undefined;

/**
 * Escapes one CSV cell and neutralizes spreadsheet formula injection for
 * string values that start with =, +, -, or @ by prefixing an apostrophe.
 */
export function csvCell(value: CsvValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function buildCsv(headers: readonly string[], rows: readonly (readonly CsvValue[])[]): string {
  const lines = [headers.map(csvCell).join(",")];
  for (const row of rows) lines.push(row.map(csvCell).join(","));
  return `${lines.join("\r\n")}\r\n`;
}
