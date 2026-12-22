import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Bell, CircleAlert, LoaderCircle, Save, Settings, ShieldCheck } from "lucide-react";
import { friendlyError } from "#/lib/format";
import { ALERT_MIN_SEVERITIES, MAX_PATCH_DEADLINE_DAYS, MAX_VULNERABILITY_SLA_DAYS } from "#/lib/settings";
import {
  getSettingsPageFn,
  updateTenantSettingsFn,
  type SettingsPageData,
} from "#/server/functions/settings";

export const Route = createFileRoute("/_app/settings")({
  loader: () => getSettingsPageFn(),
  component: SettingsPage,
});

function SettingsPage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState<SettingsPageData>(initial);
  const [alertEmailTo, setAlertEmailTo] = useState(initial.settings.alertEmailTo ?? "");
  const [alertMinSeverity, setAlertMinSeverity] = useState(initial.settings.alertMinSeverity);
  const [notifySecurityAlerts, setNotifySecurityAlerts] = useState(initial.settings.notifySecurityAlerts);
  const [requireTwoFactor, setRequireTwoFactor] = useState(initial.settings.requireTwoFactor);
  const [requireUninstallApproval, setRequireUninstallApproval] = useState(initial.settings.requireUninstallApproval);
  const [requireScriptApproval, setRequireScriptApproval] = useState(initial.settings.requireScriptApproval);
  const [requireTerminalApproval, setRequireTerminalApproval] = useState(initial.settings.requireTerminalApproval);
  const [requireRemoteAccessApproval, setRequireRemoteAccessApproval] = useState(
    initial.settings.requireRemoteAccessApproval,
  );
  const [requireFileTransferApproval, setRequireFileTransferApproval] = useState(
    initial.settings.requireFileTransferApproval,
  );
  const [allowTechnicianScripts, setAllowTechnicianScripts] = useState(initial.settings.allowTechnicianScripts);
  const [allowTechnicianTerminal, setAllowTechnicianTerminal] = useState(initial.settings.allowTechnicianTerminal);
  const [allowTechnicianRemoteAccess, setAllowTechnicianRemoteAccess] = useState(
    initial.settings.allowTechnicianRemoteAccess,
  );
  const [allowTechnicianFileTransfer, setAllowTechnicianFileTransfer] = useState(
    initial.settings.allowTechnicianFileTransfer,
  );
  const [allowTechnicianSoftware, setAllowTechnicianSoftware] = useState(initial.settings.allowTechnicianSoftware);
  const [allowTechnicianPatches, setAllowTechnicianPatches] = useState(initial.settings.allowTechnicianPatches);
  const [allowTechnicianVulnerabilities, setAllowTechnicianVulnerabilities] = useState(
    initial.settings.allowTechnicianVulnerabilities,
  );
  const [allowTechnicianDevices, setAllowTechnicianDevices] = useState(initial.settings.allowTechnicianDevices);
  const [patchDeadlineDays, setPatchDeadlineDays] = useState(String(initial.settings.patchDeadlineDays));
  const [vulnerabilitySlaDays, setVulnerabilitySlaDays] = useState(String(initial.settings.vulnerabilitySlaDays));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function handleSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const response = await updateTenantSettingsFn({
        data: {
          alertEmailTo: alertEmailTo.trim() || null,
          alertMinSeverity: alertMinSeverity as (typeof ALERT_MIN_SEVERITIES)[number],
          notifySecurityAlerts,
          requireTwoFactor,
          requireUninstallApproval,
          requireScriptApproval,
          requireTerminalApproval,
          requireRemoteAccessApproval,
          requireFileTransferApproval,
          allowTechnicianScripts,
          allowTechnicianTerminal,
          allowTechnicianRemoteAccess,
          allowTechnicianFileTransfer,
          allowTechnicianSoftware,
          allowTechnicianPatches,
          allowTechnicianVulnerabilities,
          allowTechnicianDevices,
          patchDeadlineDays: Number(patchDeadlineDays),
          vulnerabilitySlaDays: Number(vulnerabilitySlaDays),
        },
      });
      setData((previous) => ({ ...previous, settings: response.settings }));
      setAlertEmailTo(response.settings.alertEmailTo ?? "");
      setNotice("Workspace settings saved.");
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fade-in space-y-6" data-page="settings">
      <header>
        <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Workspace administration</p>
        <h1 className="mt-1.5 flex items-center gap-2.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
          <Settings className="h-6 w-6 text-brand-300" /> Workspace settings
        </h1>
        <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-mist-500">
          Control where security alerts are sent, how long risky endpoints may stay unpatched or un-remediated, and
          which high-risk operations require a second administrator&apos;s approval.
        </p>
      </header>

      {error && (
        <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200">
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-4 py-3 text-sm text-emerald-100">
          {notice}
        </div>
      )}

      <form className="space-y-5" onSubmit={handleSave}>
        <section className="panel p-4 sm:p-5">
          <div className="flex items-start gap-2.5">
            <Bell className="mt-0.5 h-4 w-4 text-brand-300" />
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Alert notifications</h2>
              <p className="mt-0.5 text-xs leading-relaxed text-mist-500">
                Workspace recipients receive alert emails for this workspace only. Leave empty to fall back to the
                Worker-level <span className="font-mono">ALERT_EMAIL_TO</span> address.
              </p>
            </div>
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <label className="block text-xs md:col-span-2">
              <span className="font-semibold text-mist-200">Workspace alert email recipients</span>
              <input
                type="text"
                value={alertEmailTo}
                onChange={(event) => setAlertEmailTo(event.target.value)}
                placeholder="alerts@example.com, oncall@example.com"
                className="input mt-1.5 w-full font-mono text-[12px]"
                data-testid="settings-alert-email"
              />
              <span className="mt-1 block text-[11px] text-mist-500">
                Comma-separated email addresses (up to 20). Invalid addresses are ignored when saved.
              </span>
            </label>
            <label className="block text-xs">
              <span className="font-semibold text-mist-200">Minimum alert severity to email</span>
              <select
                value={alertMinSeverity}
                onChange={(event) => setAlertMinSeverity(event.target.value as typeof alertMinSeverity)}
                className="input mt-1.5 w-full"
                data-testid="settings-alert-severity"
              >
                {ALERT_MIN_SEVERITIES.map((severity) => (
                  <option key={severity} value={severity}>
                    {severity === "info" ? "Info and above" : severity === "warning" ? "Warning and critical" : "Critical only"}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-[11px] text-mist-500">
                Alerts below this severity still appear in the console; only email is suppressed.
              </span>
            </label>
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle p-3 text-xs">
              <input
                type="checkbox"
                checked={notifySecurityAlerts}
                onChange={(event) => setNotifySecurityAlerts(event.target.checked)}
                className="mt-0.5"
                data-testid="settings-security-alerts"
              />
              <span>
                <span className="block font-semibold text-mist-200">Email patch deadline and CVE SLA alerts</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                  When disabled, overdue patch and vulnerability alerts are still created in the console but no email is sent.
                </span>
              </span>
            </label>
          </div>
          <div className="mt-3 flex flex-wrap gap-2 text-[11px]">
            <span className={`badge ${data.emailBindingConfigured ? "badge-ok" : "badge-warn"}`}>
              EMAIL binding {data.emailBindingConfigured ? "configured" : "not configured"}
            </span>
            <span className={`badge ${data.workerAlertEmailFromConfigured ? "badge-ok" : "badge-warn"}`}>
              Sender {data.workerAlertEmailFromConfigured ? "configured" : "not configured"}
            </span>
            <span className={`badge ${data.settings.alertEmailTo || data.workerAlertEmailFallbackConfigured ? "badge-ok" : "badge-warn"}`}>
              {data.settings.alertEmailTo
                ? "Workspace recipients set"
                : data.workerAlertEmailFallbackConfigured
                  ? "Using Worker fallback recipient"
                  : "No recipients configured"}
            </span>
          </div>
        </section>

        <section className="panel p-4 sm:p-5">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="mt-0.5 h-4 w-4 text-brand-300" />
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Patch deadlines and vulnerability SLA</h2>
              <p className="mt-0.5 text-xs leading-relaxed text-mist-500">
                The security posture cron checks every five minutes and opens/resolves alerts when a device has missing
                security updates or un-remediated critical/important CVEs older than these limits.
              </p>
            </div>
          </div>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <label className="block text-xs">
              <span className="font-semibold text-mist-200">Patch install deadline (days)</span>
              <input
                type="number"
                min={0}
                max={MAX_PATCH_DEADLINE_DAYS}
                value={patchDeadlineDays}
                onChange={(event) => setPatchDeadlineDays(event.target.value)}
                className="input mt-1.5 w-full"
                data-testid="settings-patch-deadline"
              />
              <span className="mt-1 block text-[11px] text-mist-500">
                Days after an update first appears missing before it is overdue. 0 disables deadline alerts. A patch policy&apos;s own deadline overrides this value.
              </span>
            </label>
            <label className="block text-xs">
              <span className="font-semibold text-mist-200">Vulnerability remediation SLA (days)</span>
              <input
                type="number"
                min={0}
                max={MAX_VULNERABILITY_SLA_DAYS}
                value={vulnerabilitySlaDays}
                onChange={(event) => setVulnerabilitySlaDays(event.target.value)}
                className="input mt-1.5 w-full"
                data-testid="settings-vuln-sla"
              />
              <span className="mt-1 block text-[11px] text-mist-500">
                Days an open critical or important CVE may remain un-remediated before an alert. Accepted-risk findings are exempt. 0 disables SLA alerts.
              </span>
            </label>
          </div>
        </section>

        <section className="panel p-4 sm:p-5">
          <h2 className="text-sm font-semibold text-mist-100">Access and approval policy</h2>
          <p className="mt-0.5 text-xs leading-relaxed text-mist-500">
            2FA enforcement applies to every member. Approval gates require a different Owner/Admin for every role,
            including owners and admins, so a second admin must exist for gated actions.
          </p>
          <div className="mt-4 space-y-2.5">
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle p-3 text-xs">
              <input
                type="checkbox"
                checked={requireTwoFactor}
                onChange={(event) => setRequireTwoFactor(event.target.checked)}
                className="mt-0.5"
                data-testid="settings-require-2fa"
              />
              <span>
                <span className="block font-semibold text-mist-200">Require two-factor authentication</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                  Members without an enrolled authenticator app can only use the Security page to enable 2FA. Enroll your own 2FA before turning this on.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle p-3 text-xs">
              <input
                type="checkbox"
                checked={requireUninstallApproval}
                onChange={(event) => setRequireUninstallApproval(event.target.checked)}
                className="mt-0.5"
                data-testid="settings-require-uninstall-approval"
              />
              <span>
                <span className="block font-semibold text-mist-200">Require a second admin approval for software uninstalls</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                  Uninstall requests become pending items on the Approvals page. A different Owner/Admin must approve before the uninstall is dispatched. In a single-admin workspace this blocks uninstalls until a second admin exists.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle p-3 text-xs">
              <input
                type="checkbox"
                checked={requireScriptApproval}
                onChange={(event) => setRequireScriptApproval(event.target.checked)}
                className="mt-0.5"
                data-testid="settings-require-script-approval"
              />
              <span>
                <span className="block font-semibold text-mist-200">Require a second admin approval for script and command runs</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                  Scripts from the Scripts page and device console queue on Approvals until a different Owner/Admin approves. The script body is encrypted at rest while pending.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle p-3 text-xs">
              <input
                type="checkbox"
                checked={requireTerminalApproval}
                onChange={(event) => setRequireTerminalApproval(event.target.checked)}
                className="mt-0.5"
                data-testid="settings-require-terminal-approval"
              />
              <span>
                <span className="block font-semibold text-mist-200">Require a second admin approval for interactive terminals</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                  Approving issues a 15-minute grant for the requester; reconnecting to the terminal consumes the grant. Applies to every role including owners/admins.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle p-3 text-xs">
              <input
                type="checkbox"
                checked={requireRemoteAccessApproval}
                onChange={(event) => setRequireRemoteAccessApproval(event.target.checked)}
                className="mt-0.5"
                data-testid="settings-require-remote-approval"
              />
              <span>
                <span className="block font-semibold text-mist-200">Require a second admin approval for remote access sessions</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                  Approving issues a 15-minute grant for the requester; clicking Remote access again consumes the grant and starts GoVNC. Applies to every role including owners/admins.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle p-3 text-xs">
              <input
                type="checkbox"
                checked={requireFileTransferApproval}
                onChange={(event) => setRequireFileTransferApproval(event.target.checked)}
                className="mt-0.5"
                data-testid="settings-require-file-transfer-approval"
              />
              <span>
                <span className="block font-semibold text-mist-200">Require a second admin approval for endpoint file transfers</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                  Uploads, downloads, and deletes in the fixed endpoint drop folder (C:\\rmm on Windows, /tmp/rmm on Linux/macOS) ask for approval first. Approving issues a 15-minute grant for the requester; retrying the transfer consumes the grant. Applies to every role including owners/admins.
                </span>
              </span>
            </label>
          </div>
        </section>

        <section className="panel p-4 sm:p-5">
          <h2 className="text-sm font-semibold text-mist-100">Technician permissions</h2>
          <p className="mt-0.5 text-xs leading-relaxed text-mist-500">
            Owners and Admins always have full operational access. Technicians receive only the capabilities selected
            here; Viewers are always read-only. Disabled actions are rejected server-side.
          </p>
          <div className="mt-4 grid gap-2.5 md:grid-cols-2">
            {(
              [
                {
                  key: "allowTechnicianScripts",
                  label: "Run scripts and manage saved scripts",
                  detail: "Scripts page, device console commands, and cancelling shell jobs.",
                  checked: allowTechnicianScripts,
                  set: setAllowTechnicianScripts,
                },
                {
                  key: "allowTechnicianTerminal",
                  label: "Open interactive terminals",
                  detail: "Persistent terminal sessions (PowerShell on Windows, Bash on Linux/macOS).",
                  checked: allowTechnicianTerminal,
                  set: setAllowTechnicianTerminal,
                },
                {
                  key: "allowTechnicianRemoteAccess",
                  label: "Start remote access sessions",
                  detail: "GoVNC remote desktop, session status polling, and ending sessions.",
                  checked: allowTechnicianRemoteAccess,
                  set: setAllowTechnicianRemoteAccess,
                },
                {
                  key: "allowTechnicianFileTransfer",
                  label: "Transfer endpoint files",
                  detail: "Browse, upload to, download from, and delete files in the fixed drop folder (C:\\rmm on Windows, /tmp/rmm on Linux/macOS; 100 MiB cap).",
                  checked: allowTechnicianFileTransfer,
                  set: setAllowTechnicianFileTransfer,
                },
                {
                  key: "allowTechnicianSoftware",
                  label: "Manage software",
                  detail: "On Windows: deploy/update catalog apps and MSI/EXE packages, request inventory scans, and uninstall software.",
                  checked: allowTechnicianSoftware,
                  set: setAllowTechnicianSoftware,
                },
                {
                  key: "allowTechnicianPatches",
                  label: "Manage patches",
                  detail: "Scan patch inventories on all platforms; on Windows, install, schedule, reschedule, cancel patches, and request restarts.",
                  checked: allowTechnicianPatches,
                  set: setAllowTechnicianPatches,
                },
                {
                  key: "allowTechnicianVulnerabilities",
                  label: "Work vulnerability findings",
                  detail: "Acknowledge/remediate/reopen findings; accepting risk remains admin-only.",
                  checked: allowTechnicianVulnerabilities,
                  set: setAllowTechnicianVulnerabilities,
                },
                {
                  key: "allowTechnicianDevices",
                  label: "Edit device details and alerts",
                  detail: "Assign sites, edit device notes, and resolve monitoring alerts.",
                  checked: allowTechnicianDevices,
                  set: setAllowTechnicianDevices,
                },
              ] as const
            ).map((item) => (
              <label
                key={item.key}
                className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle p-3 text-xs"
              >
                <input
                  type="checkbox"
                  checked={item.checked}
                  onChange={(event) => item.set(event.target.checked)}
                  className="mt-0.5"
                  data-testid={`settings-${item.key}`}
                />
                <span>
                  <span className="block font-semibold text-mist-200">{item.label}</span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">{item.detail}</span>
                </span>
              </label>
            ))}
          </div>
        </section>

        <div className="flex items-center justify-end gap-2">
          <button type="submit" className="btn btn-primary" disabled={saving} data-testid="settings-save">
            {saving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Save workspace settings
          </button>
        </div>
      </form>
    </div>
  );
}
