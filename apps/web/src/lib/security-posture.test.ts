import { describe, expect, it } from "vitest";
import { buildCsv, classifyDevicePosture, csvCell } from "./posture";
import {
  normalizeAlertEmailTo,
  parseAlertRecipientList,
  shouldSendAlertEmail,
} from "./settings";
import {
  describeMaintenanceWindow,
  effectivePatchDeadlineDays,
  isWithinMaintenanceWindow,
  normalizeMaintenanceDays,
  patchUpdateIsOverdue,
  zonedTimeParts,
} from "./patch-policies";
import {
  isExploitedVulnerability,
  kbNumberKey,
  normalizeVulnerabilityWorkflowStatus,
  selectUpdatesForFindingKbs,
} from "./vulnerabilities";

describe("workspace alert settings", () => {
  it("normalizes and dedupes recipient lists", () => {
    expect(parseAlertRecipientList("Ops@Example.com, bad-address; ops@example.com\nalerts@example.org")).toEqual([
      "ops@example.com",
      "alerts@example.org",
    ]);
    expect(normalizeAlertEmailTo("  ")).toBeNull();
    expect(normalizeAlertEmailTo("Ops@Example.com, alerts@example.org")).toBe("ops@example.com, alerts@example.org");
  });

  it("applies minimum severity and security-alert suppression", () => {
    const base = { alertMinSeverity: "warning" as const, notifySecurityAlerts: true };
    expect(shouldSendAlertEmail(base, "info", "monitoring")).toBe(false);
    expect(shouldSendAlertEmail(base, "warning", "monitoring")).toBe(true);
    expect(shouldSendAlertEmail(base, "critical", "patch")).toBe(true);
    expect(shouldSendAlertEmail({ ...base, notifySecurityAlerts: false }, "critical", "vulnerability")).toBe(false);
    expect(shouldSendAlertEmail({ ...base, notifySecurityAlerts: false }, "critical", "monitoring")).toBe(true);
  });
});

describe("patch maintenance windows and deadlines", () => {
  it("parses and formats weekday lists", () => {
    expect(normalizeMaintenanceDays("5,1,5,bad,9")).toEqual([1, 5]);
    expect(normalizeMaintenanceDays([3, 0, 3])).toEqual([0, 3]);
  });

  it("matches same-day and cross-midnight windows in UTC", () => {
    const sameDay = {
      maintenanceDays: [1], // Monday
      maintenanceStartMinute: 9 * 60,
      maintenanceEndMinute: 17 * 60,
      maintenanceTimezone: "UTC",
    };
    expect(isWithinMaintenanceWindow(Date.parse("2026-06-15T12:00:00Z"), sameDay)).toBe(true);
    expect(isWithinMaintenanceWindow(Date.parse("2026-06-15T08:59:00Z"), sameDay)).toBe(false);
    expect(isWithinMaintenanceWindow(Date.parse("2026-06-16T12:00:00Z"), sameDay)).toBe(false);

    const overnight = {
      maintenanceDays: [1], // starts Monday
      maintenanceStartMinute: 22 * 60,
      maintenanceEndMinute: 2 * 60,
      maintenanceTimezone: "UTC",
    };
    expect(isWithinMaintenanceWindow(Date.parse("2026-06-15T23:00:00Z"), overnight)).toBe(true); // Mon 23:00
    expect(isWithinMaintenanceWindow(Date.parse("2026-06-16T01:00:00Z"), overnight)).toBe(true); // Tue 01:00
    expect(isWithinMaintenanceWindow(Date.parse("2026-06-16T02:00:00Z"), overnight)).toBe(false);
    expect(isWithinMaintenanceWindow(Date.parse("2026-06-16T23:00:00Z"), overnight)).toBe(false); // Tue starts not allowed
  });

  it("treats an empty window as always allowed and converts time zones", () => {
    expect(
      isWithinMaintenanceWindow(Date.now(), {
        maintenanceDays: [],
        maintenanceStartMinute: null,
        maintenanceEndMinute: null,
        maintenanceTimezone: "UTC",
      }),
    ).toBe(true);
    expect(zonedTimeParts(Date.parse("2026-01-15T12:00:00Z"), "America/Chicago")).toEqual({
      day: 4, // Thursday
      minuteOfDay: 6 * 60,
    });
  });

  it("computes effective deadlines and overdue updates", () => {
    expect(effectivePatchDeadlineDays(14, 0)).toBe(14);
    expect(effectivePatchDeadlineDays(14, 3)).toBe(3);
    expect(effectivePatchDeadlineDays(0, 0)).toBe(0);
    const update = { firstSeenAt: "2026-06-01T00:00:00.000Z" };
    const now = Date.parse("2026-06-10T00:00:00.000Z");
    expect(patchUpdateIsOverdue(update, null, 7, now)).toBe(true);
    expect(patchUpdateIsOverdue(update, null, 10, now)).toBe(false);
    expect(patchUpdateIsOverdue(update, null, 0, now)).toBe(false);
  });

  it("describes windows for the UI", () => {
    expect(
      describeMaintenanceWindow({
        maintenanceDays: [1, 3],
        maintenanceStartMinute: 22 * 60,
        maintenanceEndMinute: 2 * 60,
        maintenanceTimezone: "UTC",
      }),
    ).toBe("Mon, Wed 22:00-02:00 UTC");
  });
});

