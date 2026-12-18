import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import type { ProtocolJob } from "@rmm/protocol";
import { jobSigningPayload, signJob } from "./job-signing";

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const seed = new Uint8Array(32).fill(7);
const env = { JOB_SIGNING_PRIVATE_KEY: base64(seed) } as Env;
const job: ProtocolJob = {
  id: "job_1",
  tenantId: "tenant_1",
  deviceId: "dev_1",
  kind: "command",
  engine: "auto",
  script: "Write-Output 'héllo'\r\nWrite-Output 2",
  timeoutSeconds: 120,
  createdAt: "2026-12-18T00:00:00.000Z",
};

describe("job signing", () => {
  it("uses the canonical payload order shared with the Go agent", () => {
    expect(jobSigningPayload(job)).toBe(
      "rmm-job-v1\njob_1\ntenant_1\ndev_1\ncommand\nauto\n120\n2026-12-18T00:00:00.000Z\nWrite-Output 'héllo'\r\nWrite-Output 2",
    );
  });

  it("produces an Ed25519 signature verifiable by the agent public key", () => {
    const signature = signJob(env, job);
    const keyPair = nacl.sign.keyPair.fromSeed(seed);
    expect(signature).toBe(base64(nacl.sign.detached(new TextEncoder().encode(jobSigningPayload(job)), keyPair.secretKey)));
    const signatureBytes = new Uint8Array(Buffer.from(signature, "base64"));
    expect(nacl.sign.detached.verify(new TextEncoder().encode(jobSigningPayload(job)), signatureBytes, keyPair.publicKey)).toBe(true);
    expect(nacl.sign.detached.verify(new TextEncoder().encode(jobSigningPayload({ ...job, script: "evil" })), signatureBytes, keyPair.publicKey)).toBe(false);
  });

  it("refuses to sign when the signing key is missing", () => {
    expect(() => signJob({} as Env, job)).toThrow("JOB_SIGNING_PRIVATE_KEY");
  });
});
