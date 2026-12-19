import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin, requireMember, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { reconcileSoftwarePoliciesAndPush } from "#/server/software/policies";

export interface SiteDeviceSummary {
  id: string;
  name: string;
  hostname: string;
  online: boolean;
}

export interface SiteView {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  devices: SiteDeviceSummary[];
}

export interface SitesPageData {
  sites: SiteView[];
  unassignedDeviceCount: number;
  canAdmin: boolean;
  generatedAt: string;
}

interface SiteRow {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

interface DeviceSiteRow {
  id: string;
  name: string;
  hostname: string;
  site_id: string | null;
}

async function loadSitesPage(tenantId: string): Promise<SitesPageData> {
  const [siteRows, deviceRows] = await Promise.all([
    env.DB.prepare("SELECT id, name, description, created_at, updated_at FROM sites WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(tenantId)
      .all<SiteRow>(),
    env.DB.prepare("SELECT id, name, hostname, site_id FROM devices WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(tenantId)
      .all<DeviceSiteRow>(),
  ]);
  const devicesBySite = new Map<string, SiteDeviceSummary[]>();
  let unassignedDeviceCount = 0;
  for (const device of deviceRows.results ?? []) {
    if (!device.site_id) {
      unassignedDeviceCount += 1;
      continue;
    }
    const list = devicesBySite.get(device.site_id) ?? [];
    list.push({ id: device.id, name: device.name, hostname: device.hostname, online: false });
    devicesBySite.set(device.site_id, list);
  }
  return {
    sites: (siteRows.results ?? []).map((site) => ({
      id: site.id,
      name: site.name,
      description: site.description,
      createdAt: site.created_at,
      updatedAt: site.updated_at,
      devices: devicesBySite.get(site.id) ?? [],
    })),
    unassignedDeviceCount,
    canAdmin: false,
    generatedAt: isoNow(),
  };
}

export const getSitesPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  const data = await loadSitesPage(ctx.tenant.id);
  return { ...data, canAdmin: ctx.role === "owner" || ctx.role === "admin" };
});

const siteNameSchema = z.string().trim().min(2).max(80);
const siteDescriptionSchema = z.string().trim().max(240).optional().or(z.literal(""));

const createSiteSchema = z.object({
  name: siteNameSchema,
  description: siteDescriptionSchema,
});

export const createSiteFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => createSiteSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const name = data.name.trim();
    const duplicate = await env.DB.prepare(
      "SELECT id FROM sites WHERE tenant_id = ? AND lower(name) = lower(?) LIMIT 1",
    )
      .bind(ctx.tenant.id, name)
      .first<{ id: string }>();
    if (duplicate) throw new Error(`A site named "${name}" already exists in this workspace.`);

    const id = `site_${randomUUID()}`;
    const now = isoNow();
    await env.DB.prepare(
      `INSERT INTO sites (id, tenant_id, name, description, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, ctx.tenant.id, name, data.description?.trim() || null, ctx.user.id, now, now)
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "site.created",
      targetType: "site",
      targetId: id,
      metadata: { name, description: data.description?.trim() || null },
    });
    return { site: (await loadSitesPage(ctx.tenant.id)).sites.find((site) => site.id === id) ?? null };
  });

const updateSiteSchema = z.object({
  siteId: z.string().min(1),
  name: siteNameSchema,
  description: siteDescriptionSchema,
});

export const updateSiteFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updateSiteSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await env.DB.prepare(
      "SELECT id, name, description FROM sites WHERE id = ? AND tenant_id = ?",
    )
      .bind(data.siteId, ctx.tenant.id)
      .first<{ id: string; name: string; description: string | null }>();
    if (!existing) throw new Error("Site not found in this workspace.");
    const name = data.name.trim();
    const duplicate = await env.DB.prepare(
      "SELECT id FROM sites WHERE tenant_id = ? AND lower(name) = lower(?) AND id != ? LIMIT 1",
    )
      .bind(ctx.tenant.id, name, data.siteId)
      .first<{ id: string }>();
    if (duplicate) throw new Error(`A site named "${name}" already exists in this workspace.`);
    const now = isoNow();
    await env.DB.prepare(
      "UPDATE sites SET name = ?, description = ?, updated_at = ? WHERE id = ? AND tenant_id = ?",
    )
      .bind(name, data.description?.trim() || null, now, data.siteId, ctx.tenant.id)
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "site.updated",
      targetType: "site",
      targetId: data.siteId,
      metadata: { previousName: existing.name, name, description: data.description?.trim() || null },
    });
    const site = (await loadSitesPage(ctx.tenant.id)).sites.find((entry) => entry.id === data.siteId) ?? null;
    return { site };
  });

const deleteSiteSchema = z.object({ siteId: z.string().min(1) });

export const deleteSiteFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => deleteSiteSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const existing = await env.DB.prepare("SELECT id, name FROM sites WHERE id = ? AND tenant_id = ?")
      .bind(data.siteId, ctx.tenant.id)
      .first<{ id: string; name: string }>();
    if (!existing) throw new Error("Site not found in this workspace.");
    const counts = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM devices WHERE tenant_id = ? AND site_id = ?",
    )
      .bind(ctx.tenant.id, data.siteId)
      .first<{ count: number }>();
    const softwarePolicyCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM software_policies WHERE tenant_id = ? AND target_type = 'site' AND target_id = ?",
    )
      .bind(ctx.tenant.id, data.siteId)
      .first<{ count: number }>();
    const patchPolicyCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM patch_policies WHERE tenant_id = ? AND target_type = 'site' AND target_id = ?",
    )
      .bind(ctx.tenant.id, data.siteId)
      .first<{ count: number }>();
    const now = isoNow();
    await env.DB.batch([
      env.DB.prepare("UPDATE devices SET site_id = NULL, updated_at = ? WHERE tenant_id = ? AND site_id = ?").bind(
        now,
        ctx.tenant.id,
        data.siteId,
      ),
      env.DB.prepare(
        "DELETE FROM software_policies WHERE tenant_id = ? AND target_type = 'site' AND target_id = ?",
      ).bind(ctx.tenant.id, data.siteId),
      env.DB.prepare(
        "DELETE FROM patch_policies WHERE tenant_id = ? AND target_type = 'site' AND target_id = ?",
      ).bind(ctx.tenant.id, data.siteId),
      env.DB.prepare("DELETE FROM sites WHERE id = ? AND tenant_id = ?").bind(data.siteId, ctx.tenant.id),
    ]);
    await reconcileSoftwarePoliciesAndPush(env, ctx.tenant.id);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "site.deleted",
      targetType: "site",
      targetId: data.siteId,
      metadata: {
        name: existing.name,
        unassignedDevices: counts?.count ?? 0,
        removedSoftwarePolicies: softwarePolicyCount?.count ?? 0,
        removedPatchPolicies: patchPolicyCount?.count ?? 0,
      },
    });
    return { deleted: true, unassignedDevices: counts?.count ?? 0 };
  });
