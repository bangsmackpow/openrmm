import { env } from "cloudflare:workers";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "#/db/schema";
import { getAuth } from "#/lib/auth";
import { getDb } from "#/lib/db";
import { isoNow } from "#/server/gateway/shared";
import type { JobRow } from "#/server/gateway/shared";
import { decryptJobRow, sealText } from "#/server/security/data-crypto";
import { loadTenantSettings } from "#/server/settings";
import type { JobView } from "@rmm/protocol";

export type AppRole = "owner" | "admin" | "member";

export interface WorkspaceMembership {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export interface AppContext {
  user: { id: string; name: string; email: string };
  tenant: WorkspaceMembership | null;
  role: string | null;
  workspaces: WorkspaceMembership[];
  platformAdmin: boolean;
  twoFactorEnabled: boolean;
  twoFactorRequired: boolean;
}

export function isPlatformAdminEmail(email: string | null | undefined): boolean {
  const configured = env.PLATFORM_ADMIN_EMAILS?.trim();
  if (!configured || !email) return false;
  const normalized = email.trim().toLowerCase();
  return configured
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .includes(normalized);
}

export function isAdminRole(role: string | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function requestHeaders(): Headers {
  return new Headers(getRequestHeaders() as HeadersInit);
}

export async function getOptionalSession() {
  return getAuth().api.getSession({ headers: requestHeaders() });
}

export async function getAppContext(): Promise<AppContext | null> {
  const session = await getOptionalSession();
  if (!session) return null;

  const db = getDb();
  const [rows, twoFactorRow] = await Promise.all([
    db
      .select({
        tenantId: schema.member.organizationId,
        role: schema.member.role,
        name: schema.organization.name,
        slug: schema.organization.slug,
      })
      .from(schema.member)
      .innerJoin(schema.organization, eq(schema.member.organizationId, schema.organization.id))
      .where(eq(schema.member.userId, session.user.id)),
    env.DB.prepare("SELECT two_factor_enabled FROM user WHERE id = ? LIMIT 1")
      .bind(session.user.id)
      .first<{ two_factor_enabled: number | boolean | null }>(),
  ]);

  const workspaces: WorkspaceMembership[] = rows
    .map((row) => ({ id: row.tenantId, name: row.name, slug: row.slug, role: row.role }))
    .sort((left, right) => left.name.localeCompare(right.name));

  const activeId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  const active = (activeId && workspaces.find((workspace) => workspace.id === activeId)) || workspaces[0] || null;
  const twoFactorEnabled = Boolean(twoFactorRow?.two_factor_enabled);
  const settings = active ? await loadTenantSettings(env, active.id) : null;
  return {
    user: { id: session.user.id, name: session.user.name, email: session.user.email },
    tenant: active,
    role: active?.role ?? null,
    workspaces,
    platformAdmin: isPlatformAdminEmail(session.user.email),
    twoFactorEnabled,
    twoFactorRequired: Boolean(settings?.requireTwoFactor),
  };
}

export interface AdminContext extends AppContext {
  tenant: WorkspaceMembership;
  role: string;
}

export interface MemberContext extends AppContext {
  tenant: WorkspaceMembership;
  role: string;
}

export interface RequireMemberOptions {
  /** Security/account pages must stay reachable so a user can enroll 2FA. */
  allowWithoutTwoFactor?: boolean;
}

export async function requireMember(options: RequireMemberOptions = {}): Promise<MemberContext> {
  const ctx = await getAppContext();
  if (!ctx) throw new Error("You must sign in.");
  if (!ctx.tenant) throw new Error("No workspace exists for this account.");
  if (ctx.twoFactorRequired && !ctx.twoFactorEnabled && !options.allowWithoutTwoFactor) {
    throw new Error(
      "Two-factor authentication is required by this workspace. Open the Security page and enable an authenticator app before continuing.",
    );
  }
  return ctx as MemberContext;
}

export async function requireAdmin(options: RequireMemberOptions = {}): Promise<AdminContext> {
  const ctx = await requireMember(options);
  if (!isAdminRole(ctx.role)) throw new Error("Administrator permission is required.");
  return ctx as AdminContext;
}

export async function requirePlatformAdmin(): Promise<AppContext> {
  const ctx = await getAppContext();
  if (!ctx) throw new Error("You must sign in.");
  if (!ctx.platformAdmin) throw new Error("Platform administrator permission is required.");
  return ctx;
}

export async function writeAudit(input: {
  tenantId: string;
  actorUserId: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: unknown;
}): Promise<void> {
  await getDb()
    .insert(schema.auditEvents)
    .values({
      id: `aud_${randomUUID()}`,
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      action: input.action,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      metadataJson:
        input.metadata === undefined ? null : await sealText(env, JSON.stringify(input.metadata)),
      createdAt: isoNow(),
    });
}

export async function getTenantJob(tenantId: string, jobId: string): Promise<JobView | null> {
  const row = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?")
    .bind(jobId, tenantId)
    .first<JobRow>();
  return row ? await decryptJobRow(env, row) : null;
}

export { eq };
