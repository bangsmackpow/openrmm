import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requirePlatformAdmin, writeAudit } from "#/server/authz";
import { sendWorkspaceInvitationEmail } from "#/server/security/email";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { loadOperationalHealth, type OperationalHealthView } from "#/server/observability/ticks";
import { reconcileSoftwarePolicies } from "#/server/software/policies";

export interface AdminTenantView {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  memberCount: number;
  deviceCount: number;
  pendingInvitations: number;
}

export interface AdminDeviceView {
  id: string;
  name: string;
  hostname: string;
  os: string;
  osVersion: string | null;
  agentVersion: string;
  tenantId: string;
  tenantName: string;
  lastSeenAt: string | null;
}

export interface AdminPageData {
  tenants: AdminTenantView[];
  devices: AdminDeviceView[];
  isPlatformAdmin: boolean;
  operational: OperationalHealthView;
}

function isoFromMs(value: number | string | null | undefined): string {
  if (typeof value === "number") return new Date(value).toISOString();
  if (typeof value === "string" && value) return value;
  return "";
}

function slugify(name: string): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "tenant";
  return `${base}-${randomUUID().slice(0, 6)}`;
}

export const getAdminPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requirePlatformAdmin();
  const now = Date.now();
  const [tenantRows, deviceRows, operationalResult] = await Promise.all([
    env.DB.prepare(
      `SELECT o.id, o.name, o.slug, o.created_at,
              (SELECT COUNT(*) FROM member m WHERE m.organization_id = o.id) AS member_count,
              (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = o.id) AS device_count,
              (SELECT COUNT(*) FROM invitation i
                WHERE i.organization_id = o.id AND i.status = 'pending' AND i.expires_at > ?) AS pending_invitations
         FROM organization o
        ORDER BY o.name COLLATE NOCASE ASC`,
    )
      .bind(now)
      .all<{
        id: string;
        name: string;
        slug: string;
        created_at: number | string;
        member_count: number;
        device_count: number;
        pending_invitations: number;
      }>(),
    env.DB.prepare(
      `SELECT d.id, d.name, d.hostname, d.os, d.os_version, d.agent_version,
              d.tenant_id, d.last_seen_at, o.name AS tenant_name
         FROM devices d
         JOIN organization o ON o.id = d.tenant_id
        ORDER BY o.name COLLATE NOCASE ASC, d.name COLLATE NOCASE ASC`,
    ).all<{
      id: string;
      name: string;
      hostname: string;
      os: string;
      os_version: string | null;
      agent_version: string;
      tenant_id: string;
      last_seen_at: string | null;
      tenant_name: string;
    }>(),
    loadOperationalHealth(env),
  ]);

  const operational = operationalResult as OperationalHealthView;
  const data: AdminPageData = {
    isPlatformAdmin: ctx.platformAdmin,
    operational,
    tenants: (tenantRows.results ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      createdAt: isoFromMs(row.created_at),
      memberCount: Number(row.member_count ?? 0),
      deviceCount: Number(row.device_count ?? 0),
      pendingInvitations: Number(row.pending_invitations ?? 0),
    })),
    devices: (deviceRows.results ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      hostname: row.hostname,
      os: row.os,
      osVersion: row.os_version,
      agentVersion: row.agent_version,
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      lastSeenAt: row.last_seen_at,
    })),
  };
  return data;
});

const createTenantSchema = z.object({
  name: z.string().trim().min(2).max(80),
  ownerEmail: z.string().trim().email().max(254).optional().or(z.literal("")),
});

