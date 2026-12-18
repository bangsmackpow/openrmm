import { describe, expect, it } from "vitest";
import {
  computePatchCounts,
  isCriticalPatchUpdate,
  isPatchOperationActive,
  isSecurityPatchUpdate,
  parseJsonArray,
  rowToPatchOperationView,
  rowToPatchStatusView,
} from "./shared";

const baseUpdate = {
  updateId: "11111111-1111-1111-1111-111111111111",
  revisionNumber: 1,
  kbIds: ["KB5030001"],
  title: "Security update",
  categories: ["Security Updates", "Updates"],
  severity: "Critical",
  sizeBytes: 1024,
  rebootBehavior: "CanRequestReboot",
  isDriver: false,
  isDownloaded: false,
};

describe("patch inventory helpers", () => {
  it("counts security, critical, driver, and other updates separately", () => {
    const counts = computePatchCounts([
      baseUpdate,
      {
        ...baseUpdate,
        updateId: "22222222-2222-2222-2222-222222222222",
        title: "Definition update",
        categories: ["Definition Updates", "Updates"],
        severity: undefined,
      },
      {
        ...baseUpdate,
        updateId: "33333333-3333-3333-3333-333333333333",
        title: "Network driver",
        categories: ["Drivers"],
        severity: "Critical",
        isDriver: true,
      },
      {
        ...baseUpdate,
        updateId: "44444444-4444-4444-4444-444444444444",
        title: "Critical security update",
        categories: ["Critical Updates", "Security Updates"],
        severity: "Important",
      },
    ]);
    expect(counts).toEqual({
      missingCount: 4,
      securityCount: 2,
      criticalCount: 2,
      driverCount: 1,
      otherCount: 1,
    });
    expect(isSecurityPatchUpdate(baseUpdate)).toBe(true);
    expect(isCriticalPatchUpdate(baseUpdate)).toBe(true);
  });

  it("maps status and operation rows safely", () => {
    const status = rowToPatchStatusView({
      device_id: "dev_1",
      tenant_id: "tenant_1",
      state: "ok",
      error: null,
      source: "manual",
      scanned_at: "2026-12-18T12:00:00.000Z",
      uploaded_at: "2026-12-18T12:00:01.000Z",
      os_caption: "Windows 11 Pro",
      os_build: "10.0.26100.1000",
      reboot_required: 1,
      reboot_scheduled_at: null,
      missing_count: 1,
      security_count: 1,
      critical_count: 1,
      driver_count: 0,
      other_count: 0,
      missing_json: JSON.stringify([baseUpdate]),
      recent_installed_json: "not-json",
      updated_at: "2026-12-18T12:00:01.000Z",
    });
    expect(status.rebootRequired).toBe(true);
    expect(status.updates).toHaveLength(1);
    expect(status.recentInstalled).toEqual([]);
    expect(parseJsonArray("{}")).toEqual([]);

    const operation = rowToPatchOperationView({
      id: "pat_1",
      tenant_id: "tenant_1",
      device_id: "dev_1",
      device_name: "PC-1",
      requested_by: "user_1",
      action: "install",
      status: "scheduled",
      scheduled_for: "2026-12-18T14:00:00.000Z",
      reboot_mode: "if_required",
      targets_json: JSON.stringify([baseUpdate]),
      stage: null,
      progress: null,
      results_json: null,
      message: null,
      error: null,
      reboot_required: 0,
      created_at: "2026-12-18T12:00:00.000Z",
      dispatched_at: null,
      started_at: null,
      completed_at: null,
      updated_at: "2026-12-18T12:00:00.000Z",
    });
    expect(operation.rebootMode).toBe("if_required");
    expect(operation.targets).toHaveLength(1);
    expect(isPatchOperationActive(operation.status)).toBe(true);
  });
});
