import { describe, expect, it } from "vitest";
import { MONITORING_CHECK_PRESETS, normalizeMonitoringCheckTarget } from "./monitoring-checks";

describe("normalizeMonitoringCheckTarget", () => {
  it("normalizes service and process checks", () => {
    expect(normalizeMonitoringCheckTarget("service", " Spooler ", "stopped")).toEqual({
      target: "Spooler",
      expected: "stopped",
    });
    expect(normalizeMonitoringCheckTarget("service", "Spooler", "")).toEqual({
      target: "Spooler",
      expected: "running",
    });
    expect(normalizeMonitoringCheckTarget("process", "sqlservr", "ignored")).toEqual({
      target: "sqlservr",
      expected: "",
    });
  });

  it("validates ports, tcp host:port, and HTTP URLs", () => {
    expect(normalizeMonitoringCheckTarget("port", "03389")).toEqual({ target: "3389", expected: "" });
    expect(normalizeMonitoringCheckTarget("tcp", "10.0.0.10:443")).toEqual({
      target: "10.0.0.10:443",
      expected: "",
    });
    expect(normalizeMonitoringCheckTarget("tcp", "[::1]:8080")).toEqual({
      target: "[::1]:8080",
      expected: "",
    });
    expect(normalizeMonitoringCheckTarget("http", " https://example.test/health ")).toEqual({
      target: "https://example.test/health",
      expected: "",
    });
  });

  it("normalizes certificate targets and expiry thresholds", () => {
    expect(normalizeMonitoringCheckTarget("certificate", " example.test ")).toEqual({
      target: "example.test:443",
      expected: "30",
    });
    expect(normalizeMonitoringCheckTarget("certificate", "example.test:8443", "14")).toEqual({
      target: "example.test:8443",
      expected: "14",
    });
    expect(normalizeMonitoringCheckTarget("certificate", "[::1]:443", "90")).toEqual({
      target: "[::1]:443",
      expected: "90",
    });
    expect(normalizeMonitoringCheckTarget("certificate", "[::1]")).toEqual({
      target: "[::1]:443",
      expected: "30",
    });
  });

  it("normalizes backup freshness, scheduled task, and Defender checks", () => {
    expect(normalizeMonitoringCheckTarget("backup_file", " C:\\Backups\\nightly.bak ", "36")).toEqual({
      target: "C:\\Backups\\nightly.bak",
      expected: "36",
    });
    expect(normalizeMonitoringCheckTarget("backup_file", "/var/backups/")).toEqual({
      target: "/var/backups/",
      expected: "24",
    });
    expect(normalizeMonitoringCheckTarget("scheduled_task", "Backup\\Nightly", "ignored")).toEqual({
      target: "\\Backup\\Nightly",
      expected: "",
    });
    expect(normalizeMonitoringCheckTarget("scheduled_task", "\\Backup\\Nightly")).toEqual({
      target: "\\Backup\\Nightly",
      expected: "",
    });
    expect(normalizeMonitoringCheckTarget("defender", "FULL", "3")).toEqual({
      target: "full",
      expected: "3",
    });
    expect(normalizeMonitoringCheckTarget("defender", "realtime", "10")).toEqual({
      target: "realtime",
      expected: "",
    });
    expect(normalizeMonitoringCheckTarget("defender", "signatures")).toEqual({
      target: "signatures",
      expected: "7",
    });
  });

  it("rejects invalid targets and service states", () => {
    expect(() => normalizeMonitoringCheckTarget("port", "0")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("port", "70000")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("port", "abc")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("tcp", "example.test")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("tcp", "example.test:99999")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("http", "ftp://example.test")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("http", "not a url")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("service", "Spooler", "paused")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("service", "Spooler\u0007")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("certificate", "example.test:0")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("certificate", "::1")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("certificate", "example.test", "0")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("backup_file", "relative\\path")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("backup_file", "/var/backups", "0")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("scheduled_task", "\\")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("scheduled_task", "\\Backup\\")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("defender", "quick", "7")).toThrow();
    expect(() => normalizeMonitoringCheckTarget("defender", "signatures", "0")).toThrow();
  });

  it("keeps application presets valid and uniquely named", () => {
    const presetIds = new Set<string>();
    const checkNames = new Set<string>();
    for (const preset of MONITORING_CHECK_PRESETS) {
      expect(presetIds.has(preset.id)).toBe(false);
      presetIds.add(preset.id);
      expect(preset.checks.length).toBeGreaterThan(0);
      for (const check of preset.checks) {
        expect(checkNames.has(check.name.toLowerCase())).toBe(false);
        checkNames.add(check.name.toLowerCase());
        const normalized = normalizeMonitoringCheckTarget(check.kind, check.target, check.expected);
        expect(normalized.target.length).toBeGreaterThan(0);
        expect(normalized.expected).toBe(check.expected);
      }
    }
  });
});
