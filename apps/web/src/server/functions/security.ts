import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { requireMember, writeAudit } from "#/server/authz";
import { authEmailConfigured, authEmailFrom } from "#/server/security/email";
import { isoNow } from "#/server/gateway/shared";

export interface SecuritySessionView {
  id: string;
  current: boolean;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface SecurityOverview {
  name: string;
  email: string;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  emailConfigured: boolean;
  emailFromHint: string;
  role: string;
  sessions: SecuritySessionView[];
}

const SESSION_LIMIT = 25;

async function loadSessions(userId: string, currentSessionId: string): Promise<SecuritySessionView[]> {
  const now = Date.now();
  const rows = await env.DB.prepare(
    `SELECT id, ip_address, user_agent, created_at, updated_at, expires_at
       FROM session
      WHERE user_id = ? AND expires_at > ?
      ORDER BY updated_at DESC
      LIMIT ?`,
  )
    .bind(userId, now, SESSION_LIMIT)
    .all<{
      id: string;
      ip_address: string | null;
      user_agent: string | null;
      created_at: number | string;
      updated_at: number | string;
      expires_at: number | string;
    }>();
  return (rows.results ?? []).map((row) => ({
    id: row.id,
    current: row.id === currentSessionId,
    ipAddress: row.ip_address || null,
    userAgent: row.user_agent || null,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
    expiresAt: new Date(Number(row.expires_at)).toISOString(),
  }));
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
    sessions: await loadSessions(ctx.user.id, ctx.sessionId),
  };
  return data;
});

export const revokeOtherSessionsFn = createServerFn({ method: "POST" }).handler(async () => {
  const ctx = await requireMember({ allowWithoutTwoFactor: true });
  const result = await env.DB.prepare(
    "DELETE FROM session WHERE user_id = ? AND id != ?",
  )
    .bind(ctx.user.id, ctx.sessionId)
    .run();
  const revoked = Number(result.meta.changes ?? 0);
  await writeAudit({
    tenantId: ctx.tenant.id,
    actorUserId: ctx.user.id,
    action: "user.other_sessions_revoked",
    targetType: "user",
    targetId: ctx.user.id,
    metadata: { revoked, retainedSessionId: ctx.sessionId, at: isoNow() },
  });
  const row = await env.DB.prepare(
    "SELECT email_verified, two_factor_enabled FROM user WHERE id = ? LIMIT 1",
  )
    .bind(ctx.user.id)
    .first<{ email_verified: number | boolean | null; two_factor_enabled: number | boolean | null }>();
  const overview: SecurityOverview = {
    name: ctx.user.name,
    email: ctx.user.email,
    emailVerified: Boolean(row?.email_verified),
    twoFactorEnabled: Boolean(row?.two_factor_enabled),
    emailConfigured: authEmailConfigured(env),
    emailFromHint: authEmailConfigured(env) ? authEmailFrom(env) : "",
    role: ctx.role ?? "member",
    sessions: await loadSessions(ctx.user.id, ctx.sessionId),
  };
  return { revoked, overview, generatedAt: isoNow() };
});
