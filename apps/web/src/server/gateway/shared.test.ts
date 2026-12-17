import { describe, expect, it } from "vitest";
import { rowToJobView, stripAnsi, type JobRow } from "./shared";

const baseRow: JobRow = {
  id: "job_1",
  tenant_id: "tenant_1",
  device_id: "device_1",
  kind: "command",
  engine: "auto",
  script: "Get-Date",
  timeout_seconds: 120,
  status: "succeeded",
  exit_code: 0,
  output: "short preview",
  output_r2_key: null,
  error: null,
  engine_used: "pwsh",
  created_by: "user_1",
  created_at: "2026-12-17T12:00:00.000Z",
  dispatched_at: null,
  acked_at: null,
  started_at: null,
  completed_at: null,
  duration_ms: 42,
};

describe("rowToJobView", () => {
  it("marks outputs as truncated only when a full R2 copy exists", () => {
    expect(rowToJobView(baseRow).outputTruncated).toBe(false);
    expect(rowToJobView({ ...baseRow, output_r2_key: "tenant_1/jobs/job_1.txt" }).outputTruncated).toBe(true);
  });
});

describe("stripAnsi", () => {
  it("removes PowerShell table header colour codes and OSC titles", () => {
    const input = "\x1b[32;1mHotFixID\x1b[0m Description\n\x1b]0;title\x07KB123";
    expect(stripAnsi(input)).toBe("HotFixID Description\nKB123");
  });

  it("leaves plain output untouched", () => {
    expect(stripAnsi("hello\nworld")).toBe("hello\nworld");
  });
});
