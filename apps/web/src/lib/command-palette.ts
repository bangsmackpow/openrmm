export interface PalettePageDefinition {
  id: string;
  label: string;
  to: string;
  keywords: string[];
  adminOnly?: boolean;
  platformAdminOnly?: boolean;
}

export const PALETTE_PAGES: PalettePageDefinition[] = [
  { id: "overview", label: "Overview", to: "/", keywords: ["home", "dashboard", "summary"] },
  { id: "devices", label: "Devices", to: "/devices", keywords: ["computers", "endpoints", "fleet", "machines"] },
  { id: "sites", label: "Sites", to: "/sites", keywords: ["locations", "offices", "branches"] },
  { id: "groups", label: "Groups", to: "/groups", keywords: ["smart groups", "os groups", "tags"] },
  { id: "software", label: "Software", to: "/software", keywords: ["apps", "packages", "policies", "deploy", "powershell"] },
  { id: "scripts", label: "Scripts", to: "/scripts", keywords: ["runbooks", "powershell", "commands", "automation"] },
  { id: "patches", label: "Patches", to: "/patches", keywords: ["windows update", "patch policies", "reboot", "updates"] },
  {
    id: "vulnerabilities",
    label: "Vulnerabilities",
    to: "/vulnerabilities",
    keywords: ["cve", "nvd", "msrc", "findings", "risk"],
  },
  { id: "reports", label: "Reports", to: "/reports", keywords: ["csv", "exports", "scheduled reports", "compliance"] },
  { id: "approvals", label: "Approvals", to: "/approvals", keywords: ["two-person", "pending", "review"] },
  {
    id: "monitoring",
    label: "Monitoring",
    to: "/monitoring",
    keywords: ["alerts", "health", "events", "policy", "metrics"],
  },
  { id: "audit", label: "Audit log", to: "/audit", keywords: ["logs", "history", "events"], adminOnly: true },
  {
    id: "settings",
    label: "Workspace settings",
    to: "/settings",
    keywords: ["workspace", "alerts", "2fa", "approvals", "permissions"],
    adminOnly: true,
  },
  { id: "security", label: "Security", to: "/security", keywords: ["2fa", "password", "sessions", "account"] },
  { id: "team", label: "Team & access", to: "/team", keywords: ["members", "invitations", "workspaces", "access"] },
  {
    id: "admin",
    label: "Platform admin",
    to: "/admin",
    keywords: ["tenants", "platform", "operational health", "move devices"],
    platformAdminOnly: true,
  },
];

export function visiblePalettePages(options: { canAdmin: boolean; platformAdmin: boolean }): PalettePageDefinition[] {
  return PALETTE_PAGES.filter(
    (page) =>
      (!page.adminOnly || options.canAdmin) && (!page.platformAdminOnly || options.platformAdmin),
  );
}

export function matchesPalettePage(page: PalettePageDefinition, query: string): boolean {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = `${page.label} ${page.keywords.join(" ")}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

/** Escapes SQL LIKE wildcards so a device search treats user input literally. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}
