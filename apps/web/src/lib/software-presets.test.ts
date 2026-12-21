import { describe, expect, it } from "vitest";
import {
  SOFTWARE_PACKAGE_PRESETS,
  SOFTWARE_PRESET_GROUPS,
  findSoftwarePackagePreset,
} from "./software-presets";

describe("software package presets", () => {
  it("has unique ids and complete category coverage", () => {
    const ids = SOFTWARE_PACKAGE_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["7zip", "notepadpp", "vlc", "vcpp-redist-x64", "webview2-runtime", "putty"]));
    const grouped = SOFTWARE_PRESET_GROUPS.flatMap((group) => group.presets.map((preset) => preset.id));
    expect(grouped.sort()).toEqual([...ids].sort());
  });

  it("produces valid package metadata and coherent silent switch fields", () => {
    for (const preset of SOFTWARE_PACKAGE_PRESETS) {
      expect(preset.name.length, preset.id).toBeGreaterThanOrEqual(2);
      expect(preset.name.length, preset.id).toBeLessThanOrEqual(80);
      expect(preset.publisher.length, preset.id).toBeGreaterThanOrEqual(2);
      expect(preset.publisher.length, preset.id).toBeLessThanOrEqual(120);
      expect(preset.detectionName.length, preset.id).toBeGreaterThanOrEqual(2);
      expect(preset.detectionName.length, preset.id).toBeLessThanOrEqual(200);
      expect(preset.description.length, preset.id).toBeLessThanOrEqual(500);
      expect(preset.installArgs.length, preset.id).toBeLessThanOrEqual(500);
      expect(preset.installArgs, preset.id).not.toMatch(/[\r\n]/);
      expect(preset.signerContains.length, preset.id).toBeLessThanOrEqual(200);
      if (preset.expectedInstallerType === "msi") {
        expect(preset.installArgs, preset.id).toBe("");
        expect(preset.suggestedSwitches, preset.id).toContain("/qn");
      } else {
        expect(preset.installArgs.length, preset.id).toBeGreaterThan(0);
        expect(preset.suggestedSwitches, preset.id).toBe(preset.installArgs);
      }
    }
  });

  it("resolves presets by id and returns null for blank or unknown ids", () => {
    expect(findSoftwarePackagePreset("7zip")?.name).toBe("7-Zip");
    expect(findSoftwarePackagePreset("")).toBeNull();
    expect(findSoftwarePackagePreset("missing")).toBeNull();
  });
});
