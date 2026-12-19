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
            <label className="flex items-start gap-2.5 rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs">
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
            Changes apply to every member of this workspace, including owners and admins.
          </p>
          <div className="mt-4 space-y-2.5">
            <label className="flex items-start gap-2.5 rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs">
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
            <label className="flex items-start gap-2.5 rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs">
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
