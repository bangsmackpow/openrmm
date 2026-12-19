import type { DevicePostureLevel } from "#/lib/posture";

export const REPORT_TYPES = [
  "posture-summary",
  "patch-compliance",
  "vulnerabilities",
  "software-inventory",
] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

export const REPORT_LABELS: Record<ReportType, string> = {
  "posture-summary": "Device security posture",
  "patch-compliance": "Windows patch compliance",
  vulnerabilities: "Vulnerability findings",
  "software-inventory": "Installed software inventory",
};

export interface DevicePostureView {
  deviceId: string;
  deviceName: string;
  siteName: string | null;
  os: string;
  osVersion: string | null;
  agentVersion: string;
  online: boolean;
  posture: DevicePostureLevel;
  reasons: string[];
  patchScanned: boolean;
  patchError: string | null;
  scannedAt: string | null;
  effectivePolicyName: string | null;
  deadlineDays: number;
  missingTotal: number;
  missingSecurity: number;
  missingCritical: number;
  overdueSecurity: number;
  overdueCritical: number;
  rebootRequired: boolean;
  vulnStatus: string;
  vulnAssessed: boolean;
  openCritical: number;
  openImportant: number;
  exploitedOpen: number;
  acceptedRiskOpen: number;
  openTotal: number;
  openOs: number;
  openApplication: number;
}

export interface ReportsSummary {
  totalDevices: number;
  scannedDevices: number;
  patchCompliantDevices: number;
  patchCompliancePercent: number;
  assessedDevices: number;
  postureCounts: Record<DevicePostureLevel, number>;
  openFindings: number;
  openOsFindings: number;
  openApplicationFindings: number;
  openCritical: number;
  openImportant: number;
  exploitedOpen: number;
  acceptedRiskOpen: number;
  resolvedLast30Days: number;
  remediationRatePercent: number;
  patchOperationsLast30Days: number;
  patchOperationSuccessRatePercent: number;
}

export interface ReportsTopFinding {
  cveNumber: string;
  title: string;
  severity: string | null;
  exploited: boolean;
  affectedDevices: number;
}

export interface ReportsTopApplication {
  productKey: string;
  productName: string;
  vendor: string | null;
  openTotal: number;
  openCritical: number;
  openImportant: number;
  acceptedRiskOpen: number;
  affectedDevices: number;
}

export interface ReportScheduleView {
  id: string;
  name: string;
  reportType: string;
  reportLabel: string;
  frequency: string;
  weekday: number;
  weekdayLabel: string;
  hourUtc: number;
  minuteUtc: number;
  scheduleLabel: string;
  recipientEmails: string | null;
  enabled: boolean;
  lastAttemptAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReportsPageData {
  summary: ReportsSummary;
  devices: DevicePostureView[];
  topFindings: ReportsTopFinding[];
  topApplications: ReportsTopApplication[];
  generatedAt: string;
  canAdmin: boolean;
  schedules: ReportScheduleView[];
  scheduledReportEmailsConfigured: boolean;
}

export interface ReportExportResult {
  type: ReportType;
  filename: string;
  csv: string;
  rowCount: number;
  generatedAt: string;
}
