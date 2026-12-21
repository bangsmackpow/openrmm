import { DEFAULT_MONITORING_POLICY, type MonitoringPolicy, type TelemetryEvent, type TelemetryMetric } from "@rmm/protocol";
import { parseAlertRecipientList, shouldSendAlertEmail, type AlertCategory } from "#/lib/settings";
import { isoNow } from "#/server/gateway/shared";
import { loadTenantSettings } from "#/server/settings";
import { sendAlertEmail, sendAlertRecoveryEmail, type AlertSeverity } from "./email";
import { getActiveMaintenance } from "./maintenance";

export const OFFLINE_THRESHOLD_MS = 3 * 60 * 1000;
export const CPU_THRESHOLD_PERCENT = 90;
export const MEMORY_THRESHOLD_PERCENT = 95;
export const DISK_LOW_PERCENT = 10;
export const DISK_LOW_BYTES = 5 * 1024 ** 3;
export const STREAK_SAMPLES = 3;

export interface DeviceRef {
  tenantId: string;
  deviceId: string;
  deviceName: string;
}

export interface OpenAlertInput extends DeviceRef {
  ruleKey: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  evidenceJson?: string | null;
  category?: AlertCategory;
}

interface AlertRow {
  fingerprint: string;
  status: string;
  detail: string;
  title: string;
  severity: string;
  evidence_json: string | null;
  last_notified_at: string | null;
  notify_error: string | null;
  opened_at: string;
  created_at: string;
}

interface ResolvableAlertRow {
  fingerprint: string;
  tenant_id: string;
  device_id: string;
  rule_key: string;
  severity: string;
  title: string;
  detail: string;
  status: string;
  opened_at: string;
  last_notified_at: string | null;
  device_name: string | null;
}

/** Infers the email category for an alert rule key (patch/vulnerability vs monitoring). */
export function alertCategoryForRuleKey(ruleKey: string): AlertCategory {
  if (ruleKey === "patch_overdue") return "patch";
  if (ruleKey === "vulnerability_sla") return "vulnerability";
  return "monitoring";
}

function normalizeAlertSeverity(value: string): AlertSeverity {
  if (value === "critical" || value === "warning") return value;
  return "info";
}

const fingerprintFor = (tenantId: string, deviceId: string, ruleKey: string): string =>
  `${tenantId}:${deviceId}:${ruleKey}`;

/**
 * Opens (or refreshes) an alert. The email is sent only on a transition into
 * the open state; repeated events/metrics while already open update the detail
 * without resending. Open failures are recorded on the alert instead of thrown.
 */
export async function openAlert(env: Env, input: OpenAlertInput): Promise<void> {
  const fingerprint = fingerprintFor(input.tenantId, input.deviceId, input.ruleKey);
  const now = isoNow();
  const existing = await env.DB.prepare("SELECT * FROM alerts WHERE fingerprint = ?")
    .bind(fingerprint)
    .first<AlertRow>();

  if (existing?.status === "open") {
    const evidenceChanged = input.evidenceJson !== undefined && existing.evidence_json !== input.evidenceJson;
    if (
      existing.title === input.title &&
      existing.detail === input.detail &&
      existing.severity === input.severity &&
      !evidenceChanged
    ) {
      return;
    }
    await env.DB.prepare(
      "UPDATE alerts SET title = ?, detail = ?, severity = ?, evidence_json = COALESCE(?, evidence_json), updated_at = ? WHERE fingerprint = ?",
    )
      .bind(input.title, input.detail, input.severity, input.evidenceJson ?? null, now, fingerprint)
      .run();
    return;
  }

  await env.DB.prepare(
    `INSERT INTO alerts
       (fingerprint, tenant_id, device_id, rule_key, severity, title, detail, evidence_json, status, opened_at, resolved_at, last_notified_at, notify_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, NULL, NULL, ?, ?)
     ON CONFLICT(fingerprint) DO UPDATE SET
       severity = excluded.severity,
       title = excluded.title,
       detail = excluded.detail,
       evidence_json = excluded.evidence_json,
       status = 'open',
       opened_at = excluded.opened_at,
       resolved_at = NULL,
       last_notified_at = NULL,
       notify_error = NULL,
       updated_at = excluded.updated_at`,
  )
    .bind(
      fingerprint,
      input.tenantId,
      input.deviceId,
      input.ruleKey,
      input.severity,
      input.title,
      input.detail,
      input.evidenceJson ?? null,
      now,
      existing?.created_at ?? now,
      now,
    )
    .run();

  const category: AlertCategory = input.category ?? "monitoring";
  const maintenance = await getActiveMaintenance(env, input.tenantId, input.deviceId);
  if (maintenance) {
    const reason = maintenance.reason?.trim();
    const suppression = `Suppressed: device is in maintenance until ${maintenance.endsAt}${reason ? ` (${reason})` : ""}.`;
    await env.DB.prepare("UPDATE alerts SET last_notified_at = NULL, notify_error = ? WHERE fingerprint = ?")
      .bind(suppression.slice(0, 500), fingerprint)
      .run();
    return;
  }
  const settings = await loadTenantSettings(env, input.tenantId);
  if (!shouldSendAlertEmail(settings, input.severity, category)) {
    await env.DB.prepare("UPDATE alerts SET last_notified_at = NULL, notify_error = ? WHERE fingerprint = ?")
      .bind(
        category !== "monitoring" && !settings.notifySecurityAlerts
          ? "Suppressed: security alert emails are disabled in workspace settings."
          : `Suppressed: alert severity is below the workspace minimum (${settings.alertMinSeverity}).`,
        fingerprint,
      )
      .run();
    return;
  }
  const workspaceRecipients = parseAlertRecipientList(settings.alertEmailTo);
  const email = await sendAlertEmail(env, {
    severity: input.severity,
    title: input.title,
    detail: input.detail,
    deviceId: input.deviceId,
    deviceName: input.deviceName,
    openedAt: now,
    ...(workspaceRecipients.length > 0 ? { recipients: workspaceRecipients } : {}),
    consolePath:
      category === "vulnerability"
        ? "/vulnerabilities"
        : category === "patch"
          ? "/patches"
          : "/monitoring",
  });
  await env.DB.prepare("UPDATE alerts SET last_notified_at = ?, notify_error = ? WHERE fingerprint = ?")
    .bind(email.sent ? isoNow() : null, email.sent ? null : (email.error ?? "Email delivery failed"), fingerprint)
    .run();
}

