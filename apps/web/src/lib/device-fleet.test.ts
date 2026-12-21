import { describe, expect, it } from "vitest";
import {
  DEFAULT_DEVICE_FLEET_QUERY,
  applyDeviceFleetQuery,
  deviceFleetQueryFromSearch,
  deviceFleetSearchFromQuery,
  deviceHealthTone,
  deviceStatusCategory,
  filterDeviceFleet,
  sanitizeDeviceFleetSearch,
  sortDeviceFleet,
  type DeviceFleetItem,
  type DeviceFleetQuery,
} from "./device-fleet";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");

function device(overrides: Partial<DeviceFleetItem> & Pick<DeviceFleetItem, "id" | "name">): DeviceFleetItem {
  return {
    hostname: overrides.name.toLowerCase(),
    siteId: null,
    siteName: null,
    os: "windows",
    osVersion: "10.0.19045",
    lanIp: "10.0.0.10",
    wanIp: null,
    online: true,
    lastSeenAt: "2026-12-21T11:59:00.000Z",
    health: { ts: "2026-12-21T11:59:00.000Z" },
    alerts: { criticalCount: 0, warningCount: 0 },
    ...overrides,
  };
}

function query(overrides: Partial<DeviceFleetQuery> = {}): DeviceFleetQuery {
  return { ...DEFAULT_DEVICE_FLEET_QUERY, ...overrides };
}

describe("device fleet search and filters", () => {
  const devices = [
    device({
      id: "dev_1",
      name: "FINANCE-PC-02",
      hostname: "FIN-DESK-02",
      siteId: "site_hq",
      siteName: "Headquarters",
      osVersion: "10.0.26100.1",
      lanIp: "10.10.4.22",
      wanIp: "203.0.113.9",
    }),
    device({
      id: "dev_2",
      name: "ESLAWSQL2017",
      hostname: "eslawsql2017",
      siteId: "site_dc",
      siteName: "Data Center",
      osVersion: "10.0.17763.1",
      lanIp: "10.20.0.5",
    }),
    device({
      id: "dev_3",
      name: "Reception-Tablet",
      hostname: "reception-tablet",
      siteId: null,
      siteName: null,
      lanIp: "192.168.1.40",
      health: { ts: "2026-12-21T11:00:00.000Z" },
    }),
    device({
      id: "dev_4",
      name: "Offline Box",
      siteId: "site_hq",
      siteName: "Headquarters",
      online: false,
    }),
    device({
      id: "dev_5",
      name: "Never Seen",
      online: false,
      lastSeenAt: null,
      health: null,
    }),
    device({
      id: "dev_6",
      name: "Critical Server",
      siteId: "site_hq",
      siteName: "Headquarters",
      alerts: { criticalCount: 1, warningCount: 0 },
    }),
  ];

  it("searches name, hostname, IPs, site, derived OS label, and combines tokens", () => {
    const ids = (q: string) =>
      filterDeviceFleet(devices, query({ q }), { nowMs: NOW }).map((entry) => entry.id);

    expect(ids("finance")).toEqual(["dev_1"]);
    expect(ids("FIN-DESK")).toEqual(["dev_1"]);
    expect(ids("10.10.4.22")).toEqual(["dev_1"]);
    expect(ids("203.0.113")).toEqual(["dev_1"]);
    expect(ids("data center")).toEqual(["dev_2"]);
    expect(ids("windows 11")).toEqual(["dev_1"]);
    expect(ids("windows server 2019")).toEqual(["dev_2"]);
    expect(ids("unassigned")).toEqual(["dev_3", "dev_5"]);
    expect(ids("finance hq")).toEqual([]);
    expect(ids("%")).toEqual([]);
  });

  it("filters by site, group membership, and status categories", () => {
    const allWarnings = filterDeviceFleet(devices, query({ status: "warning" }), { nowMs: NOW }).map((d) => d.id);
    expect(allWarnings).toEqual(["dev_3"]);

    const critical = filterDeviceFleet(devices, query({ status: "critical" }), { nowMs: NOW }).map((d) => d.id);
    expect(critical).toEqual(["dev_6"]);

    const offline = filterDeviceFleet(devices, query({ status: "offline" }), { nowMs: NOW }).map((d) => d.id);
    expect(offline).toEqual(["dev_4"]);

    const never = filterDeviceFleet(devices, query({ status: "never" }), { nowMs: NOW }).map((d) => d.id);
    expect(never).toEqual(["dev_5"]);

    const online = filterDeviceFleet(devices, query({ status: "online" }), { nowMs: NOW }).map((d) => d.id);
    expect(online).toEqual(["dev_1", "dev_2", "dev_3", "dev_6"]);

    const hq = filterDeviceFleet(devices, query({ site: "site_hq" }), { nowMs: NOW }).map((d) => d.id);
    expect(hq).toEqual(["dev_1", "dev_4", "dev_6"]);

    const unassigned = filterDeviceFleet(devices, query({ site: "unassigned" }), { nowMs: NOW }).map((d) => d.id);
    expect(unassigned).toEqual(["dev_3", "dev_5"]);

    const groupOnly = filterDeviceFleet(devices, query({ group: "group_a" }), {
      nowMs: NOW,
      groupMemberIds: new Set(["dev_2", "dev_4"]),
    }).map((d) => d.id);
    expect(groupOnly).toEqual(["dev_2", "dev_4"]);

    const staleGroup = filterDeviceFleet(devices, query({ group: "deleted_group" }), {
      nowMs: NOW,
      groupMemberIds: new Set(),
    });
    expect(staleGroup).toEqual([]);
  });

  it("classifies offline, never-seen, warning, and critical states consistently", () => {
    expect(deviceHealthTone(devices[3], NOW)).toBe("critical");
    expect(deviceStatusCategory(devices[3], NOW)).toBe("offline");
    expect(deviceHealthTone(devices[4], NOW)).toBe("unknown");
    expect(deviceStatusCategory(devices[4], NOW)).toBe("never");
    expect(deviceStatusCategory(devices[2], NOW)).toBe("warning");
    expect(deviceStatusCategory(devices[0], NOW)).toBe("healthy");
  });
});

