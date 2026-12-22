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
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

function metaFor(file) {
  const full = path.join(sourceDir(), file);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing GoVNC artifact ${full}`);
  }
  const bytes = fs.readFileSync(full);
  return {
    bytes,
    meta: { file, sha256: sha256(bytes), size: bytes.length },
  };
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
    for (const [platform, raw] of Object.entries(release.artifacts)) {
      if (!/^[a-z0-9]+-[a-z0-9_]+$/.test(platform)) {
        throw new Error(`Invalid GoVNC platform key: ${platform}`);
      }
      const client = normalizeArtifact(raw.client, `${platform} client`);
      const useServerApp = platform.startsWith("darwin-") && Boolean(raw.serverApp);
      const server = normalizeArtifact(useServerApp ? raw.serverApp : raw.server, `${platform} server`);
      for (const artifact of [client, server]) {
        const staged = path.join(sourceDir(), artifact.file);
        if (!fs.existsSync(staged)) throw new Error(`Missing GoVNC artifact ${staged}`);
        const bytes = fs.readFileSync(staged);
        if (bytes.length !== artifact.size || sha256(bytes) !== artifact.sha256) {
          throw new Error(`GoVNC artifact hash/size mismatch for ${artifact.file}`);
        }
        writeStaged(artifact.file, bytes);
      }
      platforms[platform] = { client, server };
      for (const field of ["package", "rpm", "viewerApp", "serverApp", "serverPackage"]) {
        if (raw[field] && !(field === "serverApp" && useServerApp)) {
          const extra = normalizeArtifact(raw[field], `${platform} ${field}`);
          const staged = path.join(sourceDir(), extra.file);
          if (!fs.existsSync(staged)) throw new Error(`Missing GoVNC artifact ${staged}`);
          const bytes = fs.readFileSync(staged);
          if (bytes.length !== extra.size || sha256(bytes) !== extra.sha256) {
            throw new Error(`GoVNC artifact hash/size mismatch for ${extra.file}`);
          }
          writeStaged(extra.file, bytes);
        }
      }
    }
    return platforms;
  }

  // Legacy local Windows dist layout used before GoVNC 2.0 releases.
  const client = metaFor("GoVNC.exe");
  const server = metaFor("GoVNCServer.exe");
  writeStaged("GoVNC.exe", client.bytes);
  writeStaged("GoVNCServer.exe", server.bytes);
  return {
    "windows-amd64": {
      client: client.meta,
      server: server.meta,
    },
  };
}

function writeStaged(filename, bytes) {
  fs.mkdirSync(DEST, { recursive: true });
  fs.writeFileSync(path.join(DEST, filename), bytes);
}

const platforms = loadPlatformArtifacts();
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

// New platform-aware manifest signed over every client/server pair.
const v2Manifest = {
  schema: 2,
  version,
  platforms,
  signature: signPayload(govncManifestV2Payload(version, platforms)),
};
fs.writeFileSync(path.join(DEST, "manifest-v2.json"), `${JSON.stringify(v2Manifest, null, 2)}\n`, "utf8");

const platformList = Object.entries(platforms)
  .map(([platform, entry]) => `${platform}=${entry.client.size}/${entry.server.size}B`)
  .join(" ");
console.log(`Staged GoVNC ${version} from ${sourceDir()}: ${platformList}`);
