import { classifyOs, osNameLabel } from "./groups";

export const DEVICE_HEALTH_STALE_MS = 10 * 60 * 1000;

export const DEVICE_STATUS_FILTERS = ["all", "online", "offline", "warning", "critical", "never"] as const;
export type DeviceStatusFilter = (typeof DEVICE_STATUS_FILTERS)[number];

export const DEVICE_STATUS_FILTER_LABELS: Record<DeviceStatusFilter, string> = {
  all: "All statuses",
  online: "Online",
  offline: "Offline",
  warning: "Warning",
  critical: "Critical",
  never: "Never seen",
};

export const DEVICE_SORT_KEYS = ["name", "site", "status"] as const;
export type DeviceSortKey = (typeof DEVICE_SORT_KEYS)[number];
export type DeviceSortDir = "asc" | "desc";

export type DeviceHealthTone = "healthy" | "warning" | "critical" | "unknown";
export type DeviceStatusCategory = "healthy" | "warning" | "critical" | "offline" | "never";

export interface DeviceFleetItem {
  id: string;
  name: string;
  hostname: string;
  siteId: string | null;
  siteName: string | null;
  os: string;
  osVersion: string | null;
  lanIp: string | null;
  wanIp: string | null;
  online: boolean;
  lastSeenAt: string | null;
  health: { ts: string } | null;
  alerts: { criticalCount: number; warningCount: number };
}

export interface DeviceFleetQuery {
  q: string;
  site: string;
  group: string;
  status: DeviceStatusFilter;
  sort: DeviceSortKey;
  dir: DeviceSortDir;
}

export const DEFAULT_DEVICE_FLEET_QUERY: DeviceFleetQuery = {
  q: "",
  site: "all",
  group: "all",
  status: "all",
  sort: "name",
  dir: "asc",
};

/** URL search shape for /devices. Defaults are omitted so shared links stay short. */
export type DeviceFleetSearch = {
  q?: string;
  site?: string;
  group?: string;
  status?: Exclude<DeviceStatusFilter, "all">;
  sort?: DeviceSortKey;
  dir?: "desc";
};

export function sanitizeDeviceFleetSearch(input: Record<string, unknown>): DeviceFleetSearch {
  const result: DeviceFleetSearch = {};
  if (typeof input.q === "string" && input.q.length > 0) result.q = input.q.slice(0, 120);

  if (typeof input.site === "string") {
    const site = input.site.trim();
    if (site && site !== "all") result.site = site.slice(0, 160);
  }
  if (typeof input.group === "string") {
    const group = input.group.trim();
    if (group && group !== "all") result.group = group.slice(0, 160);
  }
  if (
    typeof input.status === "string" &&
    input.status !== "all" &&
    (DEVICE_STATUS_FILTERS as readonly string[]).includes(input.status)
  ) {
    result.status = input.status as DeviceFleetSearch["status"];
  }
  if (
    typeof input.sort === "string" &&
    (DEVICE_SORT_KEYS as readonly string[]).includes(input.sort)
  ) {
    result.sort = input.sort as DeviceSortKey;
  }
  if (input.dir === "desc") result.dir = "desc";
  return result;
}

export function deviceFleetQueryFromSearch(search: DeviceFleetSearch): DeviceFleetQuery {
  return {
    q: search.q ?? DEFAULT_DEVICE_FLEET_QUERY.q,
    site: search.site ?? DEFAULT_DEVICE_FLEET_QUERY.site,
    group: search.group ?? DEFAULT_DEVICE_FLEET_QUERY.group,
    status: search.status ?? DEFAULT_DEVICE_FLEET_QUERY.status,
    sort: search.sort ?? DEFAULT_DEVICE_FLEET_QUERY.sort,
    dir: search.dir ?? DEFAULT_DEVICE_FLEET_QUERY.dir,
  };
}

export function deviceFleetSearchFromQuery(query: DeviceFleetQuery): DeviceFleetSearch {
  const result: DeviceFleetSearch = {};
  if (query.q.length > 0) result.q = query.q.slice(0, 120);
  if (query.site !== "all") result.site = query.site;
  if (query.group !== "all") result.group = query.group;
  if (query.status !== "all") result.status = query.status;
  if (query.sort !== DEFAULT_DEVICE_FLEET_QUERY.sort || query.dir !== DEFAULT_DEVICE_FLEET_QUERY.dir) {
    result.sort = query.sort;
    if (query.dir === "desc") result.dir = "desc";
  }
  return result;
}

