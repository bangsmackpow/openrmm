import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getAuth } from "#/lib/auth";
import {
  getOptionalSession,
  isAdminRole,
  requestHeaders,
  requireAdmin,
  requireMember,
  writeAudit,
  type WorkspaceMembership,
} from "#/server/authz";
import { sendWorkspaceInvitationEmail } from "#/server/security/email";
import { clientIp, consumeRateLimit, hashedRateLimitKey } from "#/server/security/rate-limit";

async function checkLimit(headers: Headers, scope: string, identifier: string, windowSeconds: number, max: number) {
  const key = await hashedRateLimitKey(scope, `${clientIp(headers)}|${identifier}`);
  const decision = await consumeRateLimit(env, key, { windowSeconds, max });
  if (!decision.allowed) {
    throw new Error(`Too many requests. Try again in ${decision.retryAfterSeconds} seconds.`);
  }
}

export interface TeamMemberView {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: string;
  twoFactorEnabled: boolean;
  activeSessions: number;
  lastSessionAt: string | null;
  createdAt: string;
}

export interface TeamAccessSummary {
  memberCount: number;
  adminCount: number;
  adminsWithoutTwoFactor: number;
  membersWithoutTwoFactor: number;
  activeSessions: number;
  pendingInvitations: number;
}

export interface TeamInvitationView {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  createdAt: string;
}

export interface TeamPageData {
  workspace: WorkspaceMembership;
  workspaces: WorkspaceMembership[];
  role: string;
  canAdmin: boolean;
  currentUserId: string;
  members: TeamMemberView[];
  invitations: TeamInvitationView[];
  accessSummary: TeamAccessSummary;
}

interface MemberRow {
  id: string;
  user_id: string;
  name: string;
  email: string;
  role: string;
  two_factor_enabled: number | boolean | null;
  active_sessions: number;
  last_session_at: number | string | null;
  created_at: number | string | null;
}

interface InvitationRow {
  id: string;
  email: string;
  role: string | null;
  status: string;
  expires_at: number | string;
  created_at: number | string;
}

function asIso(value: number | string | Date | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number") return new Date(value).toISOString();
  if (typeof value === "string") return value;
  return "";
}

function toInvitationView(row: {
  id: string;
  email: string;
  role?: string | null;
  status?: string | null;
  expiresAt: number | string | Date;
  createdAt?: number | string | Date | null;
}): TeamInvitationView {
  return {
    id: row.id,
    email: row.email,
    role: row.role ?? "member",
    status: row.status ?? "pending",
    expiresAt: asIso(row.expiresAt),
    createdAt: asIso(row.createdAt),
  };
}

export const getTeamPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  return getTeamPageFnInternal(ctx);
});

const inviteSchema = z.object({
  email: z.string().trim().email().max(254),
  role: z.enum(["admin", "member", "viewer"]).default("member"),
});

export const inviteMemberFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => inviteSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    await checkLimit(requestHeaders(), "invite-create", ctx.tenant.id, 60 * 60, 50);
    const email = data.email.toLowerCase();
    const invitation = await getAuth().api.createInvitation({
      body: { email, role: data.role, organizationId: ctx.tenant.id },
      headers: requestHeaders(),
    });
    if (!invitation) throw new Error("Could not create invitation.");
    const baseUrl = (env.BETTER_AUTH_URL ?? "").trim().replace(/\/+$/, "");
    const inviteUrl = baseUrl ? `${baseUrl}/accept-invitation?id=${encodeURIComponent(invitation.id)}` : "";
    const emailResult = inviteUrl
      ? await sendWorkspaceInvitationEmail(env, {
          to: email,
          workspaceName: ctx.tenant.name,
          role: data.role,
          inviterName: ctx.user.name || ctx.user.email,
          url: inviteUrl,
        })
      : { sent: false, error: "BETTER_AUTH_URL is not configured." };
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "member.invited",
      targetType: "invitation",
      targetId: invitation.id,
      metadata: {
        email,
        role: data.role,
        expiresAt: asIso(invitation.expiresAt),
        emailSent: emailResult.sent,
      },
    });
    return {
      ...toInvitationView(invitation),
      emailSent: emailResult.sent,
      ...(emailResult.sent ? {} : { emailError: emailResult.error ?? "Email delivery is not configured." }),
    };
  });

export const revokeInvitationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ invitationId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    await getAuth().api.cancelInvitation({
      body: { invitationId: data.invitationId },
      headers: requestHeaders(),
    });
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "member.invitation_revoked",
      targetType: "invitation",
      targetId: data.invitationId,
    });
    return { revoked: true };
  });

