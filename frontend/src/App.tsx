import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Suspense, lazy, useEffect, useState } from "react";
import { BrowserRouter, Route, Routes, useLocation } from "react-router-dom";
import { Toaster } from "sonner";

import { ErrorBoundary } from "./components/ErrorBoundary";
import { Layout } from "./components/Layout";
import { PasteFormPage } from "./pages/PasteForm";
import { loadedPasteView, loadPasteView } from "./lib/pasteViewLoader";
import { collectVisit } from "./lib/traffic";
import { enableCreateChallenge, fetchAuthProviders } from "./api/client";

import { ThemeProvider } from "./theme/ThemeProvider";
import { useTheme } from "./theme/ThemeContext";

// Route-level code splitting: heavy dependencies (Mermaid in About, d3 in
// Stats) stay out of the initial bundle. The composer stays eager so the
// primary flow paints immediately.
const LazyPasteViewPage = lazy(loadPasteView);
const PasteViewPage = () => {
  const [Page] = useState(() => loadedPasteView() ?? LazyPasteViewPage);
  return <Page />;
};
const StreamViewPage = lazy(() =>
  import("./pages/StreamView").then((m) => ({ default: m.StreamViewPage })),
);
const StatsPage = lazy(() => import("./pages/Stats").then((m) => ({ default: m.StatsPage })));
const DashboardPage = lazy(() =>
  import("./pages/Dashboard").then((m) => ({ default: m.DashboardPage })),
);
const LoginPage = lazy(() => import("./pages/Login").then((m) => ({ default: m.LoginPage })));
const AboutPage = lazy(() => import("./pages/About").then((m) => ({ default: m.AboutPage })));
const NotFoundPage = lazy(() =>
  import("./pages/NotFound").then((m) => ({ default: m.NotFoundPage })),
);

const TrafficBeacon = () => {
  const location = useLocation();
  useEffect(() => {
    collectVisit(location.pathname);
  }, [location.pathname]);
  useEffect(() => {
    void fetchAuthProviders().then((providers) => {
      enableCreateChallenge(Boolean(providers?.challenge));
    });
  }, []);
  return null;
};

const RouteFallback = () => (
  <div
    className="flex min-h-[40vh] items-center justify-center"
    role="status"
    aria-label="Loading page"
  >
    <span className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-accent" />
  </div>
);

export function App() {
  return (
    <>
      <TrafficBeacon />
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/" element={<Layout />}>
            <Route index element={<PasteFormPage />} />
            <Route
              path="p/:id"
              element={
                <ErrorBoundary>
                  <PasteViewPage />
                </ErrorBoundary>
              }
            />
            <Route
              path="s/:id"
              element={
                <ErrorBoundary>
                  <StreamViewPage />
                </ErrorBoundary>
              }
            />
            <Route path="dashboard" element={<DashboardPage />} />
            <Route path="stats" element={<StatsPage />} />
            <Route path="about" element={<AboutPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
      </Suspense>
    </>
  );
}

const ThemedToaster = () => {
  const { theme } = useTheme();
  return <Toaster richColors closeButton position="top-center" theme={theme} />;
};

export default function AppWithProviders() {
  const [queryClient] = useState(() => new QueryClient());

  return (
    <BrowserRouter>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <App />
          <ThemedToaster />
        </ThemeProvider>
      </QueryClientProvider>
    </BrowserRouter>
  );
}
