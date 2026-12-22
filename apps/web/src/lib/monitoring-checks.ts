import type { MonitoringCheckKind, MonitoringCheckSeverity } from "@rmm/protocol";

export const MONITORING_CHECK_KINDS: readonly MonitoringCheckKind[] = [
  "service",
  "process",
  "port",
  "http",
  "tcp",
  "certificate",
  "backup_file",
  "scheduled_task",
  "defender",
] as const;

export const MONITORING_CHECK_KIND_LABELS: Record<MonitoringCheckKind, string> = {
  service: "Windows service",
  process: "Windows process",
  port: "Local TCP port",
  http: "HTTP endpoint",
  tcp: "TCP endpoint",
  certificate: "TLS certificate expiry",
  backup_file: "Backup file freshness",
  scheduled_task: "Windows scheduled task",
  defender: "Windows Defender status",
};

export const MONITORING_CHECK_KIND_HELP: Record<MonitoringCheckKind, string> = {
  service: "Checks a Windows service state (expected running or stopped).",
  process:
    "Checks that a Windows process name is running on the endpoint (for example sqlservr). Service, process, scheduled-task, and Defender checks apply to Windows agents; port, TCP, HTTP, certificate, and backup-file checks work on Windows, Linux, and macOS.",
  port: "Checks that a local TCP port accepts connections (for example 3389).",
  http: "Performs an HTTP GET from the endpoint; expected status is 2xx or 3xx.",
  tcp: "Opens a TCP connection from the endpoint to host:port.",
  certificate:
    "Connects to host:port (default port 443) and checks the leaf TLS certificate expiry. Expected is the warning threshold in days (default 30).",
  backup_file:
    "Checks the last-modified time of an absolute file or directory path. For a directory, the newest file inside it is used. Expected is the maximum age in hours (default 24).",
  scheduled_task:
    "Checks a Windows Task Scheduler task by name or path (for example \\Backup\\Nightly). Fails when the task is missing, disabled, or its last run result is non-zero.",
  defender:
    "Checks Windows Defender via Get-MpComputerStatus. Target is full (antivirus, real-time protection, and signature age), realtime, or signatures. Expected is the maximum signature age in days (default 7); ignored for realtime.",
};

export const MONITORING_DEFENDER_TARGETS = ["full", "realtime", "signatures"] as const;
export type MonitoringDefenderTarget = (typeof MONITORING_DEFENDER_TARGETS)[number];

export interface MonitoringCheckPresetCheck {
  name: string;
  kind: MonitoringCheckKind;
  target: string;
  expected: string;
  severity: MonitoringCheckSeverity;
}

export interface MonitoringCheckPreset {
  id: string;
  name: string;
  platform: "windows";
  description: string;
  checks: readonly MonitoringCheckPresetCheck[];
}

/** Application-specific check bundles for common Windows server roles. */
export const MONITORING_CHECK_PRESETS: readonly MonitoringCheckPreset[] = [
  {
    id: "sql-server",
    name: "Microsoft SQL Server",
    platform: "windows",
    description: "Default instance service, database engine process, and TDS port.",
    checks: [
      { name: "SQL Server service running", kind: "service", target: "MSSQLSERVER", expected: "running", severity: "critical" },
      { name: "SQL Server process running", kind: "process", target: "sqlservr", expected: "", severity: "critical" },
      { name: "SQL Server port 1433", kind: "port", target: "1433", expected: "", severity: "warning" },
    ],
  },
  {
    id: "iis",
    name: "Microsoft IIS",
    platform: "windows",
    description: "World Wide Web Publishing service, worker process, and HTTP port.",
    checks: [
      { name: "IIS W3SVC service running", kind: "service", target: "W3SVC", expected: "running", severity: "critical" },
      { name: "IIS worker process running", kind: "process", target: "w3wp", expected: "", severity: "critical" },
      { name: "IIS port 80", kind: "port", target: "80", expected: "", severity: "warning" },
    ],
  },
  {
    id: "active-directory",
    name: "Active Directory Domain Services",
    platform: "windows",
    description: "Core domain controller services and local LDAP listener.",
    checks: [
      { name: "AD DS service running", kind: "service", target: "NTDS", expected: "running", severity: "critical" },
      { name: "AD DS Netlogon service running", kind: "service", target: "Netlogon", expected: "running", severity: "critical" },
      { name: "AD DS KDC service running", kind: "service", target: "KDC", expected: "running", severity: "critical" },
      { name: "AD DS LDAP port 389", kind: "tcp", target: "127.0.0.1:389", expected: "", severity: "warning" },
    ],
  },
  {
    id: "dns-server",
    name: "DNS Server",
    platform: "windows",
    description: "Windows DNS Server service and local TCP DNS listener.",
    checks: [
      { name: "DNS server service running", kind: "service", target: "DNS", expected: "running", severity: "critical" },
      { name: "DNS TCP port 53", kind: "tcp", target: "127.0.0.1:53", expected: "", severity: "warning" },
    ],
  },
  {
    id: "dhcp-server",
    name: "DHCP Server",
    platform: "windows",
    description: "Windows DHCP Server service.",
    checks: [
      { name: "DHCP server service running", kind: "service", target: "DHCPServer", expected: "running", severity: "critical" },
    ],
  },
  {
    id: "hyper-v",
    name: "Hyper-V",
    platform: "windows",
    description: "Virtual Machine Management and Host Compute services with the vmms process.",
    checks: [
      { name: "Hyper-V VM management service running", kind: "service", target: "vmms", expected: "running", severity: "critical" },
      { name: "Hyper-V Host Compute service running", kind: "service", target: "vmcompute", expected: "running", severity: "critical" },
      { name: "Hyper-V vmms process running", kind: "process", target: "vmms", expected: "", severity: "critical" },
    ],
  },
] as const;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TCP_TARGET = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?):(\d{1,5})$/;
const HOST_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

