export interface VulnerabilityKbArticle {
  articleName?: string;
  articleUrl?: string;
  downloadName?: string;
  downloadUrl?: string;
  rebootRequired?: string;
  supercedence?: string;
  fixedBuildNumber?: string;
}

export interface VulnerabilityFindingView {
  id: string;
  deviceId: string;
  deviceName: string;
  cveNumber: string;
  title: string;
  description: string | null;
  severity: string | null;
  baseScore: number | null;
  impact: string | null;
  exploited: string | null;
  publiclyDisclosed: string | null;
  releaseNumber: string;
  productName: string | null;
  installedBuild: string | null;
  fixedBuild: string | null;
  kbArticles: VulnerabilityKbArticle[];
  status: "open" | "resolved";
  detectedAt: string;
  resolvedAt: string | null;
  lastEvaluatedAt: string;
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
  summary: VulnerabilitiesSummary;
  filters: {
    search: string;
    severity: string;
    deviceId: string;
    status: "open" | "resolved" | "all";
  };
  canAdmin: boolean;
  generatedAt: string;
}

export const VULNERABILITY_SEVERITY_OPTIONS = ["Critical", "Important", "Moderate", "Low"] as const;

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
