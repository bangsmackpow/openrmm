#!/usr/bin/env node
/**
 * Stages a pinned GoVNC release into the Worker's static assets and writes
 * signed manifests.
 *
 * Source precedence:
 *   1. GOVNC_RELEASE_DIR (directory containing a GoVNC release manifest or files)
 *   2. .local/govnc-release/<version>/
 *   3. legacy local build output: govnc/dist or ../govnc/dist (Windows only)
 *
 * A GoVNC release directory can contain `govnc-release-manifest.json` emitted by
 * the govnc GitHub Actions release workflow. Without it, the legacy Windows
 * dist layout (GoVNC.exe + GoVNCServer.exe) is accepted.
 *
 * Outputs:
 *   - /govnc/manifest.json      legacy v1 Windows manifest for agents <= 0.15
 *   - /govnc/manifest-v2.json   signed per-platform manifest for newer agents
 *   - client/server/package files referenced by those manifests
 *
 * For macOS, the release's `serverApp` zip (OpenRMMRemote.app with the server
 * and Swift helper) is used as the signed `server` artifact so the agent can
 * verify and extract the complete helper bundle to a stable app path.
 *
 * The signed manifest-v2 payload is unchanged for agent compatibility. An
 * additional unsigned `viewers` list points the portal at packaged viewer
 * downloads (.deb/.rpm/GoVNC.app zip/MSI) when the release provides them;
 * agents ignore unknown fields, while older manifests fall back to clients.
 *
 * Optional RMM_ARTIFACT_VERIFY_COMMAND runs on every source artifact before
 * hashing and staging (for example signtool verify, codesign --verify, gpg
 * --verify), and fails the staging run when verification fails.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runArtifactHook } from "./artifact-hooks.mjs";
import { govncManifestPayload, govncManifestV2Payload, signPayload } from "./signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEST = process.env.GOVNC_STAGE_DIR
  ? path.resolve(process.env.GOVNC_STAGE_DIR)
  : path.join(ROOT, "apps", "web", "public", "govnc");
const PIN = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "govnc-release.json"), "utf8"));
const version = process.env.GOVNC_RELEASE_VERSION?.trim() || PIN.version;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertPortalVersionMatches() {
  if (version !== PIN.version) return; // Allow fixture/dry-run overrides.
  const source = path.join(ROOT, "apps", "web", "src", "lib", "govnc.ts");
  if (!fs.existsSync(source)) return;
  const match = fs.readFileSync(source, "utf8").match(/export const GOVNC_VERSION = "([^"]+)";/);
  if (!match) {
    throw new Error("Could not find GOVNC_VERSION in apps/web/src/lib/govnc.ts");
  }
  if (match[1] !== version) {
    throw new Error(
      `GoVNC pin is ${version} but apps/web/src/lib/govnc.ts has GOVNC_VERSION=${match[1]}. ` +
        "Update the portal fallback version before staging this release.",
    );
  }
}

function stageLocalArtifact(filename, label, platform) {
  const full = path.join(sourceDir(), filename);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing GoVNC artifact ${full}`);
  }
  const bytes = fs.readFileSync(full);
  const artifact = { file: filename, sha256: sha256(bytes), size: bytes.length };
  runArtifactHook("RMM_ARTIFACT_VERIFY_COMMAND", {
    kind: "govnc",
    version,
    platform,
    file: full,
  });
  writeStaged(filename, bytes);
  return artifact;
}

let resolvedSource = null;
function sourceDir() {
  if (resolvedSource) return resolvedSource;
  const candidates = [];
  if (process.env.GOVNC_RELEASE_DIR) candidates.push(path.resolve(process.env.GOVNC_RELEASE_DIR));
  candidates.push(path.join(ROOT, ".local", "govnc-release", version));
  candidates.push(path.join(ROOT, "..", "govnc", "dist"));
  candidates.push(path.join(ROOT, "govnc", "dist"));
  resolvedSource = candidates.find((candidate) => fs.existsSync(candidate));
  if (!resolvedSource) {
    throw new Error(
      `No GoVNC release source found. Set GOVNC_RELEASE_DIR or place artifacts in .local/govnc-release/${version}. ` +
        `Tried:\n${candidates.map((entry) => `  - ${entry}`).join("\n")}`,
    );
  }
  return resolvedSource;
}

function normalizeArtifact(entry, label) {
  if (!entry || typeof entry.file !== "string" || typeof entry.sha256 !== "string" || !Number.isInteger(entry.size)) {
    throw new Error(`Invalid ${label} artifact metadata in GoVNC release manifest.`);
  }
  const file = path.basename(entry.file);
  if (file !== entry.file || file === "." || file === "..") {
    throw new Error(`Unsafe ${label} artifact filename: ${entry.file}`);
  }
  return { file, sha256: entry.sha256.toLowerCase(), size: entry.size };
}

function verifyAndStageArtifact(entry, label, platform) {
  const artifact = normalizeArtifact(entry, label);
  const staged = path.join(sourceDir(), artifact.file);
  if (!fs.existsSync(staged)) throw new Error(`Missing GoVNC artifact ${staged}`);
  const bytes = fs.readFileSync(staged);
  if (bytes.length !== artifact.size || sha256(bytes) !== artifact.sha256) {
    throw new Error(`GoVNC artifact hash/size mismatch for ${artifact.file}`);
  }
  runArtifactHook("RMM_ARTIFACT_VERIFY_COMMAND", {
    kind: "govnc",
    version,
    platform,
    file: staged,
  });
  writeStaged(artifact.file, bytes);
  return artifact;
}

function viewerEntry(key, platform, label, artifact) {
  return {
    key,
    platform,
    label,
    file: artifact.file,
    sha256: artifact.sha256,
    size: artifact.size,
  };
}

function appendViewerDownloads(viewers, platform, client, extras, seenMac) {
  if (platform === "windows-amd64") {
    viewers.push(viewerEntry("windows-amd64", "windows", "Windows (x64)", client));
    if (extras.package) {
      viewers.push(viewerEntry("windows-amd64-msi", "windows", "Windows (x64) MSI", extras.package));
    }
    return;
  }
  if (platform.startsWith("linux-")) {
    const arch = platform.slice("linux-".length);
    let added = false;
    if (extras.package) {
      viewers.push(
        viewerEntry(`${platform}-deb`, "linux", `Linux ${arch} (Debian/Ubuntu .deb)`, extras.package),
      );
      added = true;
    }
    if (extras.rpm) {
      viewers.push(viewerEntry(`${platform}-rpm`, "linux", `Linux ${arch} (RHEL/Fedora .rpm)`, extras.rpm));
      added = true;
    }
    if (!added) {
      viewers.push(viewerEntry(platform, "linux", `Linux (${arch}) viewer`, client));
    }
    return;
  }
  if (platform.startsWith("darwin-") && !seenMac.value) {
    const viewer = extras.viewerApp ?? client;
    const label = extras.viewerApp
      ? "macOS (Intel + Apple Silicon) app"
      : "macOS (Intel + Apple Silicon) viewer";
    viewers.push(viewerEntry("macos-universal", "macos", label, viewer));
    seenMac.value = true;
  }
}

const PLATFORM_ORDER = ["windows-amd64", "linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"];

function platformSortKey(platform) {
  const index = PLATFORM_ORDER.indexOf(platform);
  return index >= 0 ? index : PLATFORM_ORDER.length;
}

function loadPlatformArtifacts() {
  const manifestPath = path.join(sourceDir(), "govnc-release-manifest.json");
  if (fs.existsSync(manifestPath)) {
    const release = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (release.version && release.version !== version) {
      throw new Error(
        `GoVNC release manifest version ${release.version} does not match pinned version ${version}. ` +
          `Update scripts/govnc-release.json first.`,
      );
    }
    if (!release.artifacts || Object.keys(release.artifacts).length === 0) {
      throw new Error(`GoVNC release manifest has no platform artifacts: ${manifestPath}`);
    }
    const platforms = {};
    const viewers = [];
    const seenMac = { value: false };
    const ordered = Object.entries(release.artifacts).sort(
      ([left], [right]) => platformSortKey(left) - platformSortKey(right) || left.localeCompare(right),
    );
    for (const [platform, raw] of ordered) {
      if (!/^[a-z0-9]+-[a-z0-9_]+$/.test(platform)) {
        throw new Error(`Invalid GoVNC platform key: ${platform}`);
      }
      const client = verifyAndStageArtifact(raw.client, `${platform} client`, platform);
      const useServerApp = platform.startsWith("darwin-") && Boolean(raw.serverApp);
      const server = verifyAndStageArtifact(
        useServerApp ? raw.serverApp : raw.server,
        `${platform} server`,
        platform,
      );
      platforms[platform] = { client, server };
      const extras = {};
      for (const field of ["package", "rpm", "viewerApp", "serverApp", "serverPackage"]) {
        if (raw[field] && !(field === "serverApp" && useServerApp)) {
          extras[field] = verifyAndStageArtifact(raw[field], `${platform} ${field}`, platform);
        }
      }
      appendViewerDownloads(viewers, platform, client, extras, seenMac);
    }
    return { platforms, viewers };
  }

  // Legacy local Windows dist layout used before GoVNC 2.0 releases.
  const client = stageLocalArtifact("GoVNC.exe", "GoVNC client", "windows-amd64");
  const server = stageLocalArtifact("GoVNCServer.exe", "GoVNC server", "windows-amd64");
  return {
    platforms: {
      "windows-amd64": {
        client,
        server,
      },
    },
    viewers: [],
  };
}

const stagedFiles = new Map();
function writeStaged(filename, bytes) {
  const digest = sha256(bytes);
  const existing = stagedFiles.get(filename);
  if (existing && existing !== digest) {
    throw new Error(`Conflicting GoVNC artifact bytes staged for ${filename}`);
  }
  if (existing) return;
  fs.mkdirSync(DEST, { recursive: true });
  fs.writeFileSync(path.join(DEST, filename), bytes);
  stagedFiles.set(filename, digest);
}

assertPortalVersionMatches();
const { platforms, viewers } = loadPlatformArtifacts();
const windows = platforms["windows-amd64"];
if (!windows) {
  throw new Error("GoVNC release must include windows-amd64 while legacy Windows agents are supported.");
}

// Legacy manifest for deployed agents (<=0.15.0): exact v1 payload/fields.
const legacyManifest = {
  version,
  client: windows.client,
  server: windows.server,
  signature: signPayload(
    govncManifestPayload(version, windows.server.file, windows.server.sha256, windows.server.size),
  ),
};
fs.writeFileSync(path.join(DEST, "manifest.json"), `${JSON.stringify(legacyManifest, null, 2)}\n`, "utf8");

// New platform-aware manifest signed over every client/server pair. The
// optional viewers list is portal download metadata and is intentionally not
// part of the agent signature payload so pre-existing agents keep verifying.
const v2Manifest = {
  schema: 2,
  version,
  platforms,
  ...(viewers.length > 0 ? { viewers } : {}),
  signature: signPayload(govncManifestV2Payload(version, platforms)),
};
fs.writeFileSync(path.join(DEST, "manifest-v2.json"), `${JSON.stringify(v2Manifest, null, 2)}\n`, "utf8");

const platformList = Object.entries(platforms)
  .map(([platform, entry]) => `${platform}=${entry.client.size}/${entry.server.size}B`)
  .join(" ");
console.log(`Staged GoVNC ${version} from ${sourceDir()}: ${platformList}; ${viewers.length} viewer downloads`);
