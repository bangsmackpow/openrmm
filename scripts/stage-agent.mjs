#!/usr/bin/env node
/**
 * Builds the Windows x64 Go agent and stages it (plus a SHA-256 file) as a
 * static download served by the Worker at /download/rmm-agent.exe.
 *
 * Generated files under apps/web/public/download are gitignored and rebuilt on
 * every dev/deploy run. Authenticode signing is not applied yet; when a signing
 * certificate is available, sign the staged binary here before deploy.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentManifestPayload, signPayload } from "./signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_DIR = path.join(ROOT, "agent");
const STAGE_DIR = path.join(ROOT, "apps", "web", "public", "download");
const OUT_EXE = path.join(STAGE_DIR, "rmm-agent.exe");
const HASH_FILE = `${OUT_EXE}.sha256`;
const MANIFEST_FILE = path.join(STAGE_DIR, "rmm-agent.json");
const AGENT_SOURCE = path.join(AGENT_DIR, "internal", "agent", "agent.go");

const goBin = process.env.GO_BIN ?? "go";
fs.mkdirSync(STAGE_DIR, { recursive: true });

console.log("Building Windows x64 agent →", path.relative(ROOT, OUT_EXE));
const result = spawnSync(
  goBin,
  ["build", "-trimpath", "-ldflags", "-s -w", "-o", OUT_EXE, "./cmd/rmm-agent"],
  {
    cwd: AGENT_DIR,
    stdio: "inherit",
    env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" },
  },
);

if (result.error) {
  console.error(`Could not run Go (${goBin}). Install Go 1.26+ or set GO_BIN.`);
  throw result.error;
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const bytes = fs.readFileSync(OUT_EXE);
const digest = createHash("sha256").update(bytes).digest("hex");
fs.writeFileSync(HASH_FILE, `${digest}  rmm-agent.exe\n`, "utf8");

// The agent auto-updater polls this small manifest to discover a newer build.
const agentSource = fs.readFileSync(AGENT_SOURCE, "utf8");
const versionMatch = agentSource.match(/const AgentVersion = "([^"]+)"/);
if (!versionMatch) {
  throw new Error(`Could not find AgentVersion in ${AGENT_SOURCE}`);
}
const version = versionMatch[1];
const manifest = {
  version,
  sha256: digest,
  size: bytes.length,
  signature: signPayload(agentManifestPayload(version, digest, bytes.length)),
};
fs.writeFileSync(MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Staged agent ${version}: ${(bytes.length / 1024 / 1024).toFixed(2)} MiB · sha256 ${digest}`);
