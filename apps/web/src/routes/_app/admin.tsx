import { createFileRoute, useRouter } from "@tanstack/react-router";
import {
  Activity,
  ArrowRightLeft,
  Building2,
  Check,
  CircleAlert,
  Copy,
  LoaderCircle,
  RefreshCw,
  UserPlus,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { roleLabel } from "#/lib/access";
import { friendlyError, formatDateTime } from "#/lib/format";
import {
  adminAddMemberFn,
  adminCreateTenantFn,
  adminInviteMemberFn,
  adminMoveDevicesFn,
  getAdminPageFn,
  type AdminPageData,
} from "#/server/functions/admin";

export const Route = createFileRoute("/_app/admin")({
  loader: () => getAdminPageFn(),
  component: AdminPage,
});

function AdminPage() {
  const initial = Route.useLoaderData();
  const router = useRouter();
  const [data, setData] = useState<AdminPageData>(initial);
  const [hydrated, setHydrated] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const [newTenantName, setNewTenantName] = useState("");
  const [newTenantOwner, setNewTenantOwner] = useState("");
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<string[]>([]);
  const [moveTargetId, setMoveTargetId] = useState(initial.tenants[0]?.id ?? "");
  const [inviteTenantId, setInviteTenantId] = useState(initial.tenants[0]?.id ?? "");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin" | "viewer">("member");
  const [lastInviteUrl, setLastInviteUrl] = useState<string | null>(null);
  const [addTenantId, setAddTenantId] = useState(initial.tenants[0]?.id ?? "");
  const [addEmail, setAddEmail] = useState("");
  const [addRole, setAddRole] = useState<"owner" | "admin" | "member" | "viewer">("member");

  const selectedSet = useMemo(() => new Set(selectedDeviceIds), [selectedDeviceIds]);
  const selectedCount = selectedDeviceIds.length;
  const allSelected = data.devices.length > 0 && selectedCount === data.devices.length;

  useEffect(() => {
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!data.tenants.some((tenant) => tenant.id === moveTargetId)) {
      setMoveTargetId(data.tenants[0]?.id ?? "");
    }
    if (!data.tenants.some((tenant) => tenant.id === inviteTenantId)) {
      setInviteTenantId(data.tenants[0]?.id ?? "");
    }
    if (!data.tenants.some((tenant) => tenant.id === addTenantId)) {
      setAddTenantId(data.tenants[0]?.id ?? "");
    }
  }, [addTenantId, data.tenants, inviteTenantId, moveTargetId]);

  async function refresh() {
    setRefreshing(true);
    try {
      const next = await getAdminPageFn();
      setData(next);
      await router.invalidate();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setRefreshing(false);
    }
  }

  function clearMessages() {
    setError(null);
    setNotice(null);
  }

  function toggleDevice(deviceId: string) {
    setSelectedDeviceIds((current) =>
      current.includes(deviceId) ? current.filter((id) => id !== deviceId) : [...current, deviceId],
    );
  }

  function toggleAll() {
    setSelectedDeviceIds(allSelected ? [] : data.devices.map((device) => device.id));
  }

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 1800);
    } catch {
      setError("Could not access the clipboard. Select the link and copy it manually.");
    }
  }

  async function handleCreateTenant(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    clearMessages();
    if (newTenantName.trim().length < 2) {
      setError("Tenant name must be at least 2 characters.");
      return;
    }
    setBusy("create-tenant");
    try {
      const tenant = await adminCreateTenantFn({
        data: { name: newTenantName.trim(), ownerEmail: newTenantOwner.trim() },
      });
      setNewTenantName("");
      setNewTenantOwner("");
      setNotice(`Tenant "${tenant.name}" created with ${tenant.ownerEmail} as owner.`);
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleMoveDevices() {
    if (busy || selectedCount === 0) return;
    clearMessages();
    const target = data.tenants.find((tenant) => tenant.id === moveTargetId);
    if (!target) {
      setError("Choose a target tenant.");
      return;
    }
    const alreadyThere = data.devices.filter(
      (device) => selectedSet.has(device.id) && device.tenantId === target.id,
    ).length;
    const moving = selectedCount - alreadyThere;
    if (moving === 0) {
      setError(`All selected devices are already in ${target.name}.`);
      return;
    }
    if (
      !window.confirm(
        `Move ${moving} device${moving === 1 ? "" : "s"} to "${target.name}"? Their jobs, software state, patches, alerts, and remote sessions move with them. Online agents reconnect into the new workspace.`,
      )
    ) {
      return;
    }
    setBusy("move-devices");
    try {
      const result = await adminMoveDevicesFn({
        data: { deviceIds: selectedDeviceIds, targetTenantId: target.id },
      });
      setSelectedDeviceIds([]);
      setNotice(
        `Moved ${result.moved} device${result.moved === 1 ? "" : "s"} to "${result.targetName}".${
          result.skipped ? ` ${result.skipped} already belonged there.` : ""
        } Online agents reconnect automatically.`,
      );
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleInvite(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !inviteEmail.trim()) return;
    clearMessages();
    setLastInviteUrl(null);
    setBusy("invite");
    try {
      const invitation = await adminInviteMemberFn({
        data: { tenantId: inviteTenantId, email: inviteEmail.trim(), role: inviteRole },
      });
      const link = `${window.location.origin}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;
      setInviteEmail("");
      setLastInviteUrl(link);
      setNotice(
        `Invitation created for ${invitation.email} to join "${invitation.tenantName}" as ${roleLabel(invitation.role)}. ${
          invitation.emailSent
            ? "It was also emailed; you can copy the link below."
            : `Email was not sent${invitation.emailError ? ` (${invitation.emailError})` : ""}; copy and share the link.`
        }`,
      );
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleAddMember(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !addEmail.trim()) return;
    clearMessages();
    setBusy("add-member");
    try {
      const result = await adminAddMemberFn({
        data: { tenantId: addTenantId, email: addEmail.trim(), role: addRole },
      });
      const tenant = data.tenants.find((item) => item.id === addTenantId);
      setAddEmail("");
      setNotice(`Added ${result.email} to "${tenant?.name ?? "tenant"}" as ${roleLabel(result.role)}.`);
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="fade-in space-y-5" data-hydrated={hydrated}>
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-amber-300">Platform admin</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            Tenants &amp; device moves
          </h1>
          <p className="mt-1.5 text-sm text-mist-500">
            Create customer tenants, add existing users or invite new ones, and move devices between workspaces.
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
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-4 py-3 text-sm text-emerald-100"
        >
          <Check className="mt-0.5 h-4 w-4 flex-none" />
          <span>{notice}</span>
        </div>
      )}

      <section className="panel overflow-hidden" data-testid="admin-operational-health">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] px-4 py-3.5">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-mist-500" />
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Operational health</h2>
              <p className="mt-0.5 text-xs text-mist-500">
                Background ticks, platform dependencies, and in-flight fleet work.
              </p>
            </div>
          </div>
          <span className={`badge ${data.operational.status === "ok" ? "badge-ok" : "badge-warn"}`}>
            {data.operational.status === "ok" ? "Healthy" : "Degraded"}
          </span>
        </div>
        <div className="grid gap-3 p-4 md:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs">
            <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">Dependencies</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <span className={`badge ${data.operational.databaseOk ? "badge-ok" : "badge-fail"}`}>D1</span>
              <span className={`badge ${data.operational.r2Ok ? "badge-ok" : "badge-fail"}`}>R2</span>
              <span className={`badge ${data.operational.emailBindingConfigured ? "badge-ok" : "badge-warn"}`}>Email binding</span>
              <span className={`badge ${data.operational.senderConfigured ? "badge-ok" : "badge-warn"}`}>Sender</span>
            </div>
          </div>
          <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs">
            <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">Fleet</p>
            <p className="mt-1.5 text-lg font-semibold tabular-nums text-mist-100">
              {data.operational.counts.onlineDevices}
              <span className="text-xs font-normal text-mist-500"> / {data.operational.counts.devices} online</span>
            </p>
            <p className="mt-0.5 text-[11px] text-mist-500">
              {data.operational.counts.openAlerts} open alert(s) - {data.operational.agentVersions.map((entry) => `${entry.version} (${entry.count})`).join(", ") || "no agents"}
            </p>
          </div>
          <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs">
            <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">In-flight work</p>
            <p className="mt-1.5 font-mono text-[11px] leading-relaxed text-mist-300">
              jobs {data.operational.counts.activeJobs} - patches {data.operational.counts.activePatchOperations} - uninstalls {data.operational.counts.activeSoftwareUninstalls}
            </p>
            <p className="mt-1 font-mono text-[11px] text-mist-300">
              approvals {data.operational.counts.pendingApprovals} - remote {data.operational.counts.activeRemoteSessions} - schedules {data.operational.counts.enabledReportSchedules}
            </p>
          </div>
          <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs">
            <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">Health endpoint</p>
            <p className="mt-1.5 font-mono text-[11px] text-mist-300">GET /api/health</p>
            <p className="mt-1 text-[11px] leading-relaxed text-mist-500">
              Uptime checks return 200 when D1 responds and 503 otherwise.
            </p>
          </div>
        </div>
        {data.operational.issues.length > 0 && (
          <div className="border-t border-amber-400/20 bg-amber-400/[0.05] px-4 py-3 text-[11.5px] leading-relaxed text-amber-100">
            {data.operational.issues.join(" ")}
          </div>
        )}
        <div className="overflow-x-auto border-t border-white/[0.06]">
          <table className="w-full min-w-[760px] text-left text-[11px]">
            <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
              <tr>
                <th className="px-4 py-2 font-semibold">Background tick</th>
                <th className="px-4 py-2 font-semibold">Status</th>
                <th className="px-4 py-2 font-semibold">Finished</th>
                <th className="px-4 py-2 text-right font-semibold">Duration</th>
                <th className="px-4 py-2 font-semibold">Last error</th>
              </tr>
            </thead>
            <tbody>
              {data.operational.ticks.map((tick) => (
                <tr key={tick.name} className="border-t border-white/[0.04]">
                  <td className="px-4 py-2 font-mono text-mist-200">{tick.name}</td>
                  <td className="px-4 py-2">
                    <span className={`badge ${tick.status === "ok" && !tick.stale ? "badge-ok" : tick.status === "error" ? "badge-fail" : "badge-warn"}`}>
                      {tick.stale ? "stale" : tick.status}
                    </span>
                  </td>
                  <td className="px-4 py-2 text-mist-400" suppressHydrationWarning>
                    {tick.lastFinishedAt ? formatDateTime(tick.lastFinishedAt) : "-"}
                  </td>
                  <td className="px-4 py-2 text-right font-mono text-mist-400">
                    {tick.lastDurationMs !== null ? `${tick.lastDurationMs} ms` : "-"}
                  </td>
                  <td className="max-w-[360px] truncate px-4 py-2 text-red-200" title={tick.lastError ?? undefined}>
                    {tick.lastError ?? "-"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-4">
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <ArrowRightLeft className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Move devices between tenants</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    Migrates jobs, software state, patches, health, alerts, and sessions with each device.
                  </p>
                </div>
              </div>
              <span className="badge badge-muted">{selectedCount} selected</span>
            </div>

            <div className="flex flex-wrap items-end gap-3 border-b border-white/[0.06] px-4 py-3">
              <div className="min-w-[200px] flex-1">
                <label htmlFor="move-target" className="label">
                  Destination tenant
                </label>
                <select
                  id="move-target"
                  className="input"
                  value={moveTargetId}
                  onChange={(event) => setMoveTargetId(event.target.value)}
                >
                  {data.tenants.map((tenant) => (
                    <option key={tenant.id} value={tenant.id}>
                      {tenant.name} ({tenant.deviceCount} device{tenant.deviceCount === 1 ? "" : "s"})
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                onClick={() => void handleMoveDevices()}
                disabled={busy !== null || selectedCount === 0 || !moveTargetId}
                className="btn btn-primary btn-sm"
              >
                {busy === "move-devices" ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                )}
                Move selected
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={toggleAll}
                disabled={data.devices.length === 0}
              >
                {allSelected ? "Clear selection" : "Select all"}
              </button>
            </div>

            {data.devices.length === 0 ? (
              <p className="px-4 py-4 text-xs text-mist-500">No devices enrolled in any tenant yet.</p>
            ) : (
              <div className="max-h-[520px] overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-ink-950/95 text-[10px] uppercase tracking-[0.12em] text-mist-500">
                    <tr className="border-b border-white/[0.06]">
                      <th className="w-9 px-3 py-2">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={toggleAll}
                          aria-label="Select all devices"
                        />
                      </th>
                      <th className="px-2 py-2 font-semibold">Device</th>
                      <th className="px-2 py-2 font-semibold">Tenant</th>
                      <th className="px-2 py-2 font-semibold">OS</th>
                      <th className="px-2 py-2 font-semibold">Last seen</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.04]">
                    {data.devices.map((device) => (
                      <tr key={device.id} className="hover:bg-white/[0.02]">
                        <td className="px-3 py-2 align-top">
                          <input
                            type="checkbox"
                            checked={selectedSet.has(device.id)}
                            onChange={() => toggleDevice(device.id)}
                            aria-label={`Select ${device.name}`}
                          />
                        </td>
                        <td className="px-2 py-2 align-top">
                          <p className="font-medium text-mist-100">{device.name}</p>
                          <p className="mt-0.5 font-mono text-[10.5px] text-mist-500">
                            {device.hostname} · agent {device.agentVersion}
                          </p>
                        </td>
                        <td className="px-2 py-2 align-top text-mist-300">{device.tenantName}</td>
                        <td className="px-2 py-2 align-top text-mist-400">
                          {device.os}
                          {device.osVersion ? ` · ${device.osVersion}` : ""}
                        </td>
                        <td className="px-2 py-2 align-top text-mist-500">
                          {device.lastSeenAt ? formatDateTime(device.lastSeenAt) : "Never"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel overflow-hidden">
            <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <Building2 className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Tenants ({data.tenants.length})</h2>
                <p className="mt-0.5 text-xs text-mist-500">
                  Each tenant is an isolated workspace boundary for devices, jobs, software, patches, and alerts.
                </p>
              </div>
            </div>
            <ul className="divide-y divide-white/[0.05]">
              {data.tenants.map((tenant) => (
                <li key={tenant.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-mist-100">{tenant.name}</p>
                    <p className="mt-0.5 truncate font-mono text-[10.5px] text-mist-500">
                      {tenant.slug} · {tenant.id}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="badge badge-muted">
                      <Users className="h-3 w-3" /> {tenant.memberCount} member{tenant.memberCount === 1 ? "" : "s"}
                    </span>
                    <span className="badge badge-run">{tenant.deviceCount} device{tenant.deviceCount === 1 ? "" : "s"}</span>
                    {tenant.pendingInvitations > 0 && (
                      <span className="badge badge-warn">{tenant.pendingInvitations} pending invite{tenant.pendingInvitations === 1 ? "" : "s"}</span>
                    )}
                    <span className="text-mist-500">Created {formatDateTime(tenant.createdAt)}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>

        <aside className="min-w-0 space-y-4">
          <section className="panel overflow-hidden">
            <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <Building2 className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Create tenant</h2>
                <p className="mt-0.5 text-xs text-mist-500">Starts empty; move devices in after creation.</p>
              </div>
            </div>
            <form onSubmit={handleCreateTenant} className="space-y-3 p-4">
              <div>
                <label htmlFor="new-tenant-name" className="label">
                  Tenant name
                </label>
                <input
                  id="new-tenant-name"
                  className="input"
                  required
                  minLength={2}
                  maxLength={80}
                  value={newTenantName}
                  onChange={(event) => setNewTenantName(event.target.value)}
                  placeholder="Erickson | Sederstrom"
                />
              </div>
              <div>
                <label htmlFor="new-tenant-owner" className="label">
                  Owner email (existing account)
                </label>
                <input
                  id="new-tenant-owner"
                  type="email"
                  className="input"
                  value={newTenantOwner}
                  onChange={(event) => setNewTenantOwner(event.target.value)}
                  placeholder="Leave blank to make yourself owner"
                />
              </div>
              <button type="submit" disabled={busy !== null} className="btn btn-primary btn-sm">
                {busy === "create-tenant" ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Building2 className="h-3.5 w-3.5" />
                )}
                Create tenant
              </button>
            </form>
          </section>

          <section className="panel overflow-hidden">
            <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <UserPlus className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Invite someone to a tenant</h2>
                <p className="mt-0.5 text-xs text-mist-500">
                  Creates a 7-day one-time link for a new or existing email.
                </p>
              </div>
            </div>
            <form onSubmit={handleInvite} className="space-y-3 p-4">
              <div>
                <label htmlFor="admin-invite-tenant" className="label">
                  Tenant
                </label>
                <select
                  id="admin-invite-tenant"
                  className="input"
                  value={inviteTenantId}
                  onChange={(event) => setInviteTenantId(event.target.value)}
                >
                  {data.tenants.map((tenant) => (
                    <option key={tenant.id} value={tenant.id}>
                      {tenant.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_120px]">
                <div>
                  <label htmlFor="admin-invite-email" className="label">
                    Email
                  </label>
                  <input
                    id="admin-invite-email"
                    type="email"
                    required
                    className="input"
                    value={inviteEmail}
                    onChange={(event) => setInviteEmail(event.target.value)}
                    placeholder="person@company.com"
                  />
                </div>
                <div>
                  <label htmlFor="admin-invite-role" className="label">
                    Role
                  </label>
                  <select
                    id="admin-invite-role"
                    className="input"
                    value={inviteRole}
                    onChange={(event) => setInviteRole(event.target.value as "member" | "admin" | "viewer")}
                  >
                    <option value="member">Technician</option>
                    <option value="viewer">Viewer (read-only)</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
              </div>
              <button type="submit" disabled={busy !== null} className="btn btn-primary btn-sm">
                {busy === "invite" ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <UserPlus className="h-3.5 w-3.5" />
                )}
                Create invite link
              </button>
              {lastInviteUrl && (
                <div className="rounded-lg border border-brand-400/25 bg-brand-400/[0.07] p-2.5">
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-mist-200">
                      {lastInviteUrl}
                    </code>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void copyText(lastInviteUrl, "invite-link")}
                    >
                      {copied === "invite-link" ? (
                        <Check className="h-3.5 w-3.5 text-emerald-300" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copied === "invite-link" ? "Copied" : "Copy"}
                    </button>
                  </div>
                </div>
              )}
            </form>
          </section>

          <section className="panel overflow-hidden">
            <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <Users className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Add existing account to tenant</h2>
                <p className="mt-0.5 text-xs text-mist-500">For someone who has already signed in once.</p>
              </div>
            </div>
            <form onSubmit={handleAddMember} className="space-y-3 p-4">
              <div>
                <label htmlFor="admin-add-tenant" className="label">
                  Tenant
                </label>
                <select
                  id="admin-add-tenant"
                  className="input"
                  value={addTenantId}
                  onChange={(event) => setAddTenantId(event.target.value)}
                >
                  {data.tenants.map((tenant) => (
                    <option key={tenant.id} value={tenant.id}>
                      {tenant.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_110px]">
                <div>
                  <label htmlFor="admin-add-email" className="label">
                    Account email
                  </label>
                  <input
                    id="admin-add-email"
                    type="email"
                    required
                    className="input"
                    value={addEmail}
                    onChange={(event) => setAddEmail(event.target.value)}
                    placeholder="existing@company.com"
                  />
                </div>
                <div>
                  <label htmlFor="admin-add-role" className="label">
                    Role
                  </label>
                  <select
                    id="admin-add-role"
                    className="input"
                    value={addRole}
                    onChange={(event) => setAddRole(event.target.value as "owner" | "admin" | "member" | "viewer")}
                  >
                    <option value="member">Technician</option>
                    <option value="viewer">Viewer (read-only)</option>
                    <option value="admin">Admin</option>
                    <option value="owner">Owner</option>
                  </select>
                </div>
              </div>
              <button type="submit" disabled={busy !== null} className="btn btn-sm">
                {busy === "add-member" ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <UserPlus className="h-3.5 w-3.5" />
                )}
                Add to tenant
              </button>
            </form>
          </section>
        </aside>
      </div>
    </div>
  );
}
