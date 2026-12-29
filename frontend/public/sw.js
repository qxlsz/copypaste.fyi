// Zero-leak PWA POST Share Target service worker.
// Intercepts same-origin `POST /share-target`, stores the shared payload in a
// private single-use Cache entry, and redirects 303 to `/?shared=1` without
// ever placing shared text in a URL or sending it to the network.

const SHARE_CACHE_NAME = "copypaste-share-handoff-v1";
const SHARE_HANDOFF_URL = "/__copypaste_share_handoff__";
const MAX_SHARED_FILE_BYTES = 4 * 1024 * 1024;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

async function encodeFileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

async function handleSharePost(request) {
  const formData = await request.formData();
  const title = typeof formData.get("title") === "string" ? String(formData.get("title")) : "";
  const text = typeof formData.get("text") === "string" ? String(formData.get("text")) : "";
  const url = typeof formData.get("url") === "string" ? String(formData.get("url")) : "";

  const files = [];
  for (const item of formData.getAll("files")) {
    if (item && typeof item.arrayBuffer === "function" && item.size > 0 && item.size <= MAX_SHARED_FILE_BYTES) {
      files.push({
        name: item.name || "shared-file",
        type: item.type || "text/plain",
        base64: await encodeFileBase64(item),
      });
    }
  }

  const payload = {};
  if (title) payload.title = title;
  if (text) payload.text = text;
  if (url) payload.url = url;
  if (files.length > 0) payload.files = files;

  const cache = await caches.open(SHARE_CACHE_NAME);
  await cache.put(
    SHARE_HANDOFF_URL,
    new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    }),
  );

  const redirectUrl = new URL("/?shared=1", request.url).toString();
  return Response.redirect(redirectUrl, 303);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "POST") return;
  const reqUrl = new URL(request.url);
  if (reqUrl.origin !== self.location.origin) return;
  if (reqUrl.pathname !== "/share-target") return;

  event.respondWith(
    handleSharePost(request).catch(() => Response.redirect("/", 303)),
  );
});
