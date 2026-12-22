import type { MonitoringCheckKind } from "@rmm/protocol";

export const MONITORING_CHECK_KINDS: readonly MonitoringCheckKind[] = [
  "service",
  "process",
  "port",
  "http",
  "tcp",
] as const;

export const MONITORING_CHECK_KIND_LABELS: Record<MonitoringCheckKind, string> = {
  service: "Windows service",
  process: "Windows process",
  port: "Local TCP port",
  http: "HTTP endpoint",
  tcp: "TCP endpoint",
};

export const MONITORING_CHECK_KIND_HELP: Record<MonitoringCheckKind, string> = {
  service: "Checks a Windows service state (expected running or stopped).",
  process: "Checks that a Windows process name is running on the endpoint (for example sqlservr). Service and process checks apply to Windows agents; port, TCP, and HTTP checks work on Windows, Linux, and macOS.",
  port: "Checks that a local TCP port accepts connections (for example 3389).",
  http: "Performs an HTTP GET from the endpoint; expected status is 2xx or 3xx.",
  tcp: "Opens a TCP connection from the endpoint to host:port.",
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TCP_TARGET = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?):(\d{1,5})$/;

function parsePort(value: string): number {
  if (!/^\d{1,5}$/.test(value)) throw new Error("Port must be a number between 1 and 65535.");
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Port must be a number between 1 and 65535.");
  }
  return port;
}

/** Validates and normalizes check target/expected fields for the selected kind. */
export function normalizeMonitoringCheckTarget(
  kind: MonitoringCheckKind,
  targetInput: string,
  expectedInput?: string | null,
): { target: string; expected: string } {
  const target = targetInput.trim();
  if (!target || CONTROL_CHARS.test(target)) {
    throw new Error("Check target is required and must be a single line.");
  }
  if (target.length > 500) throw new Error("Check target must be at most 500 characters.");
  switch (kind) {
    case "service": {
      if (target.length > 256) throw new Error("Windows service name must be at most 256 characters.");
      const expectedRaw = (expectedInput ?? "").trim().toLowerCase();
      if (expectedRaw && expectedRaw !== "running" && expectedRaw !== "stopped") {
        throw new Error("Service check expected state must be running or stopped.");
      }
      return { target, expected: expectedRaw === "stopped" ? "stopped" : "running" };
    }
    case "process":
      if (target.length > 256) throw new Error("Process name must be at most 256 characters.");
      return { target, expected: "" };
    case "port":
      return { target: String(parsePort(target)), expected: "" };
    case "tcp": {
      const match = TCP_TARGET.exec(target);
      if (!match) throw new Error("TCP check target must be host:port (for example 10.0.0.10:443).");
      const port = parsePort(match[2] ?? "");
      return { target: `${match[1]}:${port}`, expected: "" };
    }
    case "http": {
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        throw new Error("HTTP check target must be a valid http:// or https:// URL.");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("HTTP check target must start with http:// or https://.");
      }
      return { target: target, expected: "" };
    }
    default:
      throw new Error(`Unsupported check kind: ${String(kind)}`);
  }
}
