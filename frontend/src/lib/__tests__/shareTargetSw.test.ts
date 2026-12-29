import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  composeSharedText,
  consumeShareHandoff,
  handleShareTargetPost,
  SHARE_REDIRECT_PATH,
} from "../shareTargetSw";

/** Minimal in-memory CacheStorage stub for testing SW handoff isolation. */
const createMemoryCaches = (): CacheStorage => {
  const buckets = new Map<string, Map<string, Response>>();
  const open = async (name: string): Promise<Cache> => {
    let store = buckets.get(name);
    if (!store) {
      store = new Map();
      buckets.set(name, store);
    }
    return {
      put: async (req: RequestInfo | URL, res: Response) => {
        store!.set(String(req), res.clone());
      },
      match: async (req: RequestInfo | URL) => {
        const hit = store!.get(String(req));
        return hit ? hit.clone() : undefined;
      },
      delete: async (req: RequestInfo | URL) => store!.delete(String(req)),
    } as unknown as Cache;
  };
  return { open } as unknown as CacheStorage;
};

describe("Zero-leak POST PWA Share Target", () => {
  it("declares method POST and multipart/form-data in site.webmanifest", () => {
    const manifestPath = resolve(process.cwd(), "public/site.webmanifest");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      share_target: { action: string; method: string; enctype: string };
    };
    expect(manifest.share_target.action).toBe("/share-target");
    expect(manifest.share_target.method).toBe("POST");
    expect(manifest.share_target.enctype).toBe("multipart/form-data");
  });

  it("intercepts POST /share-target without leaking shared text into any URL and consumes once", async () => {
    const cachesStub = createMemoryCaches();
    const secretText = "top-secret-api-snippet-do-not-log-in-url";
    const form = new FormData();
    form.set("title", "Private note");
    form.set("text", secretText);
    form.set("url", "https://internal.example/doc");

    const request = new Request("https://www.copypaste.fyi/share-target", {
      method: "POST",
      body: form,
    });

    const redirectResponse = await handleShareTargetPost(request, cachesStub);
    expect(redirectResponse.status).toBe(303);
    const location = redirectResponse.headers.get("location") ?? "";
    expect(location).toContain(SHARE_REDIRECT_PATH);
    expect(location).not.toContain(secretText);
    expect(location).not.toContain("Private note");
    expect(location).not.toContain("internal.example");

    // First consumption delivers full payload and immediately deletes it.
    const handoff = await consumeShareHandoff(cachesStub);
    expect(handoff).not.toBeNull();
    expect(composeSharedText(handoff!)).toBe(
      "Private note\ntop-secret-api-snippet-do-not-log-in-url\nhttps://internal.example/doc",
    );

    // Second consumption returns null (single-use).
    expect(await consumeShareHandoff(cachesStub)).toBeNull();
  });
});
