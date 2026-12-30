import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build, type Plugin, type ResolvedConfig } from "vite";

import { sharePageConfig, type VercelConfig } from "../src/server/sharePageConfig.ts";

/** Bundles the /p/{id} renderer with the built shell for middleware.ts to load. */
export const buildSharePage = (apiBase: string | undefined): Plugin => {
  let config: ResolvedConfig;
  return {
    name: "build-share-page",
    apply: "build",
    configResolved(resolved) {
      config = resolved;
    },
    async writeBundle() {
      const { root } = config;
      const shell = readFileSync(join(resolve(root, config.build.outDir), "index.html"), "utf8");
      const vercel = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8")) as VercelConfig;

      await build({
        configFile: false,
        root,
        mode: "production",
        logLevel: "warn",
        publicDir: false,
        define: {
          __SHARE_PAGE_CONFIG__: JSON.stringify(sharePageConfig(shell, vercel, apiBase)),
        },
        build: {
          ssr: "ssr/entry.ts",
          outDir: "ssr",
          emptyOutDir: false,
          copyPublicDir: false,
          rolldownOptions: { output: { format: "es", entryFileNames: "share-page.generated.js" } },
        },
      });
    },
  };
};
