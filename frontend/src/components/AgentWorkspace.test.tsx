import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import AgentWorkspace from "./AgentWorkspace";
import { agentReceipt } from "../lib/agent";
import { generateEncryptionKey } from "../lib/pasteSecurity";
import { parseReceipt } from "../lib/agentReader";

const id = "demo_01-A";
const url = location.origin + "/p/" + id;
const request = vi.fn();
const button = (name: string) => screen.getByRole("button", { name });
const paste = (text: string) =>
  fireEvent.paste(screen.getByRole("textbox"), {
    clipboardData: { getData: () => text },
  });
beforeEach(() => vi.stubGlobal("fetch", request));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  request.mockReset();
});

it("keeps the receipt local until a deliberate read and treats content as text", async () => {
  const key = generateEncryptionKey();
  const content = "<img src=x> Review the draft";
  request.mockResolvedValue(Response.json({ id, content }));
  render(<AgentWorkspace onCompose={vi.fn()} />);
  paste(agentReceipt(url, key));
  expect(screen.getByText(/AES-256-GCM/)).toBeVisible();
  expect(document.body.innerHTML.includes(key)).toBe(false);
  expect(button("Read paste")).toHaveAccessibleDescription(
    /consume a one-time paste/,
  );
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(button("Read paste"));
  expect(await screen.findByText(content)).toBeVisible();
  expect(document.querySelector("img")).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  const [path, options] = request.mock.calls[0];
  expect(path).toBe("/api/pastes/" + id);
  expect(options).toMatchObject({
    mode: "same-origin",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  expect(Object.keys(options.headers)).toEqual(["X-Paste-Key"]);
  expect(options.headers["X-Paste-Key"] === key).toBe(true);
  expect(button("Read paste")).toBeDisabled();
  fireEvent.click(button("Clear"));
  expect(screen.queryByText(content)).toBeNull();
});

it("rejects malformed, ambiguous and off-site receipts without making a request", () => {
  const key = generateEncryptionKey();
  const base = JSON.parse(agentReceipt(url, key));
  render(<AgentWorkspace onCompose={vi.fn()} />);
  paste("{");
  expect(screen.getByRole("alert")).toHaveTextContent("Invalid receipt");
  for (const change of [
    { copypaste: "1" },
    { copypaste: 2 },
    { algorithm: "none" },
    { key: undefined },
    { headers: undefined },
    { headers: { "X-Paste-Key": generateEncryptionKey() } },
    { headers: { ...base.headers, extra: "ignored" } },
    { url: url + "#fragment" },
    { get: base.get + "?extra" },
    { url: "https://example.invalid/p/" + id },
    { get: "https://example.invalid/api/pastes/" + id },
    { extra: true },
    { key: key + "\n", headers: { "X-Paste-Key": key + "\n" } },
  ]) {
    paste(JSON.stringify({ ...base, ...change }));
    expect(button("Read paste")).toBeDisabled();
  }
  for (const bad of ["..", "%2F", "a/b", "a".repeat(129), ""]) {
    expect(
      parseReceipt(
        JSON.stringify({
          ...base,
          id: bad,
          url: location.origin + "/p/" + bad,
          get: location.origin + "/api/pastes/" + bad,
        }),
      ) === null,
    ).toBe(true);
  }
  expect(request).not.toHaveBeenCalled();
});

it.each([
  [401, /requires a key/],
  [403, /rejected/],
  [404, /expired/],
  [410, /expired/],
  [429, /Too many/],
  [500, /failed/],
] as const)(
  "handles status %i without reflecting the server response",
  async (status, message) => {
    request.mockResolvedValue(new Response("internal details", { status }));
    render(<AgentWorkspace onCompose={vi.fn()} />);
    paste(agentReceipt(url));
    fireEvent.click(button("Read paste"));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByText("internal details")).toBeNull();
    expect(request.mock.calls[0][1].headers).toEqual({});
  },
);

it("aborts an outstanding read on navigation", () => {
  request.mockReturnValue(new Promise(() => {}));
  const { unmount } = render(<AgentWorkspace onCompose={vi.fn()} />);
  paste(agentReceipt(url, generateEncryptionKey(), "chacha20_poly1305"));
  fireEvent.click(button("Read paste"));
  unmount();
  expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
});

it("prepares a draft and copies only the selected client example", async () => {
  const onCompose = vi.fn();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  render(<AgentWorkspace onCompose={onCompose} />);
  fireEvent.click(button("Prepare agent paste"));
  expect(onCompose).toHaveBeenCalledOnce();
  fireEvent.click(button("Copy example"));
  await screen.findByText("Copied");
  expect(JSON.parse(writeText.mock.calls[0][0]).mcpServers.copypaste.url).toBe(
    location.origin + "/mcp",
  );
  fireEvent.keyDown(screen.getByRole("tab", { name: "MCP" }), {
    key: "ArrowRight",
  });
  expect(screen.getByRole("tab", { name: "CLI" })).toHaveFocus();
  expect(
    screen.getByText(/public site cannot open local receipts/),
  ).toBeVisible();
  fireEvent.click(button("Copy example"));
  await screen.findByText("Copied");
  expect(writeText.mock.calls[1][0]).toContain("--host http://127.0.0.1:8000");
  expect(writeText.mock.calls[1][0]).toContain("--agent --ttl 15m --burn");
  fireEvent.click(screen.getByRole("tab", { name: "HTTP" }));
  writeText.mockRejectedValueOnce(new Error());
  fireEvent.click(button("Copy example"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
  expect(writeText.mock.calls[2][0]).toContain(location.origin + "/api/pastes");
  fireEvent.click(screen.getByRole("tab", { name: "ZK Stdio" }));
  fireEvent.click(button("Copy example"));
  await screen.findByText("Copied");
  expect(JSON.parse(writeText.mock.calls[3][0]).mcpServers.copypaste.command).toBe(
    "copypaste",
  );
  expect(request).not.toHaveBeenCalled();
});

it("redeems a short claim code via POST /api/claim with optional key header", async () => {
  request.mockResolvedValue(Response.json({ id, content: "claimed body" }));
  render(<AgentWorkspace onCompose={vi.fn()} />);
  paste("cp-84k2-m9q7");
  expect(screen.getByText(/CP-84K2-M9Q7/)).toBeVisible();
  fireEvent.change(screen.getByLabelText("Optional encryption key"), {
    target: { value: "my-secret-key" },
  });
  fireEvent.click(button("Read paste"));
  expect(await screen.findByText("claimed body")).toBeVisible();
  const [path, options] = request.mock.calls[0];
  expect(path).toBe("/api/claim");
  expect(options.method).toBe("POST");
  expect(JSON.parse(options.body)).toEqual({ code: "CP-84K2-M9Q7" });
  expect(options.headers["X-Paste-Key"]).toBe("my-secret-key");
});
