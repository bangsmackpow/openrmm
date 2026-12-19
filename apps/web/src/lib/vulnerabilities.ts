export interface VulnerabilityKbArticle {
  articleName?: string;
  articleUrl?: string;
  downloadName?: string;
  downloadUrl?: string;
  rebootRequired?: string;
  supercedence?: string;
  fixedBuildNumber?: string;
}

export type VulnerabilityWorkflowStatus =
  | "open"
  | "acknowledged"
  | "accepted_risk"
  | "remediating"
  | "resolved";

export type VulnerabilityFindingType = "os" | "application";

export const VULNERABILITY_FINDING_TYPE_LABELS: Record<VulnerabilityFindingType, string> = {
  os: "Windows OS",
  application: "Application",
};

export interface VulnerabilityFindingView {
  id: string;
  deviceId: string;
  deviceName: string;
  cveNumber: string;
  findingType: VulnerabilityFindingType;
  productKey: string;
  title: string;
  description: string | null;
  severity: string | null;
  baseScore: number | null;
  impact: string | null;
  exploited: string | null;
  publiclyDisclosed: string | null;
  releaseNumber: string;
  productName: string | null;
  appId: string | null;
  vendor: string | null;
  installedBuild: string | null;
  fixedBuild: string | null;
  installedVersion: string | null;
  fixedVersion: string | null;
  kbArticles: VulnerabilityKbArticle[];
  /** Machine state: open while the installed build/version is below the fixed build. */
  status: "open" | "resolved";
  /** Operator workflow; resolved findings always report "resolved". */
  workflowStatus: VulnerabilityWorkflowStatus;
  workflowUpdatedAt: string | null;
  workflowNote: string | null;
  patchOperationId: string | null;
  remediationRef: string | null;
  detectedAt: string;
  resolvedAt: string | null;
  lastEvaluatedAt: string;
}

export interface ThirdPartyProductStatus {
  productKey: string;
  label: string;
  syncedAt: string;
  advisoryCount: number;
  error?: string | null;
}

export interface ThirdPartyCatalogStatus {
  syncedAt: string | null;
  productCount: number;
  advisoryCount: number;
  products: ThirdPartyProductStatus[];
}

export interface DeviceVulnerabilitySummaryView {
  deviceId: string;
  deviceName: string;
  online: boolean;
  os: string;
  osVersion: string | null;
  productName: string | null;
  installedBuild: string | null;
  releaseNumber: string | null;
  status: string;
  openCount: number;
  criticalCount: number;
  importantCount: number;
  evaluatedAt: string | null;
  updatedAt: string;
}

export interface VulnerabilityCatalogStatus {
  releaseNumber: string | null;
  syncedAt: string | null;
  advisoryCount: number;
  affectedProductCount: number;
  productNames: string[];
}

export interface VulnerabilitiesSummary {
  openCount: number;
  criticalCount: number;
  importantCount: number;
  vulnerableDevices: number;
  assessedDevices: number;
  unsupportedDevices: number;
  noScanDevices: number;
}

export interface VulnerabilitiesPageData {
  findings: VulnerabilityFindingView[];
  totalFindings: number;
  page: number;
  pageSize: number;
  devices: DeviceVulnerabilitySummaryView[];
  catalog: VulnerabilityCatalogStatus;
  thirdPartyCatalog: ThirdPartyCatalogStatus;
  summary: VulnerabilitiesSummary;
  filters: {
    search: string;
    severity: string;
    deviceId: string;
    findingType: "all" | VulnerabilityFindingType;
    status: "open" | "resolved" | "all";
  };
  canAdmin: boolean;
  generatedAt: string;
}

export function isApplicationFinding(finding: Pick<VulnerabilityFindingView, "findingType">): boolean {
  return finding.findingType === "application";
}

