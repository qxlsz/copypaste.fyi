import type { ComponentType } from "react";

let loaded: ComponentType | undefined;

export const loadPasteView = () =>
  import("../pages/PasteView").then((module) => {
    loaded = module.PasteViewPage;
    return { default: module.PasteViewPage };
  });

/** The loaded page, which renders without the Suspense fallback. */
export const loadedPasteView = (): ComponentType | undefined => loaded;