async function sendRecoveryEmailForResolvedAlert(
  env: Env,
  row: ResolvableAlertRow,
  resolvedAt: string,
): Promise<void> {
  // Only send a recovery notice when the opening alert was actually emailed.
  if (!row.last_notified_at) return;
  try {
    if (await getActiveMaintenance(env, row.tenant_id, row.device_id)) return;
    const settings = await loadTenantSettings(env, row.tenant_id);
    const category = alertCategoryForRuleKey(row.rule_key);
    if (!shouldSendAlertEmail(settings, row.severity, category)) return;
    const workspaceRecipients = parseAlertRecipientList(settings.alertEmailTo);
    const hasWorkerRecipients = Boolean(env.ALERT_EMAIL_TO?.trim());
    if (workspaceRecipients.length === 0 && !hasWorkerRecipients) return;
    if (!env.EMAIL || !env.ALERT_EMAIL_FROM?.trim()) return;
    const consolePath =
      category === "vulnerability" ? "/vulnerabilities" : category === "patch" ? "/patches" : "/monitoring";
    const email = await sendAlertRecoveryEmail(env, {
      severity: normalizeAlertSeverity(row.severity),
      title: row.title,
      detail: row.detail,
      deviceId: row.device_id,
      deviceName: row.device_name ?? "Unknown device",
      openedAt: row.opened_at,
      resolvedAt,
      ...(workspaceRecipients.length > 0 ? { recipients: workspaceRecipients } : {}),
      consolePath,
    });
    if (!email.sent) {
      await env.DB.prepare("UPDATE alerts SET notify_error = ? WHERE fingerprint = ?")
        .bind(`Recovery email failed: ${email.error ?? "Email delivery failed"}`, row.fingerprint)
        .run();
    }
  } catch (error) {
    console.warn("Alert recovery email failed", error);
  }
}

