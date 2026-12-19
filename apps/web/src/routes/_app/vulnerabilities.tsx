import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  ShieldOff,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useAppAccess } from "#/lib/access-client";
import { formatDateTime, formatRelativeTime, friendlyError } from "#/lib/format";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import {
  findingFixedLabel,
  findingInstalledLabel,
  isApplicationFinding,
  isExploitedVulnerability,
  VULNERABILITY_FINDING_TYPE_LABELS,
  VULNERABILITY_SEVERITY_OPTIONS,
  VULNERABILITY_WORKFLOW_LABELS,
  vulnerabilitySeverityClass,
  vulnerabilityWorkflowBadgeClass,
  type VulnerabilitiesPageData,
  type VulnerabilityFindingType,
  type VulnerabilityFindingView,
} from "#/lib/vulnerabilities";
import {
  getVulnerabilitiesPageFn,
  remediateFindingFn,
  syncVulnerabilityCatalogFn,
  updateFindingWorkflowFn,
} from "#/server/functions/vulnerabilities";

export const Route = createFileRoute("/_app/vulnerabilities")({
  loader: () => getVulnerabilitiesPageFn({ data: { status: "open", page: 0 } }),
  component: VulnerabilitiesPage,
});

interface VulnQuery {
  search: string;
  severity: string;
  deviceId: string;
  findingType: "all" | VulnerabilityFindingType;
  status: "open" | "resolved" | "all";
  page: number;
}

const DEFAULT_QUERY: VulnQuery = {
  search: "",
  severity: "",
  deviceId: "",
  findingType: "all",
  status: "open",
  page: 0,
};

function deviceAssessmentLabel(status: string): string {
  switch (status) {
    case "assessed":
      return "Assessed";
    case "unsupported":
      return "Unsupported OS";
    case "no_scan":
      return "No patch scan";
    case "missing_revision":
      return "Build revision missing";
    case "pending_sync":
      return "Pending catalog sync";
    default:
      return status;
  }
}

function deviceAssessmentClass(status: string): string {
  if (status === "assessed") return "badge badge-ok";
  if (status === "pending_sync") return "badge badge-run";
  if (status === "unsupported") return "badge badge-muted";
  return "badge badge-warn";
}

function primaryKb(finding: VulnerabilityFindingView) {
  return finding.kbArticles.find((article) => Boolean(article.articleName)) ?? null;
}

function SummaryCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="panel px-4 py-3.5">
      <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">{label}</p>
      <p className="mt-1.5 text-xl font-semibold tabular-nums text-mist-100">{value}</p>
      <p className="mt-1 text-[11px] text-mist-500">{detail}</p>
    </div>
  );
}