describe("vulnerability remediation helpers", () => {
  it("extracts KB numbers and matches missing updates", () => {
    expect(kbNumberKey("KB5040442")).toBe("5040442");
    expect(kbNumberKey("5040442")).toBe("5040442");
    const missing = [
      { updateId: "u1", kbIds: ["5040442"] },
      { updateId: "u2", kbIds: ["KB5039999"] },
    ];
    expect(selectUpdatesForFindingKbs(missing, [{ articleName: "KB5040442" }])).toEqual([missing[0]]);
    expect(selectUpdatesForFindingKbs(missing, [])).toEqual([]);
  });

  it("classifies exploited values and workflow status", () => {
    expect(isExploitedVulnerability("Yes")).toBe(true);
    expect(isExploitedVulnerability("Exploitation Detected")).toBe(true);
    expect(isExploitedVulnerability("Exploitation More Likely")).toBe(true);
    expect(isExploitedVulnerability("No")).toBe(false);
    expect(isExploitedVulnerability("Exploitation Less Likely")).toBe(false);
    expect(normalizeVulnerabilityWorkflowStatus("accepted_risk", "resolved")).toBe("resolved");
    expect(normalizeVulnerabilityWorkflowStatus("mystery", "open")).toBe("open");
    expect(normalizeVulnerabilityWorkflowStatus("remediating", "open")).toBe("remediating");
  });
});

describe("device posture and CSV export helpers", () => {
  const healthy = {
    patchScanned: true,
    patchError: false,
    missingSecurity: 0,
    missingCritical: 0,
    overdueSecurity: 0,
    overdueCritical: 0,
    vulnAssessed: true,
    vulnStatus: "assessed",
    openCritical: 0,
    openImportant: 0,
    exploitedOpen: 0,
    acceptedRiskOpen: 0,
  };

  it("classifies combined device posture", () => {
    expect(classifyDevicePosture(healthy).level).toBe("healthy");
    expect(classifyDevicePosture({ ...healthy, exploitedOpen: 1 }).level).toBe("critical");
    expect(classifyDevicePosture({ ...healthy, overdueSecurity: 2, overdueCritical: 1 }).level).toBe("critical");
    expect(classifyDevicePosture({ ...healthy, missingSecurity: 2, missingCritical: 1 }).level).toBe("at_risk");
    expect(classifyDevicePosture({ ...healthy, openImportant: 1 }).level).toBe("at_risk");
    expect(classifyDevicePosture({ ...healthy, acceptedRiskOpen: 1 }).level).toBe("needs_attention");
    expect(classifyDevicePosture({ ...healthy, patchScanned: false, vulnAssessed: false }).level).toBe("unknown");
    expect(classifyDevicePosture({ ...healthy, patchError: true }).level).toBe("needs_attention");
  });

  it("escapes CSV cells and neutralizes formula injection", () => {
    expect(csvCell('=cmd|" /C calc"!A0')).toBe(`"'=cmd|"" /C calc""!A0"`);
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell(null)).toBe("");
    expect(csvCell(true)).toBe("true");
    expect(buildCsv(["Device", "Count"], [["PC-1", 2]])).toBe("Device,Count\r\nPC-1,2\r\n");
  });
});
