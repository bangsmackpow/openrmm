import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY_PATH = process.env.RMM_SIGNING_KEY_FILE ?? path.join(ROOT, ".local", "artifact-signing.key");
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function loadSeed() {
  const raw =
    process.env.RMM_SIGNING_PRIVATE_KEY?.trim() ||
    (fs.existsSync(KEY_PATH) ? fs.readFileSync(KEY_PATH, "utf8").trim() : "");
  if (!raw) {
    throw new Error(
      `Missing Ed25519 signing key. Set RMM_SIGNING_PRIVATE_KEY or create ${KEY_PATH} with a base64 32-byte seed.`,
    );
  }
  let seed;
  try {
    seed = Buffer.from(raw, "base64");
  } catch {
    throw new Error("RMM signing key is not valid base64.");
  }
  if (seed.length !== 32) throw new Error(`RMM signing key must decode to 32 bytes (got ${seed.length}).`);
  return seed;
}

export function signingPublicKeyBase64() {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, loadSeed()]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return spki.subarray(spki.length - 32).toString("base64");
}

/** Returns a standard-base64 Ed25519 signature over the UTF-8 payload. */
export function signPayload(payload) {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, loadSeed()]),
    format: "der",
    type: "pkcs8",
  });
  return sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64");
}

export function agentManifestPayload(version, sha256, size) {
  return `rmm-agent-manifest-v1\n${version}\n${sha256}\n${size}`;
}

/** Platform-aware agent manifest; keys are sorted so signer/verifier match. */
export function agentManifestV2Payload(version, platforms) {
  const lines = ["rmm-agent-manifest-v2", version];
  for (const key of Object.keys(platforms).sort()) {
    const entry = platforms[key];
    lines.push(key, entry.file, entry.sha256, String(entry.size));
  }
  return lines.join("\n");
}

/** Signed index of staged native agent packages (.deb/.rpm/.pkg). */
export function agentPackageManifestPayload(version, packages) {
  const lines = ["rmm-agent-packages-v1", version];
  for (const key of Object.keys(packages).sort()) {
    const entry = packages[key];
    lines.push(key, entry.platform, entry.kind, entry.file, entry.sha256, String(entry.size));
  }
  return lines.join("\n");
}

export function govncManifestPayload(version, serverFile, serverSha256, serverSize) {
  return `rmm-govnc-manifest-v1\n${version}\n${serverFile}\n${serverSha256}\n${serverSize}`;
}

/**
 * Platform-aware GoVNC manifest payload. Platform keys are sorted so the
 * signer and every verifier construct the exact same byte sequence.
 */
export function govncManifestV2Payload(version, platforms) {
  const lines = ["rmm-govnc-manifest-v2", version];
  for (const key of Object.keys(platforms).sort()) {
    const entry = platforms[key];
    lines.push(
      key,
      entry.client.file,
      entry.client.sha256,
      String(entry.client.size),
      entry.server.file,
      entry.server.sha256,
      String(entry.server.size),
    );
  }
  return lines.join("\n");
}
