import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireMember, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { loadPatchesPageData } from "#/server/patches/page-data";
import {
  effectivePatchDeadlineDays,
  patchPolicyMatchesUpdate,
  patchUpdateIsOverdue,
} from "#/lib/patch-policies";
import { isCriticalPatchUpdate } from "#/server/patches/shared";
import { classifyDevicePosture, buildCsv, DEVICE_POSTURE_RANK, type DevicePostureLevel } from "#/lib/posture";
import {
  REPORT_LABELS,
  REPORT_TYPES,
  type DevicePostureView,
  type ReportExportResult,
  type ReportsPageData,
  type ReportsTopApplication,
  type ReportsTopFinding,
  type ReportType,
} from "#/lib/reports";
import { loadTenantSettings } from "#/server/settings";
import {
  isExploitedVulnerability,
  normalizeVulnerabilityWorkflowStatus,
  parseVulnerabilityKbArticles,
} from "#/lib/vulnerabilities";

export type {
  DevicePostureView,
  ReportExportResult,
  ReportsPageData,
  ReportsSummary,
  ReportsTopApplication,
  ReportsTopFinding,
} from "#/lib/reports";

const DAY_MS = 24 * 60 * 60 * 1000;
const EMPTY_POSTURE_COUNTS: Record<DevicePostureLevel, number> = {
  critical: 0,
  at_risk: 0,
  needs_attention: 0,
  healthy: 0,
  unknown: 0,
};

interface VulnStatusRow {
  device_id: string;
  status: string;
  open_count: number;
}

interface OpenFindingRow {
  device_id: string;
  cve_number: string;
  finding_type: string;
  product_key: string;
  product_name: string | null;
  vendor: string | null;
  title: string;
  severity: string | null;
  exploited: string | null;
  workflow_status: string;
  detected_at: string;
}

