import { env } from "cloudflare:workers";
import {
  PREDEFINED_OS_GROUPS,
  deviceMatchesPredefined,
  deviceMatchesSmartRules,
  parseSmartRules,
  type DeviceGroupView,
  type GroupDevice,
  type GroupKind,
} from "#/lib/groups";

export * from "#/lib/groups";

interface GroupDeviceRow {
  id: string;
  name: string;
  hostname: string;
  os: string;
  os_version: string | null;
  arch: string;
  agent_version: string;
  site_id: string | null;
  site_name: string | null;
  os_caption: string | null;
}

export async function loadGroupDevices(tenantId: string, db: D1Database = env.DB): Promise<GroupDevice[]> {
  const rows = await db.prepare(
    `SELECT d.id, d.name, d.hostname, d.os, d.os_version, d.arch, d.agent_version, d.site_id,
            s.name AS site_name, ps.os_caption
       FROM devices d
       LEFT JOIN sites s ON s.id = d.site_id AND s.tenant_id = d.tenant_id
       LEFT JOIN device_patch_status ps ON ps.device_id = d.id AND ps.tenant_id = d.tenant_id
      WHERE d.tenant_id = ?
      ORDER BY d.name COLLATE NOCASE`,
  )
    .bind(tenantId)
    .all<GroupDeviceRow>();
  return (rows.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    os: row.os,
    osVersion: row.os_version,
    arch: row.arch,
    agentVersion: row.agent_version,
    siteId: row.site_id,
    siteName: row.site_name,
    osCaption: row.os_caption,
  }));
}

interface CustomGroupRow {
  id: string;
  name: string;
  description: string | null;
  kind: string;
  rules_json: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface MembershipRow {
  group_id: string;
  device_id: string;
}

export async function loadTenantGroups(
  tenantId: string,
  providedDevices?: GroupDevice[],
  db: D1Database = env.DB,
): Promise<{ groups: DeviceGroupView[]; devices: GroupDevice[] }> {
  const devices = providedDevices ?? (await loadGroupDevices(tenantId, db));
  const [customResult, membershipResult] = await Promise.all([
    db.prepare("SELECT * FROM device_groups WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(tenantId)
      .all<CustomGroupRow>(),
    db.prepare("SELECT group_id, device_id FROM device_group_memberships WHERE tenant_id = ?")
      .bind(tenantId)
      .all<MembershipRow>(),
  ]);
  const membershipByGroup = new Map<string, string[]>();
  for (const row of membershipResult.results ?? []) {
    const list = membershipByGroup.get(row.group_id) ?? [];
    list.push(row.device_id);
    membershipByGroup.set(row.group_id, list);
  }

  const predefined: DeviceGroupView[] = PREDEFINED_OS_GROUPS.map((definition) => ({
    id: definition.id,
    name: definition.name,
    description: definition.description,
    kind: "predefined",
    predefined: true,
    predefinedKey: definition.key,
    rules: null,
    memberIds: devices.filter((device) => deviceMatchesPredefined(device, definition.key)).map((device) => device.id),
    createdAt: null,
    updatedAt: null,
    createdBy: null,
  }));

  const custom: DeviceGroupView[] = (customResult.results ?? []).map((row) => {
    const kind: GroupKind = row.kind === "smart" ? "smart" : "static";
    const rules = kind === "smart" ? parseSmartRules(row.rules_json) : null;
    const memberIds =
      kind === "smart"
        ? devices.filter((device) => deviceMatchesSmartRules(device, rules)).map((device) => device.id)
        : (membershipByGroup.get(row.id) ?? []).filter((deviceId) =>
            devices.some((device) => device.id === deviceId),
          );
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      kind,
      predefined: false,
      predefinedKey: null,
      rules,
      memberIds,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      createdBy: row.created_by,
      rulesError: kind === "smart" && !rules ? "Stored rules could not be parsed; edit this group to repair it." : null,
    };
  });

  return { groups: [...predefined, ...custom], devices };
}
