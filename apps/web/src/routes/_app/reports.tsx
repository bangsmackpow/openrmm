import { useState } from "react";
import { Link, createFileRoute } from "@tanstack/react-router";
import { BarChart3, CircleAlert, Download, LoaderCircle, RefreshCw } from "lucide-react";
import { formatDateTime, formatRelativeTime, friendlyError } from "#/lib/format";
import {
  DEVICE_POSTURE_LABELS,
  DEVICE_POSTURE_RANK,
  devicePostureBadgeClass,
  type DevicePostureLevel,
} from "#/lib/posture";
import { REPORT_LABELS, REPORT_TYPES, type ReportType, type ReportsPageData } from "#/lib/reports";
import { exportReportFn, getReportsPageFn } from "#/server/functions/reports";

export const Route = createFileRoute("/_app/reports")({
  loader: () => getReportsPageFn(),
  component: ReportsPage,
});

function SummaryCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="panel px-4 py-3.5">
      <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">{label}</p>
      <p className="mt-1.5 text-xl font-semibold tabular-nums text-mist-100">{value}</p>
      <p className="mt-1 text-[11px] text-mist-500">{detail}</p>
    </div>
  );
}

function postureCountsText(counts: Record<DevicePostureLevel, number>): string {
  return (["critical", "at_risk", "needs_attention", "healthy", "unknown"] as DevicePostureLevel[])
    .filter((level) => counts[level] > 0)
    .map((level) => `${counts[level]} ${DEVICE_POSTURE_LABELS[level].toLowerCase()}`)
    .join(", ") || "No devices yet";
}

