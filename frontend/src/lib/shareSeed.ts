import type { PasteViewResponse } from "../server/types";

// Contract between the server-rendered share page and the React app.
export const SHARE_SEED_ID = "share-page-data";
export const SHARE_CONTENT_ID = "share-page-content";

export interface ShareSeed {
  /** ID from the request path. */
  id: string;
  /** `content` is omitted when it can be read back from the rendered text. */
  paste: Omit<PasteViewResponse, "content"> & { content?: string };
}

let seed: { id: string; paste: PasteViewResponse } | undefined;

/** Move the server-provided preview out of the DOM. Call before React mounts. */
export const captureShareSeed = (doc: Document = document): void => {
  seed = undefined;
  const node = doc.getElementById(SHARE_SEED_ID);
  if (!node) return;
  node.remove();
  try {
    const { id, paste } = JSON.parse(node.textContent ?? "") as ShareSeed;
    const content = paste.content ?? doc.getElementById(SHARE_CONTENT_ID)?.textContent;
    if (typeof id === "string" && typeof content === "string") {
      seed = { id, paste: { ...paste, content } };
    }
  } catch {
    // The page fetches the preview itself when the seed is unusable.
  }
};

export const peekShareSeed = (id: string | undefined): PasteViewResponse | undefined =>
  seed && seed.id === id ? seed.paste : undefined;

export const dropShareSeed = (): void => {
  seed = undefined;
};
