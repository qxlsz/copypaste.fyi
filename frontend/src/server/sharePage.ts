import { isZkEnvelope } from "../crypto/zk";
import { formatCountdown } from "../lib/countdown";
import { isUnifiedDiff } from "../lib/diff";
import { formatLabel } from "../lib/formatLabel";
import { quipFor } from "../lib/lostQuips";
import { isSafeImageEntry, parseMultiFileBundle } from "../lib/multiFile";
import { SHARE_CONTENT_ID, SHARE_SEED_ID, type ShareSeed } from "../lib/shareSeed";
import type { SharePageConfig } from "./sharePageConfig";
import type { PasteViewResponse } from "./types";

const ROOT = '<div id="root"></div>';
const SHARE_PATH = /^\/p\/([A-Za-z0-9_-]{1,128})$/u;
const TIMEOUT_MS = 5_000;
// Vercel Functions cap buffered response bodies at 4.5 MB.
const MAX_BUFFERED_BYTES = 4_000_000;
const STREAM_CHUNK_BYTES = 256 * 1024;

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/gu, (char) => ESCAPES[char]);

// The HTML parser drops one newline directly after <pre>.
const pre = (text: string, attrs = "") => `<pre${attrs} class="whitespace-pre-wrap break-words text-[13px] leading-6">\n${escapeHtml(text)}</pre>`;

const page = (main: string) =>
  `<div class="app-shell flex h-dvh flex-col overflow-hidden bg-background text-text" data-share-page>` +
  `<header class="shrink-0 pt-[env(safe-area-inset-top)]"><div class="app-header">` +
  `<a href="/" class="inline-flex items-center text-text" aria-label="copypaste.fyi home">` +
  `<span class="wordmark"><svg viewBox="0 0 29 29" fill="none" class="size-6" aria-hidden="true">` +
  `<path d="M12 7H9a6 6 0 0 0 0 12h3M16 24V7h4a6 6 0 0 1 0 12h-4" stroke="currentColor" stroke-width="3.5"/></svg>` +
  `<span>copypaste<span class="text-muted-foreground">.fyi</span></span></span></a>` +
  `<nav aria-label="Workspace" class="workspace-nav"><a href="/">Paste</a><a href="/#agents">Agents</a></nav>` +
  `</div></header>\n` +
  `<main class="flex min-h-0 flex-1 flex-col overflow-hidden">${main}</main>\n</div>`;

const notice = (title: string, body: string, noScript?: string) =>
  page(
    `<section class="flex min-h-0 flex-1 flex-col items-center justify-center px-6">` +
      `<div class="w-full max-w-sm space-y-4">` +
      `<h1 class="text-2xl font-medium tracking-tight text-text">${escapeHtml(title)}</h1>\n` +
      `<p class="text-sm leading-relaxed text-muted-foreground">${escapeHtml(body)}</p>\n` +
      (noScript
        ? `<noscript><p class="mb-4 break-words text-sm leading-relaxed text-muted-foreground">${escapeHtml(noScript)}</p></noscript>\n`
        : "") +
      `<a href="/" class="inline-flex h-11 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground">New paste</a>` +
      `</div></section>`,
  );

const serializeSeed = (seed: ShareSeed) =>
  `<script type="application/json" id="${SHARE_SEED_ID}">${JSON.stringify(seed).replace(/</gu, "\\u003c")}</script>`;

const renderPaste = (id: string, paste: PasteViewResponse) => {
  const { content, ...meta } = paste;
  if (paste.zeroKnowledge || isZkEnvelope(content)) {
    return {
      html: notice(
        "Encrypted paste",
        "This paste is decrypted in your browser with the key from the full link.",
        "Open the full link in a browser with JavaScript enabled.",
      ),
      seed: serializeSeed({ id, paste }),
    };
  }

  const bundle = parseMultiFileBundle(content, paste.contentType);
  // Browsers rewrite carriage returns and NUL bytes while parsing HTML.
  const reusable = !bundle && !content.includes("\r") && !content.includes("\0");
  const title = bundle
    ? `${bundle.files.length} file${bundle.files.length === 1 ? "" : "s"}`
    : isUnifiedDiff(content)
      ? "Unified diff"
      : "Shared paste";
  const body = bundle
    ? bundle.files
        .map(
          (file) =>
            `<section class="mb-6"><h2 class="mb-2 font-semibold">${escapeHtml(file.name)}</h2>\n` +
            (isSafeImageEntry(file)
              ? `<img src="data:${file.mimeType};base64,${file.content}" alt="${escapeHtml(file.name)}"/>`
              : pre(file.content)) +
            `</section>\n`,
        )
        .join("")
    : pre(content, ` id="${SHARE_CONTENT_ID}"`);
  const expiry = paste.expiresAt
    ? `expires in ${formatCountdown(paste.expiresAt * 1000 - Date.now())}`
    : "no expiry";

  return {
    html: page(
      `<article class="workspace"><div class="workspace-heading gap-3 min-h-11"><h1>${title}</h1></div>\n` +
        `<div class="sheet"><div class="min-h-0 flex-1 overflow-auto py-2 font-mono text-[13px] leading-6 text-text">${body}</div>\n` +
        `<footer class="reader-tools"><div class="toolbar flex-wrap text-muted-foreground">` +
        `<span class="text-text">${escapeHtml(formatLabel(paste.format))}</span>` +
        `<span aria-hidden="true">·</span><span>${escapeHtml(expiry)}</span></div>\n` +
        `<div class="reader-actions"><a href="/raw/${id}" class="tool" rel="noopener noreferrer">Raw</a></div>` +
        `</footer></div></article>`,
    ),
    seed: serializeSeed({ id, paste: reusable ? meta : paste }),
  };
};

