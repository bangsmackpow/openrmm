import {
  effectivePatchDeadlineDays,
  patchPolicyMatchesUpdate,
  patchUpdateIsOverdue,
  resolveUpdateFirstSeenAt,
} from "#/lib/patch-policies";
import { isExploitedVulnerability } from "#/lib/vulnerabilities";
import { openAlert, resolveAlert } from "#/server/monitoring/alerts";
import { loadPatchPolicyContext } from "#/server/patches/policies";
import {
  isCriticalPatchUpdate,
  parseJsonArray,
  type PatchStatusRow,
  type StoredPatchUpdate,
} from "#/server/patches/shared";
import { loadTenantSettings } from "#/server/settings";

const DAY_MS = 24 * 60 * 60 * 1000;

interface TenantDeviceRow {
  id: string;
  tenant_id: string;
  name: string;
}

interface FindingRow {
  device_id: string;
  cve_number: string;
  title: string;
  severity: string | null;
  exploited: string | null;
  workflow_status: string;
  detected_at: string;
}

export interface SecurityPostureTickResult {
  tenants: number;
  patchOverdueDevices: number;
  vulnerabilitySlaDevices: number;
  resolvedAlerts: number;
}

/**
 * Minute/5-minute cron: turns overdue patch deadlines and un-remediated
 * critical/important vulnerabilities into normal console/email alerts, and
 * resolves those alerts automatically once the condition clears (or the
 * finding is accepted as risk / the workspace disables the deadline).
 */
