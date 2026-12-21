export type DetectedInstallerType = "msi" | "exe";
export type InstallerDetectionConfidence = "high" | "medium" | "low";

export interface InstallerDetection {
  installerType: DetectedInstallerType;
  framework: string;
  confidence: InstallerDetectionConfidence;
  /** Switches for the operator to see. MSI switches are applied automatically by the agent. */
  suggestedSwitches: string;
  /** Initial value for the editable install-arguments field (MSI uses extra args only). */
  defaultInstallArgs: string;
  note: string;
}

const MSI_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

interface FrameworkSignature {
  id: string;
  framework: string;
  confidence: InstallerDetectionConfidence;
  markers: string[];
  switches: string;
  note: string;
}

const EXE_FRAMEWORKS: FrameworkSignature[] = [
  {
    id: "inno",
    framework: "Inno Setup",
    confidence: "high",
    markers: ["Inno Setup Setup Data", "Inno Setup", "JR.Inno.Setup"],
    switches: "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-",
    note: "Inno Setup silent install detected. The editable arguments are pre-filled with the standard unattended switches.",
  },
  {
    id: "nsis",
    framework: "NSIS",
    confidence: "high",
    markers: ["Nullsoft.NSIS", "Nullsoft Install System", "NullsoftInst"],
    switches: "/S",
    note: "NSIS silent install detected. The editable arguments are pre-filled with /S. NSIS switches are case-sensitive.",
  },
  {
    id: "wix-burn",
    framework: "WiX Burn",
    confidence: "medium",
    markers: ["WixBundle", "BurnBootstrapper", "wixburn"],
    switches: "/quiet /norestart",
    note: "WiX Burn bundle markers found. The editable arguments are pre-filled with /quiet /norestart; verify any bundle-specific properties.",
  },
  {
    id: "installshield",
    framework: "InstallShield",
    confidence: "medium",
    markers: ["InstallShield", "InstallShield Setup"],
    switches: '/s /v"/qn"',
    note: "InstallShield markers found. The suggested switches are a common silent pattern; confirm the package's documented response file/switches before publishing.",
  },
];

function containsBytes(haystack: Uint8Array, needle: Uint8Array, fromIndex = 0): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false;
  const first = needle[0]!;
  const limit = haystack.length - needle.length;
  outer: for (let i = fromIndex; i <= limit; i += 1) {
    if (haystack[i] !== first) continue;
    for (let j = 1; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function asciiLower(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    const value = bytes[i]!;
    out[i] = value >= 65 && value <= 90 ? value + 32 : value;
  }
  return out;
}

function asciiPattern(value: string): Uint8Array {
  return asciiLower(new TextEncoder().encode(value));
}

function utf16lePattern(value: string): Uint8Array {
  const raw = new TextEncoder().encode(value);
  const out = new Uint8Array(raw.length * 2);
  for (let i = 0; i < raw.length; i += 1) {
    const byte = raw[i]!;
    out[i * 2] = byte >= 65 && byte <= 90 ? byte + 32 : byte;
    out[i * 2 + 1] = 0;
  }
  return out;
}

interface CompiledMarker {
  framework: FrameworkSignature;
  patterns: Uint8Array[];
}

const COMPILED_MARKERS: CompiledMarker[] = EXE_FRAMEWORKS.map((framework) => ({
  framework,
  patterns: framework.markers.flatMap((marker) => [asciiPattern(marker), utf16lePattern(marker)]),
}));

const MAX_MARKER_BYTES = 64;

export interface InstallerScanner {
  feed(chunk: Uint8Array): void;
  result(): InstallerDetection | null;
}

/**
 * Incrementally sniffs MSI/PE headers and common installer-framework markers
 * without buffering the whole upload. Used by the browser for instant
 * suggestions and re-run by the Worker while hashing the uploaded file.
 */
export function createInstallerScanner(): InstallerScanner {
  let header = new Uint8Array(0);
  let tail = new Uint8Array(0);
  const found = new Set<string>();

  function feed(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    if (header.length < 16) {
      const merged = new Uint8Array(Math.min(16, header.length + chunk.length));
      merged.set(header, 0);
      merged.set(chunk.subarray(0, 16 - header.length), header.length);
      header = merged;
    }
    const combined = new Uint8Array(tail.length + chunk.length);
    combined.set(tail, 0);
    combined.set(chunk, tail.length);
    const lowered = asciiLower(combined);
    for (const item of COMPILED_MARKERS) {
      if (found.has(item.framework.id)) continue;
      for (const pattern of item.patterns) {
        if (containsBytes(lowered, pattern)) {
          found.add(item.framework.id);
          break;
        }
      }
    }
    const keep = Math.min(MAX_MARKER_BYTES, combined.length);
    tail = combined.slice(combined.length - keep);
  }

  function result(): InstallerDetection | null {
    let isMsi = header.length >= MSI_MAGIC.length;
    for (let i = 0; isMsi && i < MSI_MAGIC.length; i += 1) {
      if (header[i] !== MSI_MAGIC[i]) isMsi = false;
    }
    if (isMsi) {
      return {
        installerType: "msi",
        framework: "Windows Installer (MSI)",
        confidence: "high",
        suggestedSwitches: "/qn /norestart",
        defaultInstallArgs: "",
        note: "Valid MSI package detected. The agent adds /qn /norestart automatically; optional extra MSI properties can be entered below.",
      };
    }
    const isExe = header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a;
    if (!isExe) return null;
    const matched = EXE_FRAMEWORKS.find((framework) => found.has(framework.id));
    if (matched) {
      return {
        installerType: "exe",
        framework: matched.framework,
        confidence: matched.confidence,
        suggestedSwitches: matched.switches,
        defaultInstallArgs: matched.switches,
        note: matched.note,
      };
    }
    return {
      installerType: "exe",
      framework: "Windows executable",
      confidence: "low",
      suggestedSwitches: "",
      defaultInstallArgs: "",
      note: "PE executable detected, but the installer framework was not recognized. Enter the vendor's silent switches manually (common examples: /S for NSIS, /VERYSILENT for Inno Setup, /quiet for WiX Burn).",
    };
  }

  return { feed, result };
}

/** Convenience helper for detecting from a handful of file slices (browser preview). */
export function detectInstallerSlices(slices: Uint8Array[]): InstallerDetection | null {
  const scanner = createInstallerScanner();
  for (const slice of slices) scanner.feed(slice);
  return scanner.result();
}

/** Best-effort default name, version, and registry hint derived from a filename. */
export function suggestPackageDefaults(fileName: string): { name: string; version: string; detectionName: string } {
  const fileBase = (fileName.split(/[\\/]/).pop() ?? fileName).replace(/\.[^.]+$/, "");
  const base = fileBase.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
  const versionMatch = base.match(/\b(?:v)?(\d+(?:\.\d+){1,3})\b/i);
  const version = versionMatch?.[1] ?? "";
  let name = base;
  if (versionMatch) name = name.replace(versionMatch[0], " ");
  name = name
    .replace(/\b(?:x64|x86|amd64|win64|win32|setup|installer|install)\b/gi, " ")
    .replace(/[-_()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!name) name = base || "Custom package";
  return {
    name: name.slice(0, 80),
    version: version.slice(0, 60),
    detectionName: name.slice(0, 200),
  };
}
