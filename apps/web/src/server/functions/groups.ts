import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin, requireMember, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import {
  GROUP_RULE_FIELDS,
  GROUP_RULE_OPS,
  PREDEFINED_OS_GROUPS,
  normalizeSmartRules,
  type DeviceGroupView,
  type GroupDevice,
} from "#/lib/groups";
import { loadTenantGroups } from "#/server/groups";
import { reconcileSoftwarePoliciesAndPush } from "#/server/software/policies";

export interface SiteOption {
  id: string;
  name: string;
}

export interface GroupsPageData {
  groups: DeviceGroupView[];
  devices: GroupDevice[];
  sites: SiteOption[];
  canAdmin: boolean;
  generatedAt: string;
}

const ruleSchema = z.object({
  field: z.enum(GROUP_RULE_FIELDS),
  op: z.enum(GROUP_RULE_OPS),
  value: z.string().trim().min(1).max(200),
});

const smartRulesSchema = z.object({
  match: z.enum(["all", "any"]),
  rules: z.array(ruleSchema).min(1).max(10),
});

const groupNameSchema = z.string().trim().min(2).max(80);
const groupDescriptionSchema = z.string().trim().max(240).optional().or(z.literal(""));

async function loadSites(tenantId: string): Promise<SiteOption[]> {
  const rows = await env.DB.prepare("SELECT id, name FROM sites WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
    .bind(tenantId)
    .all<{ id: string; name: string }>();
  return rows.results ?? [];
}

async function loadPage(tenantId: string, canAdmin: boolean): Promise<GroupsPageData> {
  const [groupsData, sites] = await Promise.all([loadTenantGroups(tenantId), loadSites(tenantId)]);
  return {
    groups: groupsData.groups,
    devices: groupsData.devices,
    sites,
    canAdmin,
    generatedAt: isoNow(),
  };
}

export const getGroupsPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  return loadPage(ctx.tenant.id, ctx.role === "owner" || ctx.role === "admin");
});

async function assertUniqueGroupName(tenantId: string, name: string, excludeId?: string): Promise<void> {
  const normalized = name.trim().toLowerCase();
  if (PREDEFINED_OS_GROUPS.some((group) => group.name.toLowerCase() === normalized)) {
    throw new Error(`"${name}" is reserved for the predefined OS group. Choose another group name.`);
  }
  const duplicate = await env.DB.prepare(
    `SELECT id FROM device_groups
      WHERE tenant_id = ? AND lower(name) = lower(?) AND (? IS NULL OR id != ?)
      LIMIT 1`,
  )
    .bind(tenantId, name.trim(), excludeId ?? null, excludeId ?? "")
    .first<{ id: string }>();
  if (duplicate) throw new Error(`A group named "${name}" already exists in this workspace.`);
}

const createGroupSchema = z.object({
  name: groupNameSchema,
  description: groupDescriptionSchema,
  kind: z.enum(["static", "smart"]),
  rules: smartRulesSchema.optional().nullable(),
});

export const createGroupFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => createGroupSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const name = data.name.trim();
    await assertUniqueGroupName(ctx.tenant.id, name);
    let rulesJson: string | null = null;
    if (data.kind === "smart") {
      const rules = normalizeSmartRules(data.rules);
      if (!rules) throw new Error("Smart groups require at least one valid rule.");
      rulesJson = JSON.stringify(rules);
    }
    const id = `grp_${randomUUID()}`;
    const now = isoNow();
    await env.DB.prepare(
      `INSERT INTO device_groups
         (id, tenant_id, name, description, kind, rules_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, ctx.tenant.id, name, data.description?.trim() || null, data.kind, rulesJson, ctx.user.id, now, now)
      .run();
    await reconcileSoftwarePoliciesAndPush(env, ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "group.created",
      targetType: "group",
      targetId: id,
      metadata: { name, kind: data.kind, description: data.description?.trim() || null },
    });
    const page = await loadPage(ctx.tenant.id, true);
    return { group: page.groups.find((group) => group.id === id) ?? null, page };
  });

const updateGroupSchema = z.object({
  groupId: z.string().min(1),
  name: groupNameSchema,
  description: groupDescriptionSchema,
  rules: smartRulesSchema.optional().nullable(),
});

export const updateGroupFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updateGroupSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await env.DB.prepare(
      "SELECT id, name, description, kind, rules_json FROM device_groups WHERE id = ? AND tenant_id = ?",
    )
      .bind(data.groupId, ctx.tenant.id)
      .first<{ id: string; name: string; description: string | null; kind: string; rules_json: string | null }>();
    if (!existing) throw new Error("Group not found in this workspace.");
    const name = data.name.trim();
    await assertUniqueGroupName(ctx.tenant.id, name, data.groupId);
    let rulesJson = existing.rules_json;
    if (existing.kind === "smart") {
      const rules = normalizeSmartRules(data.rules);
      if (!rules) throw new Error("Smart groups require at least one valid rule.");
      rulesJson = JSON.stringify(rules);
    }
    const now = isoNow();
    await env.DB.prepare(
      `UPDATE device_groups
          SET name = ?, description = ?, rules_json = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(name, data.description?.trim() || null, rulesJson, now, data.groupId, ctx.tenant.id)
      .run();
    await reconcileSoftwarePoliciesAndPush(env, ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "group.updated",
      targetType: "group",
      targetId: data.groupId,
      metadata: { previousName: existing.name, name, kind: existing.kind },
    });
    const page = await loadPage(ctx.tenant.id, true);
    return { group: page.groups.find((group) => group.id === data.groupId) ?? null, page };
  });