describe("device fleet sorting", () => {
  it("sorts by computer name naturally and in both directions", () => {
    const devices = [
      device({ id: "dev_10", name: "PC-10" }),
      device({ id: "dev_2", name: "PC-2" }),
      device({ id: "dev_a", name: "alpha" }),
    ];
    expect(sortDeviceFleet(devices, query({ sort: "name" }), NOW).map((d) => d.name)).toEqual([
      "alpha",
      "PC-2",
      "PC-10",
    ]);
    expect(sortDeviceFleet(devices, query({ sort: "name", dir: "desc" }), NOW).map((d) => d.name)).toEqual([
      "PC-10",
      "PC-2",
      "alpha",
    ]);
  });

  it("sorts sites alphabetically with unassigned last in both directions", () => {
    const devices = [
      device({ id: "dev_u1", name: "Unassigned A" }),
      device({ id: "dev_b", name: "Bravo PC", siteId: "s_b", siteName: "Branch" }),
      device({ id: "dev_a", name: "Alpha PC", siteId: "s_a", siteName: "Annex" }),
      device({ id: "dev_u2", name: "Unassigned B" }),
    ];
    expect(sortDeviceFleet(devices, query({ sort: "site" }), NOW).map((d) => d.name)).toEqual([
      "Alpha PC",
      "Bravo PC",
      "Unassigned A",
      "Unassigned B",
    ]);
    expect(sortDeviceFleet(devices, query({ sort: "site", dir: "desc" }), NOW).map((d) => d.name)).toEqual([
      "Bravo PC",
      "Alpha PC",
      "Unassigned A",
      "Unassigned B",
    ]);
  });

  it("sorts status attention-first (offline, critical, warning, never, healthy) and reverses it", () => {
    const devices = [
      device({ id: "dev_healthy", name: "Healthy PC" }),
      device({ id: "dev_warning", name: "Warning PC", health: { ts: "2026-12-21T11:49:00.000Z" } }),
      device({ id: "dev_critical", name: "Critical PC", alerts: { criticalCount: 1, warningCount: 0 } }),
      device({ id: "dev_offline", name: "Offline PC", online: false }),
      device({ id: "dev_never", name: "Never PC", online: false, lastSeenAt: null, health: null }),
    ];
    expect(sortDeviceFleet(devices, query({ sort: "status" }), NOW).map((d) => d.name)).toEqual([
      "Offline PC",
      "Critical PC",
      "Warning PC",
      "Never PC",
      "Healthy PC",
    ]);
    expect(sortDeviceFleet(devices, query({ sort: "status", dir: "desc" }), NOW).map((d) => d.name)).toEqual([
      "Healthy PC",
      "Never PC",
      "Warning PC",
      "Critical PC",
      "Offline PC",
    ]);
  });

  it("filters then sorts in one pass", () => {
    const devices = [
      device({ id: "dev_1", name: "B PC", siteId: "s1", siteName: "HQ" }),
      device({ id: "dev_2", name: "A PC", siteId: "s2", siteName: "Branch" }),
      device({ id: "dev_3", name: "C PC", siteId: "s1", siteName: "HQ", online: false }),
    ];
    const result = applyDeviceFleetQuery(devices, query({ site: "s1", sort: "name" }), { nowMs: NOW });
    expect(result.map((d) => d.name)).toEqual(["B PC", "C PC"]);
  });
});

describe("device fleet URL search state", () => {
  it("defaults empty or invalid search values", () => {
    expect(deviceFleetQueryFromSearch(sanitizeDeviceFleetSearch({}))).toEqual(DEFAULT_DEVICE_FLEET_QUERY);
    expect(
      deviceFleetQueryFromSearch(
        sanitizeDeviceFleetSearch({
          q: "  pc ",
          site: "all",
          group: " all ",
          status: "bogus",
          sort: "created",
          dir: "asc",
        }),
      ),
    ).toEqual({ ...DEFAULT_DEVICE_FLEET_QUERY, q: "  pc " });
  });

  it("round-trips active filters and sorting while omitting defaults", () => {
    const active: DeviceFleetQuery = {
      q: "windows 11",
      site: "site_hq",
      group: "sys:os-windows-11",
      status: "warning",
      sort: "status",
      dir: "desc",
    };
    const search = deviceFleetSearchFromQuery(active);
    expect(search).toEqual({
      q: "windows 11",
      site: "site_hq",
      group: "sys:os-windows-11",
      status: "warning",
      sort: "status",
      dir: "desc",
    });
    expect(deviceFleetQueryFromSearch(sanitizeDeviceFleetSearch(search))).toEqual(active);

    const defaultSearch = deviceFleetSearchFromQuery(DEFAULT_DEVICE_FLEET_QUERY);
    expect(defaultSearch).toEqual({});
  });

  it("keeps an explicit name sort when only the direction is reversed", () => {
    const reversed: DeviceFleetQuery = { ...DEFAULT_DEVICE_FLEET_QUERY, dir: "desc" };
    const search = deviceFleetSearchFromQuery(reversed);
    expect(search).toEqual({ sort: "name", dir: "desc" });
    expect(deviceFleetQueryFromSearch(sanitizeDeviceFleetSearch(search))).toEqual(reversed);
  });
});
