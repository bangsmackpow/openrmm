import { describe, expect, it } from "vitest";
import {
  applyTheme,
  normalizeTheme,
  persistTheme,
  storedTheme,
  THEME_INIT_SCRIPT,
  THEME_STORAGE_KEY,
} from "./theme";

describe("theme helpers", () => {
  it("normalizes only the light value to light and defaults everything else to dark", () => {
    expect(normalizeTheme("light")).toBe("light");
    expect(normalizeTheme("dark")).toBe("dark");
    expect(normalizeTheme("system")).toBe("dark");
    expect(normalizeTheme(undefined)).toBe("dark");
  });

  it("reads and persists the stored preference safely", () => {
    const getItem = (key: string) => (key === THEME_STORAGE_KEY ? "light" : null);
    expect(storedTheme({ getItem })).toBe("light");
    expect(storedTheme({ getItem: () => "dark" })).toBe("dark");
    expect(
      storedTheme({
        getItem: () => {
          throw new Error("blocked");
        },
      }),
    ).toBe("dark");

    let saved = "";
    persistTheme("light", {
      setItem: (key, value) => {
        if (key === THEME_STORAGE_KEY) saved = value;
      },
    });
    expect(saved).toBe("light");
    expect(() =>
      persistTheme("dark", {
        setItem: () => {
          throw new Error("blocked");
        },
      }),
    ).not.toThrow();
  });

  it("applies theme attributes and color-scheme on the document root", () => {
    const fakeRoot = { dataset: {} as DOMStringMap, style: { colorScheme: "" } as CSSStyleDeclaration };
    applyTheme("light", fakeRoot);
    expect(fakeRoot.dataset.theme).toBe("light");
    expect(fakeRoot.style.colorScheme).toBe("light");
    applyTheme("dark", fakeRoot);
    expect(fakeRoot.dataset.theme).toBe("dark");
    expect(fakeRoot.style.colorScheme).toBe("dark");
  });

  it("builds a pre-paint initializer for the stored key", () => {
    expect(THEME_INIT_SCRIPT).toContain("openrmm.theme");
    expect(THEME_INIT_SCRIPT).toContain('dataset.theme="light"');
  });
});
