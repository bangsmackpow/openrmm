import { describe, expect, it } from "vitest";
import {
  mintRealtimeTicket,
  mintRemoteTicket,
  randomToken,
  sha256Hex,
  timingSafeEqualText,
  verifyRealtimeTicket,
  verifyRemoteTicket,
} from "./crypto";

describe("realtime tickets", () => {
  const secret = "test-secret-that-is-long-enough-for-hmac";

  it("round-trips signed claims", async () => {
    const ticket = await mintRealtimeTicket(secret, { tenantId: "tenant_1", userId: "user_1" }, 300);
    const claims = await verifyRealtimeTicket(secret, ticket);
    expect(claims).not.toBeNull();
    expect(claims?.tenantId).toBe("tenant_1");
    expect(claims?.userId).toBe("user_1");
    expect(claims?.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("rejects a different secret", async () => {
    const ticket = await mintRealtimeTicket(secret, { tenantId: "tenant_1", userId: "user_1" });
    expect(await verifyRealtimeTicket("a-different-secret", ticket)).toBeNull();
  });

  it("rejects tampered payloads", async () => {
    const ticket = await mintRealtimeTicket(secret, { tenantId: "tenant_1", userId: "user_1" });
    const [payload, signature] = ticket.split(".");
    const forged = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}.${signature}`;
    expect(await verifyRealtimeTicket(secret, forged)).toBeNull();
    expect(await verifyRealtimeTicket(secret, "not-a-ticket")).toBeNull();
  });

  it("rejects expired tickets", async () => {
    const ticket = await mintRealtimeTicket(secret, { tenantId: "tenant_1", userId: "user_1" }, 60);
    const claims = await verifyRealtimeTicket(secret, ticket);
    expect(claims).not.toBeNull();
    expect(await verifyRealtimeTicket(secret, ticket, claims!.exp + 1)).toBeNull();
  });
});

describe("remote session tickets", () => {
  const secret = "test-secret-that-is-long-enough-for-hmac";

  it("round-trips remote session claims and rejects realtime tickets", async () => {
    const ticket = await mintRemoteTicket(
      secret,
      { sessionId: "rem_1", tenantId: "tenant_1", userId: "user_1" },
      300,
    );
    const claims = await verifyRemoteTicket(secret, ticket);
    expect(claims?.sessionId).toBe("rem_1");
    expect(claims?.tenantId).toBe("tenant_1");
    expect(claims?.userId).toBe("user_1");

    const realtime = await mintRealtimeTicket(secret, { tenantId: "tenant_1", userId: "user_1" });
    expect(await verifyRemoteTicket(secret, realtime)).toBeNull();
    expect(await verifyRealtimeTicket(secret, ticket)).toBeNull();
  });
});

describe("token and hash helpers", () => {
  it("generates unique URL-safe random tokens", () => {
    const a = randomToken(32);
    const b = randomToken(32);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("hashes deterministically and compares safely", async () => {
    const a = await sha256Hex("hello");
    const b = await sha256Hex("hello");
    const c = await sha256Hex("hello!");
    expect(a).toBe(b);
    expect(timingSafeEqualText(a, b)).toBe(true);
    expect(timingSafeEqualText(a, c)).toBe(false);
    expect(timingSafeEqualText(a, a.slice(0, -1))).toBe(false);
  });
});
