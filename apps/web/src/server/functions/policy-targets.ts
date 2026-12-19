import { env } from "cloudflare:workers";
import { loadTenantGroups } from "#/server/groups";
import type { PolicyTargetType } from "#/lib/policy-targets";

/** Validates that a policy target id exists in the workspace and returns its display label. */
export async function validatePolicyTarget(
  tenantId: string,
  targetType: PolicyTargetType,
  rawTargetId: string | null | undefined,
): Promise<{ targetId: string | null; label: string }> {
  const requestedId = (rawTargetId ?? "").trim();
  if (targetType === "all") {
    if (requestedId) throw new Error("All-devices policies do not take a specific target.");
    return { targetId: null, label: "All devices" };
  }
  if (!requestedId) throw new Error(`Choose a ${targetType} target for this policy.`);
  if (targetType === "site") {
    const site = await env.DB.prepare("SELECT id, name FROM sites WHERE id = ? AND tenant_id = ?")
      .bind(requestedId, tenantId)
      .first<{ id: string; name: string }>();
    if (!site) throw new Error("The selected site was not found in this workspace.");
    return { targetId: site.id, label: site.name };
  }
  if (targetType === "group") {
    const { groups } = await loadTenantGroups(tenantId);
    const group = groups.find((entry) => entry.id === requestedId);
    if (!group) throw new Error("The selected group was not found in this workspace.");
    return { targetId: group.id, label: group.name };
  }
  const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
    .bind(requestedId, tenantId)
    .first<{ id: string; name: string }>();
  if (!device) throw new Error("The selected device was not found in this workspace.");
  return { targetId: device.id, label: device.name };
}