function ReportsPage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState<ReportsPageData>(initial);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState<ReportType | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function refresh() {
    setRefreshing(true);
    setError(null);
    try {
      setData(await getReportsPageFn());
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setRefreshing(false);
    }
  }

  async function handleExport(type: ReportType) {
    setExporting(type);
    setError(null);
    setNotice(null);
    try {
      const result = await exportReportFn({ data: { type } });
      const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = result.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      setNotice(`Exported ${result.rowCount} row(s) to ${result.filename}.`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setExporting(null);
    }
  }

  const summary = data.summary;
  const sortedDevices = [...data.devices].sort(
    (left, right) =>
      DEVICE_POSTURE_RANK[left.posture] - DEVICE_POSTURE_RANK[right.posture] ||
      right.overdueSecurity - left.overdueSecurity ||
      right.openCritical - left.openCritical ||
      left.deviceName.localeCompare(right.deviceName, undefined, { sensitivity: "base" }),
  );

  return (
    <div className="fade-in space-y-6" data-page="reports">
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Security posture & reporting</p>
          <h1 className="mt-1.5 flex items-center gap-2.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            <BarChart3 className="h-6 w-6 text-brand-300" /> Reports
          </h1>
          <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-mist-500">
            One view of patch compliance, vulnerability remediation progress, and each device&apos;s combined risk so you
            know which endpoints need attention first. Exports are tenant-scoped CSV files.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-mist-500" suppressHydrationWarning>
            Generated {formatRelativeTime(data.generatedAt)}
          </span>
          <button type="button" className="btn btn-sm" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Refresh
          </button>
        </div>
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

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <SummaryCard
          label="Patch compliance"
          value={`${summary.patchCompliancePercent}%`}
          detail={`${summary.patchCompliantDevices} of ${summary.totalDevices} device(s) have no missing security updates; ${summary.scannedDevices} scanned`}
        />
        <SummaryCard
          label="Open CVEs"
          value={String(summary.openFindings)}
          detail={`${summary.openOsFindings} OS / ${summary.openApplicationFindings} app; ${summary.openCritical} critical, ${summary.openImportant} important, ${summary.exploitedOpen} exploited; ${summary.assessedDevices} device(s) assessed`}
        />
        <SummaryCard
          label="Remediation rate (30d)"
          value={`${summary.remediationRatePercent}%`}
          detail={`${summary.resolvedLast30Days} finding(s) resolved in 30 days; ${summary.acceptedRiskOpen} accepted-risk open`}
        />
        <SummaryCard
          label="Patch operations (30d)"
          value={`${summary.patchOperationsLast30Days}`}
          detail={`${summary.patchOperationSuccessRatePercent}% succeeded; ${postureCountsText(summary.postureCounts)}`}
        />
      </section>

      <section className="panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-mist-100">Export reports</h2>
            <p className="mt-0.5 text-xs text-mist-500">CSV downloads include only this workspace&apos;s data and are recorded in the audit log.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {REPORT_TYPES.map((type) => (
              <button
                key={type}
                type="button"
                className="btn btn-sm"
                onClick={() => void handleExport(type)}
                disabled={exporting !== null}
                data-testid={`report-export-${type}`}
              >
                {exporting === type ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {REPORT_LABELS[type]}
              </button>
            ))}
          </div>
        </div>
      </section>

      <div className="grid gap-5 xl:grid-cols-[1.55fr_1fr]">
        <section className="panel overflow-hidden">
          <div className="border-b border-white/[0.07] px-4 py-3">
            <h2 className="text-sm font-semibold text-mist-100">Device security posture</h2>
            <p className="mt-0.5 text-xs text-mist-500">
              Riskiest devices first: critical = exploited/critical CVE or overdue security update; at risk = missing security update or important CVE.
            </p>
          </div>
          {sortedDevices.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-mist-500">No enrolled devices yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">Device</th>
                    <th className="px-4 py-2.5 font-semibold">Posture</th>
                    <th className="px-4 py-2.5 font-semibold">Patch</th>
                    <th className="px-4 py-2.5 font-semibold">CVEs</th>
                    <th className="px-4 py-2.5 font-semibold">Policy / deadline</th>
                    <th className="px-4 py-2.5 font-semibold">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedDevices.map((device) => (
                    <tr key={device.deviceId} className="border-t border-white/[0.05] align-top">
                      <td className="px-4 py-3">
                        <Link
                          to="/devices/$deviceId"
                          params={{ deviceId: device.deviceId }}
                          className="font-semibold text-mist-100 no-underline hover:text-brand-300"
                        >
                          {device.deviceName}
                        </Link>
                        <p className="mt-0.5 text-[11px] text-mist-500">
                          {device.siteName ?? "No site"} - {device.online ? "Online" : "Offline"}
                        </p>
                        <p className="mt-0.5 text-[11px] text-mist-500">Agent {device.agentVersion}</p>
                      </td>
                      <td className="px-4 py-3">
                        <span className={devicePostureBadgeClass(device.posture)}>{DEVICE_POSTURE_LABELS[device.posture]}</span>
                      </td>
                      <td className="px-4 py-3 tabular-nums text-mist-300">
                        {device.patchScanned ? (
                          <>
                            <p>
                              {device.missingSecurity} security ({device.missingCritical} critical) / {device.missingTotal} total
                            </p>
                            <p className="mt-0.5 text-[11px] text-mist-500">
                              {device.overdueSecurity > 0 ? `${device.overdueSecurity} overdue` : "Not overdue"}
                              {device.rebootRequired ? " - reboot required" : ""}
                            </p>
                          </>
                        ) : device.patchError ? (
                          <span className="text-amber-200">Scan error: {device.patchError}</span>
                        ) : (
                          <span className="text-mist-500">Not scanned</span>
                        )}
                      </td>
                      <td className="px-4 py-3 tabular-nums text-mist-300">
                        {device.openCritical + device.openImportant + device.acceptedRiskOpen > 0 ? (
                          <>
                            <p>
                              {device.openCritical} crit / {device.openImportant} imp
                            </p>
                            <p className="mt-0.5 text-[11px] text-mist-500">
                              {device.exploitedOpen > 0 ? `${device.exploitedOpen} exploited` : "None exploited"}
                              {device.acceptedRiskOpen > 0 ? ` - ${device.acceptedRiskOpen} accepted` : ""}
                            </p>
                            <p className="mt-0.5 text-[10.5px] text-mist-500">
                              OS: {device.openOs} - Apps: {device.openApplication}
                            </p>
                          </>
                        ) : (
                          <span className="text-mist-500">{device.vulnAssessed ? "None open" : "Not assessed"}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-mist-300">
                        <p>{device.effectivePolicyName ?? "No patch policy"}</p>
                        <p className="mt-0.5 text-[11px] text-mist-500">
                          {device.deadlineDays > 0 ? `${device.deadlineDays}-day deadline` : "Deadline disabled"}
                        </p>
                        {device.scannedAt && (
                          <p className="mt-0.5 text-[11px] text-mist-500">Scanned {formatDateTime(device.scannedAt)}</p>
                        )}
                      </td>
                      <td className="max-w-[260px] px-4 py-3 text-[11px] leading-relaxed text-mist-400">
                        {device.reasons.length > 0 ? device.reasons.join("; ") : "No open issues"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel overflow-hidden">
          <div className="border-b border-white/[0.07] px-4 py-3">
            <h2 className="text-sm font-semibold text-mist-100">Top open CVEs by affected devices</h2>
            <p className="mt-0.5 text-xs text-mist-500">Accepted-risk findings are excluded.</p>
          </div>
          {data.topFindings.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-mist-500">No open critical/important findings to rank.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">CVE</th>
                    <th className="px-4 py-2.5 font-semibold">Severity</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Devices</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topFindings.map((finding) => (
                    <tr key={finding.cveNumber} className="border-t border-white/[0.05] align-top">
                      <td className="px-4 py-2.5">
                        <p className="font-mono font-semibold text-mist-100">{finding.cveNumber}</p>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-mist-400" title={finding.title}>
                          {finding.title}
                        </p>
                        {finding.exploited && <span className="mt-1 inline-block badge badge-fail">Exploited</span>}
                      </td>
                      <td className="px-4 py-2.5 text-mist-300">{finding.severity ?? "Unknown"}</td>
                      <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-mist-100">{finding.affectedDevices}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <section className="panel overflow-hidden" data-testid="reports-top-applications">
        <div className="border-b border-white/[0.07] px-4 py-3">
          <h2 className="text-sm font-semibold text-mist-100">Top vulnerable applications by affected devices</h2>
          <p className="mt-0.5 text-xs text-mist-500">
            Third-party findings from supported managed catalog apps matched against NVD advisories.
          </p>
        </div>
        {data.topApplications.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-mist-500">No open third-party application findings to rank.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
                <tr>
                  <th className="px-4 py-2.5 font-semibold">Application</th>
                  <th className="px-4 py-2.5 font-semibold">Vendor</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Devices</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Open</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Critical / Important</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Accepted risk</th>
                </tr>
              </thead>
              <tbody>
                {data.topApplications.map((application) => (
                  <tr key={application.productKey} className="border-t border-white/[0.05] align-top">
                    <td className="px-4 py-2.5">
                      <p className="font-semibold text-mist-100">{application.productName}</p>
                      <p className="mt-0.5 font-mono text-[10px] text-mist-500">{application.productKey}</p>
                    </td>
                    <td className="px-4 py-2.5 text-mist-300">{application.vendor ?? "-"}</td>
                    <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-mist-100">
                      {application.affectedDevices}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-mist-200">{application.openTotal}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-mist-200">
                      {application.openCritical} / {application.openImportant}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-mist-400">{application.acceptedRiskOpen}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
