import { DEFAULT_MONITORING_POLICY, monitoringPolicySchema, type MonitoringPolicy } from "@rmm/protocol";
import { isoNow } from "#/server/gateway/shared";

interface PolicyRow {
  policy_json: string;
  revision: number;
}

/** Returns the tenant's policy, falling back to defaults when none is stored. */
export async function getMonitoringPolicy(env: Env, tenantId: string): Promise<MonitoringPolicy> {
  const row = await env.DB.prepare("SELECT policy_json, revision FROM monitoring_policies WHERE tenant_id = ?")
    .bind(tenantId)
    .first<PolicyRow>();
  if (!row) return DEFAULT_MONITORING_POLICY;
  try {
    const stored = JSON.parse(row.policy_json) as Partial<MonitoringPolicy>;
    const parsed = monitoringPolicySchema.safeParse({ ...DEFAULT_MONITORING_POLICY, ...stored, revision: row.revision });
    return parsed.success ? parsed.data : DEFAULT_MONITORING_POLICY;
  } catch {
    return DEFAULT_MONITORING_POLICY;
  }
}

/** Stores a policy update (bumping the revision) for future pushes/UI. */
export async function saveMonitoringPolicy(
  env: Env,
  tenantId: string,
  policy: Omit<MonitoringPolicy, "revision">,
): Promise<MonitoringPolicy> {
  const existing = await env.DB.prepare("SELECT revision FROM monitoring_policies WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ revision: number }>();
  const revision = (existing?.revision ?? 0) + 1;
  const next = monitoringPolicySchema.parse({ ...policy, revision });
  await env.DB.prepare(
    `INSERT INTO monitoring_policies (tenant_id, policy_json, revision, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tenant_id) DO UPDATE SET
       policy_json = excluded.policy_json,
       revision = excluded.revision,
       updated_at = excluded.updated_at`,
  )
    .bind(tenantId, JSON.stringify(next), revision, isoNow())
    .run();
  return next;
}
