import { Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import {
  applyTheme,
  normalizeTheme,
  persistTheme,
  THEME_EVENT,
  THEME_STORAGE_KEY,
  type ThemeMode,
} from "#/lib/theme";

function currentTheme(): ThemeMode {
  if (typeof document === "undefined") return "dark";
  return normalizeTheme(document.documentElement.dataset.theme);
}

export function ThemeToggle({
  compact = false,
  className = "",
  testId,
}: {
  compact?: boolean;
  className?: string;
  testId?: string;
}) {
  const [theme, setTheme] = useState<ThemeMode>("dark");

  useEffect(() => {
    setTheme(currentTheme());
    const onThemeChange = (event: Event) => {
      if (event instanceof CustomEvent) setTheme(normalizeTheme(event.detail));
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      const next = normalizeTheme(event.newValue);
      setTheme(next);
      applyTheme(next);
    };
    window.addEventListener(THEME_EVENT, onThemeChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(THEME_EVENT, onThemeChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  function toggleTheme() {
    const next: ThemeMode = theme === "light" ? "dark" : "light";
    setTheme(next);
    applyTheme(next);
    persistTheme(next);
    window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: next }));
  }

  const label = theme === "light" ? "Switch to dark mode" : "Switch to light mode";
  return (
    <button
      type="button"
      onClick={toggleTheme}
      className={className || (compact ? "btn btn-sm btn-icon" : "btn btn-sm")}
      title={label}
      aria-label={label}
      data-testid={testId ?? (compact ? "theme-toggle-compact" : "theme-toggle")}
      data-theme-mode={theme}
    >
      {theme === "light" ? (
        <Moon className={compact ? "h-4 w-4" : "h-3.5 w-3.5"} />
      ) : (
        <Sun className={compact ? "h-4 w-4" : "h-3.5 w-3.5"} />
      )}
      {!compact && <span>{theme === "light" ? "Dark mode" : "Light mode"}</span>}
    </button>
  );
}
