import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Activity,
  ArrowRight,
  ChevronRight,
  KeyRound,
  MonitorSmartphone,
  Package,
  Plus,
  ShieldCheck,
  Terminal,
  Zap,
} from "lucide-react";
import { useEffect, useState } from "react";
import { JobStatusBadge } from "#/components/JobStatusBadge";
import { roleLabel } from "#/lib/access";
import { firstLine, formatDuration, formatRelativeTime, osVersionLabel, stageMs } from "#/lib/format";
import { getDashboardFn } from "#/server/functions/devices";

export const Route = createFileRoute("/_app/")({
  loader: () => getDashboardFn(),
  component: DashboardPage,
});

function DashboardPage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState(initial);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const next = await getDashboardFn();
        if (active) setData(next);
      } catch {
        // Keep showing the last known state; transient refresh failures are non-fatal.
      }
    };
    const timer = window.setInterval(refresh, 4000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  return (
    <div className="fade-in space-y-7">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">{data.workspace.name}</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Overview</h1>
          <p className="mt-1.5 text-sm text-mist-500">
            Presence, commands, and the state of your fleet at a glance.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link to="/devices" className="btn btn-primary">
            <Plus className="h-4 w-4" /> Enroll a device
          </Link>
        </div>
      </header>

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-label="Workspace summary">
        <div className="panel p-5">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-mist-500">Devices online</p>
            <MonitorSmartphone className="h-4 w-4 text-brand-300" />
          </div>
          <p className="mt-3 text-[30px] font-semibold leading-none tracking-tight text-mist-100">
            {data.onlineCount}
            <span className="ml-2 text-base font-normal text-mist-500">/ {data.deviceCount}</span>
          </p>
          <p className="mt-2.5 flex items-center gap-1.5 text-xs text-mist-500">
            <span className={`dot ${data.onlineCount > 0 ? "dot-on" : "dot-off"}`} />
            {data.deviceCount === 0 ? "No devices enrolled yet" : "Live persistent agent sockets"}
          </p>
        </div>

        <div className="panel p-5">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-mist-500">Command channel</p>
            <Zap className="h-4 w-4 text-brand-300" />
          </div>
          <p className="mt-3 text-[30px] font-semibold leading-none tracking-tight text-mist-100">
            Push<span className="ml-2 text-base font-normal text-mist-500">realtime</span>
          </p>
          <p className="mt-2.5 text-xs text-mist-500">WebSocket delivery, no polling queue in the hot path</p>
        </div>

        <div className="panel p-5">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-mist-500">Access tier</p>
            <ShieldCheck className="h-4 w-4 text-emerald-300" />
          </div>
          <p className="mt-3 text-[30px] font-semibold leading-none tracking-tight text-mist-100">
            {roleLabel(data.role)}
          </p>
          <p className="mt-2.5 text-xs text-mist-500">
            {data.workspaceCount} workspace{data.workspaceCount === 1 ? "" : "s"} · role-based access
          </p>
        </div>

        <Link to="/software" className="panel block p-5 no-underline transition-colors hover:border-brand-400/30">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-mist-500">Software lifecycle</p>
            <Package className="h-4 w-4 text-emerald-300" />
          </div>
          <p className="mt-3 text-[30px] font-semibold leading-none tracking-tight text-mist-100">
            Deploy<span className="ml-2 text-base font-normal text-mist-500">+ update</span>
          </p>
          <p className="mt-2.5 text-xs text-mist-500">Chrome, Firefox ESR, and PowerShell 7 are ready to deploy on Windows</p>
        </Link>
      </section>

      <section className="grid gap-5 xl:grid-cols-[1.15fr_0.85fr]">
        <div className="panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Recent commands</h2>
              <p className="mt-0.5 text-xs text-mist-500">Latest script and command runs across the workspace</p>
            </div>
            <Terminal className="h-4 w-4 text-mist-500" />
          </div>

          {data.recentJobs.length === 0 ? (
            <div className="px-5 py-10 text-center">
              <div className="mx-auto grid h-10 w-10 place-items-center rounded-xl border border-line-strong bg-surface-subtle text-mist-500">
                <Terminal className="h-4 w-4" />
              </div>
              <p className="mt-3 text-sm font-medium text-mist-300">No commands yet</p>
              <p className="mx-auto mt-1 max-w-xs text-xs leading-relaxed text-mist-500">
                Open a device, run a PowerShell or Bash command, and hit Run. Output streams here in real time.
              </p>
              <Link to="/devices" className="btn btn-sm mt-4">
                Go to devices <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] border-collapse text-left">
                <thead>
                  <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                    <th className="px-5 py-2.5 font-bold">Status</th>
                    <th className="px-3 py-2.5 font-bold">Device</th>
                    <th className="px-3 py-2.5 font-bold">Command</th>
                    <th className="px-3 py-2.5 font-bold">Start latency</th>
                    <th className="px-5 py-2.5 text-right font-bold">When</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recentJobs.map((job) => (
                    <tr key={job.id} className="table-row-hover border-t border-line text-sm">
                      <td className="px-5 py-3 align-middle">
                        <JobStatusBadge status={job.status} />
                      </td>
                      <td className="px-3 py-3 align-middle">
                        <Link
                          to="/devices/$deviceId"
                          params={{ deviceId: job.deviceId }}
                          className="font-medium text-mist-100 no-underline hover:text-brand-300"
                        >
                          {job.deviceName ?? "Unknown device"}
                        </Link>
                      </td>
                      <td className="max-w-[230px] px-3 py-3 align-middle font-mono text-xs text-mist-500">
                        <span className="block truncate" title={firstLine(job.script, 200)}>
                          {firstLine(job.script)}
                        </span>
                      </td>
                      <td className="px-3 py-3 align-middle text-xs text-mist-300">
                        {formatLatency(job.createdAt, job.startedAt, job.status)}
                      </td>
                      <td
                        className="whitespace-nowrap px-5 py-3 text-right align-middle text-xs text-mist-500"
                        suppressHydrationWarning
                      >
                        {formatRelativeTime(job.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="space-y-5">
          <div className="panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Devices</h2>
                <p className="mt-0.5 text-xs text-mist-500">Newest endpoints in this workspace</p>
              </div>
              <Link to="/devices" className="btn btn-sm">
                View all <ChevronRight className="h-3.5 w-3.5" />
              </Link>
            </div>

            {data.devices.length === 0 ? (
              <div className="px-5 py-8 text-center">
                <KeyRound className="mx-auto h-5 w-5 text-mist-500" />
                <p className="mt-2.5 text-sm font-medium text-mist-300">No endpoints yet</p>
                <p className="mx-auto mt-1 max-w-[260px] text-xs leading-relaxed text-mist-500">
                  Generate an enrollment token and install the agent on your first Windows, Linux, or macOS endpoint.
                </p>
                <Link to="/devices" className="btn btn-primary btn-sm mt-4">
                  <Plus className="h-3.5 w-3.5" /> Generate token
                </Link>
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {data.devices.map((device) => (
                  <li key={device.id}>
                    <Link
                      to="/devices/$deviceId"
                      params={{ deviceId: device.id }}
                      className="flex items-center gap-3 px-5 py-3.5 no-underline transition-colors hover:bg-surface-hover"
                    >
                      <span className={`dot ${device.online ? "dot-on" : "dot-off"}`} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-mist-100">{device.name}</span>
                        <span className="mt-0.5 block truncate text-xs text-mist-500">
                          {device.hostname} · {osVersionLabel(device.os, device.osVersion)}
                        </span>
                      </span>
                      <ChevronRight className="h-4 w-4 flex-none text-mist-500" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="panel-flat flex items-start gap-3 p-4">
            <span className="grid h-8 w-8 flex-none place-items-center rounded-lg border border-brand-400/20 bg-brand-400/10 text-brand-300">
              <Activity className="h-4 w-4" />
            </span>
            <div>
              <p className="text-[13px] font-semibold text-mist-100">Realtime target</p>
              <p className="mt-1 text-xs leading-relaxed text-mist-500">
                Console push to execution should land in well under one second when the endpoint is online. Every job
                records created → dispatched → received → started → completed timestamps.
              </p>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

function formatLatency(createdAt: string, startedAt: string | null, status: string): string {
  const ms = stageMs(createdAt, startedAt);
  if (ms !== null) return formatDuration(ms);
  if (status === "delivery_failed") return "—";
  if (status === "succeeded" || status === "failed" || status === "timed_out") return "—";
  return "pending";
}
