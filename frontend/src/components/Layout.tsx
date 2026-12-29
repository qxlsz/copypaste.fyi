import { Suspense, lazy, useMemo, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { Command, Plus, FilePenLine, Bot } from "lucide-react";

import { Wordmark } from "./BrandMark";
import { ThemeToggle } from "./ThemeToggle";
import { useHotkeys } from "../hooks/useHotkeys";
import { useKeyboardInset } from "../hooks/useKeyboardInset";
import { useTheme } from "../theme/ThemeContext";

const CommandPalette = lazy(() =>
  import("./CommandPalette").then((module) => ({
    default: module.CommandPalette,
  })),
);

const iconButtonClasses =
  "inline-flex size-11 appearance-none items-center justify-center rounded-lg bg-transparent text-muted-foreground transition hover:bg-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface sm:size-10";

export const Layout = () => {
  const navigate = useNavigate();
  const [isPaletteOpen, setPaletteOpen] = useState(false);
  const location = useLocation();
  const { toggleTheme } = useTheme();
  useKeyboardInset();

  const agents = location.pathname === "/" && location.hash === "#agents";
  const isEditorPage = location.pathname === "/" || location.pathname.startsWith("/p/");

  const commandActions = useMemo(
    () => [
      {
        id: "create-paste",
        label: "Create new paste",
        description: "Jump straight to the composer with default retention and encryption.",
        shortcut: "⌘N",
        group: "Primary",
        handler: () => navigate("/"),
      },
      {
        id: "self-host",
        label: "Self-host this binary",
        description: "MIT source. Same CLI and server as this site.",
        group: "Navigation",
        handler: () => navigate("/about"),
      },
      {
        id: "about",
        label: "About & architecture",
        group: "Navigation",
        handler: () => navigate("/about"),
      },
      {
        id: "stats",
        label: "Admin stats",
        group: "Navigation",
        handler: () => navigate("/stats"),
      },
      {
        id: "toggle-theme",
        label: "Toggle dark / light mode",
        group: "Preferences",
        handler: () => toggleTheme(),
      },
    ],
    [navigate, toggleTheme],
  );

  useHotkeys({ shortcut: "meta+n", handler: () => navigate("/") });
  useHotkeys({ shortcut: "ctrl+n", handler: () => navigate("/") });
  useHotkeys({ shortcut: "meta+k", handler: () => setPaletteOpen(true) });
  useHotkeys({ shortcut: "ctrl+k", handler: () => setPaletteOpen(true) });

  return (
    <div className="app-shell flex h-dvh flex-col overflow-hidden bg-background text-text">
      {isPaletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette
            actions={commandActions}
            isOpen={isPaletteOpen}
            onOpenChange={setPaletteOpen}
          />
        </Suspense>
      ) : null}

      <header className="shrink-0 border-b border-border bg-background/80 pt-[env(safe-area-inset-top)] backdrop-blur-md">
        <div className="app-header relative flex mx-auto h-16 w-full max-w-[1160px] items-center gap-1 px-4 sm:h-[76px] sm:px-8">
          <NavLink
            to="/"
            className="inline-flex items-center text-text"
            aria-label="copypaste.fyi home"
            title="copypaste.fyi"
          >
            <Wordmark />
          </NavLink>
          <nav aria-label="Workspace" className="workspace-nav">
            <Link to="/" aria-current={location.pathname === "/" && !agents ? "page" : undefined}>
              <FilePenLine />
              Paste
            </Link>
            <Link to="/#agents" aria-current={agents ? "page" : undefined}>
              <Bot />
              Agents
            </Link>
          </nav>
          <nav className="ml-auto flex items-center gap-0.5" aria-label="Primary">
            <NavLink
              to="/about"
              className="mr-2 hidden rounded-md px-3 py-2 font-medium text-muted-foreground hover:bg-muted aria-[current]:text-accent sm:block"
            >
              About &amp; self-host
            </NavLink>
            {location.pathname !== "/" && (
              <button
                type="button"
                onClick={() => navigate("/")}
                className={`${iconButtonClasses} max-sm:hidden`}
                aria-label="Create new paste"
                title="New paste (⌘N)"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className={iconButtonClasses}
              aria-label="Open command menu"
              title="Command Menu (⌘K)"
            >
              <Command className="h-4 w-4" aria-hidden="true" />
            </button>
            <ThemeToggle />
          </nav>
        </div>
      </header>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <main
          className={
            isEditorPage
              ? "flex min-h-0 flex-1 flex-col overflow-hidden"
              : "mx-auto w-full max-w-[1160px] min-h-0 flex-1 overflow-auto px-5 py-10 sm:px-6 sm:py-14"
          }
        >
          <Suspense
            fallback={
              <div
                className="flex min-h-[40vh] items-center justify-center"
                role="status"
                aria-label="Loading page"
              >
                <span className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-accent" />
              </div>
            }
          >
            <Outlet />
          </Suspense>
        </main>
        <footer className={isEditorPage ? "hidden" : "shrink-0 border-t border-border"}>
          <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground sm:px-6">
            <span>MIT</span>
            <span aria-hidden="true">·</span>
            <NavLink to="/about" className="transition hover:text-text">
              self-host
            </NavLink>
            <span aria-hidden="true">·</span>
            <a
              href="https://github.com/qxlsz/copypaste.fyi"
              target="_blank"
              rel="noopener noreferrer"
              className="transition hover:text-text"
            >
              source
            </a>
            <span className="ml-auto font-mono">copypaste.fyi</span>
          </div>
        </footer>
      </div>
    </div>
  );
};
