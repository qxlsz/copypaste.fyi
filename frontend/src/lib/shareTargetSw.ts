/**
 * Zero-leak PWA POST share-target handoff helpers.
 *
 * The service worker intercepts `POST /share-target`, stores the payload in a
 * private single-use Cache entry, and redirects `303` to `/?shared=1` so
 * shared text NEVER appears in URLs, browser history, or host access logs.
 */

export const SHARE_CACHE_NAME = "copypaste-share-handoff-v1";
export const SHARE_HANDOFF_URL = "/__copypaste_share_handoff__";
export const SHARE_REDIRECT_PATH = "/?shared=1";

export interface ShareHandoffPayload {
  title?: string;
  text?: string;
  url?: string;
  files?: Array<{
    name: string;
    type: string;
    base64: string;
  }>;
}

export const composeSharedText = (payload: Pick<ShareHandoffPayload, "title" | "text" | "url">): string => {
  const title = payload.title?.trim();
  const text = payload.text ?? "";
  const url = payload.url?.trim();
  const body = text.trim();
  const parts: string[] = [];
  const firstLine = body.split(/\r?\n/u, 1)[0];
  if (title && title !== firstLine && (!url || firstLine !== `${title} ${url}`)) {
    parts.push(title);
  }
  if (body) parts.push(text);
  if (url && url !== title && !body.split(/\s+/u).includes(url)) {
    parts.push(url);
  }
  return parts.join("\n");
};

const encodeFileBase64 = async (file: File): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
};

/**
 * Service-worker handler for `POST /share-target`.
 * Never puts shared text, title, or URL into the redirect Location.
 */
export const handleShareTargetPost = async (
  request: Request,
  cacheStorage: CacheStorage,
): Promise<Response> => {
  const formData = await request.formData();
  const title = typeof formData.get("title") === "string" ? String(formData.get("title")) : undefined;
  const text = typeof formData.get("text") === "string" ? String(formData.get("text")) : undefined;
  const url = typeof formData.get("url") === "string" ? String(formData.get("url")) : undefined;

  const rawFiles = formData.getAll("files");
  const files: NonNullable<ShareHandoffPayload["files"]> = [];
  for (const item of rawFiles) {
    if (item instanceof File && item.size > 0 && item.size <= 4 * 1024 * 1024) {
      files.push({
        name: item.name || "shared-file",
        type: item.type || "text/plain",
        base64: await encodeFileBase64(item),
      });
    }
  }

  const payload: ShareHandoffPayload = {
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(url ? { url } : {}),
    ...(files.length > 0 ? { files } : {}),
  };

  const cache = await cacheStorage.open(SHARE_CACHE_NAME);
  await cache.put(
    SHARE_HANDOFF_URL,
    new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    }),
  );

  const redirectUrl = new URL(SHARE_REDIRECT_PATH, request.url).toString();
  return Response.redirect(redirectUrl, 303);
};

/**
 * Consume and immediately delete any pending POST share-target payload.
 */
export const consumeShareHandoff = async (
  cacheStorage: CacheStorage | undefined = typeof caches !== "undefined" ? caches : undefined,
): Promise<ShareHandoffPayload | null> => {
  if (!cacheStorage) return null;
  try {
    const cache = await cacheStorage.open(SHARE_CACHE_NAME);
    const match = await cache.match(SHARE_HANDOFF_URL);
    if (!match) return null;
    await cache.delete(SHARE_HANDOFF_URL);
    return (await match.json()) as ShareHandoffPayload;
  } catch {
    return null;
  }
};

export const decodeShareFile = (entry: { name: string; type: string; base64: string }): File => {
  const binary = atob(entry.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], entry.name, { type: entry.type });
};