const memberRoleSchema = z.object({
  memberId: z.string().min(1),
  role: z.enum(["admin", "member", "viewer"]),
});

export const updateMemberRoleFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => memberRoleSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const target = await env.DB.prepare(
      "SELECT user_id, role FROM member WHERE id = ? AND organization_id = ?",
    )
      .bind(data.memberId, ctx.tenant.id)
      .first<{ user_id: string; role: string }>();
    if (!target) throw new Error("Member not found in this workspace.");
    if (target.role === "owner") throw new Error("The workspace owner role cannot be changed here.");
    if (target.user_id === ctx.user.id) {
      throw new Error("Ask another Owner/Admin to change your own workspace role.");
    }
    const updated = await getAuth().api.updateMemberRole({
      body: { memberId: data.memberId, role: data.role, organizationId: ctx.tenant.id },
      headers: requestHeaders(),
    });
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "member.role_updated",
      targetType: "member",
      targetId: data.memberId,
      metadata: { role: data.role },
    });
    return { member: updated };
  });

export const removeMemberFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ memberId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const target = await env.DB.prepare(
      "SELECT user_id, role FROM member WHERE id = ? AND organization_id = ?",
    )
      .bind(data.memberId, ctx.tenant.id)
      .first<{ user_id: string; role: string }>();
    if (!target) throw new Error("Member not found in this workspace.");
    if (target.role === "owner" && ctx.role !== "owner") {
      throw new Error("Only an owner can remove another owner.");
    }
    await getAuth().api.removeMember({
      body: { memberIdOrEmail: data.memberId, organizationId: ctx.tenant.id },
      headers: requestHeaders(),
    });
    // Offboarding revokes the user's sessions immediately (all workspaces)
    // so a removed technician cannot keep using an existing browser session.
    const sessions = await env.DB.prepare("DELETE FROM session WHERE user_id = ?")
      .bind(target.user_id)
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "member.removed",
      targetType: "member",
      targetId: data.memberId,
      metadata: { role: target.role, sessionsRevoked: Number(sessions.meta.changes ?? 0) },
    });
    return { removed: true };
  });

export const revokeMemberSessionsFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ memberId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const target = await env.DB.prepare(
      `SELECT m.user_id, m.role, u.email
         FROM member m
         JOIN user u ON u.id = m.user_id
        WHERE m.id = ? AND m.organization_id = ?`,
    )
      .bind(data.memberId, ctx.tenant.id)
      .first<{ user_id: string; role: string; email: string }>();
    if (!target) throw new Error("Member not found in this workspace.");
    if (target.user_id === ctx.user.id) {
      throw new Error("Use the Security page to sign out your own other sessions.");
    }
    if (target.role === "owner" && ctx.role !== "owner") {
      throw new Error("Only an owner can revoke another owner's sessions.");
    }
    const result = await env.DB.prepare("DELETE FROM session WHERE user_id = ?")
      .bind(target.user_id)
      .run();
    const revoked = Number(result.meta.changes ?? 0);
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "member.sessions_revoked",
      targetType: "member",
      targetId: data.memberId,
      metadata: { email: target.email, role: target.role, revoked },
    });
    return { revoked, page: await getTeamPageFnInternal(ctx) };
  });

async function getTeamPageFnInternal(ctx: Awaited<ReturnType<typeof requireMember>>): Promise<TeamPageData> {
  const now = Date.now();
  const [memberRows, invitationRows] = await Promise.all([
    env.DB.prepare(
      `SELECT m.id, m.user_id, m.role, m.created_at, u.name, u.email,
              COALESCE(u.two_factor_enabled, 0) AS two_factor_enabled,
              (SELECT COUNT(*) FROM session s WHERE s.user_id = m.user_id AND s.expires_at > ?) AS active_sessions,
              (SELECT MAX(s.updated_at) FROM session s WHERE s.user_id = m.user_id) AS last_session_at
         FROM member m
         JOIN user u ON u.id = m.user_id
        WHERE m.organization_id = ?
        ORDER BY m.created_at ASC`,
    )
      .bind(now, ctx.tenant.id)
      .all<MemberRow>(),
    isAdminRole(ctx.role)
      ? env.DB.prepare(
          `SELECT id, email, role, status, expires_at, created_at
             FROM invitation
            WHERE organization_id = ? AND status = 'pending' AND expires_at > ?
            ORDER BY created_at DESC`,
        )
          .bind(ctx.tenant.id, now)
          .all<InvitationRow>()
      : Promise.resolve({ results: [] as InvitationRow[] }),
  ]);
  const members: TeamMemberView[] = (memberRows.results ?? []).map((row) => ({
    id: row.id,
    userId: row.user_id,
    name: row.name,
    email: row.email,
    role: row.role,
    twoFactorEnabled: Boolean(row.two_factor_enabled),
    activeSessions: Number(row.active_sessions ?? 0),
    lastSessionAt:
      row.last_session_at === null || row.last_session_at === undefined
        ? null
        : new Date(Number(row.last_session_at)).toISOString(),
    createdAt: asIso(row.created_at),
  }));
  const invitations = (invitationRows.results ?? []).map((row) =>
    toInvitationView({
      id: row.id,
      email: row.email,
      role: row.role,
      status: row.status,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    }),
  );
  const admins = members.filter((member) => isAdminRole(member.role));
  return {
    workspace: ctx.tenant,
    workspaces: ctx.workspaces,
    role: ctx.role,
    canAdmin: isAdminRole(ctx.role),
    currentUserId: ctx.user.id,
    members,
    invitations,
    accessSummary: {
      memberCount: members.length,
      adminCount: admins.length,
      adminsWithoutTwoFactor: admins.filter((member) => !member.twoFactorEnabled).length,
      membersWithoutTwoFactor: members.filter((member) => !member.twoFactorEnabled).length,
      activeSessions: members.reduce((total, member) => total + member.activeSessions, 0),
      pendingInvitations: invitations.length,
    },
  };
}

