import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { requireMember } from "#/server/authz";
import { authEmailConfigured, authEmailFrom } from "#/server/security/email";

export interface SecurityOverview {
  name: string;
  email: string;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  emailConfigured: boolean;
  emailFromHint: string;
  role: string;
}

export const getAuthEmailStatusFn = createServerFn({ method: "GET" }).handler(async () => ({
  configured: authEmailConfigured(env),
}));

export const getSecurityOverviewFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember({ allowWithoutTwoFactor: true });
  const row = await env.DB.prepare(
    "SELECT email_verified, two_factor_enabled FROM user WHERE id = ? LIMIT 1",
  )
    .bind(ctx.user.id)
    .first<{ email_verified: number | boolean | null; two_factor_enabled: number | boolean | null }>();
  const data: SecurityOverview = {
    name: ctx.user.name,
    email: ctx.user.email,
    emailVerified: Boolean(row?.email_verified),
    twoFactorEnabled: Boolean(row?.two_factor_enabled),
    emailConfigured: authEmailConfigured(env),
    emailFromHint: authEmailConfigured(env) ? authEmailFrom(env) : "",
    role: ctx.role ?? "member",
  };
  return data;
});
