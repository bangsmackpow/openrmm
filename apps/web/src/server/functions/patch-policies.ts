import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isAdminRole, requireAdmin, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { validatePolicyTarget } from "#/server/functions/policy-targets";
import { loadPatchesPageData } from "#/server/patches/page-data";
import { loadPatchPolicyRows } from "#/server/patches/policies";
import {
  PATCH_POLICY_MAX_DEFERRAL_DAYS,
  PATCH_POLICY_MAX_PRECEDENCE,
  PATCH_REBOOT_MODES,
  PATCH_UPDATE_SCOPES,
} from "#/lib/patch-policies";
import { POLICY_TARGET_TYPES } from "#/lib/policy-targets";

const patchPolicyFieldsSchema = z.object({
  name: z.string().trim().min(2).max(80),
  targetType: z.enum(POLICY_TARGET_TYPES),
  targetId: z.string().trim().max(200).nullable().optional(),
  enabled: z.boolean().default(true),
  precedence: z.number().int().min(0).max(PATCH_POLICY_MAX_PRECEDENCE),
  deferralDays: z.number().int().min(0).max(PATCH_POLICY_MAX_DEFERRAL_DAYS),
  updateScope: z.enum(PATCH_UPDATE_SCOPES),
  rebootMode: z.enum(PATCH_REBOOT_MODES),
});

async function assertUniquePolicyName(tenantId: string, name: string, excludeId?: string): Promise<void> {
  const duplicate = await env.DB.prepare(
    `SELECT id FROM patch_policies
      WHERE tenant_id = ? AND lower(name) = lower(?) AND (? IS NULL OR id != ?)
      LIMIT 1`,
  )
    .bind(tenantId, name, excludeId ?? null, excludeId ?? "")
    .first<{ id: string }>();
  if (duplicate) throw new Error(`A patch policy named "${name}" already exists in this workspace.`);
}

export const createPatchPolicyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => patchPolicyFieldsSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const name = data.name.trim();
    await assertUniquePolicyName(ctx.tenant.id, name);
    const target = await validatePolicyTarget(ctx.tenant.id, data.targetType, data.targetId);

    const id = `ppol_${randomUUID()}`;
    const now = isoNow();
    await env.DB.prepare(
      `INSERT INTO patch_policies
         (id, tenant_id, name, target_type, target_id, enabled, precedence, deferral_days, update_scope,
          reboot_mode, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        ctx.tenant.id,
        name,
        data.targetType,
        target.targetId,
        data.enabled ? 1 : 0,
        data.precedence,
        data.deferralDays,
        data.updateScope,
        data.rebootMode,
        ctx.user.id,
        now,
        now,
      )
      .run();

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.policy_created",
      targetType: "patch_policy",
      targetId: id,
      metadata: {
        name,
        targetType: data.targetType,
        targetId: target.targetId,
        targetLabel: target.label,
        enabled: data.enabled,
        precedence: data.precedence,
        deferralDays: data.deferralDays,
        updateScope: data.updateScope,
        rebootMode: data.rebootMode,
      },
    });
    return {
      policyId: id,
      page: await loadPatchesPageData(ctx.tenant.id, isAdminRole(ctx.role)),
    };
  });

const updatePatchPolicySchema = patchPolicyFieldsSchema.extend({
  policyId: z.string().min(1),
});

export const updatePatchPolicyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updatePatchPolicySchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = (await loadPatchPolicyRows(env, ctx.tenant.id)).find((row) => row.id === data.policyId);
    if (!existing) throw new Error("Patch policy not found in this workspace.");
    const name = data.name.trim();
    await assertUniquePolicyName(ctx.tenant.id, name, data.policyId);
    const target = await validatePolicyTarget(ctx.tenant.id, data.targetType, data.targetId);
    const now = isoNow();
    await env.DB.prepare(
      `UPDATE patch_policies
          SET name = ?, target_type = ?, target_id = ?, enabled = ?, precedence = ?, deferral_days = ?,
              update_scope = ?, reboot_mode = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(
        name,
        data.targetType,
        target.targetId,
        data.enabled ? 1 : 0,
        data.precedence,
        data.deferralDays,
        data.updateScope,
        data.rebootMode,
        now,
        data.policyId,
        ctx.tenant.id,
      )
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.policy_updated",
      targetType: "patch_policy",
      targetId: data.policyId,
      metadata: {
        previousName: existing.name,
        name,
        previousTargetType: existing.target_type,
        previousTargetId: existing.target_id,
        targetType: data.targetType,
        targetId: target.targetId,
        targetLabel: target.label,
        previousEnabled: Boolean(existing.enabled),
        enabled: data.enabled,
        previousPrecedence: existing.precedence,
        precedence: data.precedence,
        previousDeferralDays: existing.deferral_days,
        deferralDays: data.deferralDays,
        previousUpdateScope: existing.update_scope,
        updateScope: data.updateScope,
        previousRebootMode: existing.reboot_mode,
        rebootMode: data.rebootMode,
      },
    });
    return {
      policyId: data.policyId,
      page: await loadPatchesPageData(ctx.tenant.id, isAdminRole(ctx.role)),
    };
  });

const togglePatchPolicySchema = z.object({
  policyId: z.string().min(1),
  enabled: z.boolean(),
});

export const setPatchPolicyEnabledFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => togglePatchPolicySchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = (await loadPatchPolicyRows(env, ctx.tenant.id)).find((row) => row.id === data.policyId);
    if (!existing) throw new Error("Patch policy not found in this workspace.");
    if (Boolean(existing.enabled) !== data.enabled) {
      await env.DB.prepare(
        "UPDATE patch_policies SET enabled = ?, updated_at = ? WHERE id = ? AND tenant_id = ?",
      )
        .bind(data.enabled ? 1 : 0, isoNow(), data.policyId, ctx.tenant.id)
        .run();
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "patch.policy_updated",
        targetType: "patch_policy",
        targetId: data.policyId,
        metadata: {
          name: existing.name,
          targetType: existing.target_type,
          targetId: existing.target_id,
          previousEnabled: Boolean(existing.enabled),
          enabled: data.enabled,
        },
      });
    }
    return {
      policyId: data.policyId,
      page: await loadPatchesPageData(ctx.tenant.id, isAdminRole(ctx.role)),
    };
  });

const deletePatchPolicySchema = z.object({ policyId: z.string().min(1) });

export const deletePatchPolicyFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => deletePatchPolicySchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = (await loadPatchPolicyRows(env, ctx.tenant.id)).find((row) => row.id === data.policyId);
    if (!existing) throw new Error("Patch policy not found in this workspace.");
    await env.DB.prepare("DELETE FROM patch_policies WHERE id = ? AND tenant_id = ?")
      .bind(data.policyId, ctx.tenant.id)
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "patch.policy_deleted",
      targetType: "patch_policy",
      targetId: data.policyId,
      metadata: {
        name: existing.name,
        targetType: existing.target_type,
        targetId: existing.target_id,
        precedence: existing.precedence,
        deferralDays: existing.deferral_days,
        updateScope: existing.update_scope,
        rebootMode: existing.reboot_mode,
      },
    });
    return {
      deleted: true,
      page: await loadPatchesPageData(ctx.tenant.id, isAdminRole(ctx.role)),
    };
  });
