import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { loadPasteView } from "./lib/pasteViewLoader.ts";
import { captureShareSeed } from "./lib/shareSeed.ts";

const root = document.getElementById("root")!;
const mount = () =>
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );

captureShareSeed();
if (root.querySelector("[data-share-page]")) {
  // Keep the server-rendered paste visible until its page code is ready.
  void loadPasteView().then(mount, mount);
} else {
  mount();
}

if (typeof window !== "undefined" && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      /* Service worker registration is optional; fallback remains active. */
    });
  });
}
