import { MAX_SCRIPT_BYTES } from "@rmm/protocol";
import { describe, expect, it } from "vitest";
import { BUILTIN_SCRIPTS, getBuiltInScriptForOs } from "./builtins";

describe("built-in scripts", () => {
  it("has unique ids and non-empty scripts within the protocol size cap", () => {
    const ids = new Set<string>();
    for (const script of BUILTIN_SCRIPTS) {
      expect(ids.has(script.id)).toBe(false);
      ids.add(script.id);
      expect(script.name.length).toBeGreaterThan(0);
      expect(script.description.length).toBeGreaterThan(0);
      expect(script.script.trim().length).toBeGreaterThan(0);
      expect(new TextEncoder().encode(script.script).length).toBeLessThanOrEqual(MAX_SCRIPT_BYTES);
      expect(script.timeoutSeconds).toBeGreaterThanOrEqual(1);
      expect(script.timeoutSeconds).toBeLessThanOrEqual(600);
      if (script.unixScript) {
        expect(script.unixScript.trim().length).toBeGreaterThan(0);
        expect(new TextEncoder().encode(script.unixScript).length).toBeLessThanOrEqual(MAX_SCRIPT_BYTES);
      }
    }
  });

  it("selects the Bash update implementation for Linux and macOS agents", () => {
    const windows = getBuiltInScriptForOs("update-rmm-agent", "windows");
    const linux = getBuiltInScriptForOs("update-rmm-agent", "linux");
    const mac = getBuiltInScriptForOs("update-rmm-agent", "darwin");
    expect(windows?.engine).toBe("auto");
    expect(windows?.script).toContain("rmm-agent.exe");
    expect(linux?.engine).toBe("bash");
    expect(mac?.engine).toBe("bash");
    expect(linux?.script).toContain("rmm-agent");
    expect(linux?.script).not.toContain("$ErrorActionPreference");
  });

  it("includes the maintenance runbooks requested for endpoints", () => {
    const ids = new Set(BUILTIN_SCRIPTS.map((script) => script.id));
    for (const id of [
      "system-summary",
      "network-config",
      "disk-health",
      "installed-software",
      "pending-reboot",
      "clear-temp",
      "backup-registry",
      "chkdsk-scan",
      "sfc-scannow",
      "dism-restore-health",
      "spooler-restart",
      "spooler-clear-restart",
      "update-rmm-agent",
    ]) {
      expect(ids.has(id)).toBe(true);
    }
  });
});
