import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:44173";

export default defineConfig({
  testDir: "./tests",
  use: { baseURL },
  webServer: {
    command: "npm run preview -- --host 127.0.0.1 --port 44173 --strictPort",
    url: baseURL,
  },
});
