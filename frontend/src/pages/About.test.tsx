import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import "@testing-library/jest-dom/vitest";

import { AboutPage } from "./About";

describe("AboutPage", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => Response.json({ status: "ok", version: "test" }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("picks Grok VM instructions by default", async () => {
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("ok")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /same binary as this site/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /rsa-260/i })).toBeInTheDocument();
    expect(screen.getByText(/does not encrypt pastes with rsa/i)).toBeInTheDocument();
    expect(screen.getByText(/follow this:/i)).toBeInTheDocument();
    expect(screen.getByText(/agent-setup\.sh --serve/)).toBeInTheDocument();
  });

  it("switches to Apple brew when asked", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole("button", { name: "Apple" }));
    expect(
      screen.getAllByText(/brew install qxlsz\/copypaste\/copypaste/).length,
    ).toBeGreaterThan(0);
  });
});
