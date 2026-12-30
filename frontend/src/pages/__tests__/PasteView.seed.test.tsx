import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchPaste } from "../../api/client";
import { SHARE_SEED_ID, captureShareSeed, dropShareSeed, peekShareSeed } from "../../lib/shareSeed";
import type { PasteViewResponse } from "../../server/types";
import { PasteViewPage } from "../PasteView";

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, fetchPaste: vi.fn() };
});

const paste = (content: string): PasteViewResponse => ({
  id: "abc",
  format: "plain_text",
  content,
  createdAt: 1,
  burnAfterReading: false,
  encryption: { algorithm: "none", requiresKey: false },
  torAccessOnly: false,
});

const open = (path: string) =>
  render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/p/:id" element={<PasteViewPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </StrictMode>,
  );

beforeEach(() => {
  vi.mocked(fetchPaste).mockReset().mockResolvedValue(paste("from the network"));
  const node = document.createElement("script");
  node.type = "application/json";
  node.id = SHARE_SEED_ID;
  node.textContent = JSON.stringify({ id: "abc", paste: paste("from the server") });
  document.body.append(node);
  captureShareSeed();
});
afterEach(() => {
  cleanup();
  dropShareSeed();
});

describe("PasteView with server-provided data", () => {
  it("shows it immediately and fetches again on a later visit", async () => {
    const view = open("/p/abc");
    expect(screen.getByText("from the server")).toBeTruthy();
    expect(fetchPaste).not.toHaveBeenCalled();
    expect(peekShareSeed("abc")).toBeUndefined();

    view.unmount();
    open("/p/abc");
    expect(await screen.findByText("from the network")).toBeTruthy();
  });

  it("ignores it when the link carries a key", async () => {
    open("/p/abc#key=synthetic");
    expect(await screen.findByText("from the network")).toBeTruthy();
    expect(fetchPaste).toHaveBeenCalledWith("abc", "synthetic");
  });
});
