import { afterEach, describe, expect, it, vi } from "vitest";
import { sendAlertEmail, type AlertEmailInput } from "./email";

const input: AlertEmailInput = {
  severity: "critical",
  title: "Disk error detected",
  detail: "System · disk · Event ID 7 · bad block",
  deviceId: "dev_123",
  deviceName: "FRONT-DESK-PC",
  openedAt: "2026-12-17T12:00:00.000Z",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendAlertEmail", () => {
  it("reports missing Resend configuration without throwing", async () => {
    const result = await sendAlertEmail({} as Env, input);
    expect(result.sent).toBe(false);
    expect(result.error).toMatch(/not configured/);
  });

  it("posts the alert to Resend with recipients and a user agent", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "email_123" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const env = {
      RESEND_API_KEY: "re_test_key",
      ALERT_EMAIL_FROM: "OpenRMM Alerts <alerts@example.test>",
      ALERT_EMAIL_TO: "support@example.test, ops@example.test",
      BETTER_AUTH_URL: "https://console.example.test",
    } as Env;

    const result = await sendAlertEmail(env, input);
    expect(result).toEqual({ sent: true, id: "email_123" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer re_test_key");
    expect(headers["user-agent"]).toBe("OpenRMM/1.0");
    const body = JSON.parse(String(init.body)) as {
      from: string;
      to: string[];
      subject: string;
      text: string;
      html: string;
    };
    expect(body.from).toBe("OpenRMM Alerts <alerts@example.test>");
    expect(body.to).toEqual(["support@example.test", "ops@example.test"]);
    expect(body.subject).toContain("[OpenRMM][CRITICAL]");
    expect(body.subject).toContain("FRONT-DESK-PC");
    expect(body.text).toContain("System · disk · Event ID 7");
    expect(body.html).toContain("https://console.example.test/monitoring");
  });

  it("returns Resend errors instead of throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ message: "Invalid API key" }), { status: 401 })),
    );
    const env = {
      RESEND_API_KEY: "re_bad",
      ALERT_EMAIL_FROM: "alerts@example.test",
      ALERT_EMAIL_TO: "support@example.test",
    } as Env;
    const result = await sendAlertEmail(env, input);
    expect(result.sent).toBe(false);
    expect(result.error).toMatch(/HTTP 401/);
  });
});
