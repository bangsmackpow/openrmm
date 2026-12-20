import { describe, expect, it, vi } from "vitest";
import {
  parseSenderAddress,
  sendAlertEmail,
  sendAlertRecoveryEmail,
  type AlertEmailInput,
  type AlertRecoveryEmailInput,
} from "./email";

const input: AlertEmailInput = {
  severity: "critical",
  title: "Disk error detected",
  detail: "System · disk · Event ID 7 · bad block",
  deviceId: "dev_123",
  deviceName: "FRONT-DESK-PC",
  openedAt: "2026-12-17T12:00:00.000Z",
};

describe("parseSenderAddress", () => {
  it("parses display-name senders and plain addresses", () => {
    expect(parseSenderAddress("OpenRMM Alerts <alerts@rmm.builtnetworks.com>")).toEqual({
      name: "OpenRMM Alerts",
      email: "alerts@rmm.builtnetworks.com",
    });
    expect(parseSenderAddress('"BuiltNetwork Alerts" <alerts@rmm.builtnetworks.com>')).toEqual({
      name: "BuiltNetwork Alerts",
      email: "alerts@rmm.builtnetworks.com",
    });
    expect(parseSenderAddress("alerts@rmm.builtnetworks.com")).toBe("alerts@rmm.builtnetworks.com");
  });
});

describe("sendAlertEmail", () => {
  it("reports missing email configuration or binding without throwing", async () => {
    const result = await sendAlertEmail({} as Env, input);
    expect(result.sent).toBe(false);
    expect(result.error).toMatch(/not configured/);
  });

  it("sends through the Cloudflare Email Service binding", async () => {
    const send = vi.fn(async () => ({ messageId: "msg_123" }));
    const env = {
      EMAIL: { send },
      ALERT_EMAIL_FROM: "OpenRMM Alerts <alerts@rmm.builtnetworks.com>",
      ALERT_EMAIL_TO: "support@example.test, ops@example.test",
      BETTER_AUTH_URL: "https://console.example.test",
    } as unknown as Env;

    const result = await sendAlertEmail(env, input);
    expect(result).toEqual({ sent: true, id: "msg_123" });
    expect(send).toHaveBeenCalledTimes(1);
    const message = (send.mock.calls[0] as unknown as [Record<string, unknown>])[0]!;
    expect(message.from).toEqual({ name: "OpenRMM Alerts", email: "alerts@rmm.builtnetworks.com" });
    expect(message.to).toEqual(["support@example.test", "ops@example.test"]);
    expect(String(message.subject)).toContain("[OpenRMM][CRITICAL]");
    expect(String(message.subject)).toContain("FRONT-DESK-PC");
    expect(String(message.text)).toContain("System · disk · Event ID 7");
    expect(String(message.html)).toContain("https://console.example.test/monitoring");
  });

  it("returns Cloudflare Email Service errors instead of throwing", async () => {
    const send = vi.fn(async () => {
      throw Object.assign(new Error("Rate limit exceeded"), { code: "E_RATE_LIMIT_EXCEEDED" });
    });
    const env = {
      EMAIL: { send },
      ALERT_EMAIL_FROM: "alerts@rmm.builtnetworks.com",
      ALERT_EMAIL_TO: "support@example.test",
    } as unknown as Env;
    const result = await sendAlertEmail(env, input);
    expect(result.sent).toBe(false);
    expect(result.error).toMatch(/E_RATE_LIMIT_EXCEEDED/);
  });
});

describe("sendAlertRecoveryEmail", () => {
  const recovery: AlertRecoveryEmailInput = {
    ...input,
    resolvedAt: "2026-12-17T12:15:00.000Z",
  };

  it("sends a resolved notice with the recovery subject and timestamps", async () => {
    const send = vi.fn(async () => ({ messageId: "msg_resolved" }));
    const env = {
      EMAIL: { send },
      ALERT_EMAIL_FROM: "OpenRMM Alerts <alerts@rmm.builtnetworks.com>",
      ALERT_EMAIL_TO: "support@example.test",
      BETTER_AUTH_URL: "https://console.example.test",
    } as unknown as Env;

    const result = await sendAlertRecoveryEmail(env, recovery);
    expect(result).toEqual({ sent: true, id: "msg_resolved" });
    expect(send).toHaveBeenCalledTimes(1);
    const message = (send.mock.calls[0] as unknown as [Record<string, unknown>])[0]!;
    expect(message.to).toEqual(["support@example.test"]);
    expect(String(message.subject)).toContain("[OpenRMM][RESOLVED][CRITICAL]");
    expect(String(message.subject)).toContain("FRONT-DESK-PC");
    expect(String(message.text)).toContain("Resolved: 2026-12-17T12:15:00.000Z");
    expect(String(message.html)).toContain("RESOLVED");
    expect(String(message.html)).toContain("https://console.example.test/monitoring");
  });

  it("reports missing configuration without throwing", async () => {
    const result = await sendAlertRecoveryEmail({} as Env, recovery);
    expect(result.sent).toBe(false);
    expect(result.error).toMatch(/not configured/);
  });
});
