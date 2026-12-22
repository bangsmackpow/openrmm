import type { AgentCapabilities } from "@rmm/protocol";

export interface DeviceCapabilityInput {
  os: string;
  capabilities?: AgentCapabilities | null;
}

export interface ResolvedDeviceCapabilities {
  remoteDesktop: boolean;
  patchManagement: boolean;
  readOnlyPatchMonitoring: boolean;
  softwareManagement: boolean;
  terminal: boolean;
}

/**
 * Resolves effective device capabilities with backward-compatible fallbacks for
 * agents that predate explicit capability flags: Windows devices default to the
 * Windows-only features, while non-Windows devices must opt in explicitly.
 */
export function resolveDeviceCapabilities(device: DeviceCapabilityInput): ResolvedDeviceCapabilities {
  const legacyWindows = device.os.trim().toLowerCase() === "windows";
  const caps = device.capabilities ?? {};
  return {
    remoteDesktop: caps.remoteDesktop ?? legacyWindows,
    patchManagement: caps.patchManagement ?? legacyWindows,
    readOnlyPatchMonitoring: caps.readOnlyPatchMonitoring ?? false,
    softwareManagement: caps.softwareManagement ?? legacyWindows,
    terminal: caps.terminal ?? legacyWindows,
  };
}

export function parseStoredCapabilities(raw: string | null | undefined): AgentCapabilities {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as AgentCapabilities;
    }
  } catch {
    // Corrupt capability JSON falls back to empty capabilities.
  }
  return {};
}

export type DeviceCapability = keyof ResolvedDeviceCapabilities;

/** Throws a clear error when an agent does not advertise a required capability. */
export function assertDeviceCapability(
  device: { os: string; capabilities?: string | AgentCapabilities | null },
  capability: DeviceCapability,
  action: string,
): void {
  const capabilities =
    typeof device.capabilities === "string" ? parseStoredCapabilities(device.capabilities) : device.capabilities;
  if (!resolveDeviceCapabilities({ os: device.os, capabilities })[capability]) {
    throw new Error(`${action} is not supported on this device (${device.os || "unknown OS"}).`);
  }
}
