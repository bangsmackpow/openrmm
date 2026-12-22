import { describe, expect, it } from "vitest";
import { firstLine, formatDuration, jobStatusLabel, osVersionLabel, stageMs } from "./format";

describe("format helpers", () => {
  it("computes non-negative stage timings", () => {
    expect(stageMs("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.450Z")).toBe(450);
    expect(stageMs("2026-01-01T00:00:00.000Z", null)).toBeNull();
    expect(stageMs("2026-01-01T00:00:01.000Z", "2026-01-01T00:00:00.000Z")).toBeNull();
  });

  it("formats durations for humans", () => {
    expect(formatDuration(0)).toBe("0 ms");
    expect(formatDuration(446)).toBe("446 ms");
    expect(formatDuration(1234)).toBe("1.23 s");
    expect(formatDuration(61_000)).toBe("1m 1s");
    expect(formatDuration(null)).toBe("—");
  });

  it("truncates the first non-empty line", () => {
    expect(firstLine("\n  hello world  \nsecond", 8)).toBe("hello w…");
    expect(firstLine("Get-Process", 80)).toBe("Get-Process");
    expect(firstLine("   \n  ", 80)).toBe("");
  });

  it("formats cross-platform OS version labels", () => {
    expect(osVersionLabel("windows", "10.0.26100.1")).toBe("Windows 10.0.26100.1");
    expect(osVersionLabel("linux", "6.8.0")).toBe("Linux 6.8.0");
    expect(osVersionLabel("linux", "linux")).toBe("Linux");
    expect(osVersionLabel("darwin", "darwin")).toBe("macOS");
    expect(osVersionLabel("darwin", "macOS 15.6")).toBe("macOS 15.6");
    expect(osVersionLabel("freebsd", null)).toBe("freebsd");
  });

  it("labels every job status", () => {
    const statuses = [
      "queued",
      "dispatched",
      "received",
      "running",
      "succeeded",
      "failed",
      "timed_out",
      "delivery_failed",
    ] as const;
    for (const status of statuses) {
      expect(jobStatusLabel(status).length).toBeGreaterThan(0);
    }
  });
});
