import type { TenantSettings } from "#/lib/settings";

export const APP_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type AppRole = (typeof APP_ROLES)[number];

export type OperationalPermission =
  | "scripts"
  | "terminal"
  | "remoteAccess"
  | "fileTransfer"
  | "software"
  | "patches"
  | "vulnerabilities"
  | "devices";

export type AppPermissions = Record<OperationalPermission, boolean>;

export const OPERATIONAL_PERMISSIONS: readonly OperationalPermission[] = [
  "scripts",
  "terminal",
  "remoteAccess",
  "fileTransfer",
  "software",
  "patches",
  "vulnerabilities",
  "devices",
];

export const PERMISSION_LABELS: Record<OperationalPermission, string> = {
  scripts: "run scripts",
  terminal: "open interactive terminals",
  remoteAccess: "start remote access sessions",
  fileTransfer: "upload, download, or delete endpoint files",
  software: "deploy, update, or uninstall software",
  patches: "scan patches; install or cancel Windows patches and restarts",
  vulnerabilities: "acknowledge or remediate vulnerability findings",
  devices: "edit device sites/notes or resolve alerts",
};

export const ALL_PERMISSIONS: AppPermissions = {
  scripts: true,
  terminal: true,
  remoteAccess: true,
  fileTransfer: true,
  software: true,
  patches: true,
  vulnerabilities: true,
  devices: true,
};

export const NO_PERMISSIONS: AppPermissions = {
  scripts: false,
  terminal: false,
  remoteAccess: false,
  fileTransfer: false,
  software: false,
  patches: false,
  vulnerabilities: false,
  devices: false,
};

export function isAdminRole(role: string | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function isViewerRole(role: string | null | undefined): boolean {
  return role === "viewer";
}

export function isValidAppRole(role: string | null | undefined): role is AppRole {
  return (APP_ROLES as readonly string[]).includes(role ?? "");
}

export function roleLabel(role: string | null | undefined): string {
  if (role === "owner") return "Owner";
  if (role === "admin") return "Admin";
  if (role === "viewer") return "Viewer";
  return "Technician";
}

/**
 * Resolves the effective operational permissions for a workspace member.
 * Owners/Admins always have full operational access; viewers are read-only;
 * technicians receive only the capabilities enabled by workspace policy.
 * Unknown roles fail closed.
 */
export function resolvePermissions(
  role: string | null | undefined,
  settings: Pick<
    TenantSettings,
    | "allowTechnicianScripts"
    | "allowTechnicianTerminal"
    | "allowTechnicianRemoteAccess"
    | "allowTechnicianFileTransfer"
    | "allowTechnicianSoftware"
    | "allowTechnicianPatches"
    | "allowTechnicianVulnerabilities"
    | "allowTechnicianDevices"
  >,
): AppPermissions {
  if (isAdminRole(role)) return { ...ALL_PERMISSIONS };
  if (role !== "member") return { ...NO_PERMISSIONS };
  return {
    scripts: Boolean(settings.allowTechnicianScripts),
    terminal: Boolean(settings.allowTechnicianTerminal),
    remoteAccess: Boolean(settings.allowTechnicianRemoteAccess),
    fileTransfer: Boolean(settings.allowTechnicianFileTransfer),
    software: Boolean(settings.allowTechnicianSoftware),
    patches: Boolean(settings.allowTechnicianPatches),
    vulnerabilities: Boolean(settings.allowTechnicianVulnerabilities),
    devices: Boolean(settings.allowTechnicianDevices),
  };
}
