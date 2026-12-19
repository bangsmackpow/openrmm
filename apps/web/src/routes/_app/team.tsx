import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import {
  Building2,
  Check,
  CircleAlert,
  Copy,
  LoaderCircle,
  LogOut,
  MailPlus,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { roleLabel } from "#/lib/access";
import { friendlyError, formatDateTime, formatRelativeTime } from "#/lib/format";
import { createWorkspaceFn, renameWorkspaceFn, switchWorkspaceFn } from "#/server/functions/context";
import {
  getTeamPageFn,
  inviteMemberFn,
  removeMemberFn,
  revokeInvitationFn,
  revokeMemberSessionsFn,
  updateMemberRoleFn,
  type TeamMemberView,
  type TeamInvitationView,
  type TeamPageData,
} from "#/server/functions/team";

export const Route = createFileRoute("/_app/team")({
  loader: () => getTeamPageFn(),
  component: TeamPage,
});

function roleBadgeClass(role: string): string {
  if (role === "owner") return "badge badge-ok";
  if (role === "admin") return "badge badge-run";
  if (role === "viewer") return "badge badge-warn";
  return "badge badge-muted";
}

function TeamPage() {
  const initial = Route.useLoaderData();
  const router = useRouter();
  const [data, setData] = useState<TeamPageData>(initial);
  const [origin, setOrigin] = useState("");
  const [hydrated, setHydrated] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [renameValue, setRenameValue] = useState(initial.workspace.name);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin" | "viewer">("member");
  const [lastInvite, setLastInvite] = useState<
    (TeamInvitationView & { emailSent?: boolean; emailError?: string }) | null
  >(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    setOrigin(window.location.origin);
    setHydrated(true);
    return () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    };
  }, []);

  useEffect(() => {
    setRenameValue(data.workspace.name);
  }, [data.workspace.id, data.workspace.name]);

  async function refresh() {
    setRefreshing(true);
    try {
      const next = await getTeamPageFn();
      setData(next);
      await router.invalidate();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setRefreshing(false);
    }
  }

  async function handleSwitchWorkspace(organizationId: string) {
    if (organizationId === data.workspace.id || busy) return;
    setBusy(`switch:${organizationId}`);
    setError(null);
    setNotice(null);
    setLastInvite(null);
    try {
      await switchWorkspaceFn({ data: { organizationId } });
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleCreateWorkspace(event: React.FormEvent) {
    event.preventDefault();
    if (newWorkspaceName.trim().length < 2 || busy) return;
    setBusy("create-workspace");
    setError(null);
    setNotice(null);
    try {
      const workspace = await createWorkspaceFn({ data: { name: newWorkspaceName.trim() } });
      setNewWorkspaceName("");
      setNotice(`Workspace "${workspace.name}" created and selected.`);
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleRenameWorkspace(event: React.FormEvent) {
    event.preventDefault();
    if (!data.canAdmin || renameValue.trim().length < 2 || busy) return;
    setBusy("rename-workspace");
    setError(null);
    setNotice(null);
    try {
      await renameWorkspaceFn({ data: { name: renameValue.trim() } });
      setNotice("Workspace renamed.");
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleInvite(event: React.FormEvent) {
    event.preventDefault();
    if (!data.canAdmin || !inviteEmail.trim() || busy) return;
    setBusy("invite");
    setError(null);
    setNotice(null);
    try {
      const invitation = await inviteMemberFn({
        data: { email: inviteEmail.trim(), role: inviteRole },
      });
      setInviteEmail("");
      setLastInvite(invitation);
      setNotice(
        invitation.emailSent
          ? `Invitation created for ${invitation.email} and emailed. You can also copy the link below.`
          : `Invitation created for ${invitation.email}. Email delivery is not configured${
              invitation.emailError ? ` (${invitation.emailError})` : ""
            }; copy the link below and send it to them.`,
      );
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleRevokeInvitation(invitationId: string) {
    if (busy) return;
    setBusy(`revoke:${invitationId}`);
    setError(null);
    setNotice(null);
    try {
      await revokeInvitationFn({ data: { invitationId } });
      if (lastInvite?.id === invitationId) setLastInvite(null);
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleRoleChange(member: TeamMemberView, role: "admin" | "member" | "viewer") {
    if (busy || member.role === role) return;
    setBusy(`role:${member.id}`);
    setError(null);
    setNotice(null);
    try {
      await updateMemberRoleFn({ data: { memberId: member.id, role } });
      setNotice(`${member.email} is now ${roleLabel(role)}.`);
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleRevokeSessions(member: TeamMemberView) {
    if (busy || member.activeSessions === 0) return;
    if (
      !window.confirm(
        `Sign out all ${member.activeSessions} active session(s) for ${member.email || member.name}? They will need to sign in again, including 2FA if enabled.`,
      )
    ) {
      return;
    }
    setBusy(`sessions:${member.id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await revokeMemberSessionsFn({ data: { memberId: member.id } });
      setData(result.page);
      setNotice(`Signed out ${result.revoked} session(s) for ${member.email || member.name}.`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleRemoveMember(member: TeamMemberView) {
    if (busy) return;
    if (!window.confirm(`Remove ${member.name || member.email} from ${data.workspace.name}?`)) return;
    setBusy(`remove:${member.id}`);
    setError(null);
    setNotice(null);
    try {
      await removeMemberFn({ data: { memberId: member.id } });
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function copyInviteLink(invitationId: string) {
    const link = `${origin}/accept-invitation?id=${encodeURIComponent(invitationId)}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(invitationId);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(null), 1800);
    } catch {
      setError("Could not copy the link. Select it and copy manually.");
    }
  }

  const inviteLink = (invitationId: string) =>
    `${origin}/accept-invitation?id=${encodeURIComponent(invitationId)}`;

  return (
    <div className="fade-in space-y-5" data-hydrated={hydrated}>
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Access</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            Team &amp; workspaces
          </h1>
          <p className="mt-1.5 text-sm text-mist-500">
            Invite technicians, manage workspace roles, and keep customer tenants separated.
          </p>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={refreshing} className="btn btn-sm">
          {refreshing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          Refresh
        </button>
      </header>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200"
        >
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="flex items-start gap-2.5 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-4 py-3 text-sm text-emerald-100">
          <Check className="mt-0.5 h-4 w-4 flex-none" />
          <span>{notice}</span>
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-4">
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Members</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    {data.workspace.name} · {data.members.length} member{data.members.length === 1 ? "" : "s"}
                  </p>
                </div>
              </div>
              <span className={`badge ${roleBadgeClass(data.role)}`}>You: {roleLabel(data.role)}</span>
            </div>
            <ul className="divide-y divide-white/[0.05]">
              {data.members.map((member) => {
                const isSelf = member.userId === data.currentUserId;
                const isOwner = member.role === "owner";
                return (
                  <li key={member.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-mist-100">
                        {member.name || member.email}
                        {isSelf ? <span className="ml-2 text-[11px] font-normal text-mist-500">(you)</span> : null}
                      </p>
                      <p className="truncate text-xs text-mist-500">{member.email}</p>
                      <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-mist-500">
                        <span className={`badge ${member.twoFactorEnabled ? "badge-ok" : "badge-warn"} px-1.5 py-0 text-[9px]`}>
                          {member.twoFactorEnabled ? "2FA on" : "2FA off"}
                        </span>
                        <span className="badge badge-muted px-1.5 py-0 text-[9px]">
                          {member.activeSessions} active session{member.activeSessions === 1 ? "" : "s"}
                        </span>
                        {member.lastSessionAt && (
                          <span suppressHydrationWarning>Last active {formatRelativeTime(member.lastSessionAt)}</span>
                        )}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {data.canAdmin && !isOwner && !isSelf ? (
                        <select
                          className="input w-auto py-1.5 text-xs"
                          value={member.role}
                          disabled={busy !== null}
                          onChange={(event) =>
                            void handleRoleChange(member, event.target.value as "admin" | "member" | "viewer")
                          }
                          aria-label={`Role for ${member.email}`}
                        >
                          <option value="member">Technician</option>
                          <option value="viewer">Viewer (read-only)</option>
                          <option value="admin">Admin</option>
                        </select>
                      ) : (
                        <span className={roleBadgeClass(member.role)}>{roleLabel(member.role)}</span>
                      )}
                      {data.canAdmin &&
                        !isSelf &&
                        member.activeSessions > 0 &&
                        (member.role !== "owner" || data.role === "owner") && (
                          <button
                            type="button"
                            className="btn btn-sm btn-icon"
                            disabled={busy !== null}
                            onClick={() => void handleRevokeSessions(member)}
                            title={`Sign out all sessions for ${member.email}`}
                            aria-label={`Sign out all sessions for ${member.email}`}
                            data-testid={`member-signout-${member.id}`}
                          >
                            {busy === `sessions:${member.id}` ? (
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <LogOut className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                      {data.canAdmin && !isOwner && !isSelf && (
                        <button
                          type="button"
                          className="btn btn-sm btn-icon text-red-200"
                          disabled={busy !== null}
                          onClick={() => void handleRemoveMember(member)}
                          title={`Remove ${member.email} from this workspace`}
                          aria-label={`Remove ${member.email} from this workspace`}
                        >
                          {busy === `remove:${member.id}` ? (
                            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {!data.canAdmin && (
              <p className="border-t border-white/[0.06] px-4 py-3 text-[11.5px] leading-relaxed text-mist-500">
                Technicians and viewers can inspect devices and results; operational actions depend on workspace
                policy. Workspace owners/admins manage members, roles, permissions, approvals, and enrollment tokens.
              </p>
            )}
          </section>

          {data.canAdmin && (
            <section className="panel overflow-hidden">
              <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
                <MailPlus className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Invite a technician</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    Create a one-time link; if email delivery is configured it is also emailed.
                  </p>
                </div>
              </div>
              <form onSubmit={handleInvite} className="flex flex-wrap items-end gap-3 px-4 py-4">
                <div className="min-w-[220px] flex-1">
                  <label htmlFor="invite-email" className="label">
                    Email
                  </label>
                  <input
                    id="invite-email"
                    type="email"
                    required
                    value={inviteEmail}
                    onChange={(event) => setInviteEmail(event.target.value)}
                    className="input"
                    placeholder="technician@company.com"
                  />
                </div>
                <div>
                  <label htmlFor="invite-role" className="label">
                    Role
                  </label>
                  <select
                    id="invite-role"
                    className="input w-auto py-2"
                    value={inviteRole}
                    onChange={(event) => setInviteRole(event.target.value as "member" | "admin" | "viewer")}
                  >
                    <option value="member">Technician</option>
                    <option value="viewer">Viewer (read-only)</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
                <button type="submit" disabled={busy !== null} className="btn btn-primary">
                  {busy === "invite" ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                  ) : (
                    <UserPlus className="h-4 w-4" />
                  )}
                  Create invite link
                </button>
              </form>

              {lastInvite && (
                <div className="mx-4 mb-4 rounded-lg border border-brand-400/25 bg-brand-400/[0.07] p-3">
                  <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-brand-300">
                    New invitation for {lastInvite.email}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <code className="min-w-0 flex-1 break-all rounded-md border border-white/[0.08] bg-black/30 px-2.5 py-2 font-mono text-[11.5px] text-mist-200">
                      {inviteLink(lastInvite.id)}
                    </code>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void copyInviteLink(lastInvite.id)}
                    >
                      {copied === lastInvite.id ? (
                        <Check className="h-3.5 w-3.5 text-emerald-300" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copied === lastInvite.id ? "Copied" : "Copy link"}
                    </button>
                  </div>
                </div>
              )}

              <div className="border-t border-white/[0.06] px-4 py-3.5">
                <h3 className="text-[11px] font-bold uppercase tracking-[0.14em] text-mist-500">
                  Pending invitations ({data.invitations.length})
                </h3>
                {data.invitations.length === 0 ? (
                  <p className="mt-2 text-xs text-mist-500">No pending invitations for this workspace.</p>
                ) : (
                  <ul className="mt-2 divide-y divide-white/[0.05]">
                    {data.invitations.map((invitation) => (
                      <li key={invitation.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                        <div className="min-w-0">
                          <p className="truncate text-[12.5px] text-mist-100">
                            {invitation.email}{" "}
                            <span className="text-mist-500">· {roleLabel(invitation.role)}</span>
                          </p>
                          <p className="mt-0.5 text-[11px] text-mist-500">
                            Expires {formatDateTime(invitation.expiresAt)}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void copyInviteLink(invitation.id)}
                          >
                            {copied === invitation.id ? (
                              <Check className="h-3.5 w-3.5 text-emerald-300" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                            {copied === invitation.id ? "Copied" : "Copy link"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm text-red-200"
                            disabled={busy !== null}
                            onClick={() => void handleRevokeInvitation(invitation.id)}
                          >
                            {busy === `revoke:${invitation.id}` ? (
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                            Revoke
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}
        </div>

        <aside className="min-w-0 space-y-4">
          <section className="panel overflow-hidden" data-testid="team-access-summary">
            <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <ShieldCheck className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Access assurance</h2>
                <p className="mt-0.5 text-xs text-mist-500">Identity strength and live sessions in this workspace.</p>
              </div>
            </div>
            <dl className="grid grid-cols-2 gap-px bg-white/[0.05]">
              <div className="bg-ink-900/80 px-4 py-3">
                <dt className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">Admins with 2FA</dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums text-mist-100">
                  {data.accessSummary.adminCount - data.accessSummary.adminsWithoutTwoFactor}
                  <span className="text-xs font-normal text-mist-500"> / {data.accessSummary.adminCount}</span>
                </dd>
              </div>
              <div className="bg-ink-900/80 px-4 py-3">
                <dt className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">Without 2FA</dt>
                <dd className={`mt-1 text-lg font-semibold tabular-nums ${data.accessSummary.membersWithoutTwoFactor > 0 ? "text-amber-200" : "text-emerald-200"}`}>
                  {data.accessSummary.membersWithoutTwoFactor}
                  <span className="text-xs font-normal text-mist-500"> / {data.accessSummary.memberCount}</span>
                </dd>
              </div>
              <div className="bg-ink-900/80 px-4 py-3">
                <dt className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">Active sessions</dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums text-mist-100">{data.accessSummary.activeSessions}</dd>
              </div>
              <div className="bg-ink-900/80 px-4 py-3">
                <dt className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">Pending invites</dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums text-mist-100">{data.accessSummary.pendingInvitations}</dd>
              </div>
            </dl>
            {(data.accessSummary.adminsWithoutTwoFactor > 0 || data.accessSummary.membersWithoutTwoFactor > 0) && (
              <p className="border-t border-white/[0.06] px-4 py-3 text-[11px] leading-relaxed text-mist-500">
                {data.accessSummary.adminsWithoutTwoFactor > 0
                  ? `${data.accessSummary.adminsWithoutTwoFactor} Owner/Admin account(s) have not enrolled 2FA. `
                  : ""}
                {data.canAdmin ? (
                  <Link to="/settings" className="font-medium text-brand-300 no-underline hover:text-brand-200">
                    Review 2FA enforcement and access policy
                  </Link>
                ) : (
                  "Ask an Owner/Admin to enforce 2FA and review technician permissions."
                )}
              </p>
            )}
          </section>

          <section className="panel overflow-hidden">
            <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <Building2 className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Workspaces / tenants</h2>
                <p className="mt-0.5 text-xs text-mist-500">Each workspace has isolated devices and data.</p>
              </div>
            </div>
            <ul className="divide-y divide-white/[0.05]">
              {data.workspaces.map((workspace) => {
                const active = workspace.id === data.workspace.id;
                return (
                  <li key={workspace.id} className="flex items-center justify-between gap-2 px-4 py-3">
                    <div className="min-w-0">
                      <p className={`truncate text-[13px] font-medium ${active ? "text-brand-200" : "text-mist-100"}`}>
                        {workspace.name}
                      </p>
                      <p className="mt-0.5 truncate text-[11px] text-mist-500">
                        {roleLabel(workspace.role)} · {workspace.slug}
                      </p>
                    </div>
                    {active ? (
                      <span className="badge badge-ok">Active</span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy !== null}
                        onClick={() => void handleSwitchWorkspace(workspace.id)}
                      >
                        {busy === `switch:${workspace.id}` && (
                          <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                        )}
                        Switch
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            <form onSubmit={handleCreateWorkspace} className="border-t border-white/[0.06] px-4 py-4">
              <label htmlFor="new-workspace" className="label">
                New workspace
              </label>
              <div className="flex gap-2">
                <input
                  id="new-workspace"
                  className="input min-w-0"
                  value={newWorkspaceName}
                  onChange={(event) => setNewWorkspaceName(event.target.value)}
                  placeholder="Customer or demo tenant"
                  maxLength={80}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busy !== null || newWorkspaceName.trim().length < 2}
                  title="Create a new isolated workspace"
                >
                  {busy === "create-workspace" ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                  ) : (
                    <Plus className="h-4 w-4" />
                  )}
                  Create
                </button>
              </div>
              <p className="mt-2 text-[11px] leading-relaxed text-mist-500">
                You become the owner of the new workspace. Use a separate tenant for each customer and keep a demo
                tenant for test machines.
              </p>
            </form>
          </section>

          {data.canAdmin && (
            <section className="panel overflow-hidden">
              <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
                <ShieldCheck className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Workspace name</h2>
                  <p className="mt-0.5 text-xs text-mist-500">Shown to every member in the sidebar.</p>
                </div>
              </div>
              <form onSubmit={handleRenameWorkspace} className="flex gap-2 px-4 py-4">
                <label htmlFor="rename-workspace" className="sr-only">
                  Workspace name
                </label>
                <input
                  id="rename-workspace"
                  className="input min-w-0"
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                  maxLength={80}
                />
                <button
                  type="submit"
                  className="btn"
                  disabled={
                    busy !== null ||
                    renameValue.trim().length < 2 ||
                    renameValue.trim() === data.workspace.name
                  }
                >
                  {busy === "rename-workspace" ? (
                    <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                  ) : null}
                  Save
                </button>
              </form>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
