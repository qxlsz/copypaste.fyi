import { Moon, Sun } from "lucide-react";
import clsx from "clsx";

import { useTheme } from "../theme/ThemeContext";

export const ThemeToggle = () => {
  const { theme, toggleTheme } = useTheme();
  const toLight = theme === "dark";
  const label = toLight ? "Switch to light mode" : "Switch to dark mode";

  return (
    <button
      type="button"
      onClick={toggleTheme}
      className={clsx(
        "inline-flex size-11 appearance-none items-center justify-center rounded-lg bg-transparent",
        "text-muted-foreground transition hover:bg-muted hover:text-text",
        "sm:size-10",
      )}
      aria-label={label}
      title={label}
    >
      {toLight ? <Sun size={18} /> : <Moon size={17} />}
    </button>
  );
};
