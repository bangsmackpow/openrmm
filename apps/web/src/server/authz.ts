import { env } from "cloudflare:workers";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "#/db/schema";
import { getAuth } from "#/lib/auth";
import { getDb } from "#/lib/db";
import { isoNow } from "#/server/gateway/shared";
import { rowToJobView, type JobRow } from "#/server/gateway/shared";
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
  const rows = await db
    .select({
      tenantId: schema.member.organizationId,
      role: schema.member.role,
      name: schema.organization.name,
      slug: schema.organization.slug,
    })
    .from(schema.member)
    .innerJoin(schema.organization, eq(schema.member.organizationId, schema.organization.id))
    .where(eq(schema.member.userId, session.user.id));

  const workspaces: WorkspaceMembership[] = rows
    .map((row) => ({ id: row.tenantId, name: row.name, slug: row.slug, role: row.role }))
    .sort((left, right) => left.name.localeCompare(right.name));

  const activeId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  const active = (activeId && workspaces.find((workspace) => workspace.id === activeId)) || workspaces[0] || null;
  return {
    user: { id: session.user.id, name: session.user.name, email: session.user.email },
    tenant: active,
    role: active?.role ?? null,
    workspaces,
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

export async function requireMember(): Promise<MemberContext> {
  const ctx = await getAppContext();
  if (!ctx) throw new Error("You must sign in.");
  if (!ctx.tenant) throw new Error("No workspace exists for this account.");
  return ctx as MemberContext;
}

export async function requireAdmin(): Promise<AdminContext> {
  const ctx = await requireMember();
  if (!isAdminRole(ctx.role)) throw new Error("Administrator permission is required.");
  return ctx as AdminContext;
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
      metadataJson: input.metadata === undefined ? null : JSON.stringify(input.metadata),
      createdAt: isoNow(),
    });
}

export async function getTenantJob(tenantId: string, jobId: string): Promise<JobView | null> {
  const row = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?")
    .bind(jobId, tenantId)
    .first<JobRow>();
  return row ? rowToJobView(row) : null;
}

export { eq };
