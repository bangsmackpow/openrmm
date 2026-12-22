/** Current GoVNC viewer/server version staged under apps/web/public/govnc. */
export const GOVNC_VERSION = "1.3.8";

/**
 * Cache-busted viewer download URL. Browsers and intermediaries have been
 * known to cache the old GoVNC.exe at the bare path, which leaves operators
 * running a viewer that cannot open current session links.
 */
export const GOVNC_DOWNLOAD_URL = `/govnc/GoVNC.exe?v=${GOVNC_VERSION}`;

export type OperatorPlatform = "windows" | "macos" | "linux" | "other";

export interface GovncArtifact {
  file: string;
  sha256: string;
  size: number;
}

export interface GovncPlatformArtifacts {
  client: GovncArtifact;
  server: GovncArtifact;
}

export interface GovncManifestV2 {
  schema: 2;
  version: string;
  platforms: Record<string, GovncPlatformArtifacts>;
}

export interface GovncViewerDownload {
  key: string;
  platform: OperatorPlatform;
  label: string;
  url: string;
  filename: string;
}

function isArtifact(value: unknown): value is GovncArtifact {
  if (!value || typeof value !== "object") return false;
  const artifact = value as Record<string, unknown>;
  return (
    typeof artifact.file === "string" &&
    artifact.file.length > 0 &&
    !artifact.file.includes("/") &&
    !artifact.file.includes("\\") &&
    !artifact.file.includes("..") &&
    typeof artifact.sha256 === "string" &&
    typeof artifact.size === "number" &&
    Number.isFinite(artifact.size) &&
    artifact.size >= 0
  );
}

/** Parses the public signed GoVNC manifest-v2 for viewer download links. */
export function parseGovncManifestV2(raw: unknown): GovncManifestV2 | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.schema !== 2 || typeof candidate.version !== "string" || !candidate.version.trim()) return null;
  if (!candidate.platforms || typeof candidate.platforms !== "object") return null;
  const platforms: Record<string, GovncPlatformArtifacts> = {};
  for (const [key, value] of Object.entries(candidate.platforms as Record<string, unknown>)) {
    if (!value || typeof value !== "object") return null;
    const artifacts = value as Record<string, unknown>;
    if (!isArtifact(artifacts.client) || !isArtifact(artifacts.server)) return null;
    platforms[key] = { client: artifacts.client, server: artifacts.server };
  }
  if (Object.keys(platforms).length === 0) return null;
  return { schema: 2, version: candidate.version.trim(), platforms };
}

const VIEWER_DOWNLOAD_GROUPS: ReadonlyArray<{
  key: string;
  platform: OperatorPlatform;
  label: string;
  manifestKeys: readonly string[];
}> = [
  { key: "windows-amd64", platform: "windows", label: "Windows (x64)", manifestKeys: ["windows-amd64"] },
  { key: "linux-amd64", platform: "linux", label: "Linux (amd64)", manifestKeys: ["linux-amd64"] },
  { key: "linux-arm64", platform: "linux", label: "Linux (arm64)", manifestKeys: ["linux-arm64"] },
  {
    key: "macos-universal",
    platform: "macos",
    label: "macOS (Intel + Apple Silicon)",
    manifestKeys: ["darwin-amd64", "darwin-arm64"],
  },
];

/** Builds platform-specific viewer download links from a parsed manifest. */
export function viewerDownloadsFromManifest(manifest: GovncManifestV2 | null | undefined): GovncViewerDownload[] {
  if (!manifest) return [];
  const version = encodeURIComponent(manifest.version);
  const downloads: GovncViewerDownload[] = [];
  for (const group of VIEWER_DOWNLOAD_GROUPS) {
    for (const manifestKey of group.manifestKeys) {
      const artifact = manifest.platforms[manifestKey]?.client;
      if (!artifact) continue;
      downloads.push({
        key: group.key,
        platform: group.platform,
        label: group.label,
        url: `/govnc/${encodeURIComponent(artifact.file)}?v=${version}`,
        filename: artifact.file,
      });
      break;
    }
  }
  return downloads;
}

/** Detects the operator workstation platform from browser hints. */
export function detectOperatorPlatform(hints?: { platform?: string; userAgent?: string }): OperatorPlatform {
  const platform = (
    hints?.platform ??
    (typeof navigator !== "undefined" ? navigator.platform : "")
  ).toLowerCase();
  const userAgent = (
    hints?.userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent : "")
  ).toLowerCase();
  if (platform.includes("mac") || userAgent.includes("mac os") || userAgent.includes("macintosh")) return "macos";
  if (platform.includes("win") || userAgent.includes("windows")) return "windows";
  if (platform.includes("linux") || platform.includes("x11") || userAgent.includes("linux")) return "linux";
  return "other";
}

/** Viewer executable name used in copy-and-run troubleshooting commands. */
export function viewerCommandName(platform: OperatorPlatform): string {
  return platform === "windows" ? "GoVNC.exe" : "govnc";
}
