import type { TelemetryEvent } from "@rmm/protocol";
import { describe, expect, it } from "vitest";
import { eventAlertRule, metricTransitionRule } from "./alerts";

const base: TelemetryEvent = {
  ts: "2026-12-17T12:00:00.000Z",
  channel: "System",
  provider: "Test",
  eventId: 1,
  level: 2,
  recordId: 1,
};

describe("metricTransitionRule", () => {
  it("maps allowed edge rule keys and rejects unknown or malformed keys", () => {
    expect(metricTransitionRule("cpu_high")).toEqual({
      severity: "warning",
      title: "Sustained high CPU usage",
    });
    expect(metricTransitionRule("memory_high")).toEqual({
      severity: "warning",
      title: "Sustained high memory usage",
    });
    expect(metricTransitionRule("disk_low:D:")).toEqual({
      severity: "warning",
      title: "Low disk space on D:",
    });
    expect(metricTransitionRule("disk_low:")).toBeNull();
    expect(metricTransitionRule(`disk_low:${"x".repeat(33)}`)).toBeNull();
    expect(metricTransitionRule("hardware_fatal")).toBeNull();
  });
});

describe("eventAlertRule", () => {
  it("collapses the unexpected shutdown trio into one alert rule", () => {
    const kernelPower = eventAlertRule({ ...base, provider: "Microsoft-Windows-Kernel-Power", eventId: 41, level: 1 });
    const eventLog = eventAlertRule({ ...base, provider: "EventLog", eventId: 6008, level: 2 });
    const bugCheck = eventAlertRule({
      ...base,
      provider: "Microsoft-Windows-WER-SystemErrorReporting",
      eventId: 1001,
      level: 2,
    });
    for (const rule of [kernelPower, eventLog, bugCheck]) {
      expect(rule?.ruleKey).toBe("unexpected_shutdown");
      expect(rule?.severity).toBe("critical");
    }
  });

  it("maps high-signal hardware, storage, Defender, and security events", () => {
    expect(eventAlertRule({ ...base, provider: "Microsoft-Windows-WHEA-Logger", eventId: 18 })).toMatchObject({
      ruleKey: "hardware_fatal",
      severity: "critical",
    });
    expect(eventAlertRule({ ...base, provider: "disk", eventId: 7 })).toMatchObject({ ruleKey: "disk_error" });
    expect(eventAlertRule({ ...base, provider: "disk", eventId: 11 })).toMatchObject({ ruleKey: "disk_error" });
    expect(eventAlertRule({ ...base, provider: "Ntfs", eventId: 55 })).toMatchObject({ ruleKey: "ntfs_corruption" });
    expect(
      eventAlertRule({ ...base, provider: "Microsoft-Windows-Windows Defender", eventId: 1116, level: 3 }),
    ).toMatchObject({ ruleKey: "defender_malware", severity: "critical" });
    expect(
      eventAlertRule({ ...base, provider: "Microsoft-Windows-Windows Defender", eventId: 5001, level: 4 }),
    ).toMatchObject({ ruleKey: "defender_protection", severity: "warning" });
    expect(
      eventAlertRule({ ...base, provider: "Microsoft-Windows-Security-Auditing", eventId: 1102, level: 4 }),
    ).toMatchObject({ ruleKey: "audit_log_cleared", severity: "critical" });
    expect(
      eventAlertRule({ ...base, provider: "Microsoft-Windows-Security-Auditing", eventId: 4740, level: 4 }),
    ).toMatchObject({ ruleKey: "account_lockout", severity: "warning" });
  });

  it("records other events without paging on them", () => {
    expect(eventAlertRule({ ...base, provider: "Service Control Manager", eventId: 7031, level: 2 })).toBeNull();
    expect(eventAlertRule({ ...base, provider: "disk", eventId: 153, level: 3 })).toBeNull();
    expect(eventAlertRule({ ...base, provider: "WHEA-Logger", eventId: 19, level: 3 })).toBeNull();
    expect(
      eventAlertRule({ ...base, channel: "Security", provider: "Microsoft-Windows-Security-Auditing", eventId: 4625 }),
    ).toBeNull();
  });
});
