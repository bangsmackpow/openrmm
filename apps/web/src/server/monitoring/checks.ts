import type { MonitoringAgentCheck, MonitoringCheckKind, MonitoringCheckSeverity } from "@rmm/protocol";
import { resolveAlertByFingerprint } from "./alerts";
import { getMonitoringPolicy } from "./policy";

export interface MonitoringCheckRow {
  id: string;
  tenant_id: string;
  device_id: string | null;
  name: string;
  kind: string;
  target: string;
  expected: string;
  severity: string;
  enabled: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface MonitoringCheckView {
  id: string;
  deviceId: string | null;
  name: string;
  kind: MonitoringCheckKind;
  target: string;
  expected: string;
  severity: MonitoringCheckSeverity;
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toMonitoringCheckView(row: MonitoringCheckRow): MonitoringCheckView {
  return {
    id: row.id,
    deviceId: row.device_id,
    name: row.name,
    kind: row.kind as MonitoringCheckKind,
    target: row.target,
    expected: row.expected,
    severity: row.severity === "critical" ? "critical" : "warning",
    enabled: Boolean(row.enabled),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function loadMonitoringCheckRows(env: Env, tenantId: string): Promise<MonitoringCheckRow[]> {
  const result = await env.DB.prepare(
    "SELECT * FROM monitoring_checks WHERE tenant_id = ? ORDER BY name COLLATE NOCASE",
  )
    .bind(tenantId)
    .all<MonitoringCheckRow>();
  return result.results ?? [];
}

export async function loadTenantCheckMap(env: Env, tenantId: string): Promise<Map<string, MonitoringCheckRow>> {
  const rows = await loadMonitoringCheckRows(env, tenantId);
  return new Map(rows.map((row) => [row.id, row]));
}

export async function loadAgentMonitoringChecks(
  env: Env,
  tenantId: string,
  deviceId: string,
): Promise<MonitoringAgentCheck[]> {
  const result = await env.DB.prepare(
    `SELECT id, name, kind, target, expected
       FROM monitoring_checks
      WHERE tenant_id = ? AND enabled = 1 AND (device_id IS NULL OR device_id = ?)
      ORDER BY name COLLATE NOCASE
      LIMIT 50`,
  )
    .bind(tenantId, deviceId)
    .all<{ id: string; name: string; kind: string; target: string; expected: string }>();
  return (result.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind as MonitoringCheckKind,
    target: row.target,
    expected: row.expected,
  }));
}

/** Agent-facing monitoring policy: tenant thresholds/events plus checks targeted to this device. */
export async function loadAgentMonitoringPolicy(env: Env, tenantId: string, deviceId: string) {
  const [policy, checks] = await Promise.all([
    getMonitoringPolicy(env, tenantId),
    loadAgentMonitoringChecks(env, tenantId, deviceId),
  ]);
  return { ...policy, checks };
}

/** Resolve any open alerts belonging to a check (used when a check is disabled or deleted). */
export async function resolveOpenCheckAlerts(env: Env, tenantId: string, checkId: string): Promise<number> {
  const ruleKey = `check:${checkId}`;
  const rows = await env.DB.prepare(
    "SELECT fingerprint FROM alerts WHERE tenant_id = ? AND rule_key = ? AND status = 'open'",
  )
    .bind(tenantId, ruleKey)
    .all<{ fingerprint: string }>();
  let resolved = 0;
  for (const row of rows.results ?? []) {
    if (await resolveAlertByFingerprint(env, tenantId, row.fingerprint)) resolved += 1;
  }
  return resolved;
}
