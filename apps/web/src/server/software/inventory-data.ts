import { env } from "cloudflare:workers";
import { compareVersions, SOFTWARE_CATALOG, type SoftwareDefinition } from "#/server/software/catalog";
import { loadTenantSoftwareDefinitions } from "#/server/software/custom";

interface InventoryRow {
  id: string;
  registry_scope: string;
  registry_key: string;
  display_name: string;
  display_version: string | null;
  publisher: string | null;
  install_date: string | null;
  estimated_size_kb: number | null;
  install_location: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

interface ScanRow {
  state: string;
  error: string | null;
  source: string;
  scanned_at: string | null;
  uploaded_at: string | null;
  item_count: number;
  updated_at: string;
}

interface OperationRow {
  id: string;
  inventory_id: string;
  display_name: string;
  display_version: string | null;
  publisher: string | null;
  requested_by: string | null;
  status: string;
  stage: string | null;
  message: string | null;
  removed: number;
  reboot_required: number;
  created_at: string;
  dispatched_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

export interface DeviceSoftwareInventoryItemView {
  id: string;
  registryScope: string;
  registryKey: string;
  displayName: string;
  displayVersion: string | null;
  publisher: string | null;
  installDate: string | null;
  estimatedSizeKb: number | null;
  installLocation: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  catalogAppId: string | null;
  catalogAppName: string | null;
  catalogLatestVersion: string | null;
  managedSource: string | null;
  updateAvailable: boolean;
}

export interface DeviceSoftwareScanView {
  state: "ok" | "error";
  error: string | null;
  source: string;
  scannedAt: string | null;
  uploadedAt: string | null;
  itemCount: number;
  updatedAt: string;
}

export interface SoftwareUninstallOperationView {
  id: string;
  inventoryId: string;
  displayName: string;
  displayVersion: string | null;
  publisher: string | null;
  requestedBy: string | null;
  status: string;
  stage: string | null;
  message: string | null;
  removed: boolean;
  rebootRequired: boolean;
  createdAt: string;
  dispatchedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface DeviceSoftwareInventoryData {
  deviceId: string;
  scan: DeviceSoftwareScanView | null;
  items: DeviceSoftwareInventoryItemView[];
  operations: SoftwareUninstallOperationView[];
}

export function matchCatalogDefinition(
  item: { displayName: string },
  definitions: readonly SoftwareDefinition[] = SOFTWARE_CATALOG,
): SoftwareDefinition | null {
  const lowerName = item.displayName.toLowerCase();
  for (const definition of definitions) {
    if (definition.detectionNameContains) {
      if (lowerName.includes(definition.detectionNameContains.trim().toLowerCase())) return definition;
    } else if (definition.installerType === "msi" && definition.detectionPattern) {
      try {
        if (new RegExp(definition.detectionPattern, "i").test(item.displayName)) return definition;
      } catch {
        // Ignore malformed catalog patterns; catalog definitions are code-reviewed.
      }
    } else if (definition.id === "powershell7" && /powershell\s*7/i.test(item.displayName)) {
      return definition;
    }
  }
  return null;
}

export async function loadDeviceSoftwareInventoryData(
  tenantId: string,
  deviceId: string,
): Promise<DeviceSoftwareInventoryData> {
  const [itemRows, scanRow, operationRows, deploymentRows, releaseRows, definitions] = await Promise.all([
    env.DB.prepare(
      `SELECT id, registry_scope, registry_key, display_name, display_version, publisher, install_date,
              estimated_size_kb, install_location, first_seen_at, last_seen_at
         FROM device_software_inventory
        WHERE tenant_id = ? AND device_id = ?
        ORDER BY display_name COLLATE NOCASE, registry_scope, registry_key`,
    )
      .bind(tenantId, deviceId)
      .all<InventoryRow>(),
    env.DB.prepare(
      `SELECT state, error, source, scanned_at, uploaded_at, item_count, updated_at
         FROM device_software_scans
        WHERE tenant_id = ? AND device_id = ?`,
    )
      .bind(tenantId, deviceId)
      .first<ScanRow>(),
    env.DB.prepare(
      `SELECT id, inventory_id, display_name, display_version, publisher, requested_by, status, stage,
              message, removed, reboot_required, created_at, dispatched_at, started_at, completed_at, updated_at
         FROM software_uninstall_operations
        WHERE tenant_id = ? AND device_id = ?
        ORDER BY created_at DESC
        LIMIT 20`,
    )
      .bind(tenantId, deviceId)
      .all<OperationRow>(),
    env.DB.prepare("SELECT app_id, source FROM device_software WHERE tenant_id = ? AND device_id = ?")
      .bind(tenantId, deviceId)
      .all<{ app_id: string; source: string }>(),
    env.DB.prepare("SELECT app_id, version FROM software_releases").all<{ app_id: string; version: string }>(),
    loadTenantSoftwareDefinitions(env, tenantId),
  ]);

  const sourceByApp = new Map((deploymentRows.results ?? []).map((row) => [row.app_id, row.source]));
  const latestByApp = new Map((releaseRows.results ?? []).map((row) => [row.app_id, row.version]));

  const items: DeviceSoftwareInventoryItemView[] = (itemRows.results ?? []).map((row) => {
    const definition = matchCatalogDefinition({ displayName: row.display_name }, definitions);
    const latestVersion = definition ? latestByApp.get(definition.id) ?? null : null;
    const updateAvailable = Boolean(
      definition &&
        latestVersion &&
        row.display_version?.trim() &&
        compareVersions(row.display_version, latestVersion) < 0,
    );
    return {
      id: row.id,
      registryScope: row.registry_scope,
      registryKey: row.registry_key,
      displayName: row.display_name,
      displayVersion: row.display_version,
      publisher: row.publisher,
      installDate: row.install_date,
      estimatedSizeKb: row.estimated_size_kb,
      installLocation: row.install_location,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      catalogAppId: definition?.id ?? null,
      catalogAppName: definition?.name ?? null,
      catalogLatestVersion: latestVersion,
      managedSource: definition ? sourceByApp.get(definition.id) ?? null : null,
      updateAvailable,
    };
  });

  return {
    deviceId,
    scan: scanRow
      ? {
          state: scanRow.state === "error" ? "error" : "ok",
          error: scanRow.error,
          source: scanRow.source,
          scannedAt: scanRow.scanned_at,
          uploadedAt: scanRow.uploaded_at,
          itemCount: scanRow.item_count,
          updatedAt: scanRow.updated_at,
        }
      : null,
    items,
    operations: (operationRows.results ?? []).map((row) => ({
      id: row.id,
      inventoryId: row.inventory_id,
      displayName: row.display_name,
      displayVersion: row.display_version,
      publisher: row.publisher,
      requestedBy: row.requested_by,
      status: row.status,
      stage: row.stage,
      message: row.message,
      removed: Boolean(row.removed),
      rebootRequired: Boolean(row.reboot_required),
      createdAt: row.created_at,
      dispatchedAt: row.dispatched_at,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      updatedAt: row.updated_at,
    })),
  };
}
