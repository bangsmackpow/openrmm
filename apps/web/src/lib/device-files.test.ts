import { describe, expect, it } from "vitest";
import {
  formatDeviceFileSize,
  isActiveDeviceFileTransfer,
  isTerminalDeviceFileTransfer,
  normalizeDeviceFileName,
} from "./device-files";

describe("device file names", () => {
  it("trims and accepts normal Windows filenames", () => {
    expect(normalizeDeviceFileName("  report 2026-12-21.pdf  ")).toBe("report 2026-12-21.pdf");
    expect(normalizeDeviceFileName("installer.msi")).toBe("installer.msi");
    expect(normalizeDeviceFileName(".env")).toBe(".env");
  });

  it("rejects traversal, separators, reserved device names, and invalid characters", () => {
    for (const value of [
      "",
      "   ",
      "..",
      ".",
      "folder/file.txt",
      "C:\\Windows\\win.ini",
      "file:name.txt",
      'bad"name.txt',
      "trailing.",
      "CON",
      "con.txt",
      "LPT1.log",
      ".rmm-tmp-1234",
      "control\u0007char",
    ]) {
      expect(() => normalizeDeviceFileName(value), value).toThrow();
    }
  });

  it("rejects names longer than the limit", () => {
    expect(() => normalizeDeviceFileName("a".repeat(181))).toThrow();
  });
});

describe("device file transfer helpers", () => {
  it("classifies active and terminal statuses", () => {
    expect(isActiveDeviceFileTransfer("queued")).toBe(true);
    expect(isActiveDeviceFileTransfer("running")).toBe(true);
    expect(isActiveDeviceFileTransfer("ready")).toBe(false);
    expect(isTerminalDeviceFileTransfer("ready")).toBe(true);
    expect(isTerminalDeviceFileTransfer("failed")).toBe(true);
    expect(isTerminalDeviceFileTransfer("running")).toBe(false);
  });

  it("formats file sizes", () => {
    expect(formatDeviceFileSize(512)).toBe("512 B");
    expect(formatDeviceFileSize(2048)).toBe("2 KiB");
    expect(formatDeviceFileSize(5 * 1024 * 1024)).toBe("5.0 MiB");
  });
});
