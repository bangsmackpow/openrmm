import { describe, expect, it } from "vitest";
import {
  candidateReleaseNumbers,
  compareBuildNumbers,
  formatReleaseNumber,
  parseBuildNumber,
  resolveWindowsProduct,
  selectPrimaryKbArticle,
} from "./msrc";

describe("Windows product resolution", () => {
  it("maps Windows 11 builds and architectures to SUG products", () => {
    const result = resolveWindowsProduct({
      os: "windows",
      arch: "amd64",
      osVersion: "10.0.26100.1",
      osBuild: "10.0.26100.1742",
      osCaption: "Microsoft Windows 11 Pro",
    });
    expect(result.reason).toBe("ok");
    expect(result.resolution?.primaryProductName).toBe("Windows 11 Version 24H2 for x64-based Systems");
    expect(result.resolution?.build).toMatchObject({ major: 10, minor: 0, build: 26100, revision: 1742 });
    expect(
      resolveWindowsProduct({
        os: "windows",
        arch: "amd64",
        osVersion: "10.0.26300.10253",
        osBuild: "10.0.26300.10253",
        osCaption: "Microsoft Windows 11 Pro",
      }).resolution?.primaryProductName,
    ).toBe("Windows 11 Version 26H2 for x64-based Systems");
    expect(
      resolveWindowsProduct({
        os: "windows",
        arch: "amd64",
        osVersion: "10.0.26200.10251",
        osBuild: "10.0.26200.10251",
        osCaption: "Microsoft Windows 11 Home",
      }).resolution?.primaryProductName,
    ).toBe("Windows 11 Version 25H2 for x64-based Systems");
  });

  it("maps Windows 10, Server 2019/2022/2025, and rejects unsupported OSes", () => {
    expect(
      resolveWindowsProduct({
        os: "windows",
        arch: "amd64",
        osVersion: "10.0.19045.1",
        osBuild: "10.0.19045.5011",
        osCaption: "Microsoft Windows 10 Pro",
      }).resolution?.primaryProductName,
    ).toBe("Windows 10 Version 22H2 for x64-based Systems");
    expect(
      resolveWindowsProduct({
        os: "windows",
        arch: "amd64",
        osVersion: "10.0.17763.1",
        osBuild: "10.0.17763.6400",
        osCaption: "Microsoft Windows Server 2019 Standard",
      }).resolution?.primaryProductName,
    ).toBe("Windows Server 2019");
    expect(
      resolveWindowsProduct({
        os: "windows",
        arch: "amd64",
        osVersion: "10.0.20348.1",
        osBuild: "10.0.20348.3000",
        osCaption: "Microsoft Windows Server 2022 Standard",
      }).resolution?.primaryProductName,
    ).toBe("Windows Server 2022");
    expect(
      resolveWindowsProduct({
        os: "windows",
        arch: "amd64",
        osVersion: "10.0.26100.1",
        osBuild: "10.0.26100.3400",
        osCaption: "Microsoft Windows Server 2025 Standard",
      }).resolution?.primaryProductName,
    ).toBe("Windows Server 2025");
    expect(
      resolveWindowsProduct({
        os: "linux",
        arch: "amd64",
        osVersion: "6.8",
        osBuild: null,
      }).reason,
    ).toBe("unsupported");
    expect(
      resolveWindowsProduct({
        os: "windows",
        arch: "amd64",
        osVersion: "10.0.22631",
        osBuild: "10.0.22631",
        osCaption: "Microsoft Windows 11 Pro",
      }).reason,
    ).toBe("missing_revision");
  });

  it("parses and compares four-part builds", () => {
    const installed = parseBuildNumber("10.0.20348.6000");
    const fixed = parseBuildNumber("10.0.20348.6016");
    expect(installed).not.toBeNull();
    expect(fixed).not.toBeNull();
    expect(compareBuildNumbers(installed!, fixed!)).toBe(-1);
    expect(compareBuildNumbers(fixed!, installed!)).toBe(1);
    expect(compareBuildNumbers(fixed!, fixed!)).toBe(0);
  });
});

describe("KB remediation selection and release helpers", () => {
  it("prefers the standard Security Update over a Hotpatch entry", () => {
    const primary = selectPrimaryKbArticle([
      {
        articleName: "5134633",
        downloadName: "Security Hotpatch Update",
        fixedBuildNumber: "10.0.26100.33917",
      },
      {
        articleName: "5134635",
        downloadName: "Security Update",
        fixedBuildNumber: "10.0.26100.34029",
      },
    ]);
    expect(primary?.articleName).toBe("5134635");
    expect(primary?.fixedBuildNumber).toBe("10.0.26100.34029");
    expect(selectPrimaryKbArticle([{ articleName: "1", downloadName: "Security Update" }])).toBeNull();
  });

  it("formats release numbers and recent candidates", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    expect(formatReleaseNumber(now)).toBe("2026-Dec");
    expect(candidateReleaseNumbers(now)).toEqual(["2026-Dec", "2026-Nov", "2026-Oct"]);
  });
});
