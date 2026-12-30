import { defineConfig, loadEnv, type UserConfig } from "vite";
import react from "@vitejs/plugin-react";
import mkcert from "vite-plugin-mkcert";
import { buildSharePage } from "./ssr/buildSharePage.ts";

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_API_BASE");

  // Only require VITE_API_BASE when actually deploying to Vercel (not local builds)
  if (mode === "production" && !env.VITE_API_BASE && process.env.VERCEL) {
    throw new Error(
      "Missing VITE_API_BASE environment variable for production builds. Configure it in your Vercel project settings.",
    );
  }

  const config: UserConfig = {
    plugins: [react(), buildSharePage(env.VITE_API_BASE)],
    build: {
      sourcemap: false,
      chunkSizeWarningLimit: 1000,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: "monaco", test: /node_modules\/(?:@monaco-editor|monaco-editor)\// },
              { name: "qr", test: /node_modules\/qrcode\// },
              { name: "react", test: /node_modules\/(?:react|react-dom|react-router(?:-dom)?)\// },
            ],
          },
        },
      },
    },
  };

  if (mode === "development") {
    config.plugins?.push(mkcert());
    config.server = {
      host: "127.0.0.1",
      port: 5173,
      proxy: {
        "/api": {
          target: "http://127.0.0.1:8000",
          changeOrigin: true,
        },
        "/raw": {
          target: "http://127.0.0.1:8000",
          changeOrigin: true,
        },
      },
    };
  }

  return config;
});
