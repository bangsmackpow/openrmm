import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { assertDeviceCapability } from "#/lib/device-capabilities";
import { isAdminRole, requireAdmin, requireMember, requirePermission, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { resolveSoftwareDefinition } from "#/server/software/custom";
import { loadSoftwarePageData } from "#/server/software/page-data";
import { refreshSoftwareCatalogAndNotify } from "#/server/software/sync";

export type {
  SoftwareAppView,
  SoftwareDeploymentView,
  SoftwarePackageView,
  SoftwarePageData,
  SoftwarePolicyView,
} from "#/server/software/page-data";

interface ReleaseRow {
  app_id: string;
  version: string;
  download_url: string;
  sha256: string | null;
  updated_at: string;
}

export const getSoftwarePageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  return loadSoftwarePageData(ctx.tenant.id, isAdminRole(ctx.role));
});

const deployInputSchema = z.object({
  appId: z.string().min(1),
  deviceIds: z.array(z.string().min(1)).max(500).optional(),
  allDevices: z.boolean().optional(),
});

export const deploySoftwareFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => deployInputSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("software");
    const definition = await resolveSoftwareDefinition(env, ctx.tenant.id, data.appId);
    if (!definition) throw new Error("Unknown software application.");

    const release = await env.DB.prepare("SELECT * FROM software_releases WHERE app_id = ?")
      .bind(definition.id)
      .first<ReleaseRow>();
    if (!release) {
      throw new Error("No release is available for this app yet. Refresh the catalog and try again.");
    }

    let deviceIds: string[];
    if (data.allDevices) {
      const rows = await env.DB.prepare(
        "SELECT id, os, capabilities FROM devices WHERE tenant_id = ? ORDER BY name COLLATE NOCASE",
      )
        .bind(ctx.tenant.id)
        .all<{ id: string; os: string; capabilities: string | null }>();
      deviceIds = (rows.results ?? [])
        .filter((row) => {
          try {
            assertDeviceCapability(row, "softwareManagement", "Software deployment");
            return true;
          } catch {
            return false;
          }
        })
        .map((row) => row.id);
      if ((rows.results ?? []).length === 0) throw new Error("No devices are enrolled yet.");
      if (deviceIds.length === 0) throw new Error("No enrolled devices support software deployment yet.");
    } else {
      const requested = [...new Set(data.deviceIds ?? [])];
      if (requested.length === 0) throw new Error("Choose at least one device.");
      deviceIds = [];
      for (const deviceId of requested) {
        const device = await env.DB.prepare("SELECT id, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
          .bind(deviceId, ctx.tenant.id)
          .first<{ id: string; os: string; capabilities: string | null }>();
        if (!device) throw new Error("One of the selected devices was not found in this workspace.");
        assertDeviceCapability(device, "softwareManagement", "Software deployment");
        deviceIds.push(deviceId);
      }
    }

    const now = isoNow();
    for (const deviceId of deviceIds) {
      await env.DB.prepare(
        `INSERT INTO device_software
           (tenant_id, device_id, app_id, target_version, installed_version, status, progress, message,
            rollout_delay_hours, rollout_not_before_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 'pending', NULL, NULL, 0, NULL, ?, ?)
         ON CONFLICT(device_id, app_id) DO UPDATE SET
           target_version = excluded.target_version,
           status = 'pending',
           progress = NULL,
           message = NULL,
           source = 'manual',
           rollout_delay_hours = 0,
           rollout_not_before_at = NULL,
           updated_at = excluded.updated_at`,
      )
        .bind(ctx.tenant.id, deviceId, definition.id, release.version, now, now)
        .run();
    }

    await gatewayStub(env).refreshAllSoftware();

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "software.deployed",
      targetType: "software",
      targetId: definition.id,
      metadata: {
        version: release.version,
        deviceCount: deviceIds.length,
        allDevices: Boolean(data.allDevices),
      },
    });

    return loadSoftwarePageData(ctx.tenant.id, isAdminRole(ctx.role));
  });

export const refreshSoftwareCatalogFn = createServerFn({ method: "POST" }).handler(async () => {
  const ctx = await requireAdmin();
  const result = await refreshSoftwareCatalogAndNotify(env);
  await writeAudit({
    tenantId: ctx.tenant.id,
    actorUserId: ctx.user.id,
    action: "software.catalog_refreshed",
    targetType: "software",
    metadata: { changed: result.changed, errors: result.errors, pushed: result.pushed },
  });
  return { page: await loadSoftwarePageData(ctx.tenant.id, isAdminRole(ctx.role)), result };
});
