export const ALERT_MIN_SEVERITIES = ["info", "warning", "critical"] as const;
export type AlertMinSeverity = (typeof ALERT_MIN_SEVERITIES)[number];

export interface TenantSettings {
  tenantId: string;
  alertEmailTo: string | null;
  alertMinSeverity: AlertMinSeverity;
  notifySecurityAlerts: boolean;
  requireTwoFactor: boolean;
  requireUninstallApproval: boolean;
  requireScriptApproval: boolean;
  requireTerminalApproval: boolean;
  requireRemoteAccessApproval: boolean;
  requireFileTransferApproval: boolean;
  allowTechnicianScripts: boolean;
  allowTechnicianTerminal: boolean;
  allowTechnicianRemoteAccess: boolean;
  allowTechnicianFileTransfer: boolean;
  allowTechnicianSoftware: boolean;
  allowTechnicianPatches: boolean;
  allowTechnicianVulnerabilities: boolean;
  allowTechnicianDevices: boolean;
  patchDeadlineDays: number;
  vulnerabilitySlaDays: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export type TenantSettingsDefaults = Omit<TenantSettings, "tenantId" | "updatedBy" | "updatedAt">;

export const DEFAULT_TENANT_SETTINGS: TenantSettingsDefaults = {
  alertEmailTo: null,
  alertMinSeverity: "info",
  notifySecurityAlerts: true,
  requireTwoFactor: false,
  requireUninstallApproval: false,
  requireScriptApproval: false,
  requireTerminalApproval: false,
  requireRemoteAccessApproval: false,
  requireFileTransferApproval: false,
  allowTechnicianScripts: true,
  allowTechnicianTerminal: true,
  allowTechnicianRemoteAccess: true,
  allowTechnicianFileTransfer: true,
  allowTechnicianSoftware: true,
  allowTechnicianPatches: true,
  allowTechnicianVulnerabilities: true,
  allowTechnicianDevices: true,
  patchDeadlineDays: 14,
  vulnerabilitySlaDays: 7,
};

export const MAX_PATCH_DEADLINE_DAYS = 90;
export const MAX_VULNERABILITY_SLA_DAYS = 90;

export function defaultTenantSettings(tenantId: string): TenantSettings {
  return { tenantId, ...DEFAULT_TENANT_SETTINGS, updatedBy: null, updatedAt: null };
}

export function normalizeAlertMinSeverity(value: string | null | undefined): AlertMinSeverity {
  const normalized = (value ?? "").trim().toLowerCase();
  return (ALERT_MIN_SEVERITIES as readonly string[]).includes(normalized)
    ? (normalized as AlertMinSeverity)
    : "info";
}

const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/**
 * Splits a comma/semicolon/newline-separated recipient list into unique,
 * lower-cased, syntactically valid email addresses. Invalid entries are
 * ignored so a typo can never turn into a header injection or bounce loop.
 */
export function parseAlertRecipientList(value: string | null | undefined): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value.split(/[,;\r\n]+/)) {
    const candidate = raw.trim().toLowerCase();
    if (!candidate || !EMAIL_PATTERN.test(candidate)) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
  }
  return result;
}

/** Returns the canonical stored form of a recipient list, or null when empty. */
export function normalizeAlertEmailTo(value: string | null | undefined): string | null {
  const list = parseAlertRecipientList(value);
  return list.length > 0 ? list.join(", ") : null;
}

export function severityRank(severity: string | null | undefined): number {
  switch ((severity ?? "").trim().toLowerCase()) {
    case "critical":
    case "high":
      return 2;
    case "warning":
    case "important":
    case "medium":
    case "moderate":
      return 1;
    default:
      return 0;
  }
}

export type AlertCategory = "monitoring" | "patch" | "vulnerability";

/**
 * Decides whether an alert transition should send email under workspace
 * settings. Security categories (patch/vulnerability) are suppressed when the
 * workspace disables security alert emails; every category respects the
 * minimum severity threshold.
 */
export function shouldSendAlertEmail(
  settings: Pick<TenantSettings, "alertMinSeverity" | "notifySecurityAlerts">,
  severity: string,
  category: AlertCategory = "monitoring",
): boolean {
  if (category !== "monitoring" && !settings.notifySecurityAlerts) return false;
  const minimum = severityRank(settings.alertMinSeverity);
  return severityRank(severity) >= minimum;
}
