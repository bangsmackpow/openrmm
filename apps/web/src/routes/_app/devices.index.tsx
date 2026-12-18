import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Check,
  CircleAlert,
  Copy,
  FileText,
  KeyRound,
  LoaderCircle,
  Monitor,
  Package,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { friendlyError, formatDateTime, formatRelativeTime } from "#/lib/format";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import {
  createEnrollmentTokenFn,
  listDevicesFn,
  revokeEnrollmentTokenFn,
  type DeviceListView,
  type EnrollmentTokenView,
} from "#/server/functions/devices";
import {
  endRemoteSessionFn,
  getRemoteSessionFn,
  startRemoteSessionFn,
} from "#/server/functions/remote";

export const Route = createFileRoute("/_app/devices/")({
  loader: () => listDevicesFn(),
  component: DevicesPage,
});

const HEALTH_STALE_MS = 10 * 60 * 1000;

type HealthTone = "healthy" | "warning" | "critical" | "unknown";

function healthTone(device: DeviceListView): { tone: HealthTone; label: string } {
  const notes: string[] = [];
  if (!device.online) {
    if (!device.lastSeenAt && !device.health) {
      return { tone: "unknown", label: "Never connected" };
    }
    notes.push("Offline");
  }
  if (device.alerts.criticalCount > 0) notes.push(`${device.alerts.criticalCount} critical alert(s)`);
  if (device.alerts.warningCount > 0) notes.push(`${device.alerts.warningCount} warning alert(s)`);
  const sampleTs = device.health ? Date.parse(device.health.ts) : NaN;
  const stale = !Number.isFinite(sampleTs) || Date.now() - sampleTs > HEALTH_STALE_MS;
  if (device.online && stale) notes.push(device.health ? "Health sample is stale" : "Waiting for health data");
  const detail = device.alerts.titles.length > 0 ? ` — ${device.alerts.titles.join(" · ")}` : "";
  if (!device.online && device.lastSeenAt) notes.unshift(`Last seen ${formatRelativeTime(device.lastSeenAt)}`);

  if (device.online && device.alerts.criticalCount > 0) {
    return { tone: "critical", label: notes.join(" · ") + detail };
  }
  if (!device.online) {
    return { tone: "critical", label: notes.join(" · ") + detail };
  }
  if (device.alerts.warningCount > 0 || stale) {
    return { tone: "warning", label: notes.join(" · ") + detail };
  }
  return { tone: "healthy", label: "Healthy — online, no open alerts" };
}

const TONE_STYLES: Record<HealthTone, { bubble: string; ring: string }> = {
  healthy: { bubble: "bg-emerald-400", ring: "ring-emerald-400/25" },
  warning: { bubble: "bg-amber-400", ring: "ring-amber-400/25" },
  critical: { bubble: "bg-red-500", ring: "ring-red-500/25" },
  unknown: { bubble: "bg-mist-600", ring: "ring-mist-600/25" },
};

function formatPercent(value: number): string {
  return `${Math.round(value)}%`;
}

function worstDisk(device: DeviceListView): { mount: string; freePercent: number; freeBytes: number; totalBytes: number } | null {
  if (!device.health) return null;
  let worst: { mount: string; freePercent: number; freeBytes: number; totalBytes: number } | null = null;
  for (const disk of device.health.disks) {
    if (disk.totalBytes <= 0) continue;
    const freePercent = (disk.freeBytes / disk.totalBytes) * 100;
    if (!worst || freePercent < worst.freePercent) {
      worst = { mount: disk.mount, freePercent, freeBytes: disk.freeBytes, totalBytes: disk.totalBytes };
    }
  }
  return worst;
}

