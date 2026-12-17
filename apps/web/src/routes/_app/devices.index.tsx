import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { friendlyError, formatDateTime, formatRelativeTime, osLabel, truncateMiddle } from "#/lib/format";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import { createEnrollmentTokenFn, listDevicesFn } from "#/server/functions/devices";

export const Route = createFileRoute("/_app/devices/")({
  loader: () => listDevicesFn(),
  component: DevicesPage,
});

function DevicesPage() {
  const initial = Route.useLoaderData();
  const [devices, setDevices] = useState(initial.devices);
  const [fetchedAt, setFetchedAt] = useState(initial.fetchedAt);
  const [refreshing, setRefreshing] = useState(false);
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [token, setToken] = useState<{ token: string; expiresAt: string } | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [origin, setOrigin] = useState("http://localhost:3000");
  const [copied, setCopied] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    setOrigin(window.location.origin);
    setHydrated(true);
    return () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    };
  }, []);

  async function refresh(showSpinner = false) {
    if (showSpinner) setRefreshing(true);
    try {
      const next = await listDevicesFn();
      setDevices(next.devices);
      setFetchedAt(next.fetchedAt);
    } catch {
      // Keep the last known list; polling will retry.
    } finally {
      if (showSpinner) setRefreshing(false);
    }
  }

  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => window.clearInterval(timer);
  }, []);

  useGatewayEvents((event) => {
    if (event.type !== "device.presence") return;
    setDevices((prev) =>
      prev.map((device) =>
        device.id === event.deviceId ? { ...device, online: event.online, lastSeenAt: event.at } : device,
      ),
    );
  });

  async function handleGenerateToken() {
    setError(null);
    setEnrolling(true);
    try {
      const created = await createEnrollmentTokenFn({ data: { label: label.trim() || undefined } });
      setToken({ token: created.token, expiresAt: created.expiresAt });
      setCopied(null);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setEnrolling(false);
    }
  }

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(null), 1800);
    } catch {
      setError("Could not access the clipboard. Select the text and copy it manually.");
    }
  }

  const enrollCommand = token
    ? `rmm-agent enroll --server ${origin} --token ${token.token} --name "${label.trim() || "PC-NAME"}"`
    : "";
  const runCommand = `rmm-agent run --server ${origin}`;

  const onlineCount = devices.filter((device) => device.online).length;

  return (
    <div className="fade-in space-y-6" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Fleet</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Devices</h1>
          <p className="mt-1.5 text-sm text-mist-500">
            {devices.length === 0
              ? "No endpoints enrolled yet."
              : `${onlineCount} online · ${devices.length - onlineCount} offline · refreshed ${formatRelativeTime(fetchedAt)}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void refresh(true)} disabled={refreshing} className="btn">
            {refreshing ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            Refresh
          </button>
          <button
            type="button"
            onClick={() => {
              setEnrollOpen((open) => !open);
              setError(null);
            }}
            className="btn btn-primary"
          >
            {enrollOpen ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {enrollOpen ? "Close" : "Enroll device"}
          </button>
        </div>
      </header>

      {enrollOpen && (
        <section className="panel fade-in overflow-hidden">
          <div className="flex items-start gap-3 border-b border-white/[0.06] px-5 py-4">
            <span className="grid h-9 w-9 flex-none place-items-center rounded-xl border border-brand-400/25 bg-brand-400/10 text-brand-300">
              <KeyRound className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Enroll a Windows endpoint</h2>
              <p className="mt-0.5 text-xs leading-relaxed text-mist-500">
                Generate a one-time token, run the agent with it once, then start the agent. The token is shown only
                now and expires after 24 hours.
              </p>
            </div>
          </div>

          <div className="grid gap-6 p-5 lg:grid-cols-[1fr_1.3fr]">
            <div>
              <label htmlFor="enroll-label" className="label">
                Label <span className="font-normal normal-case tracking-normal text-mist-500">(optional)</span>
              </label>
              <input
                id="enroll-label"
                className="input"
                value={label}
                maxLength={80}
                onChange={(event) => setLabel(event.target.value)}
                placeholder="e.g. Front desk PCs"
              />
              <button
                type="button"
                onClick={() => void handleGenerateToken()}
                disabled={enrolling}
                className="btn btn-primary mt-4"
              >
                {enrolling ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                {token ? "Generate another token" : "Generate enrollment token"}
              </button>

              {error && (
                <div
                  role="alert"
                  className="mt-4 flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-3.5 py-3 text-sm text-red-200"
                >
                  <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                  <span>{error}</span>
                </div>
              )}
            </div>

            <div className="space-y-3">
              {!token ? (
                <div className="flex h-full min-h-[150px] flex-col items-center justify-center rounded-xl border border-dashed border-white/10 bg-black/10 px-5 py-6 text-center">
                  <Terminal className="h-5 w-5 text-mist-500" />
                  <p className="mt-2 text-sm font-medium text-mist-300">Your enrollment instructions appear here</p>
                  <p className="mt-1 max-w-sm text-xs leading-relaxed text-mist-500">
                    Device agent and MSI packaging are in active development. For now use the agent CLI from a build.
                  </p>
                </div>
              ) : (
                <>
                  <div className="rounded-xl border border-white/[0.08] bg-black/25 p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                        Enrollment token · expires {formatDateTime(token.expiresAt)}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void copyText(token.token, "token")}
                      >
                        {copied === "token" ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                        {copied === "token" ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <code className="mt-2 block break-all font-mono text-[12.5px] leading-relaxed text-brand-300">
                      {token.token}
                    </code>
                  </div>

                  <div className="rounded-xl border border-white/[0.08] bg-black/25 p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                        1 · Enroll the agent (run as administrator)
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void copyText(enrollCommand, "enroll")}
                      >
                        {copied === "enroll" ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                        {copied === "enroll" ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[12px] leading-relaxed text-mist-300">
                      {enrollCommand}
                    </pre>
                  </div>

                  <div className="rounded-xl border border-white/[0.08] bg-black/25 p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                        2 · Start the control channel
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void copyText(runCommand, "run")}
                      >
                        {copied === "run" ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                        {copied === "run" ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[12px] leading-relaxed text-mist-300">
                      {runCommand}
                    </pre>
                  </div>
                </>
              )}
            </div>
          </div>
        </section>
      )}

      <section className="panel overflow-hidden">
        {devices.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl border border-white/10 bg-white/[0.03] text-mist-500">
              <Terminal className="h-5 w-5" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-mist-100">No devices yet</h2>
            <p className="mx-auto mt-1.5 max-w-sm text-sm leading-relaxed text-mist-500">
              Enroll your first Windows machine to start sending PowerShell commands and streaming output in real time.
            </p>
            <button type="button" onClick={() => setEnrollOpen(true)} className="btn btn-primary mt-5">
              <Plus className="h-4 w-4" /> Enroll your first device
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left">
              <thead>
                <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                  <th className="px-5 py-3 font-bold">Device</th>
                  <th className="px-4 py-3 font-bold">Status</th>
                  <th className="px-4 py-3 font-bold">Operating system</th>
                  <th className="px-4 py-3 font-bold">Agent</th>
                  <th className="px-4 py-3 font-bold">Last seen</th>
                  <th className="px-5 py-3 text-right font-bold">
                    <span className="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {devices.map((device) => (
                  <tr key={device.id} className="table-row-hover border-t border-white/[0.05]">
                    <td className="px-5 py-3.5">
                      <Link
                        to="/devices/$deviceId"
                        params={{ deviceId: device.id }}
                        className="group inline-flex max-w-[300px] items-center gap-2.5 no-underline"
                      >
                        <span className={`dot ${device.online ? "dot-on" : "dot-off"}`} />
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-semibold text-mist-100 group-hover:text-brand-300">
                            {device.name}
                          </span>
                          <span className="mt-0.5 block truncate text-xs text-mist-500">
                            {device.hostname} · <span className="font-mono">{truncateMiddle(device.id, 16, 6)}</span>
                          </span>
                        </span>
                      </Link>
                    </td>
                    <td className="px-4 py-3.5">
                      <span className={device.online ? "badge badge-ok" : "badge badge-muted"}>
                        <span className={`dot h-1.5 w-1.5 ${device.online ? "dot-on" : "dot-off"}`} />
                        {device.online ? "Online" : "Offline"}
                      </span>
                    </td>
                    <td className="px-4 py-3.5">
                      <span className="block text-sm text-mist-300">
                        {device.osVersion ? `Windows ${device.osVersion}` : device.os}
                      </span>
                      <span className="mt-0.5 block text-xs text-mist-500">{osLabel(device.os, device.arch)}</span>
                    </td>
                    <td className="px-4 py-3.5">
                      <span className="font-mono text-xs text-mist-300">{device.agentVersion}</span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-xs text-mist-500">
                      {formatRelativeTime(device.lastSeenAt)}
                    </td>
                    <td className="px-5 py-3.5 text-right">
                      <Link
                        to="/devices/$deviceId"
                        params={{ deviceId: device.id }}
                        aria-label={`Open ${device.name}`}
                        className="inline-grid h-8 w-8 place-items-center rounded-lg border border-white/10 text-mist-500 no-underline transition-colors hover:border-brand-400/40 hover:text-brand-300"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </Link>
                    </td>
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
