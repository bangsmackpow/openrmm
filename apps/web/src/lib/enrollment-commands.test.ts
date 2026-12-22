import { describe, expect, it } from "vitest";
import { buildUnixInstallCommand, buildWindowsInstallCommand } from "./enrollment-commands";

describe("enrollment install commands", () => {
  it("builds the Windows one-line PowerShell command and trims trailing slashes", () => {
    expect(buildWindowsInstallCommand("https://openrmm.example.com/", "rmm_enr_abc")).toBe(
      `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://openrmm.example.com/install.ps1'))) -Server 'https://openrmm.example.com' -Token 'rmm_enr_abc'"`,
    );
  });

  it("builds the Linux/macOS shell command using install.sh", () => {
    expect(buildUnixInstallCommand("https://openrmm.example.com/", "rmm_enr_abc")).toBe(
      `curl -fsSL 'https://openrmm.example.com/install.sh' | sudo sh -s -- --server 'https://openrmm.example.com' --token 'rmm_enr_abc'`,
    );
  });

  it("escapes single quotes in each shell dialect", () => {
    const windows = buildWindowsInstallCommand("https://openrmm.example.com", "a'b");
    expect(windows).toContain("-Token 'a''b'");
    const unix = buildUnixInstallCommand("https://openrmm.example.com", "a'b");
    expect(unix).toContain("--token 'a'\\''b'");
  });
});
