import { describe, expect, it } from "vitest";
import { escapeLikePattern, matchesPalettePage, visiblePalettePages } from "./command-palette";

describe("command palette helpers", () => {
  it("hides admin and platform-admin destinations from roles that cannot open them", () => {
    const viewer = visiblePalettePages({ canAdmin: false, platformAdmin: false }).map((page) => page.id);
    expect(viewer).toContain("devices");
    expect(viewer).toContain("monitoring");
    expect(viewer).not.toContain("audit");
    expect(viewer).not.toContain("settings");
    expect(viewer).not.toContain("admin");

    const admin = visiblePalettePages({ canAdmin: true, platformAdmin: false }).map((page) => page.id);
    expect(admin).toContain("audit");
    expect(admin).toContain("settings");
    expect(admin).not.toContain("admin");

    const platformAdmin = visiblePalettePages({ canAdmin: true, platformAdmin: true }).map((page) => page.id);
    expect(platformAdmin).toContain("admin");
  });

  it("matches page labels and keywords case-insensitively across tokens", () => {
    const patches = visiblePalettePages({ canAdmin: false, platformAdmin: false }).find(
      (page) => page.id === "patches",
    )!;
    expect(matchesPalettePage(patches, "PATCH")).toBe(true);
    expect(matchesPalettePage(patches, "windows update")).toBe(true);
    expect(matchesPalettePage(patches, "csv")).toBe(false);
    expect(matchesPalettePage(patches, "   ")).toBe(true);
  });

  it("escapes LIKE wildcard characters literally", () => {
    expect(escapeLikePattern("100%_done\\")).toBe("100\\%\\_done\\\\");
    expect(escapeLikePattern("PC-01")).toBe("PC-01");
  });
});
