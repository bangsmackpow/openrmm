#!/usr/bin/env node
/**
 * Builds the cross-platform Go agent binaries and stages them (plus SHA-256
 * files and signed manifests) as static downloads served by the Worker:
 *   /download/rmm-agent.exe + .sha256 + legacy rmm-agent.json (Windows agents <= current)
 *   /download/rmm-agent-<goos>-<goarch> + .sha256
 *   /download/rmm-agent-manifest-v2.json (signed per-platform manifest for new updaters)
 *
 * Generated files under apps/web/public/download are gitignored and rebuilt on
 * every dev/deploy run. Authenticode / platform signing is applied through an
 * optional RMM_ARTIFACT_SIGN_COMMAND hook before hashes and manifests are
 * written; see docs/milestone-5-rollout.md. Without the hook the artifacts are
 * unsigned and clearly treated as a pre-signing build.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runArtifactHook } from "./artifact-hooks.mjs";
import { agentManifestPayload, agentManifestV2Payload, signPayload } from "./signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_DIR = path.join(ROOT, "agent");
const STAGE_DIR = path.join(ROOT, "apps", "web", "public", "download");
const MANIFEST_FILE = path.join(STAGE_DIR, "rmm-agent.json");
const MANIFEST_V2_FILE = path.join(STAGE_DIR, "rmm-agent-manifest-v2.json");
const AGENT_SOURCE = path.join(AGENT_DIR, "internal", "agent", "agent.go");

const TARGETS = [
  { platform: "windows-amd64", goos: "windows", goarch: "amd64", file: "rmm-agent.exe", legacy: true },
  { platform: "linux-amd64", goos: "linux", goarch: "amd64", file: "rmm-agent-linux-amd64" },
  { platform: "linux-arm64", goos: "linux", goarch: "arm64", file: "rmm-agent-linux-arm64" },
  { platform: "darwin-amd64", goos: "darwin", goarch: "amd64", file: "rmm-agent-darwin-amd64" },
  { platform: "darwin-arm64", goos: "darwin", goarch: "arm64", file: "rmm-agent-darwin-arm64" },
];

const goBin = process.env.GO_BIN ?? "go";
fs.mkdirSync(STAGE_DIR, { recursive: true });

const agentSource = fs.readFileSync(AGENT_SOURCE, "utf8");
const versionMatch = agentSource.match(/const AgentVersion = "([^"]+)"/);
if (!versionMatch) {
  throw new Error(`Could not find AgentVersion in ${AGENT_SOURCE}`);
}
const version = versionMatch[1];

const platforms = {};
const digests = {};
for (const target of TARGETS) {
  const outPath = path.join(STAGE_DIR, target.file);
  console.log(`Building ${target.platform} agent →`, path.relative(ROOT, outPath));
  const result = spawnSync(
    goBin,
    ["build", "-trimpath", "-ldflags", "-s -w", "-o", outPath, "./cmd/rmm-agent"],
    {
      cwd: AGENT_DIR,
      stdio: "inherit",
      env: { ...process.env, GOOS: target.goos, GOARCH: target.goarch, CGO_ENABLED: "0" },
    },
  );
  if (result.error) {
    console.error(`Could not run Go (${goBin}). Install Go 1.26+ or set GO_BIN.`);
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
  runArtifactHook("RMM_ARTIFACT_SIGN_COMMAND", {
    kind: "agent",
    version,
    platform: target.platform,
    goos: target.goos,
    goarch: target.goarch,
    file: outPath,
  });
  const bytes = fs.readFileSync(outPath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  fs.writeFileSync(`${outPath}.sha256`, `${digest}  ${target.file}\n`, "utf8");
  platforms[target.platform] = { file: target.file, sha256: digest, size: bytes.length };
  digests[target.platform] = digest;
}

// Legacy Windows manifest for existing deployed agents (keeps exact v1 payload/path).
const windows = platforms["windows-amd64"];
const legacyManifest = {
  version,
  sha256: windows.sha256,
  size: windows.size,
  signature: signPayload(agentManifestPayload(version, windows.sha256, windows.size)),
};
fs.writeFileSync(MANIFEST_FILE, `${JSON.stringify(legacyManifest, null, 2)}\n`, "utf8");

// Platform-aware manifest for new/updating agents on Windows, Linux and macOS.
const manifestV2 = {
  schema: 2,
  version,
  platforms,
  signature: signPayload(agentManifestV2Payload(version, platforms)),
};
fs.writeFileSync(MANIFEST_V2_FILE, `${JSON.stringify(manifestV2, null, 2)}\n`, "utf8");

console.log(
  `Staged agent ${version} for ${TARGETS.map((target) => target.platform).join(", ")} · windows sha256 ${digests["windows-amd64"]}`,
);
