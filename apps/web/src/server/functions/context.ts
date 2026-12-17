import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import * as schema from "#/db/schema";
import { getAuth } from "#/lib/auth";
import { getDb } from "#/lib/db";
import {
  getAppContext,
  getOptionalSession,
  requestHeaders,
  requireAdmin,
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

export const bootstrapWorkspace = createServerFn({ method: "POST" })
  .validator((data: unknown) => workspaceNameSchema.parse(data))
  .handler(async ({ data }) => {
    const session = await getOptionalSession();
    if (!session) throw new Error("You must sign in first.");

    const ctx = await getAppContext();
    if (ctx?.tenant) return ctx.tenant;

    const db = getDb();
    const existing = await db
      .select({ id: schema.organization.id })
      .from(schema.organization)
      .limit(1);
    if (existing.length > 0) {
      throw new Error("A workspace already exists. Ask an administrator to add your account.");
    }

    const slugBase =
      data.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "workspace";
    const slug = `${slugBase}-${randomUUID().slice(0, 6)}`;

    const organization = await getAuth().api.createOrganization({
      body: { name: data.name, slug },
      headers: requestHeaders(),
    });
    if (!organization) throw new Error("Could not create workspace.");

    await writeAudit({
      tenantId: organization.id,
      actorUserId: session.user.id,
      action: "workspace.created",
      targetType: "organization",
      targetId: organization.id,
      metadata: { name: data.name, slug },
    });

    return { id: organization.id, name: organization.name, slug: organization.slug };
  });

export const requireAdminFn = createServerFn({ method: "GET" }).handler(async () => requireAdmin());
