import { describe, expect, it } from "vitest";
import {
  detectOperatorPlatform,
  parseGovncManifestV2,
  viewerCommandName,
  viewerDownloadsFromManifest,
} from "./govnc";

const manifestFixture = {
  schema: 2,
  version: "2.0.0",
  platforms: {
    "windows-amd64": {
      client: { file: "GoVNC.exe", sha256: "aa", size: 10 },
      server: { file: "GoVNCServer.exe", sha256: "bb", size: 20 },
    },
    "linux-amd64": {
      client: { file: "govnc-linux-amd64", sha256: "cc", size: 30 },
      server: { file: "govnc-server-linux-amd64", sha256: "dd", size: 40 },
    },
    "linux-arm64": {
      client: { file: "govnc-linux-arm64", sha256: "ee", size: 50 },
      server: { file: "govnc-server-linux-arm64", sha256: "ff", size: 60 },
    },
    "darwin-amd64": {
      client: { file: "govnc-darwin-universal", sha256: "11", size: 70 },
      server: { file: "OpenRMMRemote-2.0.0-universal.zip", sha256: "22", size: 80 },
    },
    "darwin-arm64": {
      client: { file: "govnc-darwin-universal", sha256: "11", size: 70 },
      server: { file: "OpenRMMRemote-2.0.0-universal.zip", sha256: "22", size: 80 },
    },
  },
  signature: "sig",
};

describe("GoVNC viewer downloads", () => {
  it("parses manifest-v2 and builds platform-specific viewer links", () => {
    const manifest = parseGovncManifestV2(manifestFixture);
    expect(manifest?.version).toBe("2.0.0");
    const downloads = viewerDownloadsFromManifest(manifest);
    expect(downloads.map((download) => download.label)).toEqual([
      "Windows (x64)",
      "Linux (amd64)",
      "Linux (arm64)",
      "macOS (Intel + Apple Silicon)",
    ]);
    expect(downloads[3]).toMatchObject({
      platform: "macos",
      filename: "govnc-darwin-universal",
      url: "/govnc/govnc-darwin-universal?v=2.0.0",
    });
  });

  it("rejects malformed or missing manifest entries", () => {
    expect(parseGovncManifestV2(null)).toBeNull();
    expect(parseGovncManifestV2({ schema: 1, version: "1.0.0", platforms: {} })).toBeNull();
    expect(
      parseGovncManifestV2({
        ...manifestFixture,
        platforms: {
          "windows-amd64": {
            client: { file: "../GoVNC.exe", sha256: "aa", size: 10 },
            server: { file: "GoVNCServer.exe", sha256: "bb", size: 20 },
          },
        },
      }),
    ).toBeNull();
    expect(viewerDownloadsFromManifest(null)).toEqual([]);
  });

  it("returns only platforms present in the pinned legacy manifest", () => {
    const downloads = viewerDownloadsFromManifest(
      parseGovncManifestV2({
        schema: 2,
        version: "1.3.8",
        platforms: {
          "windows-amd64": manifestFixture.platforms["windows-amd64"],
        },
      }),
    );
    expect(downloads).toEqual([
      {
        key: "windows-amd64",
        platform: "windows",
        label: "Windows (x64)",
        url: "/govnc/GoVNC.exe?v=1.3.8",
        filename: "GoVNC.exe",
      },
    ]);
  });

  it("detects operator platforms and viewer command names", () => {
    expect(detectOperatorPlatform({ platform: "Win32", userAgent: "Windows NT" })).toBe("windows");
    expect(detectOperatorPlatform({ platform: "MacIntel", userAgent: "Mac OS X" })).toBe("macos");
    expect(detectOperatorPlatform({ platform: "Linux x86_64", userAgent: "X11; Linux x86_64" })).toBe("linux");
    expect(detectOperatorPlatform({ platform: "", userAgent: "Unknown" })).toBe("other");
    expect(viewerCommandName("windows")).toBe("GoVNC.exe");
    expect(viewerCommandName("linux")).toBe("govnc");
  });
});
