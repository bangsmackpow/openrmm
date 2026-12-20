export type ThemeMode = "dark" | "light";

export const THEME_STORAGE_KEY = "openrmm.theme";
export const THEME_EVENT = "openrmm:theme";

export function normalizeTheme(value: unknown): ThemeMode {
  return value === "light" ? "light" : "dark";
}

export function storedTheme(storage: Pick<Storage, "getItem"> | null | undefined): ThemeMode {
  try {
    return normalizeTheme(storage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return "dark";
  }
}

export function persistTheme(
  theme: ThemeMode,
  storage: Pick<Storage, "setItem"> | null | undefined =
    typeof window === "undefined" ? null : window.localStorage,
): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Private-mode or blocked storage should never prevent theme switching.
  }
}

export function applyTheme(
  theme: ThemeMode,
  root: { dataset: DOMStringMap; style: CSSStyleDeclaration } =
    document.documentElement,
): void {
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
}

/**
 * Runs in <head> before first paint so a saved light preference never flashes
 * dark. CSS defaults to the dark theme if storage is unavailable.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var t=window.localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)});if(t==="light"){document.documentElement.dataset.theme="light";document.documentElement.style.colorScheme="light";}else{document.documentElement.dataset.theme="dark";document.documentElement.style.colorScheme="dark";}}catch(e){document.documentElement.dataset.theme="dark";document.documentElement.style.colorScheme="dark";}})();`;
