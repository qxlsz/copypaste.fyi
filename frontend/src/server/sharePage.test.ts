import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptZeroKnowledge } from "../crypto/zk";
import { serializeMultiFileBundle } from "../lib/multiFile";
import { SHARE_CONTENT_ID, captureShareSeed, dropShareSeed, peekShareSeed } from "../lib/shareSeed";
import { createSharePageHandler } from "./sharePage";
import { sharePageConfig, type VercelConfig } from "./sharePageConfig";
import type { PasteViewResponse } from "./types";

const read = (file: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../..", file), "utf8");
const vercel = JSON.parse(read("vercel.json")) as VercelConfig;
const config = sharePageConfig(read("index.html"), vercel, "/api");
const handle = createSharePageHandler(config);

const paste = (overrides: Partial<PasteViewResponse> = {}): PasteViewResponse => ({
  id: "abc",
  format: "plain_text",
  content: "hello from the server",
  createdAt: 1,
  expiresAt: null,
  burnAfterReading: false,
  encryption: { algorithm: "none", requiresKey: false },
  torAccessOnly: false,
  ...overrides,
});

const fetchMock = vi.fn<typeof fetch>();
const reply = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce(Response.json(body, { status }));
const get = (path = "/p/abc", init?: RequestInit) =>
  handle(new Request(`https://www.copypaste.fyi${path}`, init));
const parse = async (response: Response | undefined) =>
  new DOMParser().parseFromString(await response!.text(), "text/html");

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  dropShareSeed();
});

describe("server-rendered share page", () => {
  it("uses the backend and headers configured in vercel.json", () => {
    expect(config.apiBase).toMatch(/^https:\/\/[^/]+\/api$/u);
    expect(sharePageConfig("", vercel, "https://api.example/api/").apiBase).toBe(
      "https://api.example/api",
    );
    expect(config.headers["Content-Security-Policy"]).toContain("default-src 'none'");
    expect(config.headers["Cache-Control"]).toContain("no-store");
    expect(config.headers["X-Robots-Tag"]).toContain("noindex");
  });

  it("puts the paste in the HTML and keeps the app shell", async () => {
    reply(paste());
    const response = await get();
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response?.headers.get("cache-control")).toContain("no-store");
    expect(fetchMock.mock.calls[0][0]).toBe(`${config.apiBase}/pastes/abc/preview`);

    const doc = await parse(response);
    expect(doc.getElementById(SHARE_CONTENT_ID)?.textContent).toBe("hello from the server");
    expect(doc.querySelector('script[type="module"]')).not.toBeNull();
    expect(doc.querySelector('a[href="/raw/abc"]')).not.toBeNull();
    expect(doc.querySelector('link[rel="canonical"]')).toBeNull();
    expect(doc.querySelector('meta[name="robots"]')?.getAttribute("content")).toContain("noindex");
    expect(doc.head.innerHTML).not.toContain("hello from the server");
  });

  it.each([
    '</pre></script><script>alert(1)</script><img src=x onerror="alert(2)">',
    "\n\n  indented &amp; $& $' <!-- done -->\n",
    "windows\r\nlines",
    "",
  ])("escapes content and hands it to the app unchanged: %j", async (content) => {
    reply(paste({ content }));
    const doc = await parse(await get());
    expect(doc.querySelector("#root script, #root img")).toBeNull();
    expect(doc.querySelectorAll("script:not([type])")).toHaveLength(1);
    captureShareSeed(doc);
    expect(peekShareSeed("abc")).toEqual(paste({ content }));
    expect(peekShareSeed("other")).toBeUndefined();
    expect(doc.getElementById("share-page-data")).toBeNull();
  });

  it("renders each file of a bundle", async () => {
    const content = serializeMultiFileBundle([
      { name: "<b>.txt", content: "first file" },
      { name: "pic.png", content: "AAAA", encoding: "base64", mimeType: "image/png" },
    ]);
    reply({ ...paste({ content }), bundle: { files: [] } });
    const doc = await parse(await get());
    expect(doc.querySelector("h1")?.textContent).toBe("2 files");
    expect(doc.querySelector("h2")?.textContent).toBe("<b>.txt");
    expect(doc.querySelector("pre")?.textContent).toBe("first file");
    expect(doc.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    captureShareSeed(doc);
    expect(peekShareSeed("abc")).toEqual(paste({ content }));
  });

  it("never forwards keys or credentials", async () => {
    reply({ code: "key_required", message: "key" }, 401);
    await get("/p/abc?key=secret", {
      headers: {
        "X-Paste-Key": "secret",
        Authorization: "Bearer secret",
        Cookie: "a=secret",
        "User-Agent": "curl/8",
      },
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(JSON.stringify([url, init])).not.toContain("secret");
    expect(new Headers(init?.headers).get("user-agent")).toBe("curl/8");
    expect(init?.redirect).toBe("error");
  });

  it("hides locally encrypted ciphertext from the visible page", async () => {
    const { envelope } = await encryptZeroKnowledge("hidden", "plain_text");
    reply(paste({ content: envelope }));
    const doc = await parse(await get());
    expect(doc.getElementById("root")?.textContent).toContain("Encrypted paste");
    expect(doc.getElementById(SHARE_CONTENT_ID)).toBeNull();
    captureShareSeed(doc);
    expect(peekShareSeed("abc")?.content).toBe(envelope);
  });

  it.each([
    [404, "paste_not_found", 404, "Paste not found"],
    [409, "read_once", 200, "One-time paste"],
    [409, "read_once_with_key", 200, "One-time paste"],
    [401, "key_required", 200, "Encrypted paste"],
    [423, "time_locked", 423, "not yet available"],
    [423, "time_lock_elapsed", 423, "access window has closed"],
    [403, "tor_only", 403, "Tor onion address"],
  ])("maps backend %i %s to a %i page", async (upstream, code, status, text) => {
    reply({ code, message: "upstream" }, upstream);
    const response = await get();
    expect(response?.status).toBe(status);
    expect((await parse(response)).getElementById("root")?.textContent).toContain(text);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls through to the app shell when the backend cannot answer", async () => {
    reply({ code: "too_many_requests" }, 429);
    expect(await get()).toBeUndefined();
    reply({ code: "service_unavailable" }, 503);
    expect(await get()).toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response("<h1>404</h1>", { status: 404 }));
    expect(await get()).toBeUndefined();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await get()).toBeUndefined();
  });

  it("refuses to render content the preview route should withhold", async () => {
    reply(paste({ burnAfterReading: true }));
    expect(await get()).toBeUndefined();
    reply(paste({ encryption: { algorithm: "aes256_gcm", requiresKey: true } }));
    expect(await get()).toBeUndefined();
    reply(paste({ torAccessOnly: true }));
    expect(await get()).toBeUndefined();
    reply(null);
    expect(await get()).toBeUndefined();
  });

  it("ignores other methods and paths, and omits the body for HEAD", async () => {
    expect(await get("/p/abc", { method: "POST" })).toBeUndefined();
    expect(await get("/p/a.b")).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    reply(paste());
    const response = await get("/p/abc", { method: "HEAD" });
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("");
  });

  it("streams oversized pages without the embedded copy", async () => {
    reply(paste({ content: "\r" + "&".repeat(1_000_000) }));
    const html = await (await get())!.text();
    expect(html.length).toBeGreaterThan(5_000_000);
    expect(html).not.toContain("share-page-data");
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
  });
});
