import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isAdminRole, requireAdmin, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { resolveSoftwareDefinition } from "#/server/software/custom";
import { loadSoftwarePolicyRows, reconcileSoftwarePoliciesAndPush } from "#/server/software/policies";
import { loadSoftwarePageData } from "#/server/software/page-data";
import { validatePolicyTarget } from "#/server/functions/policy-targets";
import { POLICY_TARGET_TYPES, type PolicyTargetType } from "#/lib/policy-targets";

const policyTargetSchema = z.enum(POLICY_TARGET_TYPES);
const policyFieldsSchema = z.object({
  name: z.string().trim().min(2).max(80),
  appId: z.string().min(1),
  targetType: policyTargetSchema,
  targetId: z.string().trim().max(200).nullable().optional(),
  enabled: z.boolean().default(true),
  rolloutDelayHours: z.number().int().min(0).max(24 * 14).default(0),
});

async function assertUniquePolicyName(tenantId: string, name: string, excludeId?: string): Promise<void> {
  const duplicate = await env.DB.prepare(
    `SELECT id FROM software_policies
      WHERE tenant_id = ? AND lower(name) = lower(?) AND (? IS NULL OR id != ?)
      LIMIT 1`,
  )
    .bind(tenantId, name, excludeId ?? null, excludeId ?? "")
    .first<{ id: string }>();
  if (duplicate) throw new Error(`A software policy named "${name}" already exists in this workspace.`);
}

async function assertNoDuplicateTarget(
  tenantId: string,
  appId: string,
  targetType: PolicyTargetType,
  targetId: string | null,
  excludeId?: string,
): Promise<void> {
  const duplicate = await env.DB.prepare(
    `SELECT id FROM software_policies
      WHERE tenant_id = ? AND app_id = ? AND target_type = ?
        AND COALESCE(target_id, '') = ? AND (? IS NULL OR id != ?)
      LIMIT 1`,
  )
    .bind(tenantId, appId, targetType, targetId ?? "", excludeId ?? null, excludeId ?? "")
    .first<{ id: string }>();
  if (duplicate) {
    throw new Error("A software policy already targets this application at the selected target. Edit that policy instead.");
  }
}

async function reconcileAndPush(tenantId: string): Promise<{ added: number; removed: number }> {
  return reconcileSoftwarePoliciesAndPush(env, tenantId);
}

export const createSoftwarePolicyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => policyFieldsSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const definition = await resolveSoftwareDefinition(env, ctx.tenant.id, data.appId);
    if (!definition) throw new Error("Unknown software application.");
    const name = data.name.trim();
    await assertUniquePolicyName(ctx.tenant.id, name);
    const target = await validatePolicyTarget(ctx.tenant.id, data.targetType, data.targetId);
    await assertNoDuplicateTarget(ctx.tenant.id, definition.id, data.targetType, target.targetId);

    const id = `swp_${randomUUID()}`;
    const now = isoNow();
    await env.DB.prepare(
      `INSERT INTO software_policies
         (id, tenant_id, name, app_id, target_type, target_id, enabled, rollout_delay_hours,
          created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        ctx.tenant.id,
        name,
        definition.id,
        data.targetType,
        target.targetId,
        data.enabled ? 1 : 0,
        data.rolloutDelayHours,
        ctx.user.id,
        now,
        now,
      )
      .run();

    const reconcile = await reconcileAndPush(ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "software.policy_created",
      targetType: "software_policy",
      targetId: id,
      metadata: {
        name,
        appId: definition.id,
        appName: definition.name,
        targetType: data.targetType,
        targetId: target.targetId,
        targetLabel: target.label,
        enabled: data.enabled,
        rolloutDelayHours: data.rolloutDelayHours,
        addedDeployments: reconcile.added,
        removedDeployments: reconcile.removed,
      },
    });
    return {
      policyId: id,
      page: await loadSoftwarePageData(ctx.tenant.id, isAdminRole(ctx.role)),
    };
  });

const updatePolicySchema = policyFieldsSchema.extend({
  policyId: z.string().min(1),
});

export const updateSoftwarePolicyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updatePolicySchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await loadSoftwarePolicyRows(env, ctx.tenant.id).then(
      (rows) => rows.find((row) => row.id === data.policyId) ?? null,
    );
    if (!existing) throw new Error("Software policy not found in this workspace.");
    const definition = await resolveSoftwareDefinition(env, ctx.tenant.id, data.appId);
    if (!definition) throw new Error("Unknown software application.");
    const name = data.name.trim();
    await assertUniquePolicyName(ctx.tenant.id, name, data.policyId);
    const target = await validatePolicyTarget(ctx.tenant.id, data.targetType, data.targetId);
    await assertNoDuplicateTarget(ctx.tenant.id, definition.id, data.targetType, target.targetId, data.policyId);

    const now = isoNow();
    await env.DB.prepare(
      `UPDATE software_policies
          SET name = ?, app_id = ?, target_type = ?, target_id = ?, enabled = ?,
              rollout_delay_hours = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(
        name,
        definition.id,
        data.targetType,
        target.targetId,
        data.enabled ? 1 : 0,
        data.rolloutDelayHours,
        now,
        data.policyId,
        ctx.tenant.id,
      )
      .run();

    const reconcile = await reconcileAndPush(ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "software.policy_updated",
      targetType: "software_policy",
      targetId: data.policyId,
      metadata: {
        previousName: existing.name,
        name,
        previousAppId: existing.app_id,
        appId: definition.id,
        appName: definition.name,
        previousTargetType: existing.target_type,
        previousTargetId: existing.target_id,
        targetType: data.targetType,
        targetId: target.targetId,
        targetLabel: target.label,
        enabled: data.enabled,
        rolloutDelayHours: data.rolloutDelayHours,
        addedDeployments: reconcile.added,
        removedDeployments: reconcile.removed,
      },
    });
    return {
      policyId: data.policyId,
      page: await loadSoftwarePageData(ctx.tenant.id, isAdminRole(ctx.role)),
    };
  });

