export const VIEWER_TICKET_MAX_SECONDS = 300;
export const REMOTE_STARTUP_TIMEOUT_MS = 3 * 60 * 1000;

export interface RemoteSessionSweepRow {
  status: string;
  created_at: string;
  expires_at: string;
}

/** Short-lived viewer tickets, bounded by the remaining session lifetime. */
export function viewerTicketTtlSeconds(expiresAtMs: number, nowMs: number): number {
  const remaining = Math.floor((expiresAtMs - nowMs) / 1000);
  return Math.max(1, Math.min(VIEWER_TICKET_MAX_SECONDS, remaining));
}

/**
 * Returns why an active remote_sessions row should be cleaned up by the
 * minute sweep, or null when it is still valid.
 */
export function remoteSessionSweepReason(
  row: RemoteSessionSweepRow,
  nowMs: number,
  startupTimeoutMs = REMOTE_STARTUP_TIMEOUT_MS,
): "expired" | "startup_timeout" | null {
  if (["ended", "expired", "failed"].includes(row.status)) return null;
  const expiresAt = Date.parse(row.expires_at);
  if (Number.isFinite(expiresAt) && expiresAt <= nowMs) return "expired";
  if (row.status === "requested" || row.status === "starting") {
    const createdAt = Date.parse(row.created_at);
    if (Number.isFinite(createdAt) && createdAt <= nowMs - startupTimeoutMs) return "startup_timeout";
  }
  return null;
}

/** Actionable portal hint for platform-specific remote desktop failures. */
export function remoteFailureHint(reason: string | null | undefined): string | null {
  const lower = (reason ?? "").toLowerCase();
  if (!lower) return null;
  if (lower.includes("wayland")) {
    return "Wayland is not supported yet. Sign in to an X11/Xorg session on the endpoint and retry.";
  }
  if (lower.includes("screen recording") || lower.includes("accessibility")) {
    return "On the Mac, open System Settings -> Privacy & Security and grant both Screen Recording and Accessibility to OpenRMM Remote, then retry.";
  }
  if (lower.includes("xclip") || lower.includes("xsel")) {
    return "Install xclip or xsel on the endpoint for X11 clipboard support, then retry.";
  }
  if (lower.includes("macos console user")) {
    return "Sign in to the Mac desktop (not just the login window) and retry.";
  }
  if (lower.includes("x11") || lower.includes("display")) {
    return "Make sure a user is logged in to an X11/Xorg session on the endpoint, then retry.";
  }
  return null;
}
