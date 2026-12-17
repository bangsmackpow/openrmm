export type SoftwareInstallerType = "msi" | "zip";

export interface SoftwareDefinition {
  id: string;
  name: string;
  publisher: string;
  channel: string;
  description: string;
  installerType: SoftwareInstallerType;
  installArgs: string;
  /** Registry DisplayName regex (case-insensitive) for MSI-installed apps. */
  detectionPattern?: string;
  /** Executable relative to the extracted version directory for zip apps. */
  executable?: string;
  /** Required substring of the Authenticode signer subject for MSI apps. */
  signerContains?: string;
  /** Installed automatically on every endpoint. */
  autoInstall?: boolean;
}

export const SOFTWARE_CATALOG: readonly SoftwareDefinition[] = [
  {
    id: "chrome",
    name: "Google Chrome",
    publisher: "Google LLC",
    channel: "Stable · Enterprise MSI",
    description:
      "Managed Chrome browser, installed machine-wide from Google's enterprise MSI and kept on the latest stable release.",
    installerType: "msi",
    installArgs: "",
    detectionPattern: "^Google Chrome$",
    signerContains: "Google LLC",
  },
  {
    id: "firefox",
    name: "Mozilla Firefox ESR",
    publisher: "Mozilla",
    channel: "ESR · x64 MSI",
    description:
      "Extended Support Release browser for managed endpoints, installed from Mozilla's ESR MSI and kept current automatically.",
    installerType: "msi",
    installArgs: "",
    detectionPattern: "^Mozilla Firefox",
    signerContains: "Mozilla Corporation",
  },
  {
    id: "powershell7",
    name: "PowerShell 7",
    publisher: "Microsoft",
    channel: "Stable · x64 official ZIP",
    description:
      "Latest stable PowerShell 7, installed automatically as the default script engine with Windows PowerShell 5.1 as the fallback.",
    installerType: "zip",
    installArgs: "",
    executable: "pwsh.exe",
    signerContains: "Microsoft Corporation",
    autoInstall: true,
  },
];

export function getSoftwareDefinition(appId: string): SoftwareDefinition | undefined {
  return SOFTWARE_CATALOG.find((candidate) => candidate.id === appId);
}

export function autoInstallApps(): SoftwareDefinition[] {
  return SOFTWARE_CATALOG.filter((candidate) => candidate.autoInstall);
}

function versionSegments(version: string): number[] {
  const core = version.trim().replace(/^v/i, "").split(/[-\s+]/)[0] ?? "";
  return core.split(".").map((part) => {
    const match = /^\d+/.exec(part);
    return match ? Number(match[0]) : 0;
  });
}

/**
 * Numeric version comparison tolerant of vendor suffixes such as "esr" and
 * trailing zero components (7.6.11 == 7.6.11.0). Returns -1, 0, or 1.
 */
export function compareVersions(left: string, right: string): number {
  const a = versionSegments(left);
  const b = versionSegments(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}
