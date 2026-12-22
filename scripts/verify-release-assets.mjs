#!/usr/bin/env node
/**
 * Verifies the staged agent and GoVNC manifests/signatures and every artifact
 * they reference. Run after `pnpm stage:agent` / `pnpm stage:govnc` and before
 * deploying or promoting a release.
 *
 * Usage: node scripts/verify-release-assets.mjs [public-dir]
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentManifestPayload,
  agentManifestV2Payload,
  agentPackageManifestPayload,
  govncManifestPayload,
  govncManifestV2Payload,
} from "./signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.resolve(process.argv[2] ?? path.join(ROOT, "apps", "web", "public"));
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function loadPublicKey() {
  const source = fs.readFileSync(path.join(ROOT, "agent", "internal", "signing", "signing.go"), "utf8");
  const match = source.match(/const PublicKeyBase64 = "([^"]+)"/);
  if (!match) throw new Error("Could not find PublicKeyBase64 in agent/internal/signing/signing.go");
  const raw = Buffer.from(match[1], "base64");
  if (raw.length !== 32) throw new Error(`Embedded signing public key must be 32 bytes (got ${raw.length})`);
  return createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJson(file, label) {
  if (!fs.existsSync(file)) throw new Error(`Missing ${label}: ${file}`);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Invalid ${label} JSON (${file}): ${error.message}`);
  }
}

function verifyManifest(publicKey, label, payload, signature) {
  if (typeof signature !== "string" || !signature.trim()) {
    throw new Error(`${label} has no signature`);
  }
  const ok = verify(null, Buffer.from(payload, "utf8"), publicKey, Buffer.from(signature, "base64"));
  if (!ok) throw new Error(`${label} signature verification failed`);
}

function safeFilename(file, label) {
  if (
    typeof file !== "string" ||
    !file ||
    file === "." ||
    file === ".." ||
    path.basename(file) !== file ||
    file.includes("/") ||
    file.includes("\\")
  ) {
    throw new Error(`${label} has an unsafe artifact filename: ${String(file)}`);
  }
  return file;
}

function verifyArtifact(dir, artifact, label) {
  const file = safeFilename(artifact?.file, label);
  if (typeof artifact.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(artifact.sha256)) {
    throw new Error(`${label} has an invalid sha256`);
  }
  if (!Number.isInteger(artifact.size) || artifact.size <= 0) {
    throw new Error(`${label} has an invalid size`);
  }
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) throw new Error(`${label} artifact is missing: ${full}`);
  const bytes = fs.readFileSync(full);
  if (bytes.length !== artifact.size) {
    throw new Error(`${label} size mismatch for ${file} (got ${bytes.length}, expected ${artifact.size})`);
  }
  const digest = sha256(bytes);
  if (digest !== artifact.sha256.toLowerCase()) {
    throw new Error(`${label} sha256 mismatch for ${file} (got ${digest}, expected ${artifact.sha256})`);
  }
}

function verifyAgentAssets(publicKey) {
  const downloadDir = path.join(PUBLIC_DIR, "download");
  const agentSource = fs.readFileSync(path.join(ROOT, "agent", "internal", "agent", "agent.go"), "utf8");
  const versionMatch = agentSource.match(/const AgentVersion = "([^"]+)"/);
  if (!versionMatch) throw new Error("Could not find AgentVersion in agent/internal/agent/agent.go");
  const agentVersion = versionMatch[1];

  const legacy = readJson(path.join(downloadDir, "rmm-agent.json"), "legacy agent manifest");
  if (legacy.version !== agentVersion) {
    throw new Error(`Legacy agent manifest version ${legacy.version} does not match AgentVersion ${agentVersion}`);
  }
  verifyManifest(
    publicKey,
    "legacy agent manifest",
    agentManifestPayload(legacy.version, legacy.sha256, legacy.size),
    legacy.signature,
  );
  verifyArtifact(
    downloadDir,
    { file: "rmm-agent.exe", sha256: legacy.sha256, size: legacy.size },
    "legacy Windows agent",
  );

  const v2 = readJson(path.join(downloadDir, "rmm-agent-manifest-v2.json"), "agent manifest-v2");
  if (v2.schema !== 2) throw new Error(`Agent manifest-v2 schema must be 2 (got ${v2.schema})`);
  if (v2.version !== agentVersion) {
    throw new Error(`Agent manifest-v2 version ${v2.version} does not match AgentVersion ${agentVersion}`);
  }
  if (!v2.platforms || typeof v2.platforms !== "object" || Object.keys(v2.platforms).length === 0) {
    throw new Error("Agent manifest-v2 has no platform entries");
  }
  verifyManifest(publicKey, "agent manifest-v2", agentManifestV2Payload(v2.version, v2.platforms), v2.signature);
  for (const [platform, artifact] of Object.entries(v2.platforms)) {
    verifyArtifact(downloadDir, artifact, `agent ${platform}`);
  }
  console.log(`Verified agent ${agentVersion} manifests and ${Object.keys(v2.platforms).length + 1} artifacts`);

  const packageManifestPath = path.join(downloadDir, "rmm-agent-packages.json");
  const packageDir = path.join(downloadDir, "packages");
  if (!fs.existsSync(packageManifestPath)) {
    if (process.env.RMM_REQUIRE_AGENT_PACKAGES === "1") {
      throw new Error(`Missing native agent package manifest: ${packageManifestPath}`);
    }
    console.log("Native agent package manifest not staged (pre-package build)");
    return;
  }
  const packageManifest = readJson(packageManifestPath, "agent package manifest");
  if (packageManifest.schema !== 1) {
    throw new Error(`Agent package manifest schema must be 1 (got ${packageManifest.schema})`);
  }
  if (packageManifest.version !== agentVersion) {
    throw new Error(
      `Agent package manifest version ${packageManifest.version} does not match AgentVersion ${agentVersion}`,
    );
  }
  if (!packageManifest.packages || typeof packageManifest.packages !== "object") {
    throw new Error("Agent package manifest has no packages");
  }
  const expectedPackageKeys = [
    "linux-amd64-deb",
    "linux-amd64-rpm",
    "linux-arm64-deb",
    "linux-arm64-rpm",
    "darwin-universal-pkg",
  ];
  const missingPackageKeys = expectedPackageKeys.filter((key) => !packageManifest.packages[key]);
  if (missingPackageKeys.length > 0) {
    throw new Error(`Agent package manifest is missing entries: ${missingPackageKeys.join(", ")}`);
  }
  verifyManifest(
    publicKey,
    "agent package manifest",
    agentPackageManifestPayload(packageManifest.version, packageManifest.packages),
    packageManifest.signature,
  );
  for (const [key, artifact] of Object.entries(packageManifest.packages)) {
    verifyArtifact(packageDir, artifact, `agent package ${key}`);
  }
  console.log(`Verified agent ${agentVersion} package manifest and ${Object.keys(packageManifest.packages).length} packages`);
}

function verifyGovncAssets(publicKey) {
  const govncDir = path.join(PUBLIC_DIR, "govnc");
  const pin = readJson(path.join(ROOT, "scripts", "govnc-release.json"), "GoVNC release pin");

  const legacy = readJson(path.join(govncDir, "manifest.json"), "legacy GoVNC manifest");
  if (legacy.version !== pin.version) {
    throw new Error(`Legacy GoVNC manifest version ${legacy.version} does not match pin ${pin.version}`);
  }
  verifyManifest(
    publicKey,
    "legacy GoVNC manifest",
    govncManifestPayload(legacy.version, legacy.server.file, legacy.server.sha256, legacy.server.size),
    legacy.signature,
  );
  verifyArtifact(govncDir, legacy.client, "legacy GoVNC client");
  verifyArtifact(govncDir, legacy.server, "legacy GoVNC server");

  const v2 = readJson(path.join(govncDir, "manifest-v2.json"), "GoVNC manifest-v2");
  if (v2.schema !== 2) throw new Error(`GoVNC manifest-v2 schema must be 2 (got ${v2.schema})`);
  if (v2.version !== pin.version) {
    throw new Error(`GoVNC manifest-v2 version ${v2.version} does not match pin ${pin.version}`);
  }
  if (!v2.platforms || typeof v2.platforms !== "object" || Object.keys(v2.platforms).length === 0) {
    throw new Error("GoVNC manifest-v2 has no platform entries");
  }
  verifyManifest(publicKey, "GoVNC manifest-v2", govncManifestV2Payload(v2.version, v2.platforms), v2.signature);
  let count = 0;
  for (const [platform, artifacts] of Object.entries(v2.platforms)) {
    verifyArtifact(govncDir, artifacts.client, `GoVNC ${platform} client`);
    verifyArtifact(govncDir, artifacts.server, `GoVNC ${platform} server`);
    count += 2;
  }
  if (v2.viewers !== undefined) {
    if (!Array.isArray(v2.viewers)) throw new Error("GoVNC manifest-v2 viewers must be an array");
    const seen = new Set();
    for (const viewer of v2.viewers) {
      if (!viewer || typeof viewer.key !== "string" || !viewer.key || seen.has(viewer.key)) {
        throw new Error("GoVNC manifest-v2 has an invalid or duplicate viewer key");
      }
      seen.add(viewer.key);
      verifyArtifact(govncDir, viewer, `GoVNC viewer ${viewer.key}`);
      count += 1;
    }
  }
  console.log(`Verified GoVNC ${pin.version} manifests and ${count} artifacts`);
}

try {
  const publicKey = loadPublicKey();
  verifyAgentAssets(publicKey);
  verifyGovncAssets(publicKey);
} catch (error) {
  console.error(`Release asset verification failed: ${error.message}`);
  process.exit(1);
}