export const adminCreateTenantFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => createTenantSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePlatformAdmin();
    const nowMs = Date.now();
    const now = isoNow();
    const ownerEmail = (data.ownerEmail ?? "").trim().toLowerCase();
    let owner = { id: ctx.user.id, email: ctx.user.email };
    if (ownerEmail && ownerEmail !== ctx.user.email.toLowerCase()) {
      const userRow = await env.DB.prepare("SELECT id, email FROM user WHERE lower(email) = ? LIMIT 1")
        .bind(ownerEmail)
        .first<{ id: string; email: string }>();
      if (!userRow) {
        throw new Error(
          "No console account exists for that owner email yet. Create the tenant with your account as owner, then generate an invitation link from here or Team & access.",
        );
      }
      owner = userRow;
    }

    const id = `org_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const slug = slugify(data.name);
    const batch = [
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, logo, created_at, metadata) VALUES (?, ?, ?, NULL, ?, NULL)",
      ).bind(id, data.name.trim(), slug, nowMs),
      env.DB.prepare(
        "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, 'owner', ?)",
      ).bind(`mem_${randomUUID().replace(/-/g, "").slice(0, 24)}`, id, owner.id, nowMs),
    ];
    await env.DB.batch(batch);
    await writeAudit({
      tenantId: id,
      actorUserId: ctx.user.id,
      action: "workspace.created",
      targetType: "organization",
      targetId: id,
      metadata: { name: data.name.trim(), slug, ownerEmail: owner.email, byPlatformAdmin: true },
    });
    return { id, name: data.name.trim(), slug, ownerEmail: owner.email, createdAt: now };
  });

const addMemberSchema = z.object({
  tenantId: z.string().min(1),
  email: z.string().trim().email().max(254),
  role: z.enum(["owner", "admin", "member", "viewer"]).default("member"),
});

export const adminAddMemberFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => addMemberSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePlatformAdmin();
    const tenant = await env.DB.prepare("SELECT id, name FROM organization WHERE id = ?")
      .bind(data.tenantId)
      .first<{ id: string; name: string }>();
    if (!tenant) throw new Error("Tenant not found.");
    const email = data.email.toLowerCase();
    const userRow = await env.DB.prepare("SELECT id, email FROM user WHERE lower(email) = ? LIMIT 1")
      .bind(email)
      .first<{ id: string; email: string }>();
    if (!userRow) {
      throw new Error("No account exists for that email yet. Create an invitation link instead.");
    }
    const existing = await env.DB.prepare(
      "SELECT id, role FROM member WHERE organization_id = ? AND user_id = ? LIMIT 1",
    )
      .bind(tenant.id, userRow.id)
      .first<{ id: string; role: string }>();
    if (existing) {
      throw new Error(`That user is already a member of ${tenant.name} (${existing.role}).`);
    }
    const memberId = `mem_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    await env.DB.prepare(
      "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(memberId, tenant.id, userRow.id, data.role, Date.now())
      .run();
    await writeAudit({
      tenantId: tenant.id,
      actorUserId: ctx.user.id,
      action: "member.added",
      targetType: "member",
      targetId: memberId,
      metadata: { email: userRow.email, role: data.role, byPlatformAdmin: true },
    });
    return { memberId, tenantId: tenant.id, email: userRow.email, role: data.role };
  });

const inviteSchema = z.object({
  tenantId: z.string().min(1),
  email: z.string().trim().email().max(254),
  role: z.enum(["admin", "member", "viewer"]).default("member"),
});