/** Resolves an open alert by fingerprint and emails a recovery notice when the open alert was emailed. */
export async function resolveAlertByFingerprint(env: Env, tenantId: string, fingerprint: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT a.fingerprint, a.tenant_id, a.device_id, a.rule_key, a.severity, a.title, a.detail, a.status,
            a.opened_at, a.last_notified_at, d.name AS device_name
       FROM alerts a
       LEFT JOIN devices d ON d.id = a.device_id AND d.tenant_id = a.tenant_id
      WHERE a.fingerprint = ? AND a.tenant_id = ?`,
  )
    .bind(fingerprint, tenantId)
    .first<ResolvableAlertRow>();
  if (!row || row.status !== "open") return false;
  const now = isoNow();
  const updated = await env.DB.prepare(
    "UPDATE alerts SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE fingerprint = ? AND tenant_id = ? AND status = 'open'",
  )
    .bind(now, now, fingerprint, tenantId)
    .run();
  if ((updated.meta.changes ?? 0) === 0) return false;
  await sendRecoveryEmailForResolvedAlert(env, row, now);
  return true;
}

/** Resolves an open alert. No-op when the alert is absent or already resolved. */
export async function resolveAlert(env: Env, tenantId: string, deviceId: string, ruleKey: string): Promise<boolean> {
  return resolveAlertByFingerprint(env, tenantId, fingerprintFor(tenantId, deviceId, ruleKey));
}

async function bumpStreak(env: Env, tenantId: string, deviceId: string, ruleKey: string, ts: string): Promise<number> {
  const existing = await env.DB.prepare("SELECT count FROM alert_counters WHERE device_id = ? AND rule_key = ?")
    .bind(deviceId, ruleKey)
    .first<{ count: number }>();
  const count = (existing?.count ?? 0) + 1;
  const now = isoNow();
  await env.DB.prepare(
    `INSERT INTO alert_counters (tenant_id, device_id, rule_key, count, last_ts, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, rule_key) DO UPDATE SET count = excluded.count, last_ts = excluded.last_ts, updated_at = excluded.updated_at`,
  )
    .bind(tenantId, deviceId, ruleKey, count, ts, now)
    .run();
  return count;
}

async function resetStreak(env: Env, tenantId: string, deviceId: string, ruleKey: string): Promise<void> {
  await env.DB.prepare("DELETE FROM alert_counters WHERE tenant_id = ? AND device_id = ? AND rule_key = ?")
    .bind(tenantId, deviceId, ruleKey)
    .run();
}

function formatBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GiB`;
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

/** Maps an edge-evaluated metric transition rule key to its server-owned
 * severity and title. Unknown keys are ignored. */
export function metricTransitionRule(ruleKey: string): { severity: AlertSeverity; title: string } | null {
  if (ruleKey === "cpu_high") return { severity: "warning", title: "Sustained high CPU usage" };
  if (ruleKey === "memory_high") return { severity: "warning", title: "Sustained high memory usage" };
  if (ruleKey.startsWith("disk_low:")) {
    const mount = ruleKey.slice("disk_low:".length);
    if (!mount || mount.length > 32) return null;
    return { severity: "warning", title: `Low disk space on ${mount}` };
  }
  return null;
}

/** Evaluates CPU/memory streaks and low-disk thresholds for one new sample. */
export async function evaluateMetricSample(
  env: Env,
  device: DeviceRef,
  sample: TelemetryMetric,
  policy: MonitoringPolicy = DEFAULT_MONITORING_POLICY,
): Promise<void> {
  const streakSamples = policy.streakSamples;
  // CPU: sustained threshold for streakSamples consecutive samples.
  if (sample.cpuPercent >= policy.cpuPercent) {
    const count = await bumpStreak(env, device.tenantId, device.deviceId, "cpu_high", sample.ts);
    if (count >= streakSamples) {
      await openAlert(env, {
        ...device,
        ruleKey: "cpu_high",
        severity: "warning",
        title: "Sustained high CPU usage",
        detail: `CPU usage has been at or above ${policy.cpuPercent}% for ${count} consecutive samples (latest: ${sample.cpuPercent.toFixed(1)}%).`,
      });
    }
  } else {
    await resetStreak(env, device.tenantId, device.deviceId, "cpu_high");
    await resolveAlert(env, device.tenantId, device.deviceId, "cpu_high");
  }

  // Memory: based on unavailable memory; sustained threshold.
  const usedPercent =
    sample.memoryTotalBytes > 0
      ? ((sample.memoryTotalBytes - sample.memoryAvailableBytes) / sample.memoryTotalBytes) * 100
      : 0;
  if (usedPercent >= policy.memoryPercent) {
    const count = await bumpStreak(env, device.tenantId, device.deviceId, "memory_high", sample.ts);
    if (count >= streakSamples) {
      await openAlert(env, {
        ...device,
        ruleKey: "memory_high",
        severity: "warning",
        title: "Sustained high memory usage",
        detail: `Memory usage has been at or above ${policy.memoryPercent}% for ${count} consecutive samples (latest: ${usedPercent.toFixed(1)}% used, ${formatBytes(sample.memoryAvailableBytes)} available of ${formatBytes(sample.memoryTotalBytes)}).`,
      });
    }
  } else {
    await resetStreak(env, device.tenantId, device.deviceId, "memory_high");
    await resolveAlert(env, device.tenantId, device.deviceId, "memory_high");
  }

  // Disk: immediate low-space alert per fixed volume, with automatic resolve.
  const currentMounts = new Set<string>();
  for (const disk of sample.disks) {
    if (disk.totalBytes <= 0) continue;
    const freePercent = (disk.freeBytes / disk.totalBytes) * 100;
    const ruleKey = `disk_low:${disk.mount}`;
    currentMounts.add(ruleKey);
    if (freePercent < policy.diskFreePercent || disk.freeBytes < policy.diskFreeBytes) {
      await openAlert(env, {
        ...device,
        ruleKey,
        severity: "warning",
        title: `Low disk space on ${disk.mount}`,
        detail: `${disk.mount} has ${formatBytes(disk.freeBytes)} free of ${formatBytes(disk.totalBytes)} (${freePercent.toFixed(1)}% free). Threshold: below ${policy.diskFreePercent}% free or under ${formatBytes(policy.diskFreeBytes)}.`,
      });
    } else {
      await resolveAlert(env, device.tenantId, device.deviceId, ruleKey);
    }
  }
  // Resolve disk alerts for volumes that are no longer reported.
  const openDiskAlerts = await env.DB.prepare(
    "SELECT rule_key FROM alerts WHERE tenant_id = ? AND device_id = ? AND status = 'open' AND rule_key LIKE 'disk_low:%'",
  )
    .bind(device.tenantId, device.deviceId)
    .all<{ rule_key: string }>();
  for (const row of openDiskAlerts.results ?? []) {
    if (!currentMounts.has(row.rule_key)) {
      await resolveAlert(env, device.tenantId, device.deviceId, row.rule_key);
    }
  }
}

interface EventRule {
  ruleKey: string;
  severity: AlertSeverity;
  title: string;
}

/**
 * Maps collected Windows events to direct alert rules. Events outside this map
 * are still stored and visible in Monitoring for triage/correlation later.
 * 41/6008/1001 share one "unexpected_shutdown" fingerprint, collapsing the
 * post-crash trio into one alert.
 */
export function eventAlertRule(event: TelemetryEvent): EventRule | null {
  const provider = event.provider.toLowerCase();
  const id = event.eventId;

  if (provider.includes("whea-logger") && id === 18) {
    return { ruleKey: "hardware_fatal", severity: "critical", title: "Fatal hardware error (WHEA)" };
  }
  if ((provider === "disk" || provider.endsWith("\\disk") || provider.includes("disk")) && (id === 7 || id === 11)) {
    return { ruleKey: "disk_error", severity: "critical", title: "Disk error detected" };
  }
  if (provider.includes("ntfs") && id === 55) {
    return { ruleKey: "ntfs_corruption", severity: "critical", title: "NTFS corruption detected" };
  }
  if (provider.includes("windows defender") && (id === 1116 || id === 1117)) {
    return { ruleKey: "defender_malware", severity: "critical", title: "Malware detected by Windows Defender" };
  }
  if (provider.includes("windows defender") && (id === 5001 || id === 5007)) {
    return { ruleKey: "defender_protection", severity: "warning", title: "Windows Defender protection changed" };
  }
  if (provider.includes("security-auditing") && id === 1102) {
    return { ruleKey: "audit_log_cleared", severity: "critical", title: "Security audit log was cleared" };
  }
  if (provider.includes("security-auditing") && id === 4740) {
    return { ruleKey: "account_lockout", severity: "warning", title: "Account lockout" };
  }
  if (
    (provider.includes("kernel-power") && id === 41) ||
    (provider === "eventlog" && id === 6008) ||
    ((provider.includes("wer-systemerrorreporting") || provider === "bugcheck") && id === 1001)
  ) {
    return { ruleKey: "unexpected_shutdown", severity: "critical", title: "Unexpected shutdown or blue screen" };
  }
  return null;
}

export async function evaluateEvent(env: Env, device: DeviceRef, event: TelemetryEvent): Promise<void> {
  const rule = eventAlertRule(event);
  if (!rule) return;
  const message = (event.message ?? "").trim();
  const detailParts = [
    `${event.channel} · ${event.provider} · Event ID ${event.eventId} · level ${event.level}`,
    `Occurred: ${event.ts}`,
    message ? message : "(no message text)",
  ];
  await openAlert(env, {
    ...device,
    ruleKey: rule.ruleKey,
    severity: rule.severity,
    title: rule.title,
    detail: detailParts.join("\n"),
  });
}
