import { MAX_SCRIPT_BYTES } from "@rmm/protocol";
import { describe, expect, it } from "vitest";
import { BUILTIN_SCRIPTS } from "./builtins";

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
    }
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
