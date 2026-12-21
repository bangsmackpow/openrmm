import { describe, expect, it } from "vitest";
import { customPackageToDefinition, isCustomPackageId, type SoftwarePackageRow, type SoftwarePackageVersionRow } from "./custom";

const pkg: SoftwarePackageRow = {
  id: "pkg_1",
  tenant_id: "tenant_1",
  name: "7-Zip",
  publisher: "Igor Pavlov",
  description: "Archive utility",
  detection_name: "7-Zip",
  signer_contains: "Igor Pavlov",
  created_by: "user_1",
  created_at: "2026-12-21T00:00:00.000Z",
  updated_at: "2026-12-21T00:00:00.000Z",
};

const version: SoftwarePackageVersionRow = {
  id: "pkgv_1",
  tenant_id: "tenant_1",
  package_id: "pkg_1",
  version: "24.09",
  installer_type: "exe",
  install_args: "/S",
  sha256: "a".repeat(64),
  size_bytes: 1024,
  original_file_name: "7z2409-x64.exe",
  r2_key: "software-packages/tenant_1/pkg_1/pkgv_1/installer.bin",
  detected_framework: "NSIS",
  suggested_args: "/S",
  created_by: "user_1",
  created_at: "2026-12-21T00:00:00.000Z",
};

describe("custom software package definitions", () => {
  it("maps an uploaded EXE package/version into a software definition", () => {
    const definition = customPackageToDefinition(pkg, version);
    expect(definition).toMatchObject({
      id: "pkg_1",
      name: "7-Zip",
      publisher: "Igor Pavlov",
      installerType: "exe",
      installArgs: "/S",
      detectionNameContains: "7-Zip",
      signerContains: "Igor Pavlov",
      custom: true,
    });
    expect(definition.channel).toContain("EXE");
    expect(definition.channel).toContain("NSIS");
    expect(isCustomPackageId(definition.id)).toBe(true);
    expect(isCustomPackageId("chrome")).toBe(false);
  });

  it("handles a package without a published version defensively", () => {
    const definition = customPackageToDefinition({ ...pkg, publisher: null, description: null }, null);
    expect(definition.installerType).toBe("msi");
    expect(definition.publisher).toBe("Custom package");
    expect(definition.description).toContain("Tenant-managed");
  });
});
