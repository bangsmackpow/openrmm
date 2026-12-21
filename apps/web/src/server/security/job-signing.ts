import nacl from "tweetnacl";
import type { ProtocolJob } from "@rmm/protocol";

const encoder = new TextEncoder();

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value.trim());
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Canonical payload signed for a pushed job. Keep in exact sync with
 * agent/internal/signing/signing.go JobPayload.
 */
export function jobSigningPayload(job: ProtocolJob): string {
  return [
    "rmm-job-v1",
    job.id,
    job.tenantId,
    job.deviceId,
    job.kind,
    job.engine,
    String(job.timeoutSeconds),
    job.createdAt,
    job.script,
  ].join("\n");
}

export function jobSigningKeyPair(env: Env): nacl.SignKeyPair {
  const raw = env.JOB_SIGNING_PRIVATE_KEY?.trim();
  if (!raw) {
    throw new Error("JOB_SIGNING_PRIVATE_KEY is not configured; refusing to dispatch unsigned jobs.");
  }
  const seed = decodeBase64(raw);
  if (seed.length !== nacl.sign.seedLength) {
    throw new Error(`JOB_SIGNING_PRIVATE_KEY must decode to ${nacl.sign.seedLength} bytes (got ${seed.length}).`);
  }
  return nacl.sign.keyPair.fromSeed(seed);
}

/** Derived Ed25519 public key for the configured job signing secret. Useful
 * for health diagnostics; it must match the key embedded in agent 0.11.0+. */
export function jobSigningPublicKey(env: Env): string | null {
  try {
    return encodeBase64(jobSigningKeyPair(env).publicKey);
  } catch {
    return null;
  }
}

export function signJob(env: Env, job: ProtocolJob): string {
  const keyPair = jobSigningKeyPair(env);
  const signature = nacl.sign.detached(encoder.encode(jobSigningPayload(job)), keyPair.secretKey);
  return encodeBase64(signature);
}
