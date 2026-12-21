import { describe, expect, it } from "vitest";
import { isAdminRole, isValidAppRole, resolvePermissions, roleLabel } from "./access";
import { DEFAULT_TENANT_SETTINGS, type TenantSettings } from "./settings";

function settings(overrides: Partial<TenantSettings> = {}): TenantSettings {
  return {
    tenantId: "tenant_1",
    ...DEFAULT_TENANT_SETTINGS,
    updatedBy: null,
    updatedAt: null,
    ...overrides,
  };
}

describe("workspace access roles and permissions", () => {
  it("grants owners and admins full operational access regardless of technician toggles", () => {
    const restrictive = settings({
      allowTechnicianScripts: false,
      allowTechnicianTerminal: false,
      allowTechnicianRemoteAccess: false,
      allowTechnicianFileTransfer: false,
      allowTechnicianSoftware: false,
      allowTechnicianPatches: false,
      allowTechnicianVulnerabilities: false,
      allowTechnicianDevices: false,
    });
    for (const role of ["owner", "admin"]) {
      expect(isAdminRole(role)).toBe(true);
      expect(Object.values(resolvePermissions(role, restrictive)).every(Boolean)).toBe(true);
    }
  });

  it("limits technicians to workspace-enabled capabilities", () => {
    const permissions = resolvePermissions(
      "member",
      settings({
        allowTechnicianScripts: false,
        allowTechnicianTerminal: true,
        allowTechnicianRemoteAccess: false,
        allowTechnicianFileTransfer: true,
        allowTechnicianSoftware: true,
        allowTechnicianPatches: false,
        allowTechnicianVulnerabilities: true,
        allowTechnicianDevices: false,
      }),
    );
    expect(permissions).toEqual({
      scripts: false,
      terminal: true,
      remoteAccess: false,
      fileTransfer: true,
      software: true,
      patches: false,
      vulnerabilities: true,
      devices: false,
    });
  });

  it("keeps viewers read-only and fails closed for unknown roles", () => {
    expect(resolvePermissions("viewer", settings()).scripts).toBe(false);
    expect(Object.values(resolvePermissions("viewer", settings())).some(Boolean)).toBe(false);
    expect(Object.values(resolvePermissions("unknown-role", settings())).some(Boolean)).toBe(false);
    expect(Object.values(resolvePermissions(null, settings())).some(Boolean)).toBe(false);
  });

  it("recognizes valid roles and labels them for the UI", () => {
    expect(isValidAppRole("viewer")).toBe(true);
    expect(isValidAppRole("superadmin")).toBe(false);
    expect(roleLabel("owner")).toBe("Owner");
    expect(roleLabel("admin")).toBe("Admin");
    expect(roleLabel("viewer")).toBe("Viewer");
    expect(roleLabel("member")).toBe("Technician");
  });
});