export const adminInviteMemberFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => inviteSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePlatformAdmin();
    const tenant = await env.DB.prepare("SELECT id, name FROM organization WHERE id = ?")
      .bind(data.tenantId)
      .first<{ id: string; name: string }>();
    if (!tenant) throw new Error("Tenant not found.");
    const email = data.email.toLowerCase();
    const existingMember = await env.DB.prepare(
      `SELECT m.id FROM member m JOIN user u ON u.id = m.user_id
        WHERE m.organization_id = ? AND lower(u.email) = ? LIMIT 1`,
    )
      .bind(tenant.id, email)
      .first<{ id: string }>();
    if (existingMember) throw new Error(`That email is already a member of ${tenant.name}.`);

    const nowMs = Date.now();
    const expiresAt = nowMs + 7 * 24 * 60 * 60 * 1000;
    const id = `inv_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    await env.DB.prepare(
      `INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
      .bind(id, tenant.id, email, data.role, expiresAt, nowMs, ctx.user.id)
      .run();
    const baseUrl = (env.BETTER_AUTH_URL ?? "").trim().replace(/\/+$/, "");
    const acceptUrl = baseUrl ? `${baseUrl}/accept-invitation?id=${encodeURIComponent(id)}` : "";
    const emailResult = acceptUrl
      ? await sendWorkspaceInvitationEmail(env, {
          to: email,
          workspaceName: tenant.name,
          role: data.role,
          inviterName: ctx.user.name || ctx.user.email,
          url: acceptUrl,
        })
      : { sent: false, error: "BETTER_AUTH_URL is not configured." };
    await writeAudit({
      tenantId: tenant.id,
      actorUserId: ctx.user.id,
      action: "member.invited",
      targetType: "invitation",
      targetId: id,
      metadata: {
        email,
        role: data.role,
        expiresAt: new Date(expiresAt).toISOString(),
        byPlatformAdmin: true,
        emailSent: emailResult.sent,
      },
    });
    return {
      id,
      tenantId: tenant.id,
      tenantName: tenant.name,
      email,
      role: data.role,
      expiresAt: new Date(expiresAt).toISOString(),
      emailSent: emailResult.sent,
      ...(emailResult.sent ? {} : { emailError: emailResult.error ?? "Email delivery is not configured." }),
    };
  });

const moveSchema = z.object({
  deviceIds: z.array(z.string().min(1)).min(1).max(100),
  targetTenantId: z.string().min(1),
});

