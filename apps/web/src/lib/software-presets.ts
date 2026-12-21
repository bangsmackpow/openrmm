export type SoftwarePresetCategory =
  | "Office & utilities"
  | "Collaboration"
  | "Runtimes"
  | "Connectivity"
  | "IT tools";

export interface SoftwarePackagePreset {
  id: string;
  category: SoftwarePresetCategory;
  name: string;
  publisher: string;
  description: string;
  /** Preferred installer format; uploads in the other format show a mismatch warning. */
  expectedInstallerType: "msi" | "exe";
  /**
   * Value stored as the custom package's installArgs. MSI packages leave this
   * empty because the agent always adds /qn /norestart; EXE packages contain
   * the silent switches passed on the command line.
   */
  installArgs: string;
  /** Switches shown to the operator for review (MSI includes the fixed switches). */
  suggestedSwitches: string;
  detectionName: string;
  signerContains: string;
  guidance: string;
  uploadSizeWarning?: string;
}

export const SOFTWARE_PRESET_CATEGORIES: SoftwarePresetCategory[] = [
  "Office & utilities",
  "Collaboration",
  "Runtimes",
  "Connectivity",
  "IT tools",
];

export const SOFTWARE_PACKAGE_PRESETS: SoftwarePackagePreset[] = [
  {
    id: "7zip",
    category: "Office & utilities",
    name: "7-Zip",
    publisher: "Igor Pavlov",
    description: "Archive manager for ZIP, 7z, RAR, ISO, and other compressed files.",
    expectedInstallerType: "exe",
    installArgs: "/S",
    suggestedSwitches: "/S",
    detectionName: "7-Zip",
    signerContains: "",
    guidance:
      "Use the official x64 NSIS installer. /S is case-sensitive. Verify the signer subject before adding an Authenticode filter.",
  },
  {
    id: "notepadpp",
    category: "Office & utilities",
    name: "Notepad++",
    publisher: "Notepad++ Team",
    description: "Lightweight text and source-code editor for Windows.",
    expectedInstallerType: "exe",
    installArgs: "/S",
    suggestedSwitches: "/S",
    detectionName: "Notepad++",
    signerContains: "",
    guidance:
      "Use the official x64 NSIS installer. /S is case-sensitive. Do not deploy the portable or per-user build to SYSTEM.",
  },
  {
    id: "vlc",
    category: "Office & utilities",
    name: "VLC media player",
    publisher: "VideoLAN",
    description: "Media player supporting common audio, video, and streaming formats.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "VLC media player",
    signerContains: "",
    guidance:
      "Prefer the official x64 MSI. The agent adds /qn /norestart automatically. If you upload the EXE variant instead, choose the NSIS switches /S manually.",
  },
  {
    id: "greenshot",
    category: "Office & utilities",
    name: "Greenshot",
    publisher: "Greenshot",
    description: "Screenshot and annotation utility for support and documentation.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "Greenshot",
    signerContains: "",
    guidance:
      "Use the official x64 MSI. The agent adds /qn /norestart automatically; no extra MSI properties are normally required.",
  },
  {
    id: "everything",
    category: "Office & utilities",
    name: "Everything",
    publisher: "voidtools",
    description: "Fast local file and folder search utility.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "Everything",
    signerContains: "",
    guidance:
      "Use the official x64 MSI. If you upload the EXE installer, review the silent switches manually.",
  },
  {
    id: "keepassxc",
    category: "Office & utilities",
    name: "KeePassXC",
    publisher: "KeePassXC Team",
    description: "Offline password manager with local vault files.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "KeePassXC",
    signerContains: "",
    guidance:
      "Use the official x64 MSI. Vault files and browser integrations are configured per user after installation.",
  },
  {
    id: "zoom",
    category: "Collaboration",
    name: "Zoom Workplace",
    publisher: "Zoom Communications, Inc.",
    description: "Video meetings, chat, and screen sharing desktop client.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "Zoom",
    signerContains: "",
    guidance:
      "Use the machine-wide x64 MSI rather than the per-user installer. Review Zoom's mass-deployment configuration options before rollouts.",
    uploadSizeWarning:
      "Full Zoom installers can approach the 100 MiB Worker upload limit; verify the file fits before selecting it.",
  },
  {
    id: "slack",
    category: "Collaboration",
    name: "Slack",
    publisher: "Salesforce, Inc.",
    description: "Team messaging and collaboration desktop client.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "Slack",
    signerContains: "",
    guidance:
      "Use the machine-wide 64-bit MSI rather than the per-user installer. Workspace sign-in and policy configuration happen per user after installation.",
    uploadSizeWarning:
      "Full Slack MSIs can approach or exceed the 100 MiB Worker upload limit; verify the file fits before selecting it.",
  },
  {
    id: "vcpp-redist-x64",
    category: "Runtimes",
    name: "Visual C++ Redistributable 2015-2022 (x64)",
    publisher: "Microsoft Corporation",
    description: "Microsoft Visual C++ runtime libraries required by many desktop applications.",
    expectedInstallerType: "exe",
    installArgs: "/install /quiet /norestart",
    suggestedSwitches: "/install /quiet /norestart",
    detectionName: "Microsoft Visual C++",
    signerContains: "Microsoft Corporation",
    guidance:
      "Use the official x64 redistributable. Authenticode verification is enabled for Microsoft Corporation; replace the package if you need a different architecture.",
  },
  {
    id: "dotnet-desktop-runtime",
    category: "Runtimes",
    name: ".NET Desktop Runtime",
    publisher: "Microsoft Corporation",
    description: "Windows Desktop .NET runtime for WPF and Windows Forms applications.",
    expectedInstallerType: "exe",
    installArgs: "/install /quiet /norestart",
    suggestedSwitches: "/install /quiet /norestart",
    detectionName: "Windows Desktop Runtime",
    signerContains: "Microsoft Corporation",
    guidance:
      "Include the major version in the package name (for example, '.NET 8 Desktop Runtime'). Install only the major version required by your line-of-business applications.",
  },
  {
    id: "dotnet-runtime",
    category: "Runtimes",
    name: ".NET Runtime",
    publisher: "Microsoft Corporation",
    description: "Base .NET runtime for console and service applications.",
    expectedInstallerType: "exe",
    installArgs: "/install /quiet /norestart",
    suggestedSwitches: "/install /quiet /norestart",
    detectionName: "Microsoft .NET Runtime",
    signerContains: "Microsoft Corporation",
    guidance:
      "Include the major version in the package name (for example, '.NET 8 Runtime'). Install only the major version required by your applications.",
  },
  {
    id: "dotnet-aspnet-runtime",
    category: "Runtimes",
    name: "ASP.NET Core Runtime",
    publisher: "Microsoft Corporation",
    description: "ASP.NET Core runtime for hosted web applications and services.",
    expectedInstallerType: "exe",
    installArgs: "/install /quiet /norestart",
    suggestedSwitches: "/install /quiet /norestart",
    detectionName: "ASP.NET Core Runtime",
    signerContains: "Microsoft Corporation",
    guidance:
      "Include the major version in the package name (for example, 'ASP.NET Core 8 Runtime'). Install the Hosting Bundle instead if IIS integration is required.",
  },
  {
    id: "temurin-jre",
    category: "Runtimes",
    name: "Eclipse Temurin JRE",
    publisher: "Eclipse Foundation",
    description: "OpenJDK Java runtime required by Java desktop and line-of-business applications.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "Eclipse Temurin",
    signerContains: "",
    guidance:
      "Include the major version and architecture in the package name. Many applications pin a specific Java version, so test compatibility before updating.",
  },
  {
    id: "webview2-runtime",
    category: "Runtimes",
    name: "Microsoft Edge WebView2 Runtime",
    publisher: "Microsoft Corporation",
    description: "Evergreen WebView2 runtime used by many modern Windows desktop applications.",
    expectedInstallerType: "exe",
    installArgs: "/silent /install",
    suggestedSwitches: "/silent /install",
    detectionName: "Microsoft Edge WebView2 Runtime",
    signerContains: "Microsoft Corporation",
    guidance:
      "Use the Evergreen Standalone Installer (x64). Verify whether the application requires Fixed Version instead; that uses a different package per app.",
  },
  {
    id: "filezilla",
    category: "Connectivity",
    name: "FileZilla Client",
    publisher: "Tim Kosse",
    description: "FTP, FTPS, and SFTP client for file transfers.",
    expectedInstallerType: "exe",
    installArgs: "/S",
    suggestedSwitches: "/S",
    detectionName: "FileZilla",
    signerContains: "",
    guidance:
      "Use the official x64 NSIS installer. Site Manager credentials and settings are stored per user after installation.",
  },
  {
    id: "openvpn-connect",
    category: "Connectivity",
    name: "OpenVPN Connect",
    publisher: "OpenVPN Inc.",
    description: "OpenVPN client for remote-access VPN profiles.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "OpenVPN Connect",
    signerContains: "",
    guidance:
      "Deploy the machine-wide MSI, then import or configure VPN profiles separately for each user or device.",
  },
  {
    id: "tailscale",
    category: "Connectivity",
    name: "Tailscale",
    publisher: "Tailscale Inc.",
    description: "WireGuard-based mesh VPN client for private connectivity.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "Tailscale",
    signerContains: "",
    guidance:
      "Tailscale requires a post-install sign-in or auth key; preconfigure enrollment outside the installer or follow it with a managed configuration step.",
  },
  {
    id: "wireguard",
    category: "Connectivity",
    name: "WireGuard",
    publisher: "WireGuard LLC",
    description: "Lightweight WireGuard VPN tunnel client.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "WireGuard",
    signerContains: "",
    guidance:
      "Use the official x64 MSI. Tunnel configuration files must be imported per user or deployed separately.",
  },
  {
    id: "putty",
    category: "IT tools",
    name: "PuTTY",
    publisher: "Simon Tatham",
    description: "SSH, Telnet, and serial console client for IT administration.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "PuTTY",
    signerContains: "",
    guidance:
      "Use the official 64-bit MSI. Saved sessions and host keys live under the user profile.",
  },
  {
    id: "winscp",
    category: "IT tools",
    name: "WinSCP",
    publisher: "Martin Prikryl",
    description: "SFTP, SCP, FTP, and WebDAV client with a dual-pane interface.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "WinSCP",
    signerContains: "",
    guidance:
      "Use the official x64 MSI. Saved sites and private keys remain per-user data.",
  },
  {
    id: "wireshark",
    category: "IT tools",
    name: "Wireshark",
    publisher: "The Wireshark Foundation",
    description: "Network protocol analyzer for troubleshooting and diagnostics.",
    expectedInstallerType: "msi",
    installArgs: "",
    suggestedSwitches: "/qn /norestart",
    detectionName: "Wireshark",
    signerContains: "",
    guidance:
      "Use the official x64 installer. Npcap capture-driver installation can add its own prompt or licensing step; test on a pilot device before broad rollout.",
    uploadSizeWarning:
      "Wireshark installers are large and can approach the 100 MiB Worker upload limit; verify the file fits before selecting it.",
  },
];

const PRESETS_BY_ID = new Map(SOFTWARE_PACKAGE_PRESETS.map((preset) => [preset.id, preset]));

export interface SoftwarePresetGroup {
  category: SoftwarePresetCategory;
  presets: SoftwarePackagePreset[];
}

export const SOFTWARE_PRESET_GROUPS: SoftwarePresetGroup[] = SOFTWARE_PRESET_CATEGORIES.map((category) => ({
  category,
  presets: SOFTWARE_PACKAGE_PRESETS.filter((preset) => preset.category === category),
})).filter((group) => group.presets.length > 0);

export function findSoftwarePackagePreset(id: string | null | undefined): SoftwarePackagePreset | null {
  if (!id) return null;
  return PRESETS_BY_ID.get(id) ?? null;
}
