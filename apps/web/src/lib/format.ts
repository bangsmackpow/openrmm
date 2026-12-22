import type { JobStatus } from "@rmm/protocol";

export function formatRelativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "Never";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "Unknown";
  const diff = now - then;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? "ago" : "from now";
  if (abs < 5_000) return "Just now";
  if (abs < 60_000) return `${Math.round(abs / 1000)}s ${suffix}`;
  if (abs < 3_600_000) return `${Math.round(abs / 60_000)}m ${suffix}`;
  if (abs < 86_400_000) return `${Math.round(abs / 3_600_000)}h ${suffix}`;
  if (abs < 604_800_000) return `${Math.round(abs / 86_400_000)}d ${suffix}`;
  return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function formatClock(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  // UTC + fixed locale keeps server-rendered and hydrated timestamps identical.
  return date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "UTC",
  });
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "UTC",
  })} UTC`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/** Milliseconds between two ISO timestamps, or null if either is missing/out of order. */
export function stageMs(from: string | null | undefined, to: string | null | undefined): number | null {
  if (!from || !to) return null;
  const a = Date.parse(from);
  const b = Date.parse(to);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return b - a;
}

export function jobStatusLabel(status: JobStatus): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "dispatched":
      return "Sent to agent";
    case "received":
      return "Received";
    case "running":
      return "Running";
    case "cancelling":
      return "Cancelling…";
    case "succeeded":
      return "Succeeded";
    case "failed":
      return "Failed";
    case "timed_out":
      return "Timed out";
    case "cancelled":
      return "Cancelled";
    case "delivery_failed":
      return "Not delivered";
  }
}

export function jobStatusBadgeClass(status: JobStatus): string {
  switch (status) {
    case "succeeded":
      return "badge badge-ok";
    case "running":
    case "received":
    case "dispatched":
    case "queued":
    case "cancelling":
      return "badge badge-run";
    case "cancelled":
    case "timed_out":
      return "badge badge-warn";
    case "failed":
    case "delivery_failed":
      return "badge badge-fail";
  }
}

export function firstLine(text: string, maxLength = 72): string {
  const line = text.split(/\r?\n/).find((candidate) => candidate.trim().length > 0)?.trim() ?? "";
  return line.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
}

export function friendlyError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Something went wrong. Please try again.";
}

export function osLabel(os: string, arch: string): string {
  const lower = os.toLowerCase();
  if (lower.includes("windows")) return `Windows · ${arch}`;
  if (lower.includes("linux")) return `Linux · ${arch}`;
  if (lower.includes("darwin") || lower.includes("mac")) return `macOS · ${arch}`;
  return `${os} · ${arch}`;
}

/** Human-readable OS family + version for device headers and lists. */
export function osVersionLabel(os: string, osVersion: string | null | undefined): string {
  const raw = (os ?? "").trim();
  const lower = raw.toLowerCase();
  const family = lower.includes("windows")
    ? "Windows"
    : lower.includes("darwin") || lower.includes("mac")
      ? "macOS"
      : lower.includes("linux")
        ? "Linux"
        : raw;
  const version = (osVersion ?? "").trim();
  if (!version) return family;
  const versionLower = version.toLowerCase();
  if (versionLower === lower || versionLower === family.toLowerCase()) return family;
  if (versionLower.startsWith(family.toLowerCase())) return version;
  return `${family} ${version}`;
}

export function truncateMiddle(value: string, head = 18, tail = 6): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}
