import { describe, expect, it } from "vitest";
import { normalizeMonitoringCheckTarget } from "./monitoring-checks";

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
  });
});
