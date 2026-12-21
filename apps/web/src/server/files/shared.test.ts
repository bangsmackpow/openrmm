import { describe, expect, it } from "vitest";
import { toDeviceFileTransferView, type DeviceFileTransferRow } from "./shared";

function row(overrides: Partial<DeviceFileTransferRow> = {}): DeviceFileTransferRow {
  return {
    id: "xfr_1",
    tenant_id: "tenant_1",
    device_id: "dev_1",
    direction: "download",
    file_name: "report.txt",
    size_bytes: 12,
    sha256: "a".repeat(64),
    r2_key: "device-files/tenant_1/dev_1/xfr_1/content",
    status: "ready",
    message: "File ready to download.",
    requested_by: "user_1",
    expires_at: "2026-12-21T06:00:00.000Z",
    created_at: "2026-12-21T05:00:00.000Z",
    updated_at: "2026-12-21T05:00:01.000Z",
    dispatched_at: "2026-12-21T05:00:00.500Z",
    started_at: "2026-12-21T05:00:00.800Z",
    completed_at: "2026-12-21T05:00:01.000Z",
    ...overrides,
  };
}

describe("device file transfer views", () => {
  it("exposes a download URL only for ready endpoint downloads", () => {
    const ready = toDeviceFileTransferView(row());
    expect(ready.status).toBe("ready");
    expect(ready.downloadUrl).toBe("/api/devices/dev_1/files/transfers/xfr_1/download");

    const running = toDeviceFileTransferView(row({ status: "running" }));
    expect(running.downloadUrl).toBeNull();

    const upload = toDeviceFileTransferView(row({ direction: "upload", status: "succeeded" }));
    expect(upload.downloadUrl).toBeNull();
    expect(upload.sizeBytes).toBe(12);
  });
});
