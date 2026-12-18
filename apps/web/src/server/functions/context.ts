import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { getAuth } from "#/lib/auth";
import {
  getAppContext,
  getOptionalSession,
  requestHeaders,
  requireAdmin,
  requireMember,
  writeAudit,
} from "#/server/authz";

const workspaceNameSchema = z.object({
  name: z.string().trim().min(2).max(80),
});

export const getBootstrapState = createServerFn({ method: "GET" }).handler(async () => {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM user").first<{ count: number }>();
  return { needsSetup: (row?.count ?? 0) === 0 };
});

export const getAppContextFn = createServerFn({ method: "GET" }).handler(async () => {
  return getAppContext();
});

export const getSetupStateFn = createServerFn({ method: "GET" }).handler(async () => {
  const session = await getOptionalSession();
  if (!session) return { authenticated: false as const, hasWorkspace: false as const };
  const ctx = await getAppContext();
  return {
    authenticated: true as const,
    hasWorkspace: Boolean(ctx?.tenant),
    user: { name: session.user.name, email: session.user.email },
  };
});

async function createWorkspace(name: string, actorUserId: string) {
  const slugBase =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "workspace";
  const slug = `${slugBase}-${randomUUID().slice(0, 6)}`;
  const organization = await getAuth().api.createOrganization({
    body: { name, slug },
    headers: requestHeaders(),
  });
  if (!organization) throw new Error("Could not create workspace.");
  await writeAudit({
    tenantId: organization.id,
    actorUserId,
    action: "workspace.created",
    targetType: "organization",
    targetId: organization.id,
    metadata: { name, slug },
  });
  return { id: organization.id, name: organization.name, slug: organization.slug };
}

export const bootstrapWorkspace = createServerFn({ method: "POST" })
  .validator((data: unknown) => workspaceNameSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await getAppContext();
    if (!ctx) throw new Error("You must sign in first.");
    if (ctx.tenant) return ctx.tenant;
    return createWorkspace(data.name, ctx.user.id);
  });

export const createWorkspaceFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => workspaceNameSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    return createWorkspace(data.name, ctx.user.id);
  });

export const switchWorkspaceFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ organizationId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const target = ctx.workspaces.find((workspace) => workspace.id === data.organizationId);
    if (!target) throw new Error("You are not a member of that workspace.");
    const organization = await getAuth().api.setActiveOrganization({
      body: { organizationId: target.id },
      headers: requestHeaders(),
    });
    if (!organization) throw new Error("Could not switch workspace.");
    await writeAudit({
      tenantId: target.id,
      actorUserId: ctx.user.id,
      action: "workspace.switched",
      targetType: "organization",
      targetId: target.id,
    });
    return { id: organization.id, name: organization.name, slug: organization.slug };
  });

export const renameWorkspaceFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => workspaceNameSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const organization = await getAuth().api.updateOrganization({
      body: { organizationId: ctx.tenant.id, data: { name: data.name } },
      headers: requestHeaders(),
    });
    if (!organization) throw new Error("Could not rename workspace.");
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "workspace.renamed",
      targetType: "organization",
      targetId: ctx.tenant.id,
      metadata: { previousName: ctx.tenant.name, name: data.name },
    });
    return { id: organization.id, name: organization.name, slug: organization.slug };
  });

export const requireAdminFn = createServerFn({ method: "GET" }).handler(async () => requireAdmin());
