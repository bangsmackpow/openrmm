import { describe, expect, it } from "vitest";
import { isSealedText, openText, sealText } from "./data-crypto";

const env = { DATA_ENCRYPTION_KEY: "test-key-material-for-aes-gcm" } as Env;
const noKey = {} as Env;

describe("data-crypto", () => {
  it("seals and opens text with AES-GCM and leaves legacy plaintext readable", async () => {
    const plaintext = "line one\nline two ünïcødé";
    const sealed = await sealText(env, plaintext);
    expect(isSealedText(sealed)).toBe(true);
    expect(sealed).not.toContain("line one");
    expect(await openText(env, sealed)).toBe(plaintext);
    // Sealing an already sealed value is a no-op.
    expect(await sealText(env, sealed)).toBe(sealed);
    expect(await openText(env, "legacy plaintext")).toBe("legacy plaintext");
  });

  it("returns plaintext unchanged when no key is configured", async () => {
    expect(await sealText(noKey, "plain")).toBe("plain");
    expect(await openText(noKey, "plain")).toBe("plain");
    const sealed = await sealText(env, "secret");
    expect(await openText(noKey, sealed)).toContain("DATA_ENCRYPTION_KEY");
  });

  it("fails closed on tampered or wrong-key ciphertext", async () => {
    const sealed = await sealText(env, "secret");
    const wrongKey = { DATA_ENCRYPTION_KEY: "a-different-key" } as Env;
    expect(await openText(wrongKey, sealed)).toBe("[Unable to decrypt stored output.]");
    expect(await openText(env, `${sealed.slice(0, -4)}AAAA`)).toBe("[Unable to decrypt stored output.]");
  });
});
