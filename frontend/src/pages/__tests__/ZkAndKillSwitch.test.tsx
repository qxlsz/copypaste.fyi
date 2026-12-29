import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { ThemeProvider } from "../../theme/ThemeProvider";
import { PasteFormPage } from "../PasteForm";
import { PasteViewPage } from "../PasteView";
import { decryptZeroKnowledge, encryptZeroKnowledge, parseZkFragment } from "../../crypto/zk";

vi.mock("../../components/editor/MonacoEditor", () => ({
  MonacoEditor: ({
    value,
    onChange,
    readOnly,
  }: {
    value: string;
    onChange?: (next: string) => void;
    readOnly?: boolean;
  }) =>
    readOnly ? (
      <pre data-testid="reader-content">{value}</pre>
    ) : (
      <textarea
        id="content"
        placeholder="Type here"
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
      />
    ),
}));

const LocationProbe = () => {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
      {location.hash}
    </output>
  );
};

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

const normalizeHeaders = (headers?: HeadersInit): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      out[k.toLowerCase()] = v;
    }
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
};

afterEach(() => {
  history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("Zero-knowledge E2EE, secret redaction, and sender kill switch", () => {
  it("never transmits plaintext, passphrase, or #zk key over HTTP in zero-knowledge mode", async () => {
    const requests: RecordedRequest[] = [];
    const secretPlaintext = "TOP_SECRET_ZERO_KNOWLEDGE_PAYLOAD_99421";
    const secretPassphrase = "ultra-private-passphrase-7731";

    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? String(init.body) : "";
      const headers = normalizeHeaders(init?.headers);
      requests.push({ url, method, headers, body });

      if (url === "/api/pastes" && method === "POST") {
        return Response.json({
          id: "zk-demo-01",
          path: "/p/zk-demo-01",
          shareableUrl: "/p/zk-demo-01",
          isLive: false,
          revokeToken: "rev-secret-token-0123456789abcdef",
          zeroKnowledge: true,
        });
      }
      return Response.json({});
    });

    render(
      <BrowserRouter>
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <PasteFormPage />
          </ThemeProvider>
        </QueryClientProvider>
      </BrowserRouter>,
    );

    const editor = screen.getByPlaceholderText(/Type here/);
    fireEvent.change(editor, { target: { value: secretPlaintext } });

    // Enable encryption (defaults to Zero-knowledge E2EE)
    fireEvent.click(screen.getByRole("button", { name: "Encrypt" }));
    const passphraseInput = screen.getByLabelText(/Passphrase \(optional\)/i);
    fireEvent.change(passphraseInput, { target: { value: secretPassphrase } });

    fireEvent.click(screen.getByRole("button", { name: "Get link" }));

    await screen.findByText("Your link is ready");

    const shareInput = screen.getByLabelText("Share link", {
      selector: "input",
    }) as HTMLInputElement;
    const shareUrl = new URL(shareInput.value);
    const fragmentKey = parseZkFragment(shareUrl.hash);
    expect(fragmentKey).toBeTruthy();
    expect(shareUrl.hash).toMatch(/^#zk=v1\./);

    // Proof: ZERO HTTP requests contain the plaintext, passphrase, or fragment key.
    expect(requests.length).toBeGreaterThanOrEqual(1);
    const createReq = requests.find((r) => r.url === "/api/pastes" && r.method === "POST");
    expect(createReq).toBeDefined();

    for (const req of requests) {
      const serialized = JSON.stringify(req);
      expect(serialized).not.toContain(secretPlaintext);
      expect(serialized).not.toContain(secretPassphrase);
      expect(serialized).not.toContain(fragmentKey!);
      expect(req.url).not.toContain("#");
      expect(req.headers["x-paste-key"]).toBeUndefined();
    }

    const postedPayload = JSON.parse(createReq!.body) as {
      content: string;
      format: string;
      zero_knowledge: boolean;
    };
    expect(postedPayload.zero_knowledge).toBe(true);
    expect(postedPayload.format).toBe("plain_text");

    // Verify client-side ciphertext actually decrypts back to the exact plaintext.
    const decrypted = await decryptZeroKnowledge(
      postedPayload.content,
      fragmentKey!,
      secretPassphrase,
    );
    expect(decrypted.text).toBe(secretPlaintext);

    // Proof: neither revokeToken nor fragmentKey is persisted in browser storage.
    expect(JSON.stringify(localStorage)).not.toContain("rev-secret-token");
    expect(JSON.stringify(sessionStorage)).not.toContain("rev-secret-token");
    expect(JSON.stringify(localStorage)).not.toContain(fragmentKey!);
    expect(JSON.stringify(sessionStorage)).not.toContain(fragmentKey!);
  });

  it("offers one-click secret redaction before upload and restores exact text on undo", async () => {
    const fetchSpy = vi.fn(async () => Response.json({}));
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("fetch", fetchSpy);

    render(
      <BrowserRouter>
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <PasteFormPage />
          </ThemeProvider>
        </QueryClientProvider>
      </BrowserRouter>,
    );

    const openAi = "sk-proj-" + "XyZ9876543210abcdefABCDEF0123456";
    const original = `OPENAI_API_KEY=${openAi}\nDB=postgres://dev:mySecretPwd99@localhost/app\nprint("ok")`;
    const editor = screen.getByPlaceholderText(/Type here/) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: original } });

    // Submit is blocked locally with zero network requests
    fireEvent.click(screen.getByRole("button", { name: "Get link" }));
    const alert = await screen.findByRole("alert");
    expect(alert).not.toHaveTextContent(openAi);
    expect(alert).not.toHaveTextContent("mySecretPwd99");
    expect(fetchSpy).not.toHaveBeenCalled();

    // One-click redact masks ONLY sensitive values in place and still sends nothing
    fireEvent.click(screen.getByRole("button", { name: /Redact secrets/i }));
    expect(editor.value).toBe(
      'OPENAI_API_KEY=[REDACTED:OPENAI_KEY]\nDB=postgres://dev:[REDACTED:PASSWORD]@localhost/app\nprint("ok")',
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // Undo restores exact original text byte-for-byte
    fireEvent.click(screen.getByRole("button", { name: /Undo redaction/i }));
    expect(editor.value).toBe(original);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("supports sender kill switch (create -> revoke -> subsequent read returns 404)", async () => {
    const store = new Map<string, { content: string; revokeToken: string }>();
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = normalizeHeaders(init?.headers);

      if (url === "/api/pastes" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content: string };
        const id = "kill-switch-id";
        const revokeToken = "super-secret-revoke-receipt-token";
        store.set(id, { content: body.content, revokeToken });
        return Response.json({
          id,
          path: `/p/${id}`,
          shareableUrl: `/p/${id}`,
          isLive: false,
          revokeToken,
        });
      }

      if (url === "/api/pastes/kill-switch-id" && method === "DELETE") {
        const record = store.get("kill-switch-id");
        if (!record) return new Response(JSON.stringify({ code: "paste_not_found", message: "Not found" }), { status: 404 });
        if (headers["x-revoke-token"] !== record.revokeToken) {
          return new Response(JSON.stringify({ code: "invalid_revoke_token", message: "Forbidden" }), { status: 403 });
        }
        store.delete("kill-switch-id");
        return Response.json({ id: "kill-switch-id", revoked: true });
      }

      if (url === "/api/pastes/kill-switch-id/preview" && method === "GET") {
        const record = store.get("kill-switch-id");
        if (!record) {
          return new Response(JSON.stringify({ code: "paste_not_found", message: "Paste not found" }), { status: 404 });
        }
        return Response.json({
          id: "kill-switch-id",
          format: "plain_text",
          content: record.content,
          createdAt: Math.floor(Date.now() / 1000),
          expiresAt: null,
          burnAfterReading: false,
          encryption: { algorithm: "none", requiresKey: false },
          torAccessOnly: false,
        });
      }

      return new Response("not found", { status: 404 });
    });

    const { unmount } = render(
      <BrowserRouter>
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <PasteFormPage />
          </ThemeProvider>
        </QueryClientProvider>
      </BrowserRouter>,
    );

    const editor = screen.getByPlaceholderText(/Type here/);
    fireEvent.change(editor, { target: { value: "accidental share" } });
    fireEvent.click(screen.getByRole("button", { name: "Get link" }));
    await screen.findByText("Your link is ready");

    // One-step confirm revoke
    fireEvent.click(screen.getByRole("button", { name: /Revoke link/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm revoke/i }));
    await screen.findByText("Paste destroyed");
    expect(store.has("kill-switch-id")).toBe(false);
    unmount();

    // Subsequent reader visit returns 404 LostPaste
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/p/kill-switch-id"]}>
          <Routes>
            <Route path="/p/:id" element={<PasteViewPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByLabelText("Paste not found")).toBeInTheDocument();
  });

  it("decrypts preview-safe one-time ZK paste with passphrase locally without leaking key or passphrase", async () => {
    const encrypted = await encryptZeroKnowledge("burn-after-reading zk secret", "rust", {
      passphrase: "burn-passphrase",
      iterations: 100_000,
    });
    const requests: RecordedRequest[] = [];
    let burned = false;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = normalizeHeaders(init?.headers);
      const body = init?.body ? String(init.body) : "";
      requests.push({ url, method, headers, body });

      if (url === "/api/pastes/zk-burn-1/preview" && method === "GET") {
        return new Response(
          JSON.stringify({ code: "read_once", message: "Confirm this one-time read" }),
          { status: 409 },
        );
      }

      if (url === "/api/pastes/zk-burn-1/read" && method === "POST") {
        if (burned) {
          return new Response(JSON.stringify({ code: "paste_not_found", message: "Not found" }), {
            status: 404,
          });
        }
        burned = true;
        return Response.json({
          id: "zk-burn-1",
          format: "plain_text",
          content: encrypted.envelope,
          createdAt: Math.floor(Date.now() / 1000),
          expiresAt: null,
          burnAfterReading: true,
          zeroKnowledge: true,
          encryption: { algorithm: "none", requiresKey: false },
          torAccessOnly: false,
        });
      }

      return new Response("not found", { status: 404 });
    });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[`/p/zk-burn-1#zk=v1.${encrypted.key}`]}>
          <LocationProbe />
          <Routes>
            <Route path="/p/:id" element={<PasteViewPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Fragment is scrubbed from URL immediately and preview-safe prompt appears before any read
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/p/zk-burn-1"));
    expect(await screen.findByText("One-time paste")).toBeInTheDocument();
    expect(screen.getByText(/Zero-knowledge · decrypts locally/i)).toBeInTheDocument();
    expect(burned).toBe(false);

    // Explicit click fetches opaque ciphertext once
    fireEvent.click(screen.getByRole("button", { name: "Read once" }));
    expect(await screen.findByText("Passphrase required")).toBeInTheDocument();
    expect(burned).toBe(true);

    // Wrong passphrase fails purely locally without making another HTTP call
    const reqCountBeforeUnlock = requests.length;
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "wrong-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Decrypt locally" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not decrypt locally/i);
    expect(requests.length).toBe(reqCountBeforeUnlock);

    // Correct passphrase decrypts locally
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "burn-passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Decrypt locally" }));
    expect(await screen.findByTestId("reader-content")).toHaveTextContent(
      "burn-after-reading zk secret",
    );
    expect(screen.getByText(/Zero-knowledge decrypted locally/i)).toBeInTheDocument();
    expect(screen.getByText("Rust")).toBeInTheDocument();
    expect(requests.length).toBe(reqCountBeforeUnlock);

    // Proof: zero HTTP requests ever contained the fragment key or passphrase
    for (const req of requests) {
      const serialized = JSON.stringify(req);
      expect(serialized).not.toContain(encrypted.key);
      expect(serialized).not.toContain("burn-passphrase");
      expect(req.headers["x-paste-key"]).toBeUndefined();
    }
  });
});
