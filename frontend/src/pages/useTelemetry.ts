import { useEffect, useState } from "react";
import { ApiError } from "../api/client";
import {
  StreamUnsupportedError,
  fetchTelemetrySnapshot,
  fetchWindowMetrics,
  streamTelemetry,
  type AggregateMetricsSummary,
  type DurableWindow,
  type TelemetrySnapshot,
  type TelemetryWindow,
} from "../api/statsClient";

export type StreamMode =
  | "connecting"
  | "live"
  | "fallback"
  | "reconnecting"
  | "paused"
  | "offline";

const BASE_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
const FALLBACK_POLL_MS = 10_000;

export function useTelemetry(token: string, onDenied: () => void) {
  const [snapshot, setSnapshot] = useState<TelemetrySnapshot | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [mode, setMode] = useState<StreamMode>(() =>
    navigator.onLine ? "connecting" : "offline",
  );
  const [paused, setPaused] = useState(false);
  const [window, setWindow] = useState<TelemetryWindow>("live");
  const [windowMetrics, setWindowMetrics] = useState<
    Partial<Record<DurableWindow, AggregateMetricsSummary>>
  >({});
  const [failedWindow, setFailedWindow] = useState<DurableWindow | null>(null);

  // Header-authenticated fetch() SSE lifecycle with automatic fallback,
  // exponential backoff, and zero traffic when paused / hidden / offline.
  useEffect(() => {
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let useFallback = false;
    let denied = false;
    let disposed = false;

    const stop = () => {
      if (timer !== undefined) {
        globalThis.clearTimeout(timer);
        timer = undefined;
      }
      controller?.abort();
      controller = undefined;
    };

    const scheduleReconnect = (delayMs: number) => {
      if (disposed || denied || paused || document.hidden || !navigator.onLine) {
        return;
      }
      timer = globalThis.setTimeout(() => {
        timer = undefined;
        void connect();
      }, delayMs);
    };

    const pollOnce = async (signal: AbortSignal) => {
      try {
        const next = await fetchTelemetrySnapshot(token, signal);
        if (signal.aborted || disposed) return;
        failures = 0;
        setSnapshot(next);
        setLastUpdatedAt(Date.now());
        setMode("fallback");
        scheduleReconnect(FALLBACK_POLL_MS);
      } catch (error) {
        if (signal.aborted || disposed) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          denied = true;
          stop();
          onDenied();
          return;
        }
        failures += 1;
        setMode("reconnecting");
        const delay = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(failures - 1, 4));
        scheduleReconnect(delay);
      }
    };

    const connect = async () => {
      if (disposed || denied) return;
      if (!navigator.onLine) {
        stop();
        setMode("offline");
        return;
      }
      if (paused) {
        stop();
        setMode("paused");
        return;
      }
      if (document.hidden) {
        stop();
        return;
      }
      if (controller) return;

      const current = new AbortController();
      controller = current;
      const { signal } = current;

      if (useFallback) {
        await pollOnce(signal);
        if (controller === current) controller = undefined;
        return;
      }

      try {
        await streamTelemetry(token, signal, {
          onOpen: () => {
            if (!signal.aborted && !disposed) {
              failures = 0;
              setMode("live");
            }
          },
          onSnapshot: (next) => {
            if (!signal.aborted && !disposed) {
              failures = 0;
              setSnapshot(next);
              setLastUpdatedAt(Date.now());
              setMode("live");
            }
          },
        });
        if (controller === current) controller = undefined;
        if (!signal.aborted && !disposed && !denied && !paused) {
          // Stream closed cleanly by server/proxy — reconnect with backoff.
          failures += 1;
          setMode("reconnecting");
          const delay = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(failures - 1, 4));
          scheduleReconnect(delay);
        }
      } catch (error) {
        if (controller === current) controller = undefined;
        if (signal.aborted || disposed) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          denied = true;
          stop();
          onDenied();
          return;
        }
        if (error instanceof StreamUnsupportedError) {
          useFallback = true;
          const fallbackCtrl = new AbortController();
          controller = fallbackCtrl;
          await pollOnce(fallbackCtrl.signal);
          if (controller === fallbackCtrl) controller = undefined;
          return;
        }
        failures += 1;
        setMode("reconnecting");
        const delay = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(failures - 1, 4));
        scheduleReconnect(delay);
      }
    };

    const sync = () => {
      if (disposed || denied) return;
      if (!navigator.onLine) {
        stop();
        setMode("offline");
        return;
      }
      if (paused) {
        stop();
        setMode("paused");
        return;
      }
      if (document.hidden) {
        stop();
        return;
      }
      if (!controller && timer === undefined) {
        setMode((prev) => (prev === "live" || prev === "fallback" ? prev : "connecting"));
        timer = globalThis.setTimeout(() => {
          timer = undefined;
          void connect();
        }, 0);
      }
    };

    sync();
    document.addEventListener("visibilitychange", sync);
    globalThis.addEventListener("online", sync);
    globalThis.addEventListener("offline", sync);

    return () => {
      disposed = true;
      stop();
      document.removeEventListener("visibilitychange", sync);
      globalThis.removeEventListener("online", sync);
      globalThis.removeEventListener("offline", sync);
    };
  }, [token, onDenied, paused]);

  // Fetch durable SQLite aggregate metrics only when a durable window (1h/24h/7d)
  // is selected AND operator access has already been confirmed by the stream.
  const accessConfirmed = snapshot !== null;
  const snapshotTimestamp = snapshot?.timestamp ?? 0;

  useEffect(() => {
    if (window === "live" || !accessConfirmed || paused || !navigator.onLine) {
      return;
    }

    const controller = new AbortController();

    void fetchWindowMetrics(window, token, controller.signal)
      .then((metrics) => {
        if (controller.signal.aborted) return;
        setWindowMetrics((prev) => ({ ...prev, [window]: metrics }));
        setFailedWindow((prev) => (prev === window ? null : prev));
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          onDenied();
          return;
        }
        setFailedWindow(window);
      });

    return () => {
      controller.abort();
    };
  }, [window, token, onDenied, accessConfirmed, paused, snapshotTimestamp]);

  const activeWindowMetrics = window === "live" ? null : (windowMetrics[window] ?? null);
  const windowError = window !== "live" && failedWindow === window;
  const windowLoading =
    window !== "live" &&
    accessConfirmed &&
    !paused &&
    activeWindowMetrics === null &&
    !windowError;

  return {
    snapshot,
    lastUpdatedAt,
    mode,
    paused,
    setPaused,
    window,
    setWindow,
    activeWindowMetrics,
    windowLoading,
    windowError,
  };
}