export function findingInstalledLabel(
  finding: Pick<VulnerabilityFindingView, "findingType" | "installedBuild" | "installedVersion">,
): string {
  if (finding.findingType === "application") return finding.installedVersion ?? "-";
  return finding.installedBuild ?? "-";
}

export function findingFixedLabel(
  finding: Pick<VulnerabilityFindingView, "findingType" | "fixedBuild" | "fixedVersion">,
): string {
  if (finding.findingType === "application") return finding.fixedVersion ?? "Update to latest";
  return finding.fixedBuild ?? "-";
}

export const VULNERABILITY_SEVERITY_OPTIONS = ["Critical", "Important", "Moderate", "Low"] as const;

/** MSRC SUG uses "Yes", "Exploitation Detected", "Exploitation More Likely", etc. */
export function isExploitedVulnerability(exploited: string | null | undefined): boolean {
  const value = (exploited ?? "").trim().toLowerCase();
  if (!value || value === "no" || value.includes("unlikely") || value.includes("less likely")) return false;
  return value === "yes" || value.includes("detected") || value.includes("more likely") || value.includes("exploited");
}

export function vulnerabilitySeverityRank(severity: string | null | undefined): number {
  switch ((severity ?? "").trim().toLowerCase()) {
    case "critical":
      return 0;
    case "important":
      return 1;
    case "moderate":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

export function vulnerabilitySeverityClass(severity: string | null | undefined): string {
  switch ((severity ?? "").trim().toLowerCase()) {
    case "critical":
      return "badge badge-fail";
    case "important":
      return "badge badge-warn";
    case "moderate":
      return "badge badge-run";
    case "low":
      return "badge badge-muted";
    default:
      return "badge badge-muted";
  }
}

export const VULNERABILITY_WORKFLOW_LABELS: Record<VulnerabilityWorkflowStatus, string> = {
  open: "Open",
  acknowledged: "Acknowledged",
  accepted_risk: "Accepted risk",
  remediating: "Remediating",
  resolved: "Resolved",
};

export function normalizeVulnerabilityWorkflowStatus(
  status: string | null | undefined,
  machineStatus: string | null | undefined,
): VulnerabilityWorkflowStatus {
  if (machineStatus === "resolved") return "resolved";
  switch (status) {
    case "acknowledged":
    case "accepted_risk":
    case "remediating":
      return status;
    default:
      return "open";
  }
}

export function vulnerabilityWorkflowBadgeClass(status: VulnerabilityWorkflowStatus): string {
  switch (status) {
    case "resolved":
      return "badge badge-ok";
    case "remediating":
      return "badge badge-run";
    case "acknowledged":
      return "badge badge-warn";
    case "accepted_risk":
      return "badge badge-muted";
    default:
      return "badge badge-muted";
  }
}

/** Extracts the numeric KB id (for example KB5040442 and "5040442" -> "5040442"). */
export function kbNumberKey(value: string | null | undefined): string {
  const text = String(value ?? "").trim();
  const digits = text.match(/\d{5,}/);
  return digits ? digits[0] : text.toUpperCase();
}

/**
 * Picks missing Windows updates that address any KB listed by a CVE finding.
 * Used by the one-click vulnerability remediation path; the server still
 * hydrates the real update objects from the device's latest scan.
 */
export function selectUpdatesForFindingKbs<T extends { kbIds: readonly string[] }>(
  updates: readonly T[],
  kbArticles: readonly VulnerabilityKbArticle[],
): T[] {
  const wanted = new Set(
    kbArticles.map((article) => kbNumberKey(article.articleName)).filter(Boolean),
  );
  if (wanted.size === 0) return [];
  return updates.filter((update) => update.kbIds.some((kb) => wanted.has(kbNumberKey(kb))));
}

export function parseVulnerabilityKbArticles(json: string | null | undefined): VulnerabilityKbArticle[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is VulnerabilityKbArticle => Boolean(entry) && typeof entry === "object");
  } catch {
    return [];
  }
}