async function buildReportsData(tenantId: string): Promise<ReportsPageData> {
  const nowMs = Date.now();
  const now = isoNow();
  const thirtyDaysAgo = new Date(nowMs - 30 * DAY_MS).toISOString();
  const [settings, patches, vulnStatusRows, openFindingRows, resolvedRow, opRows] = await Promise.all([
    loadTenantSettings(env, tenantId),
    loadPatchesPageData(tenantId, false),
    env.DB.prepare(
      "SELECT device_id, status, open_count FROM device_vulnerability_status WHERE tenant_id = ?",
    )
      .bind(tenantId)
      .all<VulnStatusRow>(),
    env.DB.prepare(
      `SELECT device_id, cve_number, finding_type, product_key, product_name, vendor, title, severity,
              exploited, workflow_status, detected_at
         FROM device_vulnerabilities
        WHERE tenant_id = ? AND status = 'open'`,
    )
      .bind(tenantId)
      .all<OpenFindingRow>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS count FROM device_vulnerabilities
        WHERE tenant_id = ? AND status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at >= ?`,
    )
      .bind(tenantId, thirtyDaysAgo)
      .first<{ count: number }>(),
    env.DB.prepare(
      `SELECT status, COUNT(*) AS count FROM patch_operations
        WHERE tenant_id = ? AND created_at >= ?
        GROUP BY status`,
    )
      .bind(tenantId, thirtyDaysAgo)
      .all<{ status: string; count: number }>(),
  ]);

  const vulnStatusByDevice = new Map((vulnStatusRows.results ?? []).map((row) => [row.device_id, row]));
  interface DeviceFindingAgg {
    openTotal: number;
    openCritical: number;
    openImportant: number;
    exploitedOpen: number;
    acceptedRiskOpen: number;
    openOs: number;
    openApplication: number;
  }
  const findingsByDevice = new Map<string, DeviceFindingAgg>();
  const topFindingMap = new Map<
    string,
    { title: string; severity: string | null; exploited: boolean; devices: Set<string> }
  >();
  const topApplicationMap = new Map<
    string,
    {
      productName: string;
      vendor: string | null;
      openTotal: number;
      openCritical: number;
      openImportant: number;
      acceptedRiskOpen: number;
      devices: Set<string>;
    }
  >();
  const overallCounts = {
    open: 0,
    os: 0,
    application: 0,
    critical: 0,
    important: 0,
    exploited: 0,
    accepted: 0,
  };
  for (const row of openFindingRows.results ?? []) {
    const isApplication = row.finding_type === "application";
    const agg =
      findingsByDevice.get(row.device_id) ??
      {
        openTotal: 0,
        openCritical: 0,
        openImportant: 0,
        exploitedOpen: 0,
        acceptedRiskOpen: 0,
        openOs: 0,
        openApplication: 0,
      };
    agg.openTotal += 1;
    if (isApplication) agg.openApplication += 1;
    else agg.openOs += 1;
    overallCounts.open += 1;
    if (isApplication) overallCounts.application += 1;
    else overallCounts.os += 1;

    const appKey = row.product_key || row.product_name || "unknown-app";
    const appAgg =
      isApplication
        ? topApplicationMap.get(appKey) ?? {
            productName: row.product_name ?? row.product_key ?? "Unknown application",
            vendor: row.vendor,
            openTotal: 0,
            openCritical: 0,
            openImportant: 0,
            acceptedRiskOpen: 0,
            devices: new Set<string>(),
          }
        : null;
    if (appAgg) {
      appAgg.openTotal += 1;
      appAgg.devices.add(row.device_id);
      topApplicationMap.set(appKey, appAgg);
    }

    if (row.workflow_status === "accepted_risk") {
      agg.acceptedRiskOpen += 1;
      overallCounts.accepted += 1;
      if (appAgg) appAgg.acceptedRiskOpen += 1;
      findingsByDevice.set(row.device_id, agg);
      continue;
    }
    const severity = (row.severity ?? "").trim().toLowerCase();
    if (severity === "critical") {
      agg.openCritical += 1;
      overallCounts.critical += 1;
      if (appAgg) appAgg.openCritical += 1;
    } else if (severity === "important") {
      agg.openImportant += 1;
      overallCounts.important += 1;
      if (appAgg) appAgg.openImportant += 1;
    }
    const exploited = isExploitedVulnerability(row.exploited);
    if (exploited) {
      agg.exploitedOpen += 1;
      overallCounts.exploited += 1;
    }
    findingsByDevice.set(row.device_id, agg);

    const top = topFindingMap.get(row.cve_number) ?? {
      title: row.title,
      severity: row.severity,
      exploited: false,
      devices: new Set<string>(),
    };
    top.devices.add(row.device_id);
    if (exploited) top.exploited = true;
    if (!top.severity && row.severity) top.severity = row.severity;
    topFindingMap.set(row.cve_number, top);
  }

  const postureCounts: Record<DevicePostureLevel, number> = { ...EMPTY_POSTURE_COUNTS };
  let scannedDevices = 0;
  let patchCompliantDevices = 0;
  let assessedDevices = 0;

  const devices: DevicePostureView[] = patches.devices.map((device) => {
    const patch = device.patch;
    const patchScanned = Boolean(patch && patch.state === "ok");
    const patchError = patch && patch.state === "error" ? (patch.error ?? "Scan failed") : null;
    const updates = patch?.updates ?? [];
    const fallbackSeenAt = patch?.scannedAt ?? patch?.updatedAt ?? null;
    const deadlineDays = effectivePatchDeadlineDays(settings.patchDeadlineDays, device.policy?.deadlineDays ?? 0);
    const securityUpdates = updates.filter((update) => patchPolicyMatchesUpdate(update, "security_critical"));
    const overdue = patchScanned
      ? securityUpdates.filter((update) => patchUpdateIsOverdue(update, fallbackSeenAt, deadlineDays, nowMs))
      : [];
    const overdueCritical = overdue.filter((update) => isCriticalPatchUpdate(update)).length;
    const missingSecurity = patch ? patch.securityCount : 0;
    const missingCritical = patch ? patch.criticalCount : 0;
    const vulnRow = vulnStatusByDevice.get(device.id);
    const vulnStatus = vulnRow?.status ?? "pending_sync";
    const vulnAssessed = vulnStatus === "assessed";
    const findingAgg =
      findingsByDevice.get(device.id) ??
      {
        openTotal: 0,
        openCritical: 0,
        openImportant: 0,
        exploitedOpen: 0,
        acceptedRiskOpen: 0,
        openOs: 0,
        openApplication: 0,
      };
    const postureResult = classifyDevicePosture({
      patchScanned,
      patchError: Boolean(patchError),
      missingSecurity,
      missingCritical,
      overdueSecurity: overdue.length,
      overdueCritical,
      vulnAssessed,
      vulnStatus,
      openCritical: findingAgg.openCritical,
      openImportant: findingAgg.openImportant,
      exploitedOpen: findingAgg.exploitedOpen,
      acceptedRiskOpen: findingAgg.acceptedRiskOpen,
    });
    const compliant = patchScanned && !patchError && missingSecurity === 0 && overdue.length === 0;
    if (patchScanned) scannedDevices += 1;
    if (vulnAssessed) assessedDevices += 1;
    if (compliant) patchCompliantDevices += 1;
    postureCounts[postureResult.level] += 1;
    return {
      deviceId: device.id,
      deviceName: device.name,
      siteName: device.siteName,
      os: device.os,
      osVersion: device.osVersion,
      agentVersion: device.agentVersion,
      online: device.online,
      posture: postureResult.level,
      reasons: postureResult.reasons,
      patchScanned,
      patchError,
      scannedAt: patch?.scannedAt ?? null,
      effectivePolicyName: device.policy?.name ?? null,
      deadlineDays,
      missingTotal: patch ? patch.missingCount : 0,
      missingSecurity,
      missingCritical,
      overdueSecurity: overdue.length,
      overdueCritical,
      rebootRequired: Boolean(patch?.rebootRequired),
      vulnStatus,
      vulnAssessed,
      openCritical: findingAgg.openCritical,
      openImportant: findingAgg.openImportant,
      exploitedOpen: findingAgg.exploitedOpen,
      acceptedRiskOpen: findingAgg.acceptedRiskOpen,
      openTotal: findingAgg.openTotal,
      openOs: findingAgg.openOs,
      openApplication: findingAgg.openApplication,
    };
  });

  devices.sort(
    (left, right) =>
      DEVICE_POSTURE_RANK[left.posture] - DEVICE_POSTURE_RANK[right.posture] ||
      right.openCritical - left.openCritical ||
      right.overdueSecurity - left.overdueSecurity ||
      right.openImportant - left.openImportant ||
      left.deviceName.localeCompare(right.deviceName, undefined, { sensitivity: "base" }),
  );

  const topFindings: ReportsTopFinding[] = [...topFindingMap.entries()]
    .map(([cveNumber, top]) => ({
      cveNumber,
      title: top.title,
      severity: top.severity,
      exploited: top.exploited,
      affectedDevices: top.devices.size,
    }))
    .sort(
      (left, right) =>
        right.affectedDevices - left.affectedDevices ||
        Number(right.exploited) - Number(left.exploited) ||
        left.cveNumber.localeCompare(right.cveNumber),
    )
    .slice(0, 10);

  const topApplications: ReportsTopApplication[] = [...topApplicationMap.entries()]
    .map(([productKey, entry]) => ({
      productKey,
      productName: entry.productName,
      vendor: entry.vendor,
      openTotal: entry.openTotal,
      openCritical: entry.openCritical,
      openImportant: entry.openImportant,
      acceptedRiskOpen: entry.acceptedRiskOpen,
      affectedDevices: entry.devices.size,
    }))
    .sort(
      (left, right) =>
        right.affectedDevices - left.affectedDevices ||
        right.openCritical - left.openCritical ||
        right.openImportant - left.openImportant ||
        right.openTotal - left.openTotal ||
        left.productName.localeCompare(right.productName),
    )
    .slice(0, 12);

  const resolvedLast30Days = Number(resolvedRow?.count ?? 0);
  const totalDevices = devices.length;
  const remediationDenominator = overallCounts.open + resolvedLast30Days;
  let totalOps = 0;
  let successfulOps = 0;
  for (const row of opRows.results ?? []) {
    totalOps += Number(row.count ?? 0);
    if (row.status === "succeeded") successfulOps += Number(row.count ?? 0);
  }

  return {
    summary: {
      totalDevices,
      scannedDevices,
      patchCompliantDevices,
      patchCompliancePercent:
        totalDevices > 0 ? Math.round((patchCompliantDevices / totalDevices) * 1000) / 10 : 0,
      assessedDevices,
      postureCounts,
      openFindings: overallCounts.open,
      openOsFindings: overallCounts.os,
      openApplicationFindings: overallCounts.application,
      openCritical: overallCounts.critical,
      openImportant: overallCounts.important,
      exploitedOpen: overallCounts.exploited,
      acceptedRiskOpen: overallCounts.accepted,
      resolvedLast30Days,
      remediationRatePercent:
        remediationDenominator > 0 ? Math.round((resolvedLast30Days / remediationDenominator) * 1000) / 10 : 0,
      patchOperationsLast30Days: totalOps,
      patchOperationSuccessRatePercent:
        totalOps > 0 ? Math.round((successfulOps / totalOps) * 1000) / 10 : 0,
    },
    devices,
    topFindings,
    topApplications,
    generatedAt: now,
  };
}

export const getReportsPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  return buildReportsData(ctx.tenant.id);
});

function reportFilename(type: ReportType, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `openrmm-${type}-${stamp}.csv`;
}

interface FindingExportRow {
  device_name: string | null;
  cve_number: string;
  title: string;
  severity: string | null;
  base_score: number | null;
  impact: string | null;
  exploited: string | null;
  publicly_disclosed: string | null;
  status: string;
  workflow_status: string;
  workflow_note: string | null;
  workflow_updated_at: string | null;
  patch_operation_id: string | null;
  remediation_ref: string | null;
  finding_type: string;
  product_key: string;
  product_name: string | null;
  app_id: string | null;
  vendor: string | null;
  installed_build: string | null;
  fixed_build: string | null;
  installed_version: string | null;
  fixed_version: string | null;
  kb_articles_json: string;
  detected_at: string;
  resolved_at: string | null;
}

interface InventoryExportRow {
  device_name: string | null;
  display_name: string;
  display_version: string | null;
  publisher: string | null;
  install_date: string | null;
  estimated_size_kb: number | null;
  registry_scope: string;
  registry_key: string;
  first_seen_at: string;
  last_seen_at: string;
}

async function buildExportCsv(tenantId: string, type: ReportType): Promise<{ csv: string; rowCount: number }> {
  if (type === "posture-summary" || type === "patch-compliance") {
    const data = await buildReportsData(tenantId);
    if (type === "posture-summary") {
      const headers = [
        "Device",
        "Site",
        "OS",
        "OSVersion",
        "Posture",
        "Reasons",
        "Online",
        "AgentVersion",
        "PatchScanned",
        "ScannedAt",
        "EffectivePolicy",
        "DeadlineDays",
        "MissingTotal",
        "MissingSecurity",
        "MissingCritical",
        "OverdueSecurity",
        "RebootRequired",
        "VulnerabilityStatus",
        "OpenCritical",
        "OpenImportant",
        "ExploitedOpen",
        "AcceptedRiskOpen",
        "OpenOs",
        "OpenApplication",
      ];
      const rows = data.devices.map((device) => [
        device.deviceName,
        device.siteName,
        device.os,
        device.osVersion,
        device.posture,
        device.reasons.join("; "),
        device.online,
        device.agentVersion,
        device.patchScanned,
        device.scannedAt,
        device.effectivePolicyName,
        device.deadlineDays,
        device.missingTotal,
        device.missingSecurity,
        device.missingCritical,
        device.overdueSecurity,
        device.rebootRequired,
        device.vulnStatus,
        device.openCritical,
        device.openImportant,
        device.exploitedOpen,
        device.acceptedRiskOpen,
        device.openOs,
        device.openApplication,
      ]);
      return { csv: buildCsv(headers, rows), rowCount: rows.length };
    }
    const headers = [
      "Device",
      "Site",
      "Online",
      "OS",
      "AgentVersion",
      "ScannedAt",
      "PatchState",
      "Error",
      "EffectivePolicy",
      "DeadlineDays",
      "MissingTotal",
      "MissingSecurity",
      "MissingCritical",
      "OverdueSecurity",
      "OverdueCritical",
      "RebootRequired",
      "Compliant",
    ];
    const rows = data.devices.map((device) => [
      device.deviceName,
      device.siteName,
      device.online,
      device.os,
      device.agentVersion,
      device.scannedAt,
      device.patchError ? "error" : device.patchScanned ? "ok" : "not_scanned",
      device.patchError,
      device.effectivePolicyName,
      device.deadlineDays,
      device.missingTotal,
      device.missingSecurity,
      device.missingCritical,
      device.overdueSecurity,
      device.overdueCritical,
      device.rebootRequired,
      device.patchScanned && !device.patchError && device.missingSecurity === 0 && device.overdueSecurity === 0,
    ]);
    return { csv: buildCsv(headers, rows), rowCount: rows.length };
  }

  if (type === "vulnerabilities") {
    const result = await env.DB.prepare(
      `SELECT d.name AS device_name, v.cve_number, v.finding_type, v.product_key, v.title, v.severity,
              v.base_score, v.impact, v.exploited, v.publicly_disclosed, v.status, v.workflow_status,
              v.workflow_note, v.workflow_updated_at, v.patch_operation_id, v.remediation_ref, v.product_name,
              v.app_id, v.vendor, v.installed_build, v.fixed_build, v.installed_version, v.fixed_version,
              v.kb_articles_json, v.detected_at, v.resolved_at
         FROM device_vulnerabilities v
         LEFT JOIN devices d ON d.id = v.device_id AND d.tenant_id = v.tenant_id
        WHERE v.tenant_id = ?
        ORDER BY CASE v.status WHEN 'open' THEN 0 ELSE 1 END,
                 CASE lower(COALESCE(v.severity, ''))
                   WHEN 'critical' THEN 0 WHEN 'important' THEN 1 WHEN 'moderate' THEN 2 WHEN 'low' THEN 3 ELSE 4
                 END,
                 v.cve_number,
                 COALESCE(d.name, v.device_id) COLLATE NOCASE`,
    )
      .bind(tenantId)
      .all<FindingExportRow>();
    const headers = [
      "Device",
      "FindingType",
      "ProductKey",
      "CVE",
      "Title",
      "Severity",
      "CVSS",
      "Impact",
      "Exploited",
      "PubliclyDisclosed",
      "MachineStatus",
      "Workflow",
      "InstalledBuild",
      "FixedBuild",
      "InstalledVersion",
      "FixedVersion",
      "KBArticles",
      "Product",
      "AppId",
      "Vendor",
      "DetectedAt",
      "ResolvedAt",
      "WorkflowUpdatedAt",
      "WorkflowNote",
      "PatchOperationId",
      "RemediationRef",
    ];
    const rows = (result.results ?? []).map((row) => {
      const kbArticles = parseVulnerabilityKbArticles(row.kb_articles_json)
        .map((article) => article.articleName)
        .filter((name): name is string => Boolean(name));
      const machineStatus = row.status === "resolved" ? "resolved" : "open";
      return [
        row.device_name ?? "Unknown device",
        row.finding_type === "application" ? "application" : "os",
        row.product_key,
        row.cve_number,
        row.title,
        row.severity,
        row.base_score,
        row.impact,
        row.exploited,
        row.publicly_disclosed,
        machineStatus,
        normalizeVulnerabilityWorkflowStatus(row.workflow_status, machineStatus),
        row.installed_build,
        row.fixed_build,
        row.installed_version,
        row.fixed_version,
        kbArticles.join("; "),
        row.product_name,
        row.app_id,
        row.vendor,
        row.detected_at,
        row.resolved_at,
        row.workflow_updated_at,
        row.workflow_note,
        row.patch_operation_id,
        row.remediation_ref,
      ];
    });
    return { csv: buildCsv(headers, rows), rowCount: rows.length };
  }

  const result = await env.DB.prepare(
    `SELECT d.name AS device_name, i.display_name, i.display_version, i.publisher, i.install_date,
            i.estimated_size_kb, i.registry_scope, i.registry_key, i.first_seen_at, i.last_seen_at
       FROM device_software_inventory i
       LEFT JOIN devices d ON d.id = i.device_id AND d.tenant_id = i.tenant_id
      WHERE i.tenant_id = ?
      ORDER BY COALESCE(d.name, i.device_id) COLLATE NOCASE, i.display_name COLLATE NOCASE, i.display_version`,
  )
    .bind(tenantId)
    .all<InventoryExportRow>();
  const headers = [
    "Device",
    "DisplayName",
    "Version",
    "Publisher",
    "InstallDate",
    "EstimatedSizeKb",
    "RegistryScope",
    "RegistryKey",
    "FirstSeenAt",
    "LastSeenAt",
  ];
  const rows = (result.results ?? []).map((row) => [
    row.device_name ?? "Unknown device",
    row.display_name,
    row.display_version,
    row.publisher,
    row.install_date,
    row.estimated_size_kb,
    row.registry_scope,
    row.registry_key,
    row.first_seen_at,
    row.last_seen_at,
  ]);
  return { csv: buildCsv(headers, rows), rowCount: rows.length };
}

export const exportReportFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ type: z.enum(REPORT_TYPES) }).parse(data))
  .handler(async ({ data }): Promise<ReportExportResult> => {
    const ctx = await requireMember();
    const { csv, rowCount } = await buildExportCsv(ctx.tenant.id, data.type);
    const now = new Date();
    const generatedAt = isoNow();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "report.exported",
      targetType: "report",
      targetId: data.type,
      metadata: { report: REPORT_LABELS[data.type], rowCount },
    });
    return {
      type: data.type,
      filename: reportFilename(data.type, now),
      csv,
      rowCount,
      generatedAt,
    };
  });