function VulnerabilitiesPage() {
  const initial = Route.useLoaderData();
  const access = useAppAccess();
  const canWorkFindings = access.permissions.vulnerabilities;
  const [data, setData] = useState<VulnerabilitiesPageData>(initial);
  const [hydrated, setHydrated] = useState(false);
  const [query, setQuery] = useState<VulnQuery>(DEFAULT_QUERY);
  const [searchText, setSearchText] = useState("");
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [busyFinding, setBusyFinding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);

  useEffect(() => setHydrated(true), []);

  async function load(nextQuery: VulnQuery, spinner: "loading" | "refresh" = "loading") {
    if (spinner === "refresh") setRefreshing(true);
    else setLoading(true);
    try {
      const next = await getVulnerabilitiesPageFn({ data: nextQuery });
      setData(next);
      setError(null);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      if (spinner === "refresh") setRefreshing(false);
      else setLoading(false);
    }
  }

  useEffect(() => {
    if (
      query.search === "" &&
      query.severity === "" &&
      query.deviceId === "" &&
      query.findingType === "all" &&
      query.status === "open" &&
      query.page === 0
    ) {
      return;
    }
    void load(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  useGatewayEvents((event) => {
    if (event.type === "patch.status") {
      // Scans can change device assessment state; refresh the page data quietly.
      void load(query, "refresh");
    }
  });

  function applyFilter(patch: Partial<VulnQuery>) {
    setQuery((previous) => ({
      ...previous,
      ...patch,
      page: patch.page !== undefined ? patch.page : 0,
    }));
  }

  function submitSearch(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    applyFilter({ search: searchText.trim() });
  }

  function clearFilters() {
    setSearchText("");
    setQuery(DEFAULT_QUERY);
    void load(DEFAULT_QUERY, "refresh");
  }

  async function handleSync() {
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      const response = await syncVulnerabilityCatalogFn();
      setData(response.page);
      setQuery(DEFAULT_QUERY);
      setSearchText("");
      const result = response.result;
      const thirdPartyNote = response.thirdPartySyncQueued
        ? " Third-party application advisory sync was started in the background; refresh shortly for app findings."
        : "";
      if (result.errors.length > 0) {
        setNotice({
          tone: "warn",
          text: `Catalog sync completed for ${result.releaseNumber ?? "unknown"} with warnings: ${result.errors.join("; ")}.${thirdPartyNote}`,
        });
      } else {
        setNotice({
          tone: "ok",
          text: `Catalog synced for ${result.releaseNumber ?? "latest release"} - ${result.advisoryCount} advisories, ${result.evaluatedDevices} device(s) reassessed, ${result.findingsWritten} open finding(s).${thirdPartyNote}`,
        });
      }
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setSyncing(false);
    }
  }

  async function handleWorkflow(finding: VulnerabilityFindingView, action: "acknowledge" | "accept_risk" | "reopen") {
    let note: string | undefined;
    if (action === "accept_risk") {
      const entered = window.prompt(
        `Accept the risk for ${finding.cveNumber} on ${finding.deviceName}? Enter a short justification (required) - the finding stays visible and suppresses CVE SLA alerts.`,
      );
      if (entered === null) return;
      note = entered.trim();
      if (note.length < 3) {
        setError("Add a short note explaining why this vulnerability risk is accepted.");
        return;
      }
    }
    setBusyFinding(`${action}:${finding.id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await updateFindingWorkflowFn({ data: { findingId: finding.id, action, note } });
      await load(query, "refresh");
      setNotice({
        tone: "ok",
        text: `${finding.cveNumber} on ${finding.deviceName} is now ${VULNERABILITY_WORKFLOW_LABELS[result.workflowStatus].toLowerCase()}.`,
      });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusyFinding(null);
    }
  }

  async function handleRemediate(finding: VulnerabilityFindingView) {
    setBusyFinding(`remediate:${finding.id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await remediateFindingFn({ data: { findingId: finding.id, rebootMode: "never" } });
      await load(query, "refresh");
      setNotice({
        tone: "ok",
        text:
          result.remediationType === "application_update"
            ? `Application update queued for ${finding.cveNumber} on ${finding.deviceName}: ${finding.productName ?? result.appId ?? "the app"} will update to ${result.targetVersion ?? "the latest catalog release"}. The finding resolves after the next software inventory scan reports the fixed version.`
            : `Remediation started for ${finding.cveNumber} on ${finding.deviceName}: installing ${result.updateCount} Windows update(s). The finding resolves automatically after the patch scan reports the fixed build.`,
      });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusyFinding(null);
    }
  }

  const totalPages = Math.max(1, Math.ceil(data.totalFindings / data.pageSize));
  const hasFilters = Boolean(
    query.search || query.severity || query.deviceId || query.findingType !== "all" || query.status !== "open",
  );
  const requestSequence = data.findings.length === 0 ? 0 : data.page * data.pageSize + 1;
  const requestEnd = Math.min(data.totalFindings, data.page * data.pageSize + data.findings.length);

  return (
    <div className="fade-in space-y-6" data-page="vulnerabilities" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Risk assessment</p>
          <h1 className="mt-1.5 flex items-center gap-2.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            <Shield className="h-6 w-6 text-brand-300" /> Security vulnerabilities
          </h1>
          <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-mist-500">
            Windows OS CVE assessment from the Microsoft Security Update Guide plus third-party application
            advisories from NVD for supported catalog apps. Remediate an open finding with one click: OS findings
            install the matching missing Windows update, and application findings retarget the app to the latest
            catalog release - both resolve automatically after the next scan reports the fixed build/version.
            Acknowledge, accept risk with a note, or reopen findings to track the workflow.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-mist-500" suppressHydrationWarning>
            {data.catalog.releaseNumber
              ? `MSRC ${data.catalog.releaseNumber} - synced ${data.catalog.syncedAt ? formatRelativeTime(data.catalog.syncedAt) : "just now"}`
              : "MSRC catalog not synced yet"}
            {" - "}
            {data.thirdPartyCatalog.productCount > 0
              ? `Third-party: ${data.thirdPartyCatalog.productCount} product${data.thirdPartyCatalog.productCount === 1 ? "" : "s"}, ${data.thirdPartyCatalog.advisoryCount} advisories`
              : "Third-party catalog not synced yet"}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void load(query, "refresh")}
            disabled={refreshing || loading || syncing}
            aria-label="Refresh vulnerability data"
          >
            {refreshing || loading ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Refresh
          </button>
          {data.canAdmin && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleSync()}
              disabled={syncing}
              data-testid="vuln-sync"
            >
              {syncing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {syncing ? "Syncing Microsoft advisories…" : "Sync advisories"}
            </button>
          )}
        </div>
      </header>

      {error && (
        <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200">
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div
          role="status"
          className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
            notice.tone === "error"
              ? "border-red-400/25 bg-red-400/10 text-red-200"
              : notice.tone === "warn"
                ? "border-amber-400/20 bg-amber-400/[0.07] text-amber-100"
                : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100"
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="rounded p-0.5 text-current opacity-70 hover:opacity-100"
            aria-label="Dismiss vulnerability notice"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <SummaryCard
          label="Open findings"
          value={String(data.summary.openCount)}
          detail="Open CVE findings across devices"
        />
        <SummaryCard label="Critical" value={String(data.summary.criticalCount)} detail="CVSS severity Critical" />
        <SummaryCard label="Important" value={String(data.summary.importantCount)} detail="CVSS severity Important" />
        <SummaryCard
          label="Vulnerable devices"
          value={String(data.summary.vulnerableDevices)}
          detail="Devices with at least one open CVE"
        />
        <SummaryCard
          label="Catalog"
          value={data.catalog.releaseNumber ?? "Not synced"}
          detail={
            data.catalog.releaseNumber
              ? `${data.catalog.advisoryCount} OS advisories - ${data.thirdPartyCatalog.advisoryCount} app advisories (${data.thirdPartyCatalog.productCount} product${data.thirdPartyCatalog.productCount === 1 ? "" : "s"})`
              : "Use Sync advisories to fetch advisory data"
          }
        />
      </div>

      {!data.catalog.releaseNumber && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-400/20 bg-amber-400/[0.07] px-4 py-3 text-sm text-amber-100">
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>
            No Microsoft Security Update Guide catalog is available yet. Ensure the Worker can reach
            api.msrc.microsoft.com and use Sync advisories{data.canAdmin ? "" : " from an owner or admin account"}.
          </span>
        </div>
      )}

      <section className="panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-mist-100">Device assessment</h2>
            <p className="mt-0.5 text-xs text-mist-500">
              Each device is matched to its Windows product version and compared with the required fixed OS build.
            </p>
          </div>
          <span className="text-[11px] text-mist-500">
            {data.summary.assessedDevices} assessed · {data.summary.noScanDevices} without scan data
            {data.summary.unsupportedDevices > 0 ? ` · ${data.summary.unsupportedDevices} unsupported` : ""}
          </span>
        </div>
        {data.devices.length === 0 ? (
          <p className="px-5 py-8 text-center text-xs text-mist-500">No devices are enrolled in this workspace.</p>
        ) : (
          <div className="max-h-[360px] overflow-auto">
            <table className="w-full min-w-[1040px] border-collapse text-left" data-testid="vuln-devices-table">
              <thead className="sticky top-0 z-10 bg-ink-950/95">
                <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                  <th className="px-4 py-2.5 font-bold">Device</th>
                  <th className="px-3 py-2.5 font-bold">Product / installed build</th>
                  <th className="px-3 py-2.5 text-right font-bold">Open</th>
                  <th className="px-3 py-2.5 text-right font-bold">Critical</th>
                  <th className="px-3 py-2.5 text-right font-bold">Important</th>
                  <th className="px-3 py-2.5 font-bold">Assessment</th>
                  <th className="px-4 py-2.5 font-bold">Evaluated</th>
                </tr>
              </thead>
              <tbody>
                {data.devices.map((device) => (
                  <tr key={device.deviceId} className="table-row-hover border-t border-white/[0.05]">
                    <td className="px-4 py-2.5">
                      <Link
                        to="/devices/$deviceId"
                        params={{ deviceId: device.deviceId }}
                        className="flex items-center gap-2 text-[12.5px] font-semibold text-mist-100 no-underline hover:text-brand-300"
                      >
                        <span className={`dot h-1.5 w-1.5 ${device.online ? "dot-on" : "dot-off"}`} />
                        {device.deviceName}
                      </Link>
                    </td>
                    <td className="px-3 py-2.5">
                      <p className="truncate text-xs text-mist-300">{device.productName ?? "—"}</p>
                      <p className="mt-0.5 font-mono text-[10.5px] text-mist-500">{device.installedBuild ?? device.osVersion ?? "—"}</p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs text-mist-100">
                      {device.openCount}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs text-red-200">
                      {device.criticalCount}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs text-amber-200">
                      {device.importantCount}
                    </td>
                    <td className="px-3 py-2.5">
                      <span className={deviceAssessmentClass(device.status)}>{deviceAssessmentLabel(device.status)}</span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[11px] text-mist-500" suppressHydrationWarning>
                      {device.evaluatedAt ? formatRelativeTime(device.evaluatedAt) : "—"}
                      {device.releaseNumber ? ` · ${device.releaseNumber}` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel overflow-hidden" data-testid="vuln-findings">
        <div className="space-y-3 border-b border-white/[0.06] px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-mist-100">CVE findings</h2>
              <p className="mt-0.5 text-xs text-mist-500">
                {data.totalFindings} matching finding{data.totalFindings === 1 ? "" : "s"}
                {data.catalog.releaseNumber ? ` · release ${data.catalog.releaseNumber}` : ""}
                {loading ? " · loading…" : ""}
              </p>
            </div>
            {hasFilters && (
              <button type="button" className="btn btn-sm" onClick={clearFilters} disabled={loading}>
                <X className="h-3.5 w-3.5" /> Clear filters
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <form onSubmit={submitSearch} className="flex min-w-[260px] flex-1 items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <label htmlFor="vuln-search" className="sr-only">
                  Search vulnerabilities
                </label>
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-mist-500" />
                <input
                  id="vuln-search"
                  aria-label="Search vulnerabilities"
                  className="input w-full py-1.5 pl-9 text-xs"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                  placeholder="Search CVE, title, device, product…"
                />
              </div>
              <button type="submit" className="btn btn-sm">
                Search
              </button>
            </form>
            <label className="sr-only" htmlFor="vuln-severity">
              Filter by severity
            </label>
            <select
              id="vuln-severity"
              className="input w-auto py-1.5 text-xs"
              value={query.severity}
              onChange={(event) => applyFilter({ severity: event.target.value })}
            >
              <option value="">All severities</option>
              {VULNERABILITY_SEVERITY_OPTIONS.map((severity) => (
                <option key={severity} value={severity}>
                  {severity}
                </option>
              ))}
            </select>
            <label className="sr-only" htmlFor="vuln-device">
              Filter by device
            </label>
            <select
              id="vuln-device"
              className="input w-auto max-w-[240px] py-1.5 text-xs"
              value={query.deviceId}
              onChange={(event) => applyFilter({ deviceId: event.target.value })}
            >
              <option value="">All devices</option>
              {data.devices.map((device) => (
                <option key={device.deviceId} value={device.deviceId}>
                  {device.deviceName}
                </option>
              ))}
            </select>
            <label className="sr-only" htmlFor="vuln-type">
              Finding type
            </label>
            <select
              id="vuln-type"
              className="input w-auto py-1.5 text-xs"
              value={query.findingType}
              onChange={(event) => applyFilter({ findingType: event.target.value as VulnQuery["findingType"] })}
            >
              <option value="all">All finding types</option>
              <option value="os">Windows OS</option>
              <option value="application">Applications</option>
            </select>
            <label className="sr-only" htmlFor="vuln-status">
              Finding status
            </label>
            <select
              id="vuln-status"
              className="input w-auto py-1.5 text-xs"
              value={query.status}
              onChange={(event) => applyFilter({ status: event.target.value as VulnQuery["status"] })}
            >
              <option value="open">Open</option>
              <option value="resolved">Resolved</option>
              <option value="all">All statuses</option>
            </select>
          </div>
        </div>

        {data.findings.length === 0 ? (
          <div className="px-5 py-10 text-center text-xs leading-relaxed text-mist-500">
            {data.catalog.releaseNumber
              ? "No CVE findings match the current filters. Devices with no findings are up to date against this release."
              : "Findings will appear after the Microsoft Security Update Guide catalog is synced."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1580px] border-collapse text-left" data-testid="vuln-findings-table">
              <thead>
                <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                  <th className="px-4 py-2.5 font-bold">Device</th>
                  <th className="px-3 py-2.5 font-bold">CVE / Vulnerability</th>
                  <th className="px-3 py-2.5 font-bold">Severity</th>
                  <th className="px-3 py-2.5 font-bold">Build / version</th>
                  <th className="px-3 py-2.5 font-bold">Remediation</th>
                  <th className="px-3 py-2.5 font-bold">Status &amp; actions</th>
                  <th className="px-4 py-2.5 font-bold">Detected</th>
                </tr>
              </thead>
              <tbody>
                {data.findings.map((finding) => {
                  const kb = primaryKb(finding);
                  const cveUrl = `https://www.cve.org/CVERecord?id=${encodeURIComponent(finding.cveNumber)}`;
                  return (
                    <tr key={finding.id} className="table-row-hover border-t border-white/[0.05]">
                      <td className="px-4 py-3 align-top">
                        <Link
                          to="/devices/$deviceId"
                          params={{ deviceId: finding.deviceId }}
                          className="text-xs font-semibold text-mist-100 no-underline hover:text-brand-300"
                        >
                          {finding.deviceName}
                        </Link>
                        <p className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px] text-mist-500">
                          <span className={`badge ${isApplicationFinding(finding) ? "badge-run" : "badge-muted"} px-1.5 py-0 text-[9px]`}>
                            {VULNERABILITY_FINDING_TYPE_LABELS[finding.findingType]}
                          </span>
                          {finding.productName ?? "Windows"}
                          {finding.vendor ? ` - ${finding.vendor}` : ""}
                        </p>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <a
                            href={cveUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-brand-300 no-underline hover:text-brand-200"
                          >
                            {finding.cveNumber}
                            <ExternalLink className="h-2.5 w-2.5" />
                          </a>
                          {isExploitedVulnerability(finding.exploited) && (
                            <span className="badge badge-fail">Exploited</span>
                          )}
                          {finding.status === "resolved" && <span className="badge badge-ok">Resolved</span>}
                        </div>
                        <p className="mt-1 max-w-[390px] text-[12px] font-medium leading-snug text-mist-100">
                          {finding.title}
                        </p>
                        {finding.description && (
                          <p className="mt-0.5 max-w-[420px] truncate text-[11px] text-mist-500" title={finding.description}>
                            {finding.description}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <span className={vulnerabilitySeverityClass(finding.severity)}>
                          {finding.severity ?? "Unknown"}
                        </span>
                        <p className="mt-1 text-[10.5px] text-mist-500">
                          {finding.baseScore !== null ? `CVSS ${finding.baseScore.toFixed(1)}` : "CVSS —"}
                        </p>
                        {finding.impact && <p className="mt-0.5 text-[10.5px] text-mist-500">{finding.impact}</p>}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 align-top font-mono text-[10.5px] text-mist-400">
                        <p>
                          Installed <span className="text-mist-200">{findingInstalledLabel(finding)}</span>
                        </p>
                        <p className="mt-0.5">
                          Fixed <span className="text-emerald-200">{findingFixedLabel(finding)}</span>
                        </p>
                        {isApplicationFinding(finding) && (
                          <p className="mt-0.5 text-[10px] text-mist-600">{finding.productKey}</p>
                        )}
                      </td>
                      <td className="px-3 py-3 align-top">
                        {isApplicationFinding(finding) ? (
                          <>
                            <a
                              href={`https://nvd.nist.gov/vuln/detail/${encodeURIComponent(finding.cveNumber)}`}
                              target="_blank"
                              rel="noreferrer noopener"
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-brand-300 no-underline hover:text-brand-200"
                            >
                              NVD advisory
                              <ExternalLink className="h-2.5 w-2.5" />
                            </a>
                            <div className="mt-1">
                              <Link
                                to="/software"
                                search={{ device: finding.deviceId }}
                                className="text-[11px] font-medium text-mist-400 no-underline hover:text-brand-200"
                              >
                                Open software
                              </Link>
                            </div>
                            <p className="mt-0.5 max-w-[190px] break-words text-[10px] text-mist-500">
                              {finding.appId
                                ? `Managed app: ${finding.appId}`
                                : "Not in managed catalog; update/remove manually"}
                            </p>
                          </>
                        ) : (
                          <>
                            {kb ? (
                              <a
                                href={kb.articleUrl ?? `https://support.microsoft.com/help/${kb.articleName}`}
                                target="_blank"
                                rel="noreferrer noopener"
                                className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-brand-300 no-underline hover:text-brand-200"
                              >
                                KB{kb.articleName}
                                <ExternalLink className="h-2.5 w-2.5" />
                              </a>
                            ) : (
                              <span className="text-[11px] text-mist-500">Windows Update</span>
                            )}
                            <div className="mt-1">
                              <Link
                                to="/patches"
                                search={{ device: finding.deviceId }}
                                className="text-[11px] font-medium text-mist-400 no-underline hover:text-brand-200"
                              >
                                Open patches
                              </Link>
                            </div>
                            {finding.kbArticles.length > 1 && (
                              <p className="mt-0.5 text-[10px] text-mist-600">
                                {finding.kbArticles.length - 1} alternate KB{finding.kbArticles.length - 1 === 1 ? "" : "s"}
                              </p>
                            )}
                          </>
                        )}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <span className={vulnerabilityWorkflowBadgeClass(finding.workflowStatus)}>
                          {VULNERABILITY_WORKFLOW_LABELS[finding.workflowStatus]}
                        </span>
                        {finding.workflowNote && finding.workflowStatus !== "resolved" && (
                          <p className="mt-1 max-w-[190px] text-[10.5px] leading-snug text-mist-500" title={finding.workflowNote}>
                            {finding.workflowNote}
                          </p>
                        )}
                        {finding.status === "open" && (
                          <div className="mt-1.5 flex max-w-[210px] flex-wrap gap-1.5">
                            {finding.workflowStatus !== "accepted_risk" && (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() => void handleRemediate(finding)}
                                disabled={
                                  !canWorkFindings ||
                                  busyFinding !== null ||
                                  (isApplicationFinding(finding) && !finding.appId)
                                }
                                data-testid={`vuln-remediate-${finding.id}`}
                                title={
                                  isApplicationFinding(finding)
                                    ? finding.appId
                                      ? `Retarget ${finding.productName ?? finding.appId} to the latest managed release to fix ${finding.cveNumber}`
                                      : "This application is not in the managed software catalog; update or remove it manually"
                                    : `Install the missing Windows update that fixes ${finding.cveNumber}`
                                }
                              >
                                {busyFinding === `remediate:${finding.id}` ? (
                                  <LoaderCircle className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Wrench className="h-3 w-3" />
                                )}
                                Remediate
                              </button>
                            )}
                            {finding.workflowStatus === "open" && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void handleWorkflow(finding, "acknowledge")}
                                disabled={!canWorkFindings || busyFinding !== null}
                                data-testid={`vuln-ack-${finding.id}`}
                              >
                                {busyFinding === `acknowledge:${finding.id}` ? (
                                  <LoaderCircle className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Check className="h-3 w-3" />
                                )}
                                Acknowledge
                              </button>
                            )}
                            {finding.workflowStatus === "open" && data.canAdmin && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void handleWorkflow(finding, "accept_risk")}
                                disabled={busyFinding !== null}
                                data-testid={`vuln-accept-${finding.id}`}
                                title="Accept the risk with a required justification note"
                              >
                                <ShieldOff className="h-3 w-3" />
                                Accept risk
                              </button>
                            )}
                            {finding.workflowStatus !== "open" && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void handleWorkflow(finding, "reopen")}
                                disabled={!canWorkFindings || busyFinding !== null}
                                data-testid={`vuln-reopen-${finding.id}`}
                              >
                                {busyFinding === `reopen:${finding.id}` ? (
                                  <LoaderCircle className="h-3 w-3 animate-spin" />
                                ) : (
                                  <RotateCcw className="h-3 w-3" />
                                )}
                                Reopen
                              </button>
                            )}
                          </div>
                        )}
                        {finding.patchOperationId && finding.workflowStatus !== "resolved" && (
                          <p className="mt-1 font-mono text-[10px] text-mist-600" title="Remediation patch operation">
                            {finding.patchOperationId}
                          </p>
                        )}
                        {finding.remediationRef && finding.workflowStatus !== "resolved" && (
                          <p className="mt-1 font-mono text-[10px] text-mist-600" title="Remediation target">
                            {finding.remediationRef}
                          </p>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 align-top text-[11px] text-mist-500">
                        <span title={formatDateTime(finding.detectedAt)} suppressHydrationWarning>
                          {formatRelativeTime(finding.detectedAt)}
                        </span>
                        {finding.resolvedAt && (
                          <p className="mt-0.5 text-[10px] text-emerald-300" suppressHydrationWarning title={formatDateTime(finding.resolvedAt)}>
                            Resolved {formatRelativeTime(finding.resolvedAt)}
                          </p>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {data.totalFindings > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] px-4 py-3 text-[11px] text-mist-500">
            <span>
              Showing {requestSequence}–{requestEnd} of {data.totalFindings}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setQuery((previous) => ({ ...previous, page: Math.max(0, previous.page - 1) }))}
                disabled={data.page <= 0 || loading}
              >
                <ChevronLeft className="h-3.5 w-3.5" /> Previous
              </button>
              <span className="px-1 font-mono">
                {data.page + 1} / {totalPages}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setQuery((previous) => ({ ...previous, page: previous.page + 1 }))}
                disabled={data.page + 1 >= totalPages || loading}
              >
                Next <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </section>

      <p className="text-[11px] leading-relaxed text-mist-500">
        Assessment covers Windows OS vulnerabilities from the latest Microsoft Security Update Guide release plus third-party application advisories from NVD for the supported managed catalog apps in the catalog status above. Unsupported third-party apps are not matched by name/version heuristics and remain uncovered rather than producing guessed findings. OS remediation installs the matching missing Windows update; application remediation retargets the managed catalog app to its latest release. Both resolve automatically after the next scan reports the fixed build/version. Accepted risk requires an administrator note and exempts the finding from CVE SLA alerts.</p>
    </div>
  );
}
