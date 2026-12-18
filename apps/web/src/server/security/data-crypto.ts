import { rowToJobView, type JobRow } from "#/server/gateway/shared";
import type { JobView } from "@rmm/protocol";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PREFIX = "enc:v1:";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function importDataKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export function isSealedText(value: string | null | undefined): boolean {
  return Boolean(value && value.startsWith(PREFIX));
}

/**
 * Application-level AES-256-GCM encryption for sensitive job text stored in
 * D1/R2. Prefixes ciphertext with `enc:v1:` so legacy plaintext rows remain
 * readable and can be incrementally rewritten. When no key is configured the
 * value is returned unchanged (for local/legacy installs).
 */
export async function sealText(env: Env, value: string): Promise<string> {
  const secret = env.DATA_ENCRYPTION_KEY?.trim();
  if (!secret) return value;
  if (isSealedText(value)) return value;
  const key = await importDataKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(value)),
  );
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.length);
  return `${PREFIX}${bytesToBase64(combined)}`;
}

export async function openText(env: Env, value: string): Promise<string> {
  if (!isSealedText(value)) return value;
  const secret = env.DATA_ENCRYPTION_KEY?.trim();
  if (!secret) return "[Encrypted output: DATA_ENCRYPTION_KEY is not configured.]";
  try {
    const combined = base64ToBytes(value.slice(PREFIX.length));
    if (combined.length <= 12) throw new Error("ciphertext too short");
    const key = await importDataKey(secret);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: combined.slice(0, 12) },
      key,
      combined.slice(12) as unknown as BufferSource,
    );
    return decoder.decode(plaintext);
  } catch (error) {
    console.warn("Failed to decrypt sealed data", error);
    return "[Unable to decrypt stored output.]";
  }
}

export async function decryptJobRow(env: Env, row: JobRow): Promise<JobView> {
  const view = rowToJobView(row);
  if (view.script) view.script = await openText(env, view.script);
  if (view.output) view.output = await openText(env, view.output);
  return view;
}
