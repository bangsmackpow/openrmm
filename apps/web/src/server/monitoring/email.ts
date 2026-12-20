export type AlertSeverity = "critical" | "warning" | "info";

export interface AlertEmailInput {
  severity: AlertSeverity;
  title: string;
  detail: string;
  deviceId: string;
  deviceName: string;
  openedAt: string;
  /** Optional workspace recipients; falls back to Worker-level ALERT_EMAIL_TO. */
  recipients?: string[];
  /** Relative console path used for the "open" link (defaults to /monitoring). */
  consolePath?: string;
}

export interface AlertRecoveryEmailInput {
  severity: AlertSeverity;
  title: string;
  detail: string;
  deviceId: string;
  deviceName: string;
  openedAt: string;
  resolvedAt: string;
  /** Optional workspace recipients; falls back to Worker-level ALERT_EMAIL_TO. */
  recipients?: string[];
  /** Relative console path used for the "open" link (defaults to /monitoring). */
  consolePath?: string;
}

export interface EmailResult {
  sent: boolean;
  id?: string;
  error?: string;
}

type EmailSender = string | { email: string; name: string };

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Parses "Display Name <address@example.com>" into the EmailAddress shape
 * accepted by the Cloudflare Email Service binding. */
export function parseSenderAddress(value: string): EmailSender {
  const trimmed = value.trim();
  const match = trimmed.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (!match) return trimmed;
  const name = (match[1] ?? "").trim().replace(/^"(.*)"$/, "$1").trim();
  const email = (match[2] ?? "").trim();
  if (!name || !email) return email || trimmed;
  return { name, email };
}

function parseRecipients(value: string): string[] {
  return value
    .split(",")
    .map((recipient) => recipient.trim())
    .filter(Boolean);
}

function resolveRecipients(env: Env, recipients?: string[]): string[] | { error: string } {
  const from = env.ALERT_EMAIL_FROM?.trim();
  const overrideRecipients = recipients?.map((recipient) => recipient.trim()).filter(Boolean) ?? [];
  const rawRecipients = overrideRecipients.length > 0 ? overrideRecipients.join(", ") : env.ALERT_EMAIL_TO?.trim();
  if (!env.EMAIL || !from || !rawRecipients) {
    return {
      error:
        "Email is not configured (add the EMAIL binding, set ALERT_EMAIL_FROM, and configure workspace alert recipients or ALERT_EMAIL_TO).",
    };
  }
  const parsed = parseRecipients(rawRecipients);
  if (parsed.length === 0) return { error: "No alert email recipients are configured." };
  return parsed;
}

function consolePathFor(input: { consolePath?: string }): string {
  const candidate = input.consolePath ?? "/monitoring";
  return candidate.startsWith("/") ? candidate : "/monitoring";
}

async function deliverAlertEmail(
  env: Env,
  recipients: string[],
  subject: string,
  text: string,
  html: string,
): Promise<EmailResult> {
  const from = env.ALERT_EMAIL_FROM?.trim();
  if (!env.EMAIL || !from) {
    return {
      sent: false,
      error:
        "Email is not configured (add the EMAIL binding, set ALERT_EMAIL_FROM, and configure workspace alert recipients or ALERT_EMAIL_TO).",
    };
  }
  try {
    const response = await env.EMAIL.send({
      from: parseSenderAddress(from),
      to: recipients,
      subject,
      text,
      html,
    });
    const id = response?.messageId;
    return { sent: true, ...(id ? { id } : {}) };
  } catch (cause) {
    const code =
      cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : null;
    const message = cause instanceof Error ? cause.message : String(cause);
    return { sent: false, error: code ? `${code}: ${message}` : message };
  }
}

/**
 * Sends one alert email through the Cloudflare Email Service `send_email`
 * binding (EMAIL). The sender must belong to a domain onboarded to Email
 * Service for this account. Missing configuration or send failures never
 * throw; they are returned so the alert can record notify_error.
 */
export async function sendAlertEmail(env: Env, input: AlertEmailInput): Promise<EmailResult> {
  const resolved = resolveRecipients(env, input.recipients);
  if (!Array.isArray(resolved)) return { sent: false, error: resolved.error };

  const consolePath = consolePathFor(input);
  const consoleUrl = env.BETTER_AUTH_URL ? `${env.BETTER_AUTH_URL.replace(/\/+$/, "")}${consolePath}` : "";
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

  return deliverAlertEmail(env, resolved, subject, text, html);
}

/**
 * Sends a recovery notice for a resolved alert. Callers should only invoke
 * this when the original open notification was delivered and email delivery
 * is still configured; failures are returned and never thrown.
 */
export async function sendAlertRecoveryEmail(env: Env, input: AlertRecoveryEmailInput): Promise<EmailResult> {
  const resolved = resolveRecipients(env, input.recipients);
  if (!Array.isArray(resolved)) return { sent: false, error: resolved.error };

  const consolePath = consolePathFor(input);
  const consoleUrl = env.BETTER_AUTH_URL ? `${env.BETTER_AUTH_URL.replace(/\/+$/, "")}${consolePath}` : "";
  const subject = `[OpenRMM][RESOLVED][${input.severity.toUpperCase()}] ${input.title} — ${input.deviceName}`;
  const lines = [
    `Resolved: ${input.title}`,
    `Severity: ${input.severity}`,
    `Device: ${input.deviceName} (${input.deviceId})`,
    `Opened: ${input.openedAt}`,
    `Resolved: ${input.resolvedAt}`,
    "",
    input.detail,
    "",
    consoleUrl ? `Open the console: ${consoleUrl}` : "",
  ].filter((line, index, all) => line !== "" || (index > 0 && index < all.length - 1));
  const text = lines.join("\n");
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;line-height:1.5;color:#111">
<p><strong style="font-size:16px">Resolved: ${escapeHtml(input.title)}</strong><br/>
<span style="display:inline-block;margin-top:4px;padding:1px 8px;border-radius:999px;background:#dcfce7;color:#166534;font-size:12px;font-weight:600">RESOLVED</span></p>
<p style="font-size:13px;color:#475569">Device: <strong>${escapeHtml(input.deviceName)}</strong> (${escapeHtml(input.deviceId)})<br/>Opened: ${escapeHtml(input.openedAt)}<br/>Resolved: ${escapeHtml(input.resolvedAt)}</p>
<pre style="white-space:pre-wrap;font-family:Consolas,monospace;font-size:13px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px">${escapeHtml(input.detail)}</pre>
${consoleUrl ? `<p><a href="${escapeHtml(consoleUrl)}">Open the monitoring console</a></p>` : ""}
<p style="font-size:12px;color:#64748b">Sent by OpenRMM · BuiltNetwork</p>
</div>`;

  return deliverAlertEmail(env, resolved, subject, text, html);
}
