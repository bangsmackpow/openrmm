import { env } from "cloudflare:workers";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { describePolicyTarget, resolvePolicyTargetDeviceIds } from "#/lib/policy-targets";
import type { PatchPolicyView } from "#/lib/patch-policies";
import { loadPatchPolicyContext } from "#/server/patches/policies";
import {
  rowToPatchOperationView,
  rowToPatchStatusView,
  type PatchOperationRow,
  type PatchOperationView,
  type PatchStatusRow,
  type PatchStatusView,
} from "#/server/patches/shared";

export interface PatchDeviceView {
  id: string;
  name: string;
  hostname: string;
  siteId: string | null;
  siteName: string | null;
  os: string;
  osVersion: string | null;
  agentVersion: string;
  online: boolean;
  patch: PatchStatusView | null;
  policy: PatchPolicyView | null;
}

export interface PatchesPageData {
  devices: PatchDeviceView[];
  operations: PatchOperationView[];
  policies: PatchPolicyView[];
  sites: Array<{ id: string; name: string }>;
  groups: Array<{ id: string; name: string; kind: string; memberIds: string[] }>;
  canAdmin: boolean;
  generatedAt: string;
}

interface PatchDeviceRow {
  id: string;
  name: string;
  hostname: string;
  site_id: string | null;
  site_name: string | null;
  os: string;
  os_version: string | null;
  agent_version: string;
}

interface PatchOperationJoinedRow extends PatchOperationRow {
  device_name: string | null;
}

async function loadOnlineIds(): Promise<string[]> {
  try {
    return await gatewayStub(env).getOnlineDeviceIds();
  } catch (error) {
    console.warn("patches: failed to list online devices", error);
    return [];
  }
}

export async function loadPatchesPageData(tenantId: string, canAdmin: boolean): Promise<PatchesPageData> {
  const [deviceRows, statusRows, operationRows, onlineIds, policyContext, siteRows] = await Promise.all([
    env.DB.prepare(
      `SELECT d.id, d.name, d.hostname, d.site_id, s.name AS site_name,
              d.os, d.os_version, d.agent_version
         FROM devices d
         LEFT JOIN sites s ON s.id = d.site_id AND s.tenant_id = d.tenant_id
        WHERE d.tenant_id = ?
        ORDER BY d.name COLLATE NOCASE`,
    )
      .bind(tenantId)
      .all<PatchDeviceRow>(),
    env.DB.prepare("SELECT * FROM device_patch_status WHERE tenant_id = ?")
      .bind(tenantId)
      .all<PatchStatusRow>(),
    env.DB.prepare(
      `SELECT po.*, d.name AS device_name
         FROM patch_operations po
         LEFT JOIN devices d ON d.id = po.device_id AND d.tenant_id = po.tenant_id
        WHERE po.tenant_id = ?
        ORDER BY po.created_at DESC
        LIMIT 60`,
    )
      .bind(tenantId)
      .all<PatchOperationJoinedRow>(),
    loadOnlineIds(),
    loadPatchPolicyContext(env, tenantId),
    env.DB.prepare("SELECT id, name FROM sites WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(tenantId)
      .all<{ id: string; name: string }>(),
  ]);

  const online = new Set(onlineIds);
  const sites = siteRows.results ?? [];
  const siteNames = new Map(sites.map((site) => [site.id, site.name]));
  const groupNames = new Map(policyContext.groups.map((group) => [group.id, group.name]));
  const groupMemberIds = new Map(policyContext.groups.map((group) => [group.id, group.memberIds]));
  const deviceNames = new Map(policyContext.devices.map((device) => [device.id, device.name]));
  const targetNames = { sites: siteNames, groups: groupNames, devices: deviceNames };

  const policies: PatchPolicyView[] = policyContext.policies.map((policy) => ({
    ...policy,
    targetLabel: describePolicyTarget(policy.targetType, policy.targetId, targetNames),
    matchedDeviceCount: resolvePolicyTargetDeviceIds(policy, policyContext.devices, groupMemberIds).length,
  }));
  const policyViewById = new Map(policies.map((policy) => [policy.id, policy]));

  const statusByDevice = new Map((statusRows.results ?? []).map((row) => [row.device_id, rowToPatchStatusView(row)]));
  const devices: PatchDeviceView[] = (deviceRows.results ?? []).map((row) => {
    const effective = policyContext.effectiveByDeviceId.get(row.id) ?? null;
    return {
      id: row.id,
      name: row.name,
      hostname: row.hostname,
      siteId: row.site_id,
      siteName: row.site_name,
      os: row.os,
      osVersion: row.os_version,
      agentVersion: row.agent_version,
      online: online.has(row.id),
      patch: statusByDevice.get(row.id) ?? null,
      policy: effective ? policyViewById.get(effective.id) ?? null : null,
    };
  });
  const operations = (operationRows.results ?? []).map(rowToPatchOperationView);
  return {
    devices,
    operations,
    policies,
    sites,
    groups: policyContext.groups.map((group) => ({
      id: group.id,
      name: group.name,
      kind: group.kind,
      memberIds: group.memberIds,
    })),
    canAdmin,
    generatedAt: isoNow(),
  };
}