export const getInvitationPageFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ invitationId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const headers = requestHeaders();
    await checkLimit(headers, "invite-page", data.invitationId, 60, 60);
    const row = await env.DB.prepare(
      `SELECT i.id, i.email, i.role, i.status, i.expires_at, i.organization_id,
              o.name AS organization_name, u.email AS inviter_email
         FROM invitation i
         JOIN organization o ON o.id = i.organization_id
         LEFT JOIN user u ON u.id = i.inviter_id
        WHERE i.id = ?`,
    )
      .bind(data.invitationId)
      .first<{
        id: string;
        email: string;
        role: string | null;
        status: string;
        expires_at: number | string;
        organization_id: string;
        organization_name: string;
        inviter_email: string | null;
      }>();
    if (!row) return null;
    const session = await getOptionalSession();
    return {
      invitation: {
        id: row.id,
        email: row.email,
        role: row.role ?? "member",
        status: row.status,
        expiresAt: asIso(row.expires_at),
        expired: new Date(asIso(row.expires_at)).getTime() <= Date.now(),
        organizationId: row.organization_id,
        organizationName: row.organization_name,
        inviterEmail: row.inviter_email,
      },
      viewer: session
        ? { id: session.user.id, name: session.user.name, email: session.user.email }
        : null,
    };
  });

export const acceptInvitationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ invitationId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const session = await getOptionalSession();
    if (!session) throw new Error("Sign in first.");
    await checkLimit(requestHeaders(), "invite-accept", `${session.user.id}|${data.invitationId}`, 60 * 60, 30);
    const row = await env.DB.prepare(
      `SELECT i.id, i.email, i.role, i.status, i.expires_at, i.organization_id,
              o.name AS organization_name
         FROM invitation i
         JOIN organization o ON o.id = i.organization_id
        WHERE i.id = ?`,
    )
      .bind(data.invitationId)
      .first<{
        id: string;
        email: string;
        role: string | null;
        status: string;
        expires_at: number | string;
        organization_id: string;
        organization_name: string;
      }>();
    if (!row) throw new Error("Invitation not found.");
    if (row.status !== "pending" || new Date(asIso(row.expires_at)).getTime() <= Date.now()) {
      throw new Error("This invitation is no longer valid.");
    }
    if (row.email.toLowerCase() !== session.user.email.toLowerCase()) {
      throw new Error("This invitation is for a different email address.");
    }

    const existing = await env.DB.prepare(
      "SELECT id FROM member WHERE organization_id = ? AND user_id = ? LIMIT 1",
    )
      .bind(row.organization_id, session.user.id)
      .first<{ id: string }>();
    if (!existing) {
      await getAuth().api.acceptInvitation({
        body: { invitationId: data.invitationId },
        headers: requestHeaders(),
      });
    } else {
      await env.DB.prepare("UPDATE invitation SET status = 'accepted' WHERE id = ? AND status = 'pending'")
        .bind(data.invitationId)
        .run();
    }

    await getAuth().api.setActiveOrganization({
      body: { organizationId: row.organization_id },
      headers: requestHeaders(),
    });
    await writeAudit({
      tenantId: row.organization_id,
      actorUserId: session.user.id,
      action: "member.joined",
      targetType: "invitation",
      targetId: data.invitationId,
      metadata: { role: row.role ?? "member", email: row.email },
    });
    return {
      organizationId: row.organization_id,
      organizationName: row.organization_name,
    };
  });
