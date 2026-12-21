import { describe, expect, it } from "vitest";
import { createInstallerScanner, detectInstallerSlices, suggestPackageDefaults } from "./installer-detect";

const encoder = new TextEncoder();

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function ascii(value: string): Uint8Array {
  return encoder.encode(value);
}

function utf16le(value: string): Uint8Array {
  const raw = encoder.encode(value);
  const out = new Uint8Array(raw.length * 2);
  for (let i = 0; i < raw.length; i += 1) out[i * 2] = raw[i]!;
  return out;
}

describe("installer detection", () => {
  it("detects MSI packages from the compound-file magic", () => {
    const detection = detectInstallerSlices([bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0)]);
    expect(detection?.installerType).toBe("msi");
    expect(detection?.framework).toBe("Windows Installer (MSI)");
    expect(detection?.suggestedSwitches).toBe("/qn /norestart");
    expect(detection?.defaultInstallArgs).toBe("");
  });

  it("detects Inno Setup EXE and its silent switches", () => {
    const detection = detectInstallerSlices([
      concat(bytes(0x4d, 0x5a, 0x90, 0x00), ascii("junk Inno Setup Setup Data junk")),
    ]);
    expect(detection?.installerType).toBe("exe");
    expect(detection?.framework).toBe("Inno Setup");
    expect(detection?.confidence).toBe("high");
    expect(detection?.suggestedSwitches).toBe("/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-");
    expect(detection?.defaultInstallArgs).toBe("/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-");
  });

  it("finds UTF-16LE framework markers split across chunks", () => {
    const marker = utf16le("Nullsoft Install System");
    const scanner = createInstallerScanner();
    scanner.feed(bytes(0x4d, 0x5a, 0, 0));
    scanner.feed(marker.subarray(0, 7));
    scanner.feed(marker.subarray(7));
    const detection = scanner.result();
    expect(detection?.framework).toBe("NSIS");
    expect(detection?.suggestedSwitches).toBe("/S");
  });

  it("recognizes WiX Burn and InstallShield markers with editable defaults", () => {
    const burn = detectInstallerSlices([concat(bytes(0x4d, 0x5a), ascii("WixBundle payload"))]);
    expect(burn?.framework).toBe("WiX Burn");
    expect(burn?.defaultInstallArgs).toBe("/quiet /norestart");
    const installshield = detectInstallerSlices([
      concat(bytes(0x4d, 0x5a), ascii("InstallShield Setup")) ,
    ]);
    expect(installshield?.framework).toBe("InstallShield");
    expect(installshield?.defaultInstallArgs).toBe('/s /v"/qn"');
  });

  it("accepts unknown PE installers with empty switches and rejects non-installers", () => {
    const unknown = detectInstallerSlices([concat(bytes(0x4d, 0x5a), ascii("plain executable"))]);
    expect(unknown?.installerType).toBe("exe");
    expect(unknown?.confidence).toBe("low");
    expect(unknown?.suggestedSwitches).toBe("");
    expect(detectInstallerSlices([ascii("not an installer")])).toBeNull();
  });

  it("derives editable name/version defaults from installer filenames", () => {
    expect(suggestPackageDefaults("7zip-24.09-x64.exe")).toEqual({
      name: "7zip",
      version: "24.09",
      detectionName: "7zip",
    });
    expect(suggestPackageDefaults("C:\\Downloads\\Vendor_App_Setup_v2.4.1.msi")).toEqual({
      name: "Vendor App",
      version: "2.4.1",
      detectionName: "Vendor App",
    });
  });
});