function formatBytesCompact(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GiB`;
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

function HealthSnapshot({ device }: { device: DeviceListView }) {
  if (!device.health) {
    return <span className="text-[11px] text-mist-500">No snapshot yet</span>;
  }
  const disk = worstDisk(device);
  const stale = Date.now() - Date.parse(device.health.ts) > HEALTH_STALE_MS;
  const diskLow = disk && (disk.freePercent < 10 || disk.freeBytes < 5 * 1024 ** 3);
  return (
    <span
      className={`font-mono text-[11.5px] ${stale ? "text-mist-500" : "text-mist-200"}`}
      suppressHydrationWarning
      title={`Snapshot ${formatRelativeTime(device.health.ts)}${
        disk ? ` · ${disk.mount} has ${formatBytesCompact(disk.freeBytes)} free of ${formatBytesCompact(disk.totalBytes)}` : ""
      }`}
    >
      <span className={device.health.cpuPercent >= 90 ? "text-amber-300" : ""}>CPU {formatPercent(device.health.cpuPercent)}</span>
      <span className="mx-1.5 text-mist-600">·</span>
      <span className={device.health.memoryUsedPercent >= 95 ? "text-amber-300" : ""}>
        RAM {formatPercent(device.health.memoryUsedPercent)}
      </span>
      <span className="mx-1.5 text-mist-600">·</span>
      {disk ? (
        <span className={diskLow ? "text-amber-300" : ""}>
          {disk.mount} {formatPercent(disk.freePercent)} free
        </span>
      ) : (
        <span className="text-mist-500">no disks</span>
      )}
    </span>
  );
}

function DevicesPage() {
  const initial = Route.useLoaderData();
  const [devices, setDevices] = useState(initial.devices);
  const [tokens, setTokens] = useState<EnrollmentTokenView[]>(initial.enrollmentTokens);
  const [fetchedAt, setFetchedAt] = useState(initial.fetchedAt);
  const [refreshing, setRefreshing] = useState(false);
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [tokenMode, setTokenMode] = useState<"single" | "multiple">("single");
  const [maxDevices, setMaxDevices] = useState("");
  const [token, setToken] = useState<{ id: string; token: string; expiresAt: string; maxUses: number } | null>(null);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [origin, setOrigin] = useState(initial.agentOrigin || "");
  const [copied, setCopied] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [remoteStartingId, setRemoteStartingId] = useState<string | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteSession, setRemoteSession] = useState<{
    sessionId: string;
    deviceId: string;
    deviceName: string;
    expiresAt: string;
    govncUri: string;
    viewerRelayUrl: string;
    downloadUrl: string;
  } | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<{
    status: string;
    serverConnected: boolean;
    viewerConnected: boolean;
    endedReason: string | null;
  } | null>(null);
  const [remoteEnding, setRemoteEnding] = useState(false);
  const launchedRemoteSessionRef = useRef<string | null>(null);

  useEffect(() => {
    if (!initial.agentOrigin) setOrigin(window.location.origin);
    setHydrated(true);
    return () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    };
  }, [initial.agentOrigin]);

  async function refresh(showSpinner = false) {
    if (showSpinner) setRefreshing(true);
    try {
      const next = await listDevicesFn();
      setDevices(next.devices);
      setTokens(next.enrollmentTokens);
      setFetchedAt(next.fetchedAt);
    } catch {
      // Keep the last known list; polling will retry.
    } finally {
      if (showSpinner) setRefreshing(false);
    }
  }

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 30_000);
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
    let maxUses = 1;
    if (tokenMode === "multiple") {
      if (maxDevices.trim()) {
        const parsed = Number(maxDevices);
        if (!Number.isInteger(parsed) || parsed < 2 || parsed > 1000) {
          setError("Max devices must be a whole number between 2 and 1000, or left blank for unlimited.");
          return;
        }
        maxUses = parsed;
      } else {
        maxUses = 0;
      }
    }
    setEnrolling(true);
    try {
      const created = await createEnrollmentTokenFn({
        data: { label: label.trim() || undefined, maxUses },
      });
      setToken({ id: created.id, token: created.token, expiresAt: created.expiresAt, maxUses: created.maxUses });
      if (created.agentOrigin) setOrigin(created.agentOrigin);
      setCopied(null);
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setEnrolling(false);
    }
  }

  async function handleRevokeToken(tokenId: string) {
    setRevokingTokenId(tokenId);
    setError(null);
    try {
      await revokeEnrollmentTokenFn({ data: { id: tokenId } });
      setTokens((previous) => previous.filter((entry) => entry.id !== tokenId));
      setToken((current) => (current?.id === tokenId ? null : current));
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setRevokingTokenId(null);
    }
  }

  function tokenModeLabel(maxUses: number): string {
    if (maxUses === 1) return "Single-use";
    if (maxUses === 0) return "Reusable · unlimited";
    return `Reusable · up to ${maxUses}`;
  }

  function launchGoVnc(sessionId: string, govncUri: string) {
    if (launchedRemoteSessionRef.current === sessionId) return;
    launchedRemoteSessionRef.current = sessionId;
    try {
      const anchor = document.createElement("a");
      anchor.href = govncUri;
      anchor.rel = "noopener";
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch {
      // fall back to the manual buttons in the modal
    }
  }

  async function handleRemoteAccess(device: DeviceListView) {
    if (remoteStartingId) return;
    if (!device.online) {
      setRemoteError("Device is offline. Remote access requires a live agent connection.");
      return;
    }
    setRemoteStartingId(device.id);
    setRemoteError(null);
    launchedRemoteSessionRef.current = null;
    try {
      const session = await startRemoteSessionFn({ data: { deviceId: device.id } });
      setRemoteSession(session);
      setRemoteStatus({
        status: "requested",
        serverConnected: false,
        viewerConnected: false,
        endedReason: null,
      });
    } catch (cause) {
      setRemoteError(friendlyError(cause));
    } finally {
      setRemoteStartingId(null);
    }
  }

  function retryRemoteAccess() {
    if (!remoteSession) return;
    const device = devices.find((item) => item.id === remoteSession.deviceId) ?? null;
    setRemoteSession(null);
    setRemoteStatus(null);
    setRemoteError(null);
    if (!device) {
      setRemoteError("Device is no longer in this workspace. Refresh the device list and try again.");
      return;
    }
    void handleRemoteAccess(device);
  }

  async function endRemoteSession(closeAfter: boolean) {
    if (!remoteSession) return;
    const sessionId = remoteSession.sessionId;
    setRemoteEnding(true);
    if (closeAfter) {
      // Close the dialog immediately; ending the relay is a best-effort RPC.
      setRemoteSession(null);
      setRemoteStatus(null);
    }
    try {
      await endRemoteSessionFn({ data: { sessionId } });
      if (!closeAfter) {
        setRemoteStatus((previous) =>
          previous
            ? { ...previous, status: "ended", viewerConnected: false, serverConnected: false }
            : previous,
        );
      }
    } catch (cause) {
      setRemoteError(friendlyError(cause));
    } finally {
      setRemoteEnding(false);
    }
  }

  useEffect(() => {
    if (!remoteSession) return;
    let active = true;
    const poll = async () => {
      try {
        const current = await getRemoteSessionFn({ data: { sessionId: remoteSession.sessionId } });
        if (!active) return;
        setRemoteStatus({
          status: current.status,
          serverConnected: current.serverConnected,
          viewerConnected: current.viewerConnected,
          endedReason: current.endedReason,
        });
        const ended = ["ended", "expired", "failed"].includes(current.status);
        // Open the viewer only after the endpoint server reached the relay, so a
        // failed server start shows the real reason in the portal instead of a
        // misleading viewer relay error.
        if (!ended && current.serverConnected && launchedRemoteSessionRef.current !== remoteSession.sessionId) {
          launchGoVnc(remoteSession.sessionId, remoteSession.govncUri);
        }
      } catch {
        // keep last known status on transient failures
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [remoteSession]);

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

  const installCommand = token
    ? `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${origin}/install.ps1'))) -Server '${origin}' -Token '${token.token}'"`
    : "";

  const onlineCount = devices.filter((device) => device.online).length;

  return (
    <div className="fade-in space-y-6" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Fleet</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Devices</h1>
          <p className="mt-1.5 text-sm text-mist-500" suppressHydrationWarning>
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

      {remoteError && !remoteSession && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200"
        >
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>{remoteError}</span>
        </div>
      )}

      {enrollOpen && (
        <section className="panel fade-in overflow-hidden">
          <div className="flex items-start gap-3 border-b border-white/[0.06] px-5 py-4">
            <span className="grid h-9 w-9 flex-none place-items-center rounded-xl border border-brand-400/25 bg-brand-400/10 text-brand-300">
              <KeyRound className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Enroll a Windows endpoint</h2>
              <p className="mt-0.5 text-xs leading-relaxed text-mist-500">
                Generate a token, then run the install command in an elevated PowerShell on the endpoint. Single-use
                tokens enroll one device; reusable tokens work on multiple endpoints until they expire, reach their
                limit, or are revoked — treat them like a password. It installs the OpenRMMAgent Windows service,
                enrolls the device, and starts automatically at boot. The token is shown only now and expires after 24
                hours.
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
              <label htmlFor="enroll-token-mode" className="label mt-4">
                Token mode
              </label>
              <select
                id="enroll-token-mode"
                className="input mt-1"
                value={tokenMode}
                onChange={(event) => setTokenMode(event.target.value as "single" | "multiple")}
              >
                <option value="single">Single device (one-time token)</option>
                <option value="multiple">Multiple devices (reusable token)</option>
              </select>
              {tokenMode === "multiple" && (
                <>
                  <label htmlFor="enroll-max-devices" className="label mt-3">
                    Max devices{" "}
                    <span className="font-normal normal-case tracking-normal text-mist-500">(blank = unlimited)</span>
                  </label>
                  <input
                    id="enroll-max-devices"
                    className="input mt-1"
                    type="number"
                    min={2}
                    max={1000}
                    value={maxDevices}
                    onChange={(event) => setMaxDevices(event.target.value)}
                    placeholder="Unlimited"
                  />
                  <p className="mt-1.5 text-[11px] leading-relaxed text-mist-500">
                    The same install command can be run on each endpoint until it reaches this limit, expires, or is
                    revoked.
                  </p>
                </>
              )}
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
                  <p className="mt-2 text-sm font-medium text-mist-300">Your install command appears here</p>
                  <p className="mt-1 max-w-sm text-xs leading-relaxed text-mist-500">
                    The endpoint needs outbound HTTPS access to {origin}. You&apos;ll run the generated command in an
                    elevated PowerShell window on the endpoint.
                  </p>
                </div>
              ) : (
                <>
                  <div className="rounded-xl border border-white/[0.08] bg-black/25 p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                        Enrollment token · {tokenModeLabel(token.maxUses)} · expires {formatDateTime(token.expiresAt)}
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
                        1 · Open PowerShell as Administrator on the endpoint and run
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void copyText(installCommand, "install")}
                      >
                        {copied === "install" ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                        {copied === "install" ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-all font-mono text-[12px] leading-relaxed text-mist-300">
                      {installCommand}
                    </pre>
                  </div>

                  <div className="rounded-xl border border-white/[0.08] bg-black/25 p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                        2 · What happens next
                      </span>
                    </div>
                    <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-[12px] leading-relaxed text-mist-300">
                      <li>PowerShell downloads and SHA-256-verifies <span className="break-all font-mono text-mist-300">{origin}/download/rmm-agent.exe</span> over HTTPS.</li>
                      <li>It installs the <span className="font-mono text-mist-300">OpenRMMAgent</span> service under LocalSystem with automatic startup.</li>
                      <li>The service enrolls this endpoint with the token, then deletes the bootstrap file. For a reusable token, run the same command on each endpoint until it reaches its limit, expires, or is revoked.</li>
                      <li>You can close PowerShell. The device appears <strong className="font-semibold text-mist-200">Online</strong> in Devices, and reconnects automatically after reboots.</li>
                    </ol>
                    <p className="mt-2.5 text-[11px] leading-relaxed text-mist-500">
                      Requires administrator rights and outbound HTTPS (443) to {origin}. The build is checksum-verified
                      but not Authenticode-signed yet.
                    </p>
                  </div>
                </>
              )}
            </div>
          </div>

          {tokens.length > 0 && (
            <div className="border-t border-white/[0.06] px-5 py-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-mist-200">Active enrollment tokens</h3>
                <span className="text-[11px] text-mist-500">{tokens.length} usable</span>
              </div>
              <ul className="mt-2 divide-y divide-white/[0.05]">
                {tokens.map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 text-[12.5px] text-mist-100">
                        <span className="truncate">{entry.label || "Untitled token"}</span>
                        <span className={`badge ${entry.maxUses === 1 ? "badge-muted" : "badge-warn"}`}>
                          {tokenModeLabel(entry.maxUses)}
                        </span>
                      </p>
                      <p className="mt-0.5 text-[11px] text-mist-500">
                        Used {entry.useCount}
                        {entry.maxUses > 0 ? ` / ${entry.maxUses}` : " (unlimited)"} · expires{" "}
                        {formatDateTime(entry.expiresAt)}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm text-red-200"
                      onClick={() => void handleRevokeToken(entry.id)}
                      disabled={revokingTokenId === entry.id}
                      title="Revoke this enrollment token"
                    >
                      {revokingTokenId === entry.id ? (
                        <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      Revoke
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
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
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-white/[0.06] px-5 py-3 text-[11px] text-mist-500">
              <span className="font-bold uppercase tracking-[0.14em] text-mist-400">Fleet status</span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-emerald-400" /> Healthy
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-amber-400" /> Warning
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-red-500" /> Offline / critical
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-mist-600" /> Never seen
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1080px] border-collapse text-left">
                <thead>
                  <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                    <th className="w-10 px-4 py-2.5 font-bold">
                      <span className="sr-only">Status</span>
                    </th>
                    <th className="px-2 py-2.5 font-bold">Computer</th>
                    <th className="px-3 py-2.5 font-bold">LAN IP</th>
                    <th className="px-3 py-2.5 font-bold">CPU / disk / memory</th>
                    <th className="px-5 py-2.5 text-right font-bold">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {devices.map((device) => {
                    const status = healthTone(device);
                    const styles = TONE_STYLES[status.tone];
                    return (
                      <tr key={device.id} className="table-row-hover border-t border-white/[0.05]">
                        <td className="px-4 py-2.5">
                          <span
                            className={`relative inline-flex h-5 w-5 items-center justify-center rounded-full ring-4 ${styles.ring}`}
                            suppressHydrationWarning
                            title={status.label}
                            aria-label={status.label}
                          >
                            <span className={`h-2.5 w-2.5 rounded-full ${styles.bubble}`} />
                          </span>
                        </td>
                        <td className="px-2 py-2.5">
                          <Link
                            to="/devices/$deviceId"
                            params={{ deviceId: device.id }}
                            className="group inline-flex max-w-[260px] flex-col no-underline"
                            title={`Open ${device.name}`}
                          >
                            <span className="truncate text-sm font-semibold text-mist-100 group-hover:text-brand-300">
                              {device.name}
                            </span>
                            <span className="truncate text-[11px] text-mist-500" suppressHydrationWarning>
                              {device.hostname}
                              {!device.online && device.lastSeenAt ? ` · last seen ${formatRelativeTime(device.lastSeenAt)}` : ""}
                            </span>
                          </Link>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono text-xs text-mist-300">
                          {device.lanIp ?? (
                            <span className="text-mist-600" title="Reported by agent 0.6.0+">
                              —
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          <HealthSnapshot device={device} />
                        </td>
                        <td className="whitespace-nowrap px-5 py-2.5">
                          <div className="flex items-center justify-end gap-1.5">
                            <Link
                              to="/software"
                              search={{ device: device.id }}
                              className="btn btn-sm btn-icon no-underline"
                              title={`Install software on ${device.name}`}
                              aria-label={`Install software on ${device.name}`}
                              data-testid={`device-install-${device.id}`}
                            >
                              <Package className="h-3.5 w-3.5" />
                            </Link>
                            <Link
                              to="/scripts"
                              search={{ device: device.id }}
                              className="btn btn-sm btn-icon no-underline"
                              title={`Run a script on ${device.name}`}
                              aria-label={`Run a script on ${device.name}`}
                              data-testid={`device-script-${device.id}`}
                            >
                              <FileText className="h-4 w-4" />
                            </Link>
                            <Link
                              to="/devices/$deviceId"
                              params={{ deviceId: device.id }}
                              search={{ terminal: 1 }}
                              className="btn btn-sm btn-icon no-underline"
                              title={`Open interactive terminal on ${device.name}`}
                              aria-label={`Open interactive terminal on ${device.name}`}
                              data-testid={`device-terminal-${device.id}`}
                            >
                              <Terminal className="h-3.5 w-3.5" />
                            </Link>
                            <button
                              type="button"
                              className="btn btn-sm btn-icon"
                              disabled={!device.online || remoteStartingId !== null}
                              onClick={() => void handleRemoteAccess(device)}
                              aria-label={
                                device.online
                                  ? `Remote access on ${device.name}`
                                  : `Remote access unavailable on ${device.name} (device offline)`
                              }
                              title={
                                device.online
                                  ? `Start an on-demand remote VNC session on ${device.name}`
                                  : "Remote access requires an online device"
                              }
                              data-testid={`device-remote-${device.id}`}
                            >
                              {remoteStartingId === device.id ? (
                                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Monitor className="h-4 w-4" />
                              )}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {remoteSession && (() => {
        const status = remoteStatus;
        const ended = !status || ["ended", "expired", "failed"].includes(status.status);
        const statusText =
          status?.viewerConnected
            ? "Connected"
            : ended
              ? status?.status === "failed"
                ? "Session failed"
                : "Session ended"
              : status?.serverConnected
                ? "Waiting for GoVNC viewer"
                : "Starting remote server…";
        const command = `GoVNC.exe --relay "${remoteSession.viewerRelayUrl}"`;
        return (
          <div className="fixed inset-0 z-50 grid place-items-center bg-black/65 p-4" role="dialog" aria-modal="true">
            <div className="panel w-full max-w-xl p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">On-demand VNC session</p>
                  <h2 className="mt-1 text-base font-semibold text-mist-100">Remote access — {remoteSession.deviceName}</h2>
                </div>
                <span className={`badge ${status?.viewerConnected ? "badge-ok" : ended ? "badge-muted" : "badge-warn"}`}>
                  {statusText}
                </span>
              </div>

              <p className="mt-3 text-xs leading-relaxed text-mist-500">
                The GoVNC server runs only for this session on the endpoint, connects outbound through Cloudflare, and is
                killed when you end the session or it expires at{" "}
                <strong className="font-semibold text-mist-300">{formatDateTime(remoteSession.expiresAt)}</strong>.
                GoVNC opens automatically once the endpoint server connects to the relay.
              </p>

              {ended && status?.endedReason && (
                <div
                  role="alert"
                  data-testid="remote-ended-reason"
                  className={`mt-3 flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-xs leading-relaxed ${
                    status.status === "failed"
                      ? "border-red-400/25 bg-red-400/10 text-red-200"
                      : "border-white/[0.07] bg-white/[0.025] text-mist-300"
                  }`}
                >
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                  <div>
                    <p className="font-semibold">
                      {status.status === "failed" ? "Remote session failed" : "Remote session ended"}
                    </p>
                    <p className="mt-0.5 break-words">{status.endedReason}</p>
                  </div>
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center gap-2">
                <a
                  href={remoteSession.govncUri}
                  className="btn btn-primary btn-sm no-underline"
                  onClick={() => {
                    launchedRemoteSessionRef.current = remoteSession.sessionId;
                  }}
                  title={
                    !status?.serverConnected && !ended
                      ? "Waiting for the endpoint server to connect to the relay"
                      : "Open this remote session in GoVNC"
                  }
                >
                  <Monitor className="h-3.5 w-3.5" />
                  Open in GoVNC
                </a>
                <a href={remoteSession.downloadUrl} download className="btn btn-sm no-underline">
                  Download GoVNC
                </a>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void copyText(command, "remote-command")}
                  disabled={ended}
                >
                  {copied === "remote-command" ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied === "remote-command" ? "Copied" : "Copy command"}
                </button>
                {ended && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => retryRemoteAccess()}
                    disabled={remoteStartingId !== null}
                    data-testid="remote-retry"
                    title="Start a new remote access session on this device"
                  >
                    {remoteStartingId ? (
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    Try again
                  </button>
                )}
                <button
                  type="button"
                  data-testid="remote-close"
                  className="btn btn-sm text-red-200"
                  onClick={() => {
                    if (ended) {
                      setRemoteSession(null);
                      setRemoteStatus(null);
                    } else {
                      void endRemoteSession(true);
                    }
                  }}
                  disabled={remoteEnding}
                >
                  {remoteEnding ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
                  {ended ? "Close" : "End session"}
                </button>
              </div>

              {!status?.viewerConnected && !ended && (
                <div className="mt-4 rounded-xl border border-white/[0.07] bg-black/20 p-3.5">
                  <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Launching GoVNC</p>
                  <p className="mt-1.5 text-xs leading-relaxed text-mist-300">
                    GoVNC should open automatically. If nothing happened, run{" "}
                    <span className="font-mono text-mist-200">GoVNC.exe</span> once on this operator PC (no admin required)
                    so it registers the <span className="font-mono text-mist-200">govnc://</span> link handler, then click{" "}
                    <strong className="font-semibold text-mist-100">Open in GoVNC</strong>. You can also run the command
                    manually after copying it.
                  </p>
                  <pre className="mt-2 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-white/[0.06] bg-black/30 px-3 py-2 font-mono text-[11px] text-mist-400">
                    {command}
                  </pre>
                </div>
              )}

              {remoteError && (
                <div
                  role="alert"
                  className="mt-3 flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200"
                >
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                  <span>{remoteError}</span>
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
}
