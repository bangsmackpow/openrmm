import { Link, Outlet, createFileRoute, redirect, useNavigate, useRouter } from "@tanstack/react-router";
import { Activity, BarChart3, Building2, ClipboardCheck, FileText, Layers, LayoutDashboard, LoaderCircle, LogOut, MapPin, MonitorSmartphone, Package, ScrollText, Search, Settings, Shield, ShieldAlert, ShieldCheck, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { Brand } from "#/components/Brand";
import { CommandPalette } from "#/components/CommandPalette";
import { ThemeToggle } from "#/components/ThemeToggle";
import { AppAccessProvider } from "#/lib/access-client";
import { roleLabel as accessRoleLabel } from "#/lib/access";
import { authClient } from "#/lib/auth-client";
import { getAppContextFn } from "#/server/functions/context";

export const Route = createFileRoute("/_app")({
  beforeLoad: async () => {
    const ctx = await getAppContextFn();
    if (!ctx) throw redirect({ to: "/login" });
    if (!ctx.tenant) throw redirect({ to: "/setup" });
    return { app: { ...ctx, tenant: ctx.tenant } };
  },
  component: AppLayout,
});

function AppLayout() {
  const { app } = Route.useRouteContext();
  const router = useRouter();
  const navigate = useNavigate();
  const [signingOut, setSigningOut] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const initials = app.user.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
  const roleLabel = accessRoleLabel(app.role);
  const canAdmin = app.role === "owner" || app.role === "admin";
  const readOnly = !Object.values(app.permissions ?? {}).some(Boolean);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await authClient.signOut();
      await router.invalidate();
      await navigate({ to: "/login" });
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="min-h-screen lg:flex">
      <aside className="sticky top-0 hidden h-screen w-[256px] flex-none flex-col border-r border-line bg-ink-950/55 p-5 backdrop-blur-xl lg:flex">
        <Brand />

        <button
          type="button"
          onClick={() => setPaletteOpen(true)}
          className="mt-4 flex w-full items-center justify-between gap-2 rounded-lg border border-line bg-surface-subtle px-3 py-2 text-left text-xs text-mist-400 transition-colors hover:border-brand-400/25 hover:bg-surface-hover"
          data-testid="quick-jump-open"
          title="Quick jump (Ctrl+K)"
        >
          <span className="flex items-center gap-2">
            <Search className="h-3.5 w-3.5" />
            Quick jump
          </span>
          <kbd className="rounded border border-line px-1.5 py-0.5 font-mono text-[10px] text-mist-500">Ctrl K</kbd>
        </button>

        <div className="mt-4">
          <p className="px-2.5 text-[10px] font-bold uppercase tracking-[0.18em] text-mist-500">Workspace</p>
          <Link
            to="/team"
            className="mt-2 block rounded-lg border border-line bg-surface-subtle px-3 py-2.5 no-underline transition-colors hover:border-brand-400/25 hover:bg-surface-hover"
            title="Manage workspaces and team access"
          >
            <span className="flex items-center justify-between gap-2">
              <span className="truncate text-[13px] font-semibold text-mist-100">{app.tenant.name}</span>
              <Users className="h-3.5 w-3.5 flex-none text-mist-500" />
            </span>
            <span className="mt-0.5 block truncate text-[11px] text-mist-500">
              {roleLabel} · {app.tenant.slug}
            </span>
          </Link>
        </div>

        <nav className="mt-4 min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5" aria-label="Primary">
          <Link to="/" activeOptions={{ exact: true }} activeProps={{ "data-status": "active" }} className="nav-link">
            <LayoutDashboard className="h-4 w-4" /> Overview
          </Link>
          <Link to="/devices" activeProps={{ "data-status": "active" }} className="nav-link">
            <MonitorSmartphone className="h-4 w-4" /> Devices
          </Link>
          <Link to="/sites" activeProps={{ "data-status": "active" }} className="nav-link">
            <MapPin className="h-4 w-4" /> Sites
          </Link>
          <Link to="/groups" activeProps={{ "data-status": "active" }} className="nav-link">
            <Layers className="h-4 w-4" /> Groups
          </Link>
          <Link to="/software" activeProps={{ "data-status": "active" }} className="nav-link">
            <Package className="h-4 w-4" /> Software
          </Link>
          <Link to="/scripts" activeProps={{ "data-status": "active" }} className="nav-link">
            <FileText className="h-4 w-4" /> Scripts
          </Link>
          <Link to="/patches" activeProps={{ "data-status": "active" }} className="nav-link">
            <Shield className="h-4 w-4" /> Patches
          </Link>
          <Link to="/vulnerabilities" activeProps={{ "data-status": "active" }} className="nav-link">
            <ShieldAlert className="h-4 w-4" /> Vulnerabilities
          </Link>
          <Link to="/reports" activeProps={{ "data-status": "active" }} className="nav-link">
            <BarChart3 className="h-4 w-4" /> Reports
          </Link>
          <Link to="/approvals" activeProps={{ "data-status": "active" }} className="nav-link">
            <ClipboardCheck className="h-4 w-4" /> Approvals
          </Link>
          <Link to="/monitoring" activeProps={{ "data-status": "active" }} className="nav-link">
            <Activity className="h-4 w-4" /> Monitoring
          </Link>
          {canAdmin && (
            <Link to="/audit" activeProps={{ "data-status": "active" }} className="nav-link">
              <ScrollText className="h-4 w-4" /> Audit log
            </Link>
          )}
          {canAdmin && (
            <Link to="/settings" activeProps={{ "data-status": "active" }} className="nav-link">
              <Settings className="h-4 w-4" /> Workspace settings
            </Link>
          )}
          <Link to="/security" activeProps={{ "data-status": "active" }} className="nav-link">
            <ShieldCheck className="h-4 w-4" /> Security
          </Link>
          <Link to="/team" activeProps={{ "data-status": "active" }} className="nav-link">
            <Users className="h-4 w-4" /> Team &amp; access
          </Link>
          {app.platformAdmin && (
            <Link to="/admin" activeProps={{ "data-status": "active" }} className="nav-link">
              <Building2 className="h-4 w-4" /> Platform admin
            </Link>
          )}
        </nav>

        <div className="rounded-xl border border-line bg-surface-subtle p-3">
          <div className="flex items-center gap-2.5">
            <span className="grid h-8 w-8 flex-none place-items-center rounded-full bg-brand-400/15 text-xs font-bold text-brand-300">
              {initials || "A"}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12.5px] font-semibold text-mist-100">{app.user.name}</p>
              <p className="truncate text-[11px] text-mist-500">{app.user.email}</p>
            </div>
            <ThemeToggle
              compact
              testId="theme-toggle"
              className="btn btn-sm btn-icon flex-none text-mist-300"
            />
          </div>
          <button
            type="button"
            onClick={handleSignOut}
            disabled={signingOut}
            className="btn btn-sm mt-3 w-full justify-start text-mist-300"
          >
            {signingOut ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <LogOut className="h-3.5 w-3.5" />}
            Sign out
          </button>
        </div>
      </aside>

      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-line bg-ink-950/75 px-4 py-3 backdrop-blur-xl lg:hidden">
          <Brand compact />
          <nav className="flex items-center gap-1 overflow-x-auto" aria-label="Mobile primary">
            <Link to="/" activeOptions={{ exact: true }} activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <LayoutDashboard className="h-4 w-4" />
            </Link>
            <Link to="/devices" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <MonitorSmartphone className="h-4 w-4" />
            </Link>
            <Link to="/sites" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <MapPin className="h-4 w-4" />
            </Link>
            <Link to="/groups" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <Layers className="h-4 w-4" />
            </Link>
            <Link to="/software" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <Package className="h-4 w-4" />
            </Link>
            <Link to="/scripts" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <FileText className="h-4 w-4" />
            </Link>
            <Link to="/patches" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <Shield className="h-4 w-4" />
            </Link>
            <Link to="/vulnerabilities" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <ShieldAlert className="h-4 w-4" />
            </Link>
            <Link to="/reports" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <BarChart3 className="h-4 w-4" />
            </Link>
            <Link to="/approvals" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <ClipboardCheck className="h-4 w-4" />
            </Link>
            <Link to="/monitoring" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <Activity className="h-4 w-4" />
            </Link>
            {canAdmin && (
              <Link to="/audit" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
                <ScrollText className="h-4 w-4" />
              </Link>
            )}
            {canAdmin && (
              <Link to="/settings" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
                <Settings className="h-4 w-4" />
              </Link>
            )}
            <Link to="/security" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <ShieldCheck className="h-4 w-4" />
            </Link>
            <Link to="/team" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
              <Users className="h-4 w-4" />
            </Link>
            {app.platformAdmin && (
              <Link to="/admin" activeProps={{ "data-status": "active" }} className="nav-link px-2.5 py-1.5">
                <Building2 className="h-4 w-4" />
              </Link>
            )}
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="nav-link border-0 bg-transparent px-2.5 py-1.5"
              aria-label="Quick jump"
              title="Quick jump (Ctrl+K)"
              data-testid="quick-jump-open-mobile"
            >
              <Search className="h-4 w-4" />
            </button>
            <ThemeToggle compact className="nav-link border-0 bg-transparent px-2.5 py-1.5" />
            <button
              type="button"
              onClick={handleSignOut}
              disabled={signingOut}
              className="nav-link border-0 bg-transparent px-2.5 py-1.5"
              aria-label="Sign out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </nav>
        </header>

        <main className="mx-auto w-full max-w-[1320px] px-4 py-6 sm:px-7 lg:px-10 lg:py-9">
          <AppAccessProvider role={app.role} permissions={app.permissions}>
            {app.twoFactorRequired && !app.twoFactorEnabled && (
              <div
                role="alert"
                className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/25 bg-amber-400/[0.08] px-4 py-3 text-sm text-amber-100"
              >
                <span>
                  This workspace requires two-factor authentication. Enable an authenticator app before using workspace
                  pages and actions.
                </span>
                <Link to="/security" className="btn btn-primary btn-sm no-underline">
                  Open Security
                </Link>
              </div>
            )}
            {readOnly && (
              <div
                role="status"
                data-testid="read-only-banner"
                className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface-subtle px-4 py-3 text-xs text-mist-300"
              >
                <span>
                  Read-only access: your {roleLabel.toLowerCase()} role or workspace policy disables operational
                  actions. You can still inspect devices, findings, reports, and audit data.
                </span>
                {canAdmin ? (
                  <Link to="/settings" className="btn btn-sm no-underline">
                    <Settings className="h-3.5 w-3.5" /> Workspace settings
                  </Link>
                ) : null}
              </div>
            )}
            <Outlet />
          </AppAccessProvider>
        </main>
      </div>
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        canAdmin={canAdmin}
        platformAdmin={app.platformAdmin}
      />
    </div>
  );
}
