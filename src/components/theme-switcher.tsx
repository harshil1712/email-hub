import { MoonIcon, SunIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

import { applyTheme, saveTheme, systemTheme, THEME_STORAGE_KEY, type Theme } from "../lib/theme";

export function ThemeSwitcher(): React.JSX.Element {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.mode === "dark" ? "dark" : "light",
  );

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const followSystemTheme = () => {
      try {
        if (window.localStorage.getItem(THEME_STORAGE_KEY)) return;
      } catch {
        // Continue following the system preference when storage is unavailable.
      }
      const nextTheme = systemTheme();
      applyTheme(nextTheme);
      setTheme(nextTheme);
    };

    media.addEventListener("change", followSystemTheme);
    return () => media.removeEventListener("change", followSystemTheme);
  }, []);

  function selectTheme(nextTheme: Theme): void {
    saveTheme(nextTheme);
    setTheme(nextTheme);
  }

  return (
    <div className="theme-switcher" role="group" aria-label="Color theme">
      <button
        type="button"
        className={theme === "light" ? "active" : ""}
        aria-label="Use light theme"
        aria-pressed={theme === "light"}
        title="Light theme"
        onClick={() => selectTheme("light")}
      >
        <SunIcon size={14} weight={theme === "light" ? "fill" : "regular"} />
      </button>
      <button
        type="button"
        className={theme === "dark" ? "active" : ""}
        aria-label="Use dark theme"
        aria-pressed={theme === "dark"}
        title="Dark theme"
        onClick={() => selectTheme("dark")}
      >
        <MoonIcon size={14} weight={theme === "dark" ? "fill" : "regular"} />
      </button>
    </div>
  );
}
