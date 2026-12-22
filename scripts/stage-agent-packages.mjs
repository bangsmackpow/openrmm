#!/usr/bin/env node
/**
 * Stages prebuilt native agent packages (.deb/.rpm/.pkg) under
 * public/download/packages and writes a signed index at
 * public/download/rmm-agent-packages.json.
 *
 * Source precedence:
 *   1. RMM_AGENT_PACKAGES_DIR
 *   2. .local/agent-packages/<version>/
 *   3. dist/linux + dist/darwin build outputs
 *
 * When no package source is found the script removes any stale staged package
 * output and exits 0 unless RMM_REQUIRE_AGENT_PACKAGES=1 is set. When any
 * source package is present, all expected packages must be present.
 *
 * Optional RMM_ARTIFACT_SIGN_COMMAND runs for each package before hashing.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runArtifactHook } from "./artifact-hooks.mjs";
import { agentPackageManifestPayload, signPayload } from "./signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_DIR = path.join(ROOT, "agent");
const STAGE_DIR = process.env.RMM_AGENT_STAGE_DIR
  ? path.resolve(process.env.RMM_AGENT_STAGE_DIR)
  : path.join(ROOT, "apps", "web", "public", "download");
const PACKAGE_DIR = path.join(STAGE_DIR, "packages");
const MANIFEST_FILE = path.join(STAGE_DIR, "rmm-agent-packages.json");

const agentSource = fs.readFileSync(path.join(AGENT_DIR, "internal", "agent", "agent.go"), "utf8");
const versionMatch = agentSource.match(/const AgentVersion = "([^"]+)"/);
if (!versionMatch) throw new Error("Could not find AgentVersion in agent/internal/agent/agent.go");
const version = versionMatch[1];

const PACKAGES = [
  {
    key: "linux-amd64-deb",
    platform: "linux-amd64",
    kind: "deb",
    goos: "linux",
    goarch: "amd64",
    file: `openrmm-agent-${version}-amd64.deb`,
  },
  {
    key: "linux-amd64-rpm",
    platform: "linux-amd64",
    kind: "rpm",
    goos: "linux",
    goarch: "amd64",
    file: `openrmm-agent-${version}-amd64.rpm`,
  },
  {
    key: "linux-arm64-deb",
    platform: "linux-arm64",
    kind: "deb",
    goos: "linux",
    goarch: "arm64",
    file: `openrmm-agent-${version}-arm64.deb`,
  },
  {
    key: "linux-arm64-rpm",
    platform: "linux-arm64",
    kind: "rpm",
    goos: "linux",
    goarch: "arm64",
    file: `openrmm-agent-${version}-arm64.rpm`,
  },
  {
    key: "darwin-universal-pkg",
    platform: "darwin-universal",
    kind: "pkg",
    goos: "darwin",
    goarch: "universal",
    file: `OpenRMMAgent-${version}-universal.pkg`,
  },
];

function removeStalePackages() {
  fs.rmSync(MANIFEST_FILE, { force: true });
  fs.rmSync(PACKAGE_DIR, { recursive: true, force: true });
}

function candidateDirs() {
  if (process.env.RMM_AGENT_PACKAGES_DIR) {
    return [path.resolve(process.env.RMM_AGENT_PACKAGES_DIR)];
  }
  return [
    path.join(ROOT, ".local", "agent-packages", version),
    path.join(ROOT, "dist", "linux"),
    path.join(ROOT, "dist", "darwin"),
  ];
}

function resolveSourceDir() {
  for (const dir of candidateDirs()) {
    if (!fs.existsSync(dir)) continue;
    if (PACKAGES.some((pkg) => fs.existsSync(path.join(dir, pkg.file)))) return dir;
  }
  return null;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const sourceDir = resolveSourceDir();
const sources = new Map();
if (sourceDir) {
  for (const pkg of PACKAGES) {
    const source = path.join(sourceDir, pkg.file);
    if (fs.existsSync(source) && fs.statSync(source).isFile()) sources.set(pkg.key, source);
  }
}

if (sources.size === 0) {
  removeStalePackages();
  if (process.env.RMM_REQUIRE_AGENT_PACKAGES === "1") {
    throw new Error(
      `No native agent packages found for ${version}; expected ${PACKAGES.map((pkg) => pkg.file).join(", ")}`,
    );
  }
  console.log(`No native agent packages staged for ${version} (pre-package build).`);
  process.exit(0);
}

const missing = PACKAGES.filter((pkg) => !sources.has(pkg.key));
if (missing.length > 0) {
  throw new Error(
    `Incomplete native agent package set for ${version}; missing: ${missing.map((pkg) => pkg.file).join(", ")}`,
  );
}

fs.rmSync(PACKAGE_DIR, { recursive: true, force: true });
fs.mkdirSync(PACKAGE_DIR, { recursive: true });

const packages = {};
for (const pkg of PACKAGES) {
  const source = sources.get(pkg.key);
  runArtifactHook("RMM_ARTIFACT_SIGN_COMMAND", {
    kind: "agent-package",
    version,
    platform: pkg.platform,
    goos: pkg.goos,
    goarch: pkg.goarch,
    file: source,
  });
  const bytes = fs.readFileSync(source);
  if (bytes.length === 0) throw new Error(`Native agent package is empty: ${source}`);
  const digest = sha256(bytes);
  const target = path.join(PACKAGE_DIR, pkg.file);
  fs.writeFileSync(target, bytes);
  fs.writeFileSync(`${target}.sha256`, `${digest}  ${pkg.file}\n`, "utf8");
  packages[pkg.key] = {
    platform: pkg.platform,
    kind: pkg.kind,
    file: pkg.file,
    sha256: digest,
    size: bytes.length,
  };
}

const manifest = {
  schema: 1,
  version,
  packages,
  signature: signPayload(agentPackageManifestPayload(version, packages)),
};
fs.writeFileSync(MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Staged ${PACKAGES.length} native agent packages for ${version} into ${PACKAGE_DIR}`);
