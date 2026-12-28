import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";

import { App } from "./App";
import { ThemeProvider } from "./theme/ThemeProvider";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false },
    mutations: { retry: false },
  },
});

const renderApp = () => {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ThemeProvider>
          <App />
        </ThemeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

describe("App", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps pasted text when a pending mobile edit expires", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    vi.stubGlobal("navigator", {
      clipboard: { readText: async () => "from clipboard" },
    });
    renderApp();
    const editor = screen.getByPlaceholderText(/Type here/);
    fireEvent.input(editor, { target: { value: "typed" } });
    const paste = screen.getByRole("button", { name: "Paste" });
    paste.focus();
    await act(async () => {
      fireEvent.click(paste);
    });
    expect(editor).toHaveValue("from clipboard");
    act(() => vi.advanceTimersByTime(250));
    expect(editor).toHaveValue("from clipboard");
  });

  it("renders without crashing", () => {
    expect(() => renderApp()).not.toThrow();
  });

  it("renders the basic layout elements", () => {
    renderApp();

    // Header wordmark links home
    expect(screen.getAllByRole("link", { name: /copypaste\.fyi home/i }).length).toBeGreaterThan(0);
    // Theme switch is in the header on mobile and desktop
    expect(
      screen.getByRole("button", { name: /switch to (light|dark) mode/i }),
    ).toBeInTheDocument();
    // Composer primary action
    expect(screen.getAllByRole("button", { name: "Get link" }).length).toBeGreaterThan(0);
  });
});