const renderError = (id: string, status: number, code: unknown) => {
  if (status === 404 && (code === "paste_not_found" || code === "not_found")) {
    return {
      status,
      html: notice(
        quipFor(id),
        "Paste not found. Missing, burned, and expired links look the same on purpose.",
      ),
    };
  }
  // Like the backend's own /p route, gated pastes answer 200 with a notice.
  if (status === 409 && (code === "read_once" || code === "read_once_with_key")) {
    return {
      status: 200,
      html: notice(
        "One-time paste",
        "After you open this paste, the link stops working. It has not been opened.",
        "Open this link in a browser with JavaScript enabled to confirm the read.",
      ),
    };
  }
  if (status === 401 && code === "key_required") {
    return {
      status: 200,
      html: notice(
        "Encrypted paste",
        "Ask the sender for the separate key. The server uses it to decrypt this paste.",
        `Open this link in a browser with JavaScript enabled, or request /raw/${id} with the key in the X-Paste-Key header.`,
      ),
    };
  }
  if (status === 423 && (code === "time_locked" || code === "time_lock_elapsed")) {
    return {
      status,
      html: notice(
        "Paste unavailable",
        code === "time_locked"
          ? "This paste is not yet available."
          : "This paste's access window has closed.",
      ),
    };
  }
  if (status === 403 && code === "tor_only") {
    return {
      status,
      html: notice("Paste unavailable", "This paste is only accessible via its Tor onion address."),
    };
  }
  return undefined;
};

const isPublicPaste = (value: unknown): value is PasteViewResponse => {
  const paste = value as Partial<PasteViewResponse> | null;
  return (
    typeof paste?.id === "string" &&
    typeof paste.content === "string" &&
    typeof paste.format === "string" &&
    paste.burnAfterReading === false &&
    paste.encryption?.requiresKey === false &&
    !paste.torAccessOnly
  );
};

const toBody = (bytes: Uint8Array<ArrayBuffer>): BodyInit => {
  if (bytes.byteLength <= MAX_BUFFERED_BYTES) return bytes;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(bytes.subarray(offset, offset + STREAM_CHUNK_BYTES));
      offset += STREAM_CHUNK_BYTES;
      if (offset >= bytes.byteLength) controller.close();
    },
  });
};

/** Returns a handler for /p/{id}. `undefined` falls through to the static app shell. */
export const createSharePageHandler = ({ shell, apiBase, headers }: SharePageConfig) => {
  if (!shell.includes(ROOT) || !shell.includes("</head>")) {
    throw new Error("Unexpected index.html layout");
  }
  // The shell's canonical URL and structured data describe the home page.
  const [head, tail] = shell
    .replace(/<link rel="canonical"[^>]*>/u, "")
    .replace(/<meta property="og:url"[^>]*>/u, "")
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/u, "")
    .replace(
      "</head>",
      '<meta name="robots" content="noindex, nofollow, noarchive, nosnippet" /></head>',
    )
    .split(ROOT);
  const encoder = new TextEncoder();

  const respond = (method: string, status: number, html: string, seed = "") => {
    const build = (extra: string) =>
      encoder.encode(`${head}<div id="root">${html}</div>${extra}${tail}`);
    let bytes = build(seed);
    if (seed && bytes.byteLength > MAX_BUFFERED_BYTES) bytes = build("");
    return new Response(method === "HEAD" ? null : toBody(bytes), {
      status,
      headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
    });
  };

  return async (request: Request): Promise<Response | undefined> => {
    const { method } = request;
    if (method !== "GET" && method !== "HEAD") return undefined;
    const id = SHARE_PATH.exec(new URL(request.url).pathname)?.[1];
    if (!id) return undefined;

    try {
      // Only the user agent is forwarded, for aggregate read metrics. Keys,
      // cookies, and credentials stay with the caller.
      const response = await fetch(`${apiBase}/pastes/${id}/preview`, {
        headers: {
          Accept: "application/json",
          "X-Requested-With": "XMLHttpRequest",
          "User-Agent": request.headers.get("user-agent") ?? "",
        },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const data: unknown = await response.json();
      if (response.status === 200) {
        if (!isPublicPaste(data)) return undefined;
        // The server's parsed copy of a bundle duplicates `content`.
        const paste = { ...data } as PasteViewResponse & { bundle?: unknown };
        delete paste.bundle;
        const { html, seed } = renderPaste(id, paste);
        return respond(method, 200, html, seed);
      }
      const error = renderError(id, response.status, (data as { code?: unknown } | null)?.code);
      return error && respond(method, error.status, error.html);
    } catch {
      // Rate limits, timeouts, and outages leave loading to the browser.
      return undefined;
    }
  };
};