const togglePolicySchema = z.object({
  policyId: z.string().min(1),
  enabled: z.boolean(),
});

export const setSoftwarePolicyEnabledFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => togglePolicySchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await loadSoftwarePolicyRows(env, ctx.tenant.id).then(
      (rows) => rows.find((row) => row.id === data.policyId) ?? null,
    );
    if (!existing) throw new Error("Software policy not found in this workspace.");
    if (Boolean(existing.enabled) !== data.enabled) {
      const now = isoNow();
      await env.DB.prepare(
        "UPDATE software_policies SET enabled = ?, updated_at = ? WHERE id = ? AND tenant_id = ?",
      )
        .bind(data.enabled ? 1 : 0, now, data.policyId, ctx.tenant.id)
        .run();
      const reconcile = await reconcileAndPush(ctx.tenant.id);
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "software.policy_updated",
        targetType: "software_policy",
        targetId: data.policyId,
        metadata: {
          name: existing.name,
          appId: existing.app_id,
          targetType: existing.target_type,
          targetId: existing.target_id,
          previousEnabled: Boolean(existing.enabled),
          enabled: data.enabled,
          addedDeployments: reconcile.added,
          removedDeployments: reconcile.removed,
        },
      });
    }
    return {
      policyId: data.policyId,
      page: await loadSoftwarePageData(ctx.tenant.id, isAdminRole(ctx.role)),
    };
  });

const deletePolicySchema = z.object({ policyId: z.string().min(1) });

export const deleteSoftwarePolicyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => deletePolicySchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await loadSoftwarePolicyRows(env, ctx.tenant.id).then(
      (rows) => rows.find((row) => row.id === data.policyId) ?? null,
    );
    if (!existing) throw new Error("Software policy not found in this workspace.");
    await env.DB.prepare("DELETE FROM software_policies WHERE id = ? AND tenant_id = ?")
      .bind(data.policyId, ctx.tenant.id)
      .run();
    const reconcile = await reconcileAndPush(ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "software.policy_deleted",
      targetType: "software_policy",
      targetId: data.policyId,
      metadata: {
        name: existing.name,
        appId: existing.app_id,
        targetType: existing.target_type,
        targetId: existing.target_id,
        removedDeployments: reconcile.removed,
      },
    });
    return {
      deleted: true,
      page: await loadSoftwarePageData(ctx.tenant.id, isAdminRole(ctx.role)),
    };
  });
