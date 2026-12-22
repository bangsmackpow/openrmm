import { describe, expect, it } from "vitest";
import { assertDeviceCapability, parseStoredCapabilities, resolveDeviceCapabilities } from "./device-capabilities";

describe("device capabilities", () => {
  it("falls back to Windows feature defaults for legacy Windows agents", () => {
    expect(resolveDeviceCapabilities({ os: "windows", capabilities: {} })).toEqual({
      remoteDesktop: true,
      patchManagement: true,
      readOnlyPatchMonitoring: false,
      softwareManagement: true,
      terminal: true,
    });
  });

  it("keeps non-Windows devices fail-closed unless they explicitly advertise a capability", () => {
    expect(resolveDeviceCapabilities({ os: "linux", capabilities: { bashVersion: "GNU bash 5.2" } })).toEqual({
      remoteDesktop: false,
      patchManagement: false,
      readOnlyPatchMonitoring: false,
      softwareManagement: false,
      terminal: false,
    });
    expect(
      resolveDeviceCapabilities({
        os: "linux",
        capabilities: { terminal: true, remoteDesktop: false, readOnlyPatchMonitoring: true },
      }),
    ).toMatchObject({ terminal: true, remoteDesktop: false, readOnlyPatchMonitoring: true });
  });

  it("uses explicit capability flags when supplied by newer agents", () => {
    expect(
      resolveDeviceCapabilities({
        os: "windows",
        capabilities: {
          remoteDesktop: false,
          terminal: false,
          patchManagement: false,
          readOnlyPatchMonitoring: true,
          softwareManagement: false,
        },
      }),
    ).toEqual({
      remoteDesktop: false,
      terminal: false,
      patchManagement: false,
      readOnlyPatchMonitoring: true,
      softwareManagement: false,
    });
  });

  it("parses stored capability JSON safely", () => {
    expect(parseStoredCapabilities('{"serviceManager":"systemd","terminal":true}')).toMatchObject({
      serviceManager: "systemd",
      terminal: true,
    });
    expect(parseStoredCapabilities("not-json")).toEqual({});
    expect(parseStoredCapabilities("[]")).toEqual({});
    expect(parseStoredCapabilities(null)).toEqual({});
  });

  it("throws clear errors for unsupported server-side capabilities", () => {
    expect(() =>
      assertDeviceCapability(
        { os: "linux", capabilities: JSON.stringify({ terminal: true }) },
        "remoteDesktop",
        "Remote access",
      ),
    ).toThrow("Remote access is not supported on this device (linux).");
    expect(() =>
      assertDeviceCapability({ os: "windows", capabilities: "{}" }, "patchManagement", "Patch management"),
    ).not.toThrow();
  });
});
