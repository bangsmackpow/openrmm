export type SoftwareInstallerType = "msi" | "exe" | "zip";

export interface SoftwareDefinition {
  id: string;
  name: string;
  publisher: string;
  channel: string;
  description: string;
  installerType: SoftwareInstallerType;
  installArgs: string;
  /** Registry DisplayName regex (case-insensitive) for built-in MSI apps. */
  detectionPattern?: string;
  /** Registry DisplayName substring (case-insensitive) for custom tenant packages. */
  detectionNameContains?: string;
  /** Executable relative to the extracted version directory for zip apps. */
  executable?: string;
  /** Required substring of the Authenticode signer subject for MSI/EXE apps. */
  signerContains?: string;
  /** Installed automatically on every endpoint. */
  autoInstall?: boolean;
  /** True for tenant-uploaded MSI/EXE packages managed on the Software page. */
  custom?: boolean;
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

export { compareVersions } from "#/lib/version";
