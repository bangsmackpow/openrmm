import { roleLabel } from "#/lib/access";
import { parseSenderAddress } from "#/server/monitoring/email";

export interface TransactionalEmailInput {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface TransactionalEmailResult {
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

export function authEmailConfigured(env: Env): boolean {
  return Boolean(env.EMAIL && (env.AUTH_EMAIL_FROM?.trim() || env.ALERT_EMAIL_FROM?.trim()));
}

export function authEmailFrom(env: Env): string {
  return (env.AUTH_EMAIL_FROM || env.ALERT_EMAIL_FROM || "OpenRMM <no-reply@localhost>").trim();
}

export function transactionalHtml(input: { title: string; body: string; actionLabel?: string; actionUrl?: string }): string {
  return `<div style="font-family:Segoe UI,Arial,sans-serif;line-height:1.55;color:#111;max-width:560px">
<h2 style="font-size:18px;margin:0 0 12px">${escapeHtml(input.title)}</h2>
<p style="font-size:14px;color:#334155;white-space:pre-wrap">${escapeHtml(input.body)}</p>
${
  input.actionUrl && input.actionLabel
    ? `<p style="margin:20px 0"><a href="${escapeHtml(input.actionUrl)}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-size:14px">${escapeHtml(input.actionLabel)}</a></p>
<p style="font-size:12px;color:#64748b;word-break:break-all">${escapeHtml(input.actionUrl)}</p>`
    : ""
}
<p style="font-size:12px;color:#64748b;margin-top:24px">OpenRMM · BuiltNetwork</p>
</div>`;
}

/**
 * Sends one transactional auth email through the Cloudflare Email Service
 * `send_email` binding. Returns `{ sent: false, error }` instead of throwing
 * so callers can surface a clear configuration message.
 */
export async function sendTransactionalEmail(
  env: Env,
  input: TransactionalEmailInput,
): Promise<TransactionalEmailResult> {
  if (!env.EMAIL) {
    return { sent: false, error: "Email binding is not configured." };
  }
  const from = env.AUTH_EMAIL_FROM?.trim() || env.ALERT_EMAIL_FROM?.trim();
  if (!from) {
    return {
      sent: false,
      error: "Auth email is not configured (set AUTH_EMAIL_FROM or ALERT_EMAIL_FROM and the EMAIL binding).",
    };
  }
  try {
    const response = await env.EMAIL.send({
      from: parseSenderAddress(from),
      to: [input.to],
      subject: input.subject,
      text: input.text,
      html: input.html,
    });
    return { sent: true, ...(response?.messageId ? { id: response.messageId } : {}) };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return { sent: false, error: message };
  }
}

export async function sendPasswordResetEmail(
  env: Env,
  input: { to: string; name: string; url: string },
): Promise<void> {
  const name = input.name?.trim() || "there";
  const text = [
    `Hi ${name},`,
    "",
    "We received a request to reset your OpenRMM password. This link expires in 1 hour and can be used once.",
    "",
    input.url,
    "",
    "If you did not request this, you can safely ignore this email. Your password will not change.",
  ].join("\n");
  const result = await sendTransactionalEmail(env, {
    to: input.to,
    subject: "Reset your OpenRMM password",
    text,
    html: transactionalHtml({
      title: "Reset your OpenRMM password",
      body: `Hi ${name},\n\nWe received a request to reset your password. This link expires in 1 hour and can be used once.`,
      actionLabel: "Reset password",
      actionUrl: input.url,
    }),
  });
  if (!result.sent) {
    throw new Error(result.error ?? "Could not send password reset email.");
  }
}

export async function sendVerificationEmail(
  env: Env,
  input: { to: string; name: string; url: string },
): Promise<void> {
  const name = input.name?.trim() || "there";
  const text = [
    `Hi ${name},`,
    "",
    "Confirm this email address for your OpenRMM account. This link expires in 1 hour.",
    "",
    input.url,
    "",
    "If you did not create this account, you can ignore this email.",
  ].join("\n");
  const result = await sendTransactionalEmail(env, {
    to: input.to,
    subject: "Verify your OpenRMM email address",
    text,
    html: transactionalHtml({
      title: "Verify your OpenRMM email",
      body: `Hi ${name},\n\nConfirm this email address for your OpenRMM account. This link expires in 1 hour.`,
      actionLabel: "Verify email",
      actionUrl: input.url,
    }),
  });
  if (!result.sent) {
    throw new Error(result.error ?? "Could not send verification email.");
  }
}

export async function sendWorkspaceInvitationEmail(
  env: Env,
  input: {
    to: string;
    workspaceName: string;
    role: "owner" | "admin" | "member" | "viewer";
    inviterName: string;
    url: string;
  },
): Promise<TransactionalEmailResult> {
  const inviteRoleLabel = roleLabel(input.role);
  const text = [
    `You have been invited to join the "${input.workspaceName}" workspace on OpenRMM as ${inviteRoleLabel}.`,
    "",
    "This one-time link expires in 7 days. If you do not have an account yet, you can create one from the link.",
    "",
    input.url,
    "",
    `Invited by ${input.inviterName}. If you were not expecting this, you can ignore this email.`,
  ].join("\n");
  return sendTransactionalEmail(env, {
    to: input.to,
    subject: `You're invited to ${input.workspaceName} on OpenRMM`,
    text,
    html: transactionalHtml({
      title: `Join ${input.workspaceName} on OpenRMM`,
      body: `You have been invited to join the "${input.workspaceName}" workspace as ${inviteRoleLabel}.\n\nThis one-time link expires in 7 days. If you do not have an account yet, you can create one from the link.\n\nInvited by ${input.inviterName}.`,
      actionLabel: "Accept invitation",
      actionUrl: input.url,
    }),
  });
}