export async function runSecurityPostureTick(env: Env, nowMs = Date.now()): Promise<SecurityPostureTickResult> {
  const result: SecurityPostureTickResult = {
    tenants: 0,
    patchOverdueDevices: 0,
    vulnerabilitySlaDevices: 0,
    resolvedAlerts: 0,
  };
  const tenantRows = await env.DB.prepare("SELECT DISTINCT tenant_id FROM devices").all<{ tenant_id: string }>();
  const tenantIds = (tenantRows.results ?? []).map((row) => row.tenant_id);
  result.tenants = tenantIds.length;

  for (const tenantId of tenantIds) {
    const settings = await loadTenantSettings(env, tenantId);
    const deviceRows = await env.DB.prepare("SELECT id, tenant_id, name FROM devices WHERE tenant_id = ?")
      .bind(tenantId)
      .all<TenantDeviceRow>();
    const devices = deviceRows.results ?? [];

    // ---- Patch deadline alerts -------------------------------------------------
    const policyContext = await loadPatchPolicyContext(env, tenantId);
    const statusRows = await env.DB.prepare(
      "SELECT * FROM device_patch_status WHERE tenant_id = ? AND state = 'ok'",
    )
      .bind(tenantId)
      .all<PatchStatusRow>();
    const statusByDevice = new Map((statusRows.results ?? []).map((row) => [row.device_id, row]));
    for (const device of devices) {
      const ref = { tenantId, deviceId: device.id, deviceName: device.name };
      const policy = policyContext.effectiveByDeviceId.get(device.id) ?? null;
      const status = statusByDevice.get(device.id);
      if (!status) {
        if (await resolveAlert(env, tenantId, device.id, "patch_overdue")) result.resolvedAlerts += 1;
        continue;
      }
      const deadlineDays = effectivePatchDeadlineDays(settings.patchDeadlineDays, policy?.deadlineDays ?? 0);
      const fallbackSeenAt = status.scanned_at ?? status.updated_at;
      const securityUpdates = parseJsonArray<StoredPatchUpdate>(status.missing_json).filter((update) =>
        patchPolicyMatchesUpdate(update, "security_critical"),
      );
      const overdue =
        deadlineDays > 0
          ? securityUpdates.filter((update) => patchUpdateIsOverdue(update, fallbackSeenAt, deadlineDays, nowMs))
          : [];
      if (overdue.length === 0) {
        if (await resolveAlert(env, tenantId, device.id, "patch_overdue")) result.resolvedAlerts += 1;
        continue;
      }
      result.patchOverdueDevices += 1;
      const hasCritical = overdue.some((update) => isCriticalPatchUpdate(update));
      const lines = overdue.slice(0, 8).map((update) => {
        const firstSeen = resolveUpdateFirstSeenAt(update, fallbackSeenAt) ?? "unknown";
        const kbs = update.kbIds.length > 0 ? ` (${update.kbIds.join(", ")})` : "";
        return `- ${update.title}${kbs} - missing since ${firstSeen}`;
      });
      if (overdue.length > 8) lines.push(`- ...and ${overdue.length - 8} more`);
      const oldestSeen = overdue
        .map((update) => resolveUpdateFirstSeenAt(update, fallbackSeenAt) ?? "")
        .filter(Boolean)
        .sort()[0];
      const oldestDays = oldestSeen ? Math.floor((nowMs - Date.parse(oldestSeen)) / DAY_MS) : null;
      await openAlert(env, {
        ...ref,
        ruleKey: "patch_overdue",
        severity: hasCritical ? "critical" : "warning",
        title: `${overdue.length} overdue security update${overdue.length === 1 ? "" : "s"}`,
        detail: [
          `${overdue.length} security update${overdue.length === 1 ? "" : "s"} on this device ${
            overdue.length === 1 ? "is" : "are"
          } past the ${deadlineDays}-day install deadline${
            policy ? ` under patch policy "${policy.name}"` : " (workspace default deadline)"
          }.`,
          oldestDays !== null ? `Oldest missing update: ${oldestDays} day(s).` : "",
          "",
          ...lines,
          "",
          "Open Patches to review the missing updates or install them now.",
        ]
          .filter((line, index, all) => line !== "" || (index > 0 && index < all.length - 1))
          .join("\n"),
        category: "patch",
      });
    }

    // ---- Vulnerability SLA alerts ----------------------------------------------
    const slaDays = Math.max(0, settings.vulnerabilitySlaDays);
    const vulnerableDeviceIds = new Set<string>();
    if (slaDays > 0) {
      const cutoff = new Date(nowMs - slaDays * DAY_MS).toISOString();
      const findingRows = await env.DB.prepare(
        `SELECT device_id, cve_number, title, severity, exploited, workflow_status, detected_at
           FROM device_vulnerabilities
          WHERE tenant_id = ? AND status = 'open' AND workflow_status != 'accepted_risk'
            AND lower(COALESCE(severity, '')) IN ('critical', 'important')
            AND detected_at <= ?`,
      )
        .bind(tenantId, cutoff)
        .all<FindingRow>();
      const byDevice = new Map<string, FindingRow[]>();
      for (const row of findingRows.results ?? []) {
        const list = byDevice.get(row.device_id) ?? [];
        list.push(row);
        byDevice.set(row.device_id, list);
      }
      for (const device of devices) {
        const ref = { tenantId, deviceId: device.id, deviceName: device.name };
        const findings = byDevice.get(device.id) ?? [];
        if (findings.length === 0) {
          if (await resolveAlert(env, tenantId, device.id, "vulnerability_sla")) result.resolvedAlerts += 1;
          continue;
        }
        vulnerableDeviceIds.add(device.id);
        findings.sort((left, right) => left.detected_at.localeCompare(right.detected_at));
        const hasCritical = findings.some(
          (finding) =>
            (finding.severity ?? "").toLowerCase() === "critical" ||
            isExploitedVulnerability(finding.exploited),
        );
        const lines = findings.slice(0, 8).map(
          (finding) =>
            `- ${finding.cve_number} (${finding.severity ?? "unknown"}) - open since ${finding.detected_at}: ${finding.title}`,
        );
        if (findings.length > 8) lines.push(`- ...and ${findings.length - 8} more`);
        const oldestDays = Math.max(
          0,
          Math.floor((nowMs - Date.parse(findings[0].detected_at)) / DAY_MS),
        );
        await openAlert(env, {
          ...ref,
          ruleKey: "vulnerability_sla",
          severity: hasCritical ? "critical" : "warning",
          title: `${findings.length} un-remediated critical/important CVE${findings.length === 1 ? "" : "s"} past SLA`,
          detail: [
            `${findings.length} open critical/important finding${findings.length === 1 ? "" : "s"} on this device ${
              findings.length === 1 ? "has" : "have"
            } been open for at least ${slaDays} day(s) without remediation (oldest: ${oldestDays} day(s)).`,
            "",
            ...lines,
            "",
            "Open Vulnerabilities to remediate with the matching Windows update or accept the risk with a note.",
          ].join("\n"),
          category: "vulnerability",
        });
      }
    }
    for (const device of devices) {
      if (vulnerableDeviceIds.has(device.id)) continue;
      if (await resolveAlert(env, tenantId, device.id, "vulnerability_sla")) result.resolvedAlerts += 1;
    }
  }
  return result;
}
