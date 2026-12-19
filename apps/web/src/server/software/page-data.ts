import { env } from "cloudflare:workers";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { loadTenantGroups } from "#/server/groups";
import { SOFTWARE_CATALOG, getSoftwareDefinition } from "#/server/software/catalog";
import { loadSoftwarePolicyRows } from "#/server/software/policies";
import {
  describePolicyTarget,
  normalizePolicyTargetType,
  resolvePolicyTargetDeviceIds,
  type PolicyTargetType,
} from "#/lib/policy-targets";

interface ReleaseListRow {
  app_id: string;
  version: string;
  download_url: string;
  sha256: string | null;
  updated_at: string;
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
  source: string;
  rollout_delay_hours: number;
  rollout_not_before_at: string | null;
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
  source: string;
  rolloutDelayHours: number;
  rolloutNotBeforeAt: string | null;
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

export interface SoftwarePolicyView {
  id: string;
  name: string;
  appId: string;
  appName: string;
  targetType: PolicyTargetType;
  targetId: string | null;
  targetLabel: string;
  enabled: boolean;
  rolloutDelayHours: number;
  matchedDeviceCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SoftwarePageData {
  apps: SoftwareAppView[];
  devices: Array<{ id: string; name: string; online: boolean; siteId: string | null }>;
  sites: Array<{ id: string; name: string }>;
  groups: Array<{ id: string; name: string; kind: string; memberIds: string[] }>;
  policies: SoftwarePolicyView[];
  canAdmin: boolean;
  generatedAt: string;
}

export async function loadSoftwarePageData(tenantId: string, canAdmin: boolean): Promise<SoftwarePageData> {
  const [groupsData, deploymentsResult, releasesResult, onlineIds, policyRows, siteRows] = await Promise.all([
    loadTenantGroups(tenantId),
    env.DB.prepare("SELECT * FROM device_software WHERE tenant_id = ?")
      .bind(tenantId)
      .all<DeploymentRow>(),
    env.DB.prepare("SELECT * FROM software_releases").all<ReleaseListRow>(),
    gatewayStub(env).getOnlineDeviceIds(),
    loadSoftwarePolicyRows(env, tenantId),
    env.DB.prepare("SELECT id, name FROM sites WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(tenantId)
      .all<{ id: string; name: string }>(),
  ]);

  const devices = groupsData.devices.map((device) => ({
    id: device.id,
    name: device.name,
    online: onlineIds.includes(device.id),
    siteId: device.siteId,
  }));
  const deployments = deploymentsResult.results ?? [];
  const releases = new Map((releasesResult.results ?? []).map((row) => [row.app_id, row]));
  const online = new Set(onlineIds);
  const deviceNames = new Map(devices.map((device) => [device.id, device.name]));
  const sites = siteRows.results ?? [];
  const groups = groupsData.groups.map((group) => ({
    id: group.id,
    name: group.name,
    kind: group.kind,
    memberIds: group.memberIds,
  }));
  const groupMemberIds = new Map(groups.map((group) => [group.id, group.memberIds]));
  const siteNames = new Map(sites.map((site) => [site.id, site.name]));
  const groupNames = new Map(groups.map((group) => [group.id, group.name]));

  const policies: SoftwarePolicyView[] = policyRows.map((row) => {
    const targetType = normalizePolicyTargetType(row.target_type) ?? "all";
    const definition = getSoftwareDefinition(row.app_id);
    return {
      id: row.id,
      name: row.name,
      appId: row.app_id,
      appName: definition?.name ?? row.app_id,
      targetType,
      targetId: row.target_id,
      targetLabel: describePolicyTarget(targetType, row.target_id, {
        sites: siteNames,
        groups: groupNames,
        devices: deviceNames,
      }),
      enabled: Boolean(row.enabled),
      rolloutDelayHours: Number(row.rollout_delay_hours ?? 0),
      matchedDeviceCount: resolvePolicyTargetDeviceIds(
        { targetType, targetId: row.target_id },
        devices,
        groupMemberIds,
      ).length,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });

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
        source: row.source ?? "manual",
        rolloutDelayHours: Number(row.rollout_delay_hours ?? 0),
        rolloutNotBeforeAt: row.rollout_not_before_at ?? null,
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
    devices,
    sites,
    groups,
    policies,
    canAdmin,
    generatedAt: isoNow(),
  };
}