export function deviceHealthTone(device: DeviceFleetItem, nowMs: number): DeviceHealthTone {
  if (!device.online && !device.lastSeenAt && !device.health) return "unknown";
  if (device.online && device.alerts.criticalCount > 0) return "critical";
  if (!device.online) return "critical";
  const sampleTs = device.health ? Date.parse(device.health.ts) : NaN;
  const stale = !Number.isFinite(sampleTs) || nowMs - sampleTs > DEVICE_HEALTH_STALE_MS;
  if (device.alerts.warningCount > 0 || stale) return "warning";
  return "healthy";
}

export function deviceStatusCategory(device: DeviceFleetItem, nowMs: number): DeviceStatusCategory {
  if (!device.online) return deviceHealthTone(device, nowMs) === "unknown" ? "never" : "offline";
  const tone = deviceHealthTone(device, nowMs);
  if (tone === "critical") return "critical";
  if (tone === "warning") return "warning";
  return "healthy";
}

function deviceMatchesStatus(device: DeviceFleetItem, status: DeviceStatusFilter, nowMs: number): boolean {
  if (status === "all") return true;
  if (status === "online") return device.online;
  return deviceStatusCategory(device, nowMs) === status;
}

function searchableDeviceText(device: DeviceFleetItem): string {
  const osLabel = osNameLabel(
    classifyOs({ os: device.os, osVersion: device.osVersion, osCaption: null }),
  );
  return [
    device.name,
    device.hostname,
    device.siteName ?? "Unassigned",
    device.lanIp,
    device.wanIp,
    device.os,
    device.osVersion,
    osLabel,
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

export interface DeviceFleetFilterOptions {
  nowMs: number;
  /** Resolved group membership when a group filter is active; null/undefined means no group filter. */
  groupMemberIds?: ReadonlySet<string> | null;
}

export function filterDeviceFleet<T extends DeviceFleetItem>(
  devices: readonly T[],
  query: DeviceFleetQuery,
  options: DeviceFleetFilterOptions,
): T[] {
  const tokens = query.q
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const groupMembers = options.groupMemberIds ?? null;
  return devices.filter((device) => {
    if (query.site === "unassigned") {
      if (device.siteId) return false;
    } else if (query.site !== "all" && device.siteId !== query.site) {
      return false;
    }
    if (groupMembers && !groupMembers.has(device.id)) return false;
    if (!deviceMatchesStatus(device, query.status, options.nowMs)) return false;
    if (tokens.length > 0) {
      const haystack = searchableDeviceText(device);
      if (!tokens.every((token) => haystack.includes(token))) return false;
    }
    return true;
  });
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true, sensitivity: "base" });
}

function compareSites(left: DeviceFleetItem, right: DeviceFleetItem, dir: DeviceSortDir): number {
  const leftSite = left.siteName?.trim() || null;
  const rightSite = right.siteName?.trim() || null;
  if (leftSite === null && rightSite === null) return 0;
  if (leftSite === null) return 1;
  if (rightSite === null) return -1;
  return compareText(leftSite, rightSite) * (dir === "asc" ? 1 : -1);
}

function statusSortRank(device: DeviceFleetItem, nowMs: number): number {
  switch (deviceStatusCategory(device, nowMs)) {
    case "offline":
      return 0;
    case "critical":
      return 1;
    case "warning":
      return 2;
    case "never":
      return 3;
    case "healthy":
      return 4;
  }
}

export function sortDeviceFleet<T extends DeviceFleetItem>(
  devices: readonly T[],
  query: DeviceFleetQuery,
  nowMs: number,
): T[] {
  const direction = query.dir === "asc" ? 1 : -1;
  return [...devices].sort((left, right) => {
    let result = 0;
    if (query.sort === "name") {
      result = compareText(left.name, right.name) * direction;
    } else if (query.sort === "site") {
      result = compareSites(left, right, query.dir);
    } else {
      result = (statusSortRank(left, nowMs) - statusSortRank(right, nowMs)) * direction;
    }
    if (result !== 0) return result;
    const byName = compareText(left.name, right.name);
    if (byName !== 0) return byName;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

export function applyDeviceFleetQuery<T extends DeviceFleetItem>(
  devices: readonly T[],
  query: DeviceFleetQuery,
  options: DeviceFleetFilterOptions,
): T[] {
  return sortDeviceFleet(filterDeviceFleet(devices, query, options), query, options.nowMs);
}