const setMembersSchema = z.object({
  groupId: z.string().min(1),
  deviceIds: z.array(z.string().min(1)).max(2000),
});

export const setStaticGroupMembersFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => setMembersSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const group = await env.DB.prepare(
      "SELECT id, name, kind FROM device_groups WHERE id = ? AND tenant_id = ?",
    )
      .bind(data.groupId, ctx.tenant.id)
      .first<{ id: string; name: string; kind: string }>();
    if (!group) throw new Error("Group not found in this workspace.");
    if (group.kind !== "static") {
      throw new Error("Smart group membership is evaluated from rules; edit the rules instead.");
    }
    const requested = [...new Set(data.deviceIds)];
    if (requested.length > 0) {
      const placeholders = requested.map(() => "?").join(", ");
      const validRows = await env.DB.prepare(
        `SELECT id FROM devices WHERE tenant_id = ? AND id IN (${placeholders})`,
      )
        .bind(ctx.tenant.id, ...requested)
        .all<{ id: string }>();
      const valid = new Set((validRows.results ?? []).map((row) => row.id));
      if (valid.size !== requested.length) {
        throw new Error("One or more selected devices were not found in this workspace.");
      }
    }
    const now = isoNow();
    const statements = [
      env.DB.prepare("DELETE FROM device_group_memberships WHERE tenant_id = ? AND group_id = ?").bind(
        ctx.tenant.id,
        group.id,
      ),
      ...requested.map((deviceId) =>
        env.DB.prepare(
          `INSERT INTO device_group_memberships (group_id, device_id, tenant_id, added_by, added_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(group.id, deviceId, ctx.tenant.id, ctx.user.id, now),
      ),
    ];
    await env.DB.batch(statements);
    await reconcileSoftwarePoliciesAndPush(env, ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "group.members_updated",
      targetType: "group",
      targetId: group.id,
      metadata: { name: group.name, deviceCount: requested.length },
    });
    const page = await loadPage(ctx.tenant.id, true);
    return { group: page.groups.find((entry) => entry.id === group.id) ?? null, page };
  });

const deleteGroupSchema = z.object({ groupId: z.string().min(1) });

export const deleteGroupFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => deleteGroupSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const group = await env.DB.prepare("SELECT id, name, kind FROM device_groups WHERE id = ? AND tenant_id = ?")
      .bind(data.groupId, ctx.tenant.id)
      .first<{ id: string; name: string; kind: string }>();
    if (!group) throw new Error("Group not found in this workspace.");
    const softwarePolicyCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM software_policies WHERE tenant_id = ? AND target_type = 'group' AND target_id = ?",
    )
      .bind(ctx.tenant.id, group.id)
      .first<{ count: number }>();
    const patchPolicyCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM patch_policies WHERE tenant_id = ? AND target_type = 'group' AND target_id = ?",
    )
      .bind(ctx.tenant.id, group.id)
      .first<{ count: number }>();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM device_group_memberships WHERE tenant_id = ? AND group_id = ?").bind(
        ctx.tenant.id,
        group.id,
      ),
      env.DB.prepare(
        "DELETE FROM software_policies WHERE tenant_id = ? AND target_type = 'group' AND target_id = ?",
      ).bind(ctx.tenant.id, group.id),
      env.DB.prepare(
        "DELETE FROM patch_policies WHERE tenant_id = ? AND target_type = 'group' AND target_id = ?",
      ).bind(ctx.tenant.id, group.id),
      env.DB.prepare("DELETE FROM device_groups WHERE id = ? AND tenant_id = ?").bind(group.id, ctx.tenant.id),
    ]);
    await reconcileSoftwarePoliciesAndPush(env, ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "group.deleted",
      targetType: "group",
      targetId: group.id,
      metadata: {
        name: group.name,
        kind: group.kind,
        removedSoftwarePolicies: softwarePolicyCount?.count ?? 0,
        removedPatchPolicies: patchPolicyCount?.count ?? 0,
      },
    });
    return { deleted: true };
  });
