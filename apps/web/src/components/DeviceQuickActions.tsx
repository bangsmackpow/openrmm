import { Link } from "@tanstack/react-router";
import type { AgentCapabilities } from "@rmm/protocol";
import { FileText, LoaderCircle, Monitor, Package, Terminal } from "lucide-react";
import { useAppAccess } from "#/lib/access-client";
import { resolveDeviceCapabilities } from "#/lib/device-capabilities";

export interface QuickActionDevice {
  id: string;
  name: string;
  online: boolean;
  os?: string;
  capabilities?: AgentCapabilities;
}

export function DeviceQuickActions({
  device,
  remoteStartingId,
  onRemote,
}: {
  device: QuickActionDevice;
  remoteStartingId: string | null;
  onRemote: (device: QuickActionDevice) => void;
}) {
  const access = useAppAccess();
  const canRemote = access.permissions.remoteAccess;
  const resolved = device.os
    ? resolveDeviceCapabilities({ os: device.os, capabilities: device.capabilities })
    : null;
  const supportsRemote = resolved?.remoteDesktop ?? true;
  const supportsSoftware = resolved?.softwareManagement ?? true;
  return (
    <div className="flex items-center gap-1.5" role="group" aria-label={`Quick actions for ${device.name}`}>
      {supportsSoftware ? (
        <Link
          to="/software"
          search={{ device: device.id }}
          className="btn btn-sm btn-icon no-underline"
          title={`Install software on ${device.name}`}
          aria-label={`Install software on ${device.name}`}
          data-testid={`device-install-${device.id}`}
        >
          <Package className="h-3.5 w-3.5" />
        </Link>
      ) : (
        <button
          type="button"
          className="btn btn-sm btn-icon"
          disabled
          title="Software deployment is not supported on this platform yet (Windows only)"
          aria-label={`Install software unavailable on ${device.name} (Windows only)`}
          data-testid={`device-install-${device.id}`}
        >
          <Package className="h-3.5 w-3.5" />
        </button>
      )}
      <Link
        to="/scripts"
        search={{ device: device.id }}
        className="btn btn-sm btn-icon no-underline"
        title={`Run a script on ${device.name}`}
        aria-label={`Run a script on ${device.name}`}
        data-testid={`device-script-${device.id}`}
      >
        <FileText className="h-4 w-4" />
      </Link>
      <Link
        to="/devices/$deviceId"
        params={{ deviceId: device.id }}
        search={{ terminal: 1 }}
        className="btn btn-sm btn-icon no-underline"
        title={`Open interactive terminal on ${device.name}`}
        aria-label={`Open interactive terminal on ${device.name}`}
        data-testid={`device-terminal-${device.id}`}
      >
        <Terminal className="h-3.5 w-3.5" />
      </Link>
      <button
        type="button"
        className="btn btn-sm btn-icon"
        disabled={!canRemote || !supportsRemote || !device.online || remoteStartingId !== null}
        onClick={() => onRemote(device)}
        aria-label={
          !canRemote
            ? `Remote access unavailable on ${device.name} (not permitted)`
            : !supportsRemote
              ? `Remote access unavailable on ${device.name} (unsupported platform)`
              : device.online
                ? `Remote access on ${device.name}`
                : `Remote access unavailable on ${device.name} (device offline)`
        }
        title={
          !canRemote
            ? "Remote access is disabled for your role or workspace policy"
            : !supportsRemote
              ? "Remote access is not supported on this platform yet"
              : device.online
                ? `Start an on-demand remote VNC session on ${device.name}`
                : "Remote access requires an online device"
        }
        data-testid={`device-remote-${device.id}`}
      >
        {remoteStartingId === device.id ? (
          <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Monitor className="h-4 w-4" />
        )}
      </button>
    </div>
  );
}
