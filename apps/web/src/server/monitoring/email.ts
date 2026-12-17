export type AlertSeverity = "critical" | "warning" | "info";

export interface AlertEmailInput {
  severity: AlertSeverity;
  title: string;
  detail: string;
  deviceId: string;
  deviceName: string;
  openedAt: string;
}

export interface EmailResult {
  sent: boolean;
  id?: string;
  error?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Sends one alert email through Resend. Missing configuration or API failures
 * never throw; they are returned so the alert can record notify_error.
 */
export async function sendAlertEmail(env: Env, input: AlertEmailInput): Promise<EmailResult> {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.ALERT_EMAIL_FROM?.trim();
  const rawRecipients = env.ALERT_EMAIL_TO?.trim();
  if (!apiKey || !from || !rawRecipients) {
    return {
      sent: false,
      error: "Email is not configured (set RESEND_API_KEY, ALERT_EMAIL_FROM, and ALERT_EMAIL_TO secrets).",
    };
  }
  const recipients = rawRecipients
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (recipients.length === 0) return { sent: false, error: "ALERT_EMAIL_TO has no recipients." };

  const consoleUrl = env.BETTER_AUTH_URL ? `${env.BETTER_AUTH_URL.replace(/\/+$/, "")}/monitoring` : "";
  const subject = `[OpenRMM][${input.severity.toUpperCase()}] ${input.title} — ${input.deviceName}`;
  const lines = [
    `Alert: ${input.title}`,
    `Severity: ${input.severity}`,
    `Device: ${input.deviceName} (${input.deviceId})`,
    `Opened: ${input.openedAt}`,
    "",
    input.detail,
    "",
    consoleUrl ? `Open the console: ${consoleUrl}` : "",
  ].filter((line, index, all) => line !== "" || (index > 0 && index < all.length - 1));
  const text = lines.join("\n");
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;line-height:1.5;color:#111">
<p><strong style="font-size:16px">${escapeHtml(input.title)}</strong><br/>
<span style="display:inline-block;margin-top:4px;padding:1px 8px;border-radius:999px;background:${input.severity === "critical" ? "#fee2e2" : "#fef3c7"};font-size:12px;font-weight:600">${input.severity.toUpperCase()}</span></p>
<p style="font-size:13px;color:#475569">Device: <strong>${escapeHtml(input.deviceName)}</strong> (${escapeHtml(input.deviceId)})<br/>Opened: ${escapeHtml(input.openedAt)}</p>
<pre style="white-space:pre-wrap;font-family:Consolas,monospace;font-size:13px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px">${escapeHtml(input.detail)}</pre>
${consoleUrl ? `<p><a href="${escapeHtml(consoleUrl)}">Open the monitoring console</a></p>` : ""}
<p style="font-size:12px;color:#64748b">Sent by OpenRMM · BuiltNetwork</p>
</div>`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "user-agent": "OpenRMM/1.0",
      },
      body: JSON.stringify({ from, to: recipients, subject, text, html }),
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) {
      return { sent: false, error: `Resend returned HTTP ${response.status}: ${body.slice(0, 300)}` };
    }
    let id: string | undefined;
    try {
      id = (JSON.parse(body) as { id?: string }).id;
    } catch {
      id = undefined;
    }
    return { sent: true, ...(id ? { id } : {}) };
  } catch (error) {
    return { sent: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}
