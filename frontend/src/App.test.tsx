import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";

import AppWithProviders, { App } from "./App";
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );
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

  it("keeps a draft and reports only an error for oversized UTF-8 clipboard text", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    vi.stubGlobal("navigator", { clipboard: { readText: async () => "é".repeat(524289) } });
    renderApp();
    const editor = screen.getByPlaceholderText(/Type here/);
    fireEvent.input(editor, { target: { value: "keep this" } });
    fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("exceeds 1 MiB");
    expect(screen.queryByText("Pasted")).not.toBeInTheDocument();
    expect(editor).toHaveValue("keep this");
  });

  it("copies a private agent receipt only on request and never previews its key", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const requests: string[] = [];
    let key = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        requests.push(url);
        if (url === "/api/pastes") {
          const payload = JSON.parse(String(init.body));
          key = payload.encryption.key;
          return Response.json({ id: "example", shareableUrl: "/p/example" });
        }
        return Response.json({});
      }),
    );
    renderApp();
    fireEvent.input(screen.getByPlaceholderText(/Type here/), {
      target: { value: "Example draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "AI agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Get link" }));
    const copy = await screen.findByRole("button", { name: "Copy agent receipt" });
    expect(key.length).toBeGreaterThan(0);
    expect(writeText).not.toHaveBeenCalled();
    const url = location.origin + "/p/example";
    expect(screen.getByLabelText("Share link", { selector: "input" })).toHaveValue(url);
    expect(document.body.innerHTML).not.toContain(key);
    fireEvent.click(copy);
    expect(await screen.findByText("Receipt copied")).toBeInTheDocument();
    expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
      copypaste: 1,
      url,
      id: "example",
      get: location.origin + "/api/pastes/example",
      algorithm: "aes256_gcm",
      key,
      headers: { "X-Paste-Key": key },
    });
    expect(
      requests.every((path) =>
        ["/api/auth/providers", "/api/collect", "/api/pastes"].includes(path),
      ),
    ).toBe(true);
    expect(document.body.innerHTML).not.toContain(key);
  });

  it("keeps the agent draft encrypted until a deliberate retry after a verifier outage", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const encrypted: boolean[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url !== "/api/pastes") return Response.json({});
      const payload = JSON.parse(String(init.body));
      encrypted.push(!!payload.encryption?.key && payload.content === "Keep this draft");
      if (encrypted.length === 1) {
        return Response.json(
          { code: "bad_request", message: "Crypto verification service unreachable" },
          { status: 400 },
        );
      }
      return Response.json({ id: "retry", shareableUrl: "/p/retry" });
    });
    renderApp();
    const editor = screen.getByPlaceholderText(/Type here/);
    fireEvent.input(editor, { target: { value: "Keep this draft" } });
    const agent = screen.getByRole("button", { name: "AI agent" });
    const submit = screen.getByRole("button", { name: "Get link" });
    fireEvent.click(agent);
    fireEvent.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Try Get link again later/);
    expect(editor).toHaveValue("Keep this draft");
    expect(agent).toHaveAttribute("aria-pressed", "true");
    expect(encrypted).toEqual([true]);
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Copy agent receipt" })).toBeNull();
    fireEvent.click(submit);
    expect(await screen.findByRole("button", { name: "Copy agent receipt" })).toBeVisible();
    expect(encrypted).toEqual([true, true]);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("does not include a discarded encryption key in a plain receipt", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("fetch", async () => Response.json({ id: "plain", shareableUrl: "/p/plain" }));
    renderApp();
    fireEvent.input(screen.getByPlaceholderText(/Type here/), {
      target: { value: "Example draft" },
    });
    const encrypt = screen.getByRole("button", { name: "Encrypt" });
    fireEvent.click(encrypt);
    fireEvent.click(encrypt);
    fireEvent.click(screen.getByRole("button", { name: "Get link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy agent receipt" }));
    expect(screen.queryByText("Copy encryption key")).not.toBeInTheDocument();
    expect(JSON.parse(writeText.mock.calls.at(-1)![0])).toEqual({
      copypaste: 1,
      id: "plain",
      url: location.origin + "/p/plain",
      get: location.origin + "/api/pastes/plain",
    });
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

it("keeps incoming receipt fields out of first-render requests and warns before creation", async () => {
  const request = vi.fn<typeof fetch>(async () => Response.json({}));
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
  const params = new URLSearchParams({
    title: "fixture-title",
    text: '{"copypaste":1,"key":"fixture-key"}',
    url: "https://example.test/p/fixture-id",
    keep: "yes",
  });
  history.replaceState(null, "", "/?" + params);
  try {
    render(<AppWithProviders />);
    fireEvent.click(screen.getByRole("button", { name: "Get link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("private receipt");
    expect(location.search).toBe("?keep=yes");
    expect(screen.getByPlaceholderText(/Type here/)).toHaveValue(
      [params.get("title"), params.get("text"), params.get("url")].join("\n"),
    );
    const calls = request.mock.calls;
    expect(new Set(calls.map(([url]) => url))).toEqual(new Set(["/api/collect", "/api/auth/providers"]));
    for (const [, init] of calls) {
      expect(init).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" });
      expect(JSON.stringify(init)).not.toContain("fixture");
    }
  } finally {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  }
});
