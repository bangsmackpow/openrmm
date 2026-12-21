export interface DeviceMaintenanceRow {
  id: string;
  tenant_id: string;
  device_id: string;
  reason: string | null;
  starts_at: string;
  ends_at: string;
  created_by: string | null;
  created_at: string;
}

export interface ActiveMaintenanceView {
  id: string;
  deviceId: string;
  reason: string | null;
  startsAt: string;
  endsAt: string;
}

export function toActiveMaintenanceView(row: DeviceMaintenanceRow): ActiveMaintenanceView {
  return {
    id: row.id,
    deviceId: row.device_id,
    reason: row.reason,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
  };
}

/** Returns the active maintenance window for one device, if any. */
export async function getActiveMaintenance(
  env: Env,
  tenantId: string,
  deviceId: string,
  nowMs = Date.now(),
): Promise<ActiveMaintenanceView | null> {
  const now = new Date(nowMs).toISOString();
  const row = await env.DB.prepare(
    `SELECT * FROM device_maintenance_windows
      WHERE tenant_id = ? AND device_id = ? AND starts_at <= ? AND ends_at > ?
      ORDER BY ends_at DESC
      LIMIT 1`,
  )
    .bind(tenantId, deviceId, now, now)
    .first<DeviceMaintenanceRow>();
  return row ? toActiveMaintenanceView(row) : null;
}

/** Returns active maintenance windows keyed by device id for a tenant. */
export async function loadActiveMaintenanceByDevice(
  env: Env,
  tenantId: string,
  nowMs = Date.now(),
): Promise<Map<string, ActiveMaintenanceView>> {
  const now = new Date(nowMs).toISOString();
  const rows = await env.DB.prepare(
    `SELECT * FROM device_maintenance_windows
      WHERE tenant_id = ? AND starts_at <= ? AND ends_at > ?
      ORDER BY ends_at ASC`,
  )
    .bind(tenantId, now, now)
    .all<DeviceMaintenanceRow>();
  const map = new Map<string, ActiveMaintenanceView>();
  for (const row of rows.results ?? []) {
    // Ordered ascending so the furthest-out active window wins.
    map.set(row.device_id, toActiveMaintenanceView(row));
  }
  return map;
}