const DEVICE_TENANT_TABLES_WITH_DEVICE_ID = [
  "jobs",
  "device_software",
  "device_software_inventory",
  "device_software_scans",
  "software_uninstall_operations",
  "device_health",
  "metric_rollups",
  "metric_samples",
  "events",
  "alerts",
  "alert_counters",
  "remote_sessions",
  "device_patch_status",
  "patch_operations",
  "device_vulnerability_status",
  "device_vulnerabilities",
] as const;

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export const adminMoveDevicesFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => moveSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePlatformAdmin();
    const target = await env.DB.prepare("SELECT id, name FROM organization WHERE id = ?")
      .bind(data.targetTenantId)
      .first<{ id: string; name: string }>();
    if (!target) throw new Error("Target tenant not found.");

    const deviceIds = [...new Set(data.deviceIds)];
    const deviceRows = await env.DB.prepare(
      `SELECT id, tenant_id, name FROM devices WHERE id IN (${placeholders(deviceIds.length)})`,
    )
      .bind(...deviceIds)
      .all<{ id: string; tenant_id: string; name: string }>();
    const moved = (deviceRows.results ?? []).filter((row) => row.tenant_id !== target.id);
    if (moved.length === 0) {
      return { moved: 0, targetTenantId: target.id, targetName: target.name, skipped: deviceIds.length };
    }

    const movedIds = moved.map((row) => row.id);
    const movedIdSet = new Set(movedIds);
    // End any live remote-server sessions before changing their tenant. The DO
    // update is session-id scoped; the gateway RPC then kills the server process.
    const activeSessions = await env.DB.prepare(
      `SELECT id FROM remote_sessions
        WHERE device_id IN (${placeholders(movedIds.length)})
          AND status NOT IN ('ended', 'expired', 'failed')`,
    )
      .bind(...movedIds)
      .all<{ id: string }>();
    for (const session of activeSessions.results ?? []) {
      try {
        await env.REMOTE_SESSION.get(env.REMOTE_SESSION.idFromName(session.id)).endSession(
          session.id,
          "device_moved_workspace",
        );
      } catch {
        // Session DO may already be gone; the status row moves with the device.
      }
    }

    const now = isoNow();
    const bySource = new Map<string, string[]>();
    for (const row of moved) {
      if (!movedIdSet.has(row.id)) continue;
      const list = bySource.get(row.tenant_id) ?? [];
      list.push(row.id);
      bySource.set(row.tenant_id, list);
    }

    const existingTables = new Set(
      (
        await env.DB.prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'table' AND name IN (${DEVICE_TENANT_TABLES_WITH_DEVICE_ID.map(() => "?").join(", ")})`,
        )
          .bind(...DEVICE_TENANT_TABLES_WITH_DEVICE_ID)
          .all<{ name: string }>()
      ).results?.map((row) => row.name) ?? [],
    );

    const statements: D1PreparedStatement[] = [];
    for (const [sourceTenantId, ids] of bySource) {
      const inClause = placeholders(ids.length);
      // Source-workspace policy state, static group membership, site assignment,
      // and internal notes do not follow a device into another tenant.
      statements.push(
        env.DB.prepare(
          `DELETE FROM device_software WHERE tenant_id = ? AND device_id IN (${inClause}) AND source = 'policy'`,
        ).bind(sourceTenantId, ...ids),
        env.DB.prepare(
          `DELETE FROM device_group_memberships WHERE tenant_id = ? AND device_id IN (${inClause})`,
        ).bind(sourceTenantId, ...ids),
        env.DB.prepare(`DELETE FROM device_notes WHERE tenant_id = ? AND device_id IN (${inClause})`).bind(
          sourceTenantId,
          ...ids,
        ),
        env.DB.prepare(
          `DELETE FROM software_policies WHERE tenant_id = ? AND target_type = 'device' AND target_id IN (${inClause})`,
        ).bind(sourceTenantId, ...ids),
        env.DB.prepare(
          `DELETE FROM patch_policies WHERE tenant_id = ? AND target_type = 'device' AND target_id IN (${inClause})`,
        ).bind(sourceTenantId, ...ids),
      );
      for (const table of DEVICE_TENANT_TABLES_WITH_DEVICE_ID) {
        if (!existingTables.has(table)) continue;
        statements.push(
          env.DB.prepare(
            `UPDATE ${table} SET tenant_id = ? WHERE device_id IN (${inClause}) AND tenant_id = ?`,
          ).bind(target.id, ...ids, sourceTenantId),
        );
      }
      statements.push(
        env.DB.prepare(
          `UPDATE devices SET tenant_id = ?, site_id = NULL, updated_at = ? WHERE id IN (${inClause}) AND tenant_id = ?`,
        ).bind(target.id, now, ...ids, sourceTenantId),
      );
    }
    await env.DB.batch(statements);

    const affectedTenants = new Set<string>([target.id, ...bySource.keys()]);
    for (const tenantId of affectedTenants) {
      try {
        await reconcileSoftwarePolicies(env, tenantId);
      } catch (error) {
        console.warn("Failed to reconcile software policies after device move", tenantId, error);
      }
    }
    try {
      await gatewayStub(env).refreshAllSoftware();
    } catch (error) {
      console.warn("Failed to refresh software after device move", error);
    }

    for (const row of moved) {
      await writeAudit({
        tenantId: row.tenant_id,
        actorUserId: ctx.user.id,
        action: "device.moved_out",
        targetType: "device",
        targetId: row.id,
        metadata: { deviceName: row.name, targetTenantId: target.id, targetTenantName: target.name, byPlatformAdmin: true },
      });
      await writeAudit({
        tenantId: target.id,
        actorUserId: ctx.user.id,
        action: "device.moved_in",
        targetType: "device",
        targetId: row.id,
        metadata: { deviceName: row.name, sourceTenantId: row.tenant_id, byPlatformAdmin: true },
      });
      try {
        await gatewayStub(env).evictDevice(row.id);
      } catch (error) {
        console.warn("Failed to evict moved device from gateway", row.id, error);
      }
    }

    return {
      moved: moved.length,
      skipped: deviceIds.length - moved.length,
      targetTenantId: target.id,
      targetName: target.name,
      movedDeviceIds: movedIds,
    };
  });
