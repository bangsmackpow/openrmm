import { Link, createFileRoute } from "@tanstack/react-router";
import {
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  Search,
  Shield,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { formatDateTime, formatRelativeTime, friendlyError } from "#/lib/format";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import {
  VULNERABILITY_SEVERITY_OPTIONS,
  vulnerabilitySeverityClass,
  type VulnerabilitiesPageData,
  type VulnerabilityFindingView,
} from "#/lib/vulnerabilities";
import {
  getVulnerabilitiesPageFn,
  syncVulnerabilityCatalogFn,
} from "#/server/functions/vulnerabilities";

export const Route = createFileRoute("/_app/vulnerabilities")({
  loader: () => getVulnerabilitiesPageFn({ data: { status: "open", page: 0 } }),
  component: VulnerabilitiesPage,
});

interface VulnQuery {
  search: string;
  severity: string;
  deviceId: string;
  status: "open" | "resolved" | "all";
  page: number;
}

const DEFAULT_QUERY: VulnQuery = {
  search: "",
  severity: "",
  deviceId: "",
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
  const [data, setData] = useState<VulnerabilitiesPageData>(initial);
  const [hydrated, setHydrated] = useState(false);
  const [query, setQuery] = useState<VulnQuery>(DEFAULT_QUERY);
  const [searchText, setSearchText] = useState("");
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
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
      if (result.errors.length > 0) {
        setNotice({
          tone: "warn",
          text: `Catalog sync completed for ${result.releaseNumber ?? "unknown"} with warnings: ${result.errors.join("; ")}`,
        });
      } else {
        setNotice({
          tone: "ok",
          text: `Catalog synced for ${result.releaseNumber ?? "latest release"} — ${result.advisoryCount} advisories, ${result.evaluatedDevices} device(s) reassessed, ${result.findingsWritten} open finding(s).`,
        });
      }
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setSyncing(false);
    }
  }

  const totalPages = Math.max(1, Math.ceil(data.totalFindings / data.pageSize));
  const hasFilters = Boolean(query.search || query.severity || query.deviceId || query.status !== "open");
  const requestSequence = data.findings.length === 0 ? 0 : data.page * data.pageSize + 1;
  const requestEnd = Math.min(data.totalFindings, data.page * data.pageSize + data.findings.length);

  return (
    <div className="fade-in space-y-6" data-page="vulnerabilities" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Risk assessment</p>
          <h1 className="mt-1.5 flex items-center gap-2.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            <Shield className="h-6 w-6 text-brand-300" /> Windows vulnerabilities
          </h1>
          <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-mist-500">
            Windows OS CVE assessment from the Microsoft Security Update Guide using each endpoint&apos;s reported OS
            build and patch-scan data. Remediation links point to the fixing KB and the endpoint&apos;s patch workflow.
            Third-party application vulnerability assessment is planned for a later phase.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-mist-500" suppressHydrationWarning>
            {data.catalog.releaseNumber
              ? `Release ${data.catalog.releaseNumber} · synced ${data.catalog.syncedAt ? formatRelativeTime(data.catalog.syncedAt) : "just now"}`
              : "Catalog not synced yet"}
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
              ? `${data.catalog.advisoryCount} advisories · ${data.catalog.affectedProductCount} Windows product${data.catalog.affectedProductCount === 1 ? "" : "s"}`
              : "Use Sync advisories to fetch Microsoft data"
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
            <table className="w-full min-w-[1320px] border-collapse text-left" data-testid="vuln-findings-table">
              <thead>
                <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                  <th className="px-4 py-2.5 font-bold">Device</th>
                  <th className="px-3 py-2.5 font-bold">CVE / Vulnerability</th>
                  <th className="px-3 py-2.5 font-bold">Severity</th>
                  <th className="px-3 py-2.5 font-bold">Build</th>
                  <th className="px-3 py-2.5 font-bold">Remediation</th>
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
                        <p className="mt-0.5 text-[10.5px] text-mist-500">{finding.productName ?? "Windows"}</p>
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
                          {finding.exploited && finding.exploited.toLowerCase() === "yes" && (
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
                          Installed <span className="text-mist-200">{finding.installedBuild ?? "—"}</span>
                        </p>
                        <p className="mt-0.5">
                          Fixed <span className="text-emerald-200">{finding.fixedBuild ?? "—"}</span>
                        </p>
                      </td>
                      <td className="px-3 py-3 align-top">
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
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 align-top text-[11px] text-mist-500">
                        <span title={formatDateTime(finding.detectedAt)} suppressHydrationWarning>
                          {formatRelativeTime(finding.detectedAt)}
                        </span>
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
        Assessment covers Windows OS security vulnerabilities published in the latest Microsoft Security Update Guide
        release. Endpoint OS builds come from the Windows Update scan; devices without a scan or with an unsupported
        Windows build are listed in the device assessment table. Third-party software CVE assessment is planned for a
        later phase.
      </p>
    </div>
  );
}
