import {
  Check,
  CircleAlert,
  Copy,
  FolderOpen,
  LoaderCircle,
  Monitor,
  RefreshCw,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatDateTime, friendlyError } from "#/lib/format";
import {
  detectOperatorPlatform,
  parseGovncManifestV2,
  viewerCommandName,
  viewerDownloadsFromManifest,
  type GovncManifestV2,
  type GovncViewerDownload,
} from "#/lib/govnc";
import { remoteFailureHint } from "#/lib/remote";
import { DeviceFilesDialog } from "#/components/DeviceFilesPanel";
import {
  endRemoteSessionFn,
  getRemoteSessionFn,
  startRemoteSessionFn,
} from "#/server/functions/remote";
import type { QuickActionDevice } from "#/components/DeviceQuickActions";

interface RemoteSessionInfo {
  sessionId: string;
  deviceId: string;
  deviceName: string;
  deviceOs?: string;
  expiresAt: string;
  viewerRelayUrl: string;
  downloadUrl: string;
  viewerVersion: string;
}

interface RemoteSessionStatus {
  status: string;
  serverConnected: boolean;
  viewerConnected: boolean;
  endedReason: string | null;
  tlsFingerprint: string | null;
}

export function useRemoteAccess() {
  const [remoteStartingId, setRemoteStartingId] = useState<string | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteSession, setRemoteSession] = useState<RemoteSessionInfo | null>(null);
  const [remoteDevice, setRemoteDevice] = useState<QuickActionDevice | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<RemoteSessionStatus | null>(null);
  const [remoteEnding, setRemoteEnding] = useState(false);
  const [remotePollError, setRemotePollError] = useState<string | null>(null);
  const [remoteDialogOpen, setRemoteDialogOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    };
  }, []);

  async function startRemoteAccess(device: QuickActionDevice) {
    if (remoteStartingId) return;
    if (!device.online) {
      setRemoteError("Device is offline. Remote access requires a live agent connection.");
      return;
    }
    setRemoteStartingId(device.id);
    setRemoteError(null);
    setRemotePollError(null);
    try {
      const session = await startRemoteSessionFn({ data: { deviceId: device.id } });
      if (session.approvalRequired) {
        setRemoteError(session.message);
        return;
      }
      setRemoteDevice(device);
      setRemoteSession(session);
      setRemoteDialogOpen(true);
      setRemoteStatus({
        status: "requested",
        serverConnected: false,
        viewerConnected: false,
        endedReason: null,
        tlsFingerprint: null,
      });
    } catch (cause) {
      setRemoteError(friendlyError(cause));
    } finally {
      setRemoteStartingId(null);
    }
  }

  function retryRemoteAccess(deviceOverride?: QuickActionDevice | null) {
    if (!remoteSession) return;
    const target =
      deviceOverride ??
      remoteDevice ?? {
        id: remoteSession.deviceId,
        name: remoteSession.deviceName,
        online: true,
      };
    setRemoteSession(null);
    setRemoteStatus(null);
    setRemoteError(null);
    setRemotePollError(null);
    void startRemoteAccess(target);
  }

  async function endRemoteSession(closeAfter: boolean) {
    if (!remoteSession) return;
    const sessionId = remoteSession.sessionId;
    setRemoteEnding(true);
    setRemotePollError(null);
    if (closeAfter) {
      setRemoteSession(null);
      setRemoteStatus(null);
      setRemoteDialogOpen(false);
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

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(null), 1800);
    } catch {
      setRemoteError("Could not access the clipboard. Select the text and copy it manually.");
    }
  }

  function hideRemoteDialog() {
    setRemoteDialogOpen(false);
  }

  function showRemoteDialog() {
    if (remoteSession) setRemoteDialogOpen(true);
  }

  function dismissRemoteSession() {
    setRemoteSession(null);
    setRemoteStatus(null);
    setRemoteDevice(null);
    setRemoteDialogOpen(false);
    setRemoteError(null);
    setRemotePollError(null);
  }

  const pollSessionId = remoteSession?.sessionId ?? null;
  useEffect(() => {
    if (!pollSessionId) return;
    let active = true;
    let timer: number | null = null;
    let failures = 0;
    const poll = async () => {
      if (!active) return;
      try {
        const current = await getRemoteSessionFn({ data: { sessionId: pollSessionId } });
        if (!active) return;
        failures = 0;
        setRemotePollError(null);
        setRemoteStatus({
          status: current.status,
          serverConnected: current.serverConnected,
          viewerConnected: current.viewerConnected,
          endedReason: current.endedReason,
          tlsFingerprint: current.tlsFingerprint ?? null,
        });
        if (current.viewerRelayUrl || current.deviceOs) {
          setRemoteSession((previous) =>
            previous &&
            previous.sessionId === pollSessionId &&
            (previous.viewerRelayUrl !== current.viewerRelayUrl || (!previous.deviceOs && Boolean(current.deviceOs)))
              ? {
                  ...previous,
                  viewerRelayUrl: current.viewerRelayUrl ?? previous.viewerRelayUrl,
                  deviceOs: current.deviceOs || previous.deviceOs,
                }
              : previous,
          );
        }
        const terminal = ["ended", "expired", "failed"].includes(current.status);
        const delay = terminal
          ? remoteDialogOpen
            ? 4000
            : 15_000
          : current.viewerConnected
            ? remoteDialogOpen
              ? 4000
              : 15_000
            : remoteDialogOpen
              ? 1000
              : 4000;
        timer = window.setTimeout(() => void poll(), delay);
      } catch {
        if (!active) return;
        failures += 1;
        if (failures >= 2) {
          setRemotePollError("Live session status is temporarily unavailable. Retrying automatically...");
        }
        timer = window.setTimeout(() => void poll(), Math.min(5000, 1000 * failures));
      }
    };
    void poll();
    return () => {
      active = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [pollSessionId, remoteDialogOpen]);

  return {
    remoteStartingId,
    remoteError,
    remotePollError,
    remoteSession,
    remoteStatus,
    remoteEnding,
    remoteDialogOpen,
    copied,
    startRemoteAccess,
    retryRemoteAccess,
    endRemoteSession,
    copyText,
    hideRemoteDialog,
    showRemoteDialog,
    dismissRemoteSession,
  };
}

export type RemoteAccessController = ReturnType<typeof useRemoteAccess>;

export function RemoteAccessDialog({
  remote,
  resolveDevice,
}: {
  remote: RemoteAccessController;
  resolveDevice?: (deviceId: string) => QuickActionDevice | null;
}) {
  const {
    remoteSession,
    remoteStatus,
    remoteEnding,
    remoteError,
    remotePollError,
    remoteDialogOpen,
    copied,
    retryRemoteAccess,
    endRemoteSession,
    copyText,
    hideRemoteDialog,
    showRemoteDialog,
    dismissRemoteSession,
  } = remote;

  const [waitSeconds, setWaitSeconds] = useState(0);
  const [nowMs, setNowMs] = useState<number | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [viewerManifest, setViewerManifest] = useState<GovncManifestV2 | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const waitSessionId = remoteSession?.sessionId ?? null;
  const waitServerReady = Boolean(remoteStatus?.serverConnected && remoteStatus?.tlsFingerprint);
  const waitViewerConnected = Boolean(remoteStatus?.viewerConnected);
  const waitEnded = !remoteStatus || ["ended", "expired", "failed"].includes(remoteStatus.status);

  useEffect(() => {
    if (!waitSessionId) return;
    let active = true;
    setViewerManifest(null);
    void fetch(`/govnc/manifest-v2.json?ts=${Date.now()}`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => {
        if (active) setViewerManifest(parseGovncManifestV2(payload));
      })
      .catch(() => {
        if (active) setViewerManifest(null);
      });
    return () => {
      active = false;
    };
  }, [waitSessionId]);

  useEffect(() => {
    if (!waitSessionId) {
      setNowMs(null);
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [waitSessionId]);

  useEffect(() => {
    if (!waitSessionId || !waitServerReady || waitViewerConnected || waitEnded) {
      setWaitSeconds(0);
      return;
    }
    const startedAt = Date.now();
    setWaitSeconds(0);
    const timer = window.setInterval(() => {
      setWaitSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [waitSessionId, waitServerReady, waitViewerConnected, waitEnded]);

  useEffect(() => {
    if (!remoteDialogOpen) setFilesOpen(false);
  }, [remoteDialogOpen]);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    };
  }, []);

  if (!remoteSession) return null;

  function hideAfterViewerLaunch() {
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      hideRemoteDialog();
    }, 450);
  }

  const status = remoteStatus;
  const ended = !status || ["ended", "expired", "failed"].includes(status.status);
  const serverReady = Boolean(status?.serverConnected && status?.tlsFingerprint);
  const statusText = status?.viewerConnected
    ? "Connected"
    : ended
      ? status?.status === "failed"
        ? "Session failed"
        : "Session ended"
      : status?.serverConnected
        ? status.tlsFingerprint
          ? "Waiting for GoVNC viewer"
          : "Waiting for endpoint TLS certificate"
        : "Starting remote server.";
  const finalRelayUrl = `${remoteSession.viewerRelayUrl}${
    status?.tlsFingerprint ? `&fingerprint=${encodeURIComponent(status.tlsFingerprint)}` : ""
  }`;
  const govncUri = `govnc://connect#relay=${encodeURIComponent(finalRelayUrl)}`;
  const operatorPlatform = detectOperatorPlatform();
  const manifestDownloads = viewerDownloadsFromManifest(viewerManifest);
  const viewerDownloads: GovncViewerDownload[] =
    manifestDownloads.length > 0
      ? manifestDownloads
      : [
          {
            key: "windows-fallback",
            platform: "windows",
            label: "Windows (x64)",
            url: remoteSession.downloadUrl,
            filename: "GoVNC.exe",
          },
        ];
  const preferredDownload =
    viewerDownloads.find((download) => download.platform === operatorPlatform) ?? viewerDownloads[0];
  const viewerVersion = viewerManifest?.version ?? remoteSession.viewerVersion;
  const command = `${viewerCommandName(operatorPlatform)} --relay "${finalRelayUrl}"`;
  const endpointOs = (remoteSession.deviceOs ?? "").toLowerCase();
  const endpointIsWindows = !endpointOs || endpointOs.includes("windows");
  const failureHint = ended && status?.endedReason ? remoteFailureHint(status.endedReason) : null;
  const remainingMinutes =
    nowMs !== null ? Math.max(0, Math.ceil((Date.parse(remoteSession.expiresAt) - nowMs) / 60_000)) : null;

  const dialog = (
    <div
      className="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-overlay p-4"
      role="dialog"
      aria-modal="true"
      data-testid="remote-access-dialog"
    >
      <div className="panel max-h-[92vh] w-full max-w-xl overflow-y-auto p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">On-demand VNC session</p>
            <h2 className="mt-1 text-base font-semibold text-mist-100">Remote access - {remoteSession.deviceName}</h2>
          </div>
          <div className="flex flex-none items-center gap-2">
            <span className={`badge ${status?.viewerConnected ? "badge-ok" : ended ? "badge-muted" : "badge-warn"}`}>
              {statusText}
            </span>
            <button
              type="button"
              className="rounded p-1 text-mist-500 hover:text-mist-100"
              onClick={hideRemoteDialog}
              title="Hide this panel (the remote session stays active)"
              aria-label="Hide remote access panel"
              data-testid="remote-hide"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-mist-500">
          The GoVNC server runs only for this session on the endpoint, connects outbound through Cloudflare, and is
          killed when you end the session or it expires at{" "}
          <strong className="font-semibold text-mist-300">{formatDateTime(remoteSession.expiresAt)}</strong>
          {remainingMinutes !== null && !ended ? (
            <span data-testid="remote-session-remaining"> (about {remainingMinutes} min remaining)</span>
          ) : null}
          . This panel is only for launching GoVNC or troubleshooting. Opening GoVNC or hiding this panel leaves the
          session running; use the floating session control to reopen details or end it.
        </p>

        {!endpointIsWindows && (
          <p className="mt-2 text-[11px] leading-relaxed text-mist-500" data-testid="remote-platform-note">
            {endpointOs.includes("linux")
              ? "Linux endpoint: requires a logged-in X11/Xorg session (Wayland is not supported yet) and xclip or xsel installed."
              : endpointOs.includes("darwin")
                ? "macOS endpoint: requires a logged-in console user and Screen Recording + Accessibility permission for OpenRMM Remote (OpenRMMRemote.app)."
                : `Endpoint platform: ${remoteSession.deviceOs}.`}
          </p>
        )}

        {ended && status?.endedReason && (
          <div
            role="alert"
            data-testid="remote-ended-reason"
            className={`mt-3 flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-xs leading-relaxed ${
              status.status === "failed"
                ? "border-red-400/25 bg-red-400/10 text-red-200"
                : "border-line bg-surface-subtle text-mist-300"
            }`}
          >
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
            <div>
              <p className="font-semibold">
                {status.status === "failed" ? "Remote session failed" : "Remote session ended"}
              </p>
              <p className="mt-0.5 break-words">{status.endedReason}</p>
              {failureHint && <p className="mt-1.5 text-amber-100">{failureHint}</p>}
            </div>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {serverReady && !ended ? (
            <a
              href={govncUri}
              className="btn btn-primary btn-sm no-underline"
              data-testid="remote-open-viewer"
              title="Open this remote session in GoVNC and hide this panel"
              onClick={hideAfterViewerLaunch}
            >
              <Monitor className="h-3.5 w-3.5" />
              Open in GoVNC
            </a>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled
              title={
                ended
                  ? "This remote session has ended. Start a new session to connect."
                  : "Waiting for the endpoint server to connect to the relay"
              }
            >
              <Monitor className="h-3.5 w-3.5" />
              Open in GoVNC
            </button>
          )}
          <a
            href={preferredDownload.url}
            download={preferredDownload.filename}
            className="btn btn-sm no-underline"
            data-testid="remote-download-viewer"
            title={`Download GoVNC ${viewerVersion} for ${preferredDownload.label}`}
          >
            Download GoVNC {viewerVersion} ({preferredDownload.label})
          </a>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setFilesOpen(true)}
            data-testid="remote-open-files"
            title={`Upload, download, or delete files in the endpoint's ${endpointIsWindows ? "C:\\rmm" : "/tmp/rmm"} folder`}
          >
            <FolderOpen className="h-3.5 w-3.5" /> Files
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void copyText(command, "remote-command")}
            disabled={ended}
          >
            {copied === "remote-command" ? (
              <Check className="h-3.5 w-3.5 text-emerald-300" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copied === "remote-command" ? "Copied" : "Copy command"}
          </button>
          {ended && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => retryRemoteAccess(resolveDevice?.(remoteSession.deviceId) ?? null)}
              disabled={remote.remoteStartingId !== null}
              data-testid="remote-retry"
              title="Start a new remote access session on this device"
            >
              {remote.remoteStartingId ? (
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              Try again
            </button>
          )}
          {!ended ? (
            <button
              type="button"
              data-testid="remote-end-session"
              className="btn btn-sm text-red-200"
              onClick={() => void endRemoteSession(true)}
              disabled={remoteEnding}
            >
              {remoteEnding ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
              End session
            </button>
          ) : (
            <button
              type="button"
              data-testid="remote-close"
              className="btn btn-sm"
              onClick={dismissRemoteSession}
            >
              <X className="h-3.5 w-3.5" />
              Close
            </button>
          )}
        </div>

        {viewerDownloads.length > 1 && (
          <div
            className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-mist-500"
            data-testid="remote-other-viewers"
          >
            <span>Other viewer downloads:</span>
            {viewerDownloads
              .filter((download) => download.key !== preferredDownload.key)
              .map((download) => (
                <a
                  key={download.key}
                  href={download.url}
                  download={download.filename}
                  className="text-brand-300 no-underline hover:text-brand-200"
                  data-testid={`remote-download-viewer-${download.key}`}
                >
                  {download.label}
                </a>
              ))}
          </div>
        )}

        {!status?.viewerConnected && !ended && serverReady && waitSeconds >= 6 && (
          <div
            data-testid="remote-viewer-help"
            className="mt-4 rounded-lg border border-amber-400/25 bg-amber-400/[0.07] p-3.5 text-xs leading-relaxed text-amber-100"
          >
            <p className="font-semibold text-amber-50">GoVNC has not connected yet</p>
            <p className="mt-1.5">
              Browsers block automatic launch of the <span className="font-mono">govnc://</span> handler until you
              click <strong className="font-semibold">Open in GoVNC</strong>. If an older GoVNC window opened but stayed
              disconnected, it cannot open hardened session links. Download{" "}
              <strong className="font-semibold">GoVNC {viewerVersion}</strong> below and run it once - no
              admin rights are needed; it updates the installed copy and the{" "}
              <span className="font-mono">govnc://</span> handler automatically. Then click{" "}
              <strong className="font-semibold">Open in GoVNC</strong> again.
            </p>
          </div>
        )}

        {!status?.viewerConnected && !ended && (
          <div className="mt-4 rounded-lg border border-line bg-sunken p-3.5">
            <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
              {serverReady ? "Endpoint ready - open GoVNC" : "Starting endpoint server"}
              {!status?.viewerConnected && !ended && waitSeconds > 0 ? ` · waiting ${waitSeconds}s` : ""}
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-mist-300">
              {serverReady
                ? "The endpoint is connected and its TLS fingerprint is pinned. Click Open in GoVNC. If the link handler is not installed yet, run the downloaded GoVNC "
                  + viewerVersion +
                  " once on this operator workstation (no admin required). You can also copy and run the command manually."
                : "Waiting for the on-demand GoVNC server on the endpoint to connect to the relay and report its TLS certificate."}
            </p>
            <pre className="mt-2 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-sunken px-3 py-2 font-mono text-[11px] text-mist-400">
              {command}
            </pre>
          </div>
        )}

        {remotePollError && !ended && (
          <div
            role="status"
            data-testid="remote-poll-warning"
            className="mt-3 flex items-start gap-2 rounded-lg border border-amber-400/25 bg-amber-400/[0.07] px-3 py-2 text-xs leading-relaxed text-amber-100"
          >
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
            <span>{remotePollError}</span>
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
      {remoteDialogOpen && filesOpen && (
        <DeviceFilesDialog
          deviceId={remoteSession.deviceId}
          deviceName={remoteSession.deviceName}
          online={!ended || Boolean(status?.serverConnected)}
          isWindows={endpointIsWindows}
          onClose={() => setFilesOpen(false)}
        />
      )}
    </div>
  );

  const sessionControl = (
    <div
      className="fixed bottom-4 right-4 z-40 w-[min(27rem,calc(100vw-2rem))]"
      role="status"
      aria-live="polite"
      data-testid="remote-session-chip"
    >
      <div className="panel flex flex-wrap items-center gap-2.5 px-3.5 py-3 shadow-2xl">
        <span
          className={`dot flex-none ${
            status?.viewerConnected ? "dot-on" : ended ? "dot-off" : "dot-on dot-pulse"
          }`}
        />
        <div className="min-w-0 flex-1 basis-36">
          <p className="truncate text-xs font-semibold text-mist-100">
            Remote session - {remoteSession.deviceName}
          </p>
          <p
            className="mt-0.5 truncate text-[11px] text-mist-500"
            title={ended && status?.endedReason ? status.endedReason : undefined}
            data-testid="remote-chip-status"
          >
            {statusText}
            {remainingMinutes !== null && !ended ? ` · about ${remainingMinutes} min left` : ""}
          </p>
        </div>
        <div className="flex flex-none items-center gap-1.5">
          {serverReady && !ended && (
            <a
              href={govncUri}
              className="btn btn-primary btn-sm no-underline"
              data-testid="remote-chip-open"
              title="Open this remote session in GoVNC"
            >
              <Monitor className="h-3.5 w-3.5" />
              Open
            </a>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={showRemoteDialog}
            data-testid="remote-session-details"
            title="Show session details, launcher, and troubleshooting"
          >
            Details
          </button>
          {!ended ? (
            <button
              type="button"
              className="btn btn-sm text-red-200"
              onClick={() => void endRemoteSession(true)}
              disabled={remoteEnding}
              data-testid="remote-session-chip-end"
              title="End the remote session and stop the endpoint server"
            >
              {remoteEnding ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
              End
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              onClick={dismissRemoteSession}
              data-testid="remote-session-chip-dismiss"
            >
              Dismiss
            </button>
          )}
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") return null;
  return createPortal(remoteDialogOpen ? dialog : sessionControl, document.body);
}