function parsePort(value: string): number {
  if (!/^\d{1,5}$/.test(value)) throw new Error("Port must be a number between 1 and 65535.");
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Port must be a number between 1 and 65535.");
  }
  return port;
}

function parseExpectedNumber(
  value: string | null | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  const raw = (value ?? "").trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${label} must be a whole number between ${min} and ${max}.`);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} must be a whole number between ${min} and ${max}.`);
  }
  return parsed;
}

function normalizeCertificateTarget(target: string): string {
  let host: string;
  let portText = "";
  if (target.startsWith("[")) {
    const match = /^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/.exec(target);
    if (!match) throw new Error("Certificate check target must be host[:port] (IPv6 addresses need brackets).");
    host = `[${match[1]}]`;
    portText = match[2] ?? "";
  } else {
    const colonCount = (target.match(/:/g) ?? []).length;
    if (colonCount > 1) {
      throw new Error("Certificate check target must be host[:port] (IPv6 addresses need brackets).");
    }
    if (colonCount === 1) {
      const [hostPart, portPart] = target.split(":");
      host = hostPart ?? "";
      portText = portPart ?? "";
    } else {
      host = target;
    }
    if (!HOST_NAME.test(host)) {
      throw new Error("Certificate check target must be a valid hostname or IP address.");
    }
  }
  const port = portText ? parsePort(portText) : 443;
  return `${host}:${port}`;
}

function normalizeScheduledTaskTarget(target: string): string {
  if (target.length > 256) throw new Error("Scheduled task name or path must be at most 256 characters.");
  let normalized = target;
  if (!normalized.startsWith("\\") && normalized.includes("\\")) normalized = `\\${normalized}`;
  if (normalized === "\\" || normalized.endsWith("\\")) {
    throw new Error("Scheduled task target must be a task name or path (for example \\Backup\\Nightly).");
  }
  return normalized;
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
      return { target, expected: "" };
    }
    case "certificate": {
      const threshold = parseExpectedNumber(expectedInput, 30, 1, 3650, "Certificate expiry threshold (days)");
      return { target: normalizeCertificateTarget(target), expected: String(threshold) };
    }
    case "backup_file": {
      if (!ABSOLUTE_PATH.test(target)) {
        throw new Error("Backup file target must be an absolute path (for example C:\\Backups\\nightly.bak or /var/backups/nightly).");
      }
      const maxAgeHours = parseExpectedNumber(expectedInput, 24, 1, 8760, "Backup maximum age (hours)");
      return { target, expected: String(maxAgeHours) };
    }
    case "scheduled_task":
      return { target: normalizeScheduledTaskTarget(target), expected: "" };
    case "defender": {
      const aspect = target.toLowerCase();
      if (aspect !== "full" && aspect !== "realtime" && aspect !== "signatures") {
        throw new Error("Defender check target must be full, realtime, or signatures.");
      }
      if (aspect === "realtime") return { target: aspect, expected: "" };
      const maxAgeDays = parseExpectedNumber(expectedInput, 7, 1, 365, "Defender signature maximum age (days)");
      return { target: aspect, expected: String(maxAgeDays) };
    }
    default:
      throw new Error(`Unsupported check kind: ${String(kind)}`);
  }
}
