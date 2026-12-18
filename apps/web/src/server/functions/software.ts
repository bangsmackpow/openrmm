import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireAdmin, requireMember, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { SOFTWARE_CATALOG, getSoftwareDefinition } from "#/server/software/catalog";
import { refreshSoftwareCatalogAndNotify } from "#/server/software/sync";

interface ReleaseRow {
  app_id: string;
  version: string;
  download_url: string;
  sha256: string | null;
  updated_at: string;
}

interface DeviceRow {
  id: string;
  name: string;
}

interface DeploymentRow {
  tenant_id: string;
  device_id: string;
  app_id: string;
  target_version: string;
  installed_version: string | null;
  status: string;
  progress: number | null;
  message: string | null;
  created_at: string;
  updated_at: string;
}

export interface SoftwareDeploymentView {
  deviceId: string;
  deviceName: string;
  online: boolean;
  targetVersion: string;
  installedVersion: string | null;
  status: string;
  progress: number | null;
  message: string | null;
  updatedAt: string;
}

export interface SoftwareAppView {
  id: string;
  name: string;
  publisher: string;
  channel: string;
  description: string;
  installerType: string;
  autoInstall: boolean;
  latestVersion: string | null;
  downloadUrl: string | null;
  sha256: string | null;
  releaseUpdatedAt: string | null;
  deployments: SoftwareDeploymentView[];
}

export interface SoftwarePageData {
  apps: SoftwareAppView[];
  devices: Array<{ id: string; name: string; online: boolean }>;
  generatedAt: string;
}

async function loadSoftwarePage(tenantId: string): Promise<SoftwarePageData> {
  const [devicesResult, deploymentsResult, releasesResult, onlineIds] = await Promise.all([
    env.DB.prepare("SELECT id, name FROM devices WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(tenantId)
      .all<DeviceRow>(),
    env.DB.prepare("SELECT * FROM device_software WHERE tenant_id = ?")
      .bind(tenantId)
      .all<DeploymentRow>(),
    env.DB.prepare("SELECT * FROM software_releases").all<ReleaseRow>(),
    gatewayStub(env).getOnlineDeviceIds(),
  ]);

  const devices = devicesResult.results ?? [];
  const deployments = deploymentsResult.results ?? [];
  const releases = new Map((releasesResult.results ?? []).map((row) => [row.app_id, row]));
  const online = new Set(onlineIds);
  const deviceNames = new Map(devices.map((device) => [device.id, device.name]));

  const apps: SoftwareAppView[] = SOFTWARE_CATALOG.map((definition) => {
    const release = releases.get(definition.id) ?? null;
    const appDeployments: SoftwareDeploymentView[] = deployments
      .filter((row) => row.app_id === definition.id)
      .map((row) => ({
        deviceId: row.device_id,
        deviceName: deviceNames.get(row.device_id) ?? "Unknown device",
        online: online.has(row.device_id),
        targetVersion: row.target_version,
        installedVersion: row.installed_version,
        status: row.status,
        progress: row.progress,
        message: row.message,
        updatedAt: row.updated_at,
      }))
      .sort((left, right) => left.deviceName.localeCompare(right.deviceName));

    return {
      id: definition.id,
      name: definition.name,
      publisher: definition.publisher,
      channel: definition.channel,
      description: definition.description,
      installerType: definition.installerType,
      autoInstall: Boolean(definition.autoInstall),
      latestVersion: release?.version ?? null,
      downloadUrl: release?.download_url ?? null,
      sha256: release?.sha256 ?? null,
      releaseUpdatedAt: release?.updated_at ?? null,
      deployments: appDeployments,
    };
  });

  return {
    apps,
    devices: devices.map((device) => ({ id: device.id, name: device.name, online: online.has(device.id) })),
    generatedAt: isoNow(),
  };
}

export const getSoftwarePageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  return loadSoftwarePage(ctx.tenant.id);
});

const deployInputSchema = z.object({
  appId: z.string().min(1),
  deviceIds: z.array(z.string().min(1)).max(500).optional(),
  allDevices: z.boolean().optional(),
});

export const deploySoftwareFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => deployInputSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const definition = getSoftwareDefinition(data.appId);
    if (!definition) throw new Error("Unknown software application.");

    const release = await env.DB.prepare("SELECT * FROM software_releases WHERE app_id = ?")
      .bind(definition.id)
      .first<ReleaseRow>();
    if (!release) {
      throw new Error("No release is available for this app yet. Refresh the catalog and try again.");
    }

    let deviceIds: string[];
    if (data.allDevices) {
      const rows = await env.DB.prepare("SELECT id FROM devices WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
        .bind(ctx.tenant.id)
        .all<{ id: string }>();
      deviceIds = (rows.results ?? []).map((row) => row.id);
      if (deviceIds.length === 0) throw new Error("No devices are enrolled yet.");
    } else {
      const requested = [...new Set(data.deviceIds ?? [])];
      if (requested.length === 0) throw new Error("Choose at least one device.");
      deviceIds = [];
      for (const deviceId of requested) {
        const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
          .bind(deviceId, ctx.tenant.id)
          .first<{ id: string }>();
        if (!device) throw new Error("One of the selected devices was not found in this workspace.");
        deviceIds.push(deviceId);
      }
    }

    const now = isoNow();
    for (const deviceId of deviceIds) {
      await env.DB.prepare(
        `INSERT INTO device_software
           (tenant_id, device_id, app_id, target_version, installed_version, status, progress, message, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 'pending', NULL, NULL, ?, ?)
         ON CONFLICT(device_id, app_id) DO UPDATE SET
           target_version = excluded.target_version,
           status = 'pending',
           progress = NULL,
           message = NULL,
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

    return loadSoftwarePage(ctx.tenant.id);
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
  return { page: await loadSoftwarePage(ctx.tenant.id), result };
});
