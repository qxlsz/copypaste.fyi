import { useEffect, useState } from "react";
import { ApiError, fetchStatsSummary, fetchTraffic } from "../api/client";
import type { StatsSummary } from "../api/types";

const interval = 15_000;
const windowMs = 300_000;
type Reading = Awaited<ReturnType<typeof fetchTraffic>> & { at: number };

function append(history: Reading[], next: Reading) {
  const last = history.at(-1);
  // Never bridge restarts, suspended tabs or missed polls with invented bins.
  if (
    !last ||
    last.startedAt !== next.startedAt ||
    next.pageviews < last.pageviews ||
    next.at <= last.at ||
    next.at - last.at >= 2 * interval
  )
    return [next];
  return [
    ...history.filter((point) => next.at - point.at <= windowMs),
    next,
  ].slice(-21);
}

export function useTraffic(token: string, onDenied: () => void) {
  const [history, setHistory] = useState<Reading[]>([]);
  const [snapshot, setSnapshot] = useState<{
    data: StatsSummary;
    at: number;
  }>();
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    let timer: number;
    let pending: AbortController | undefined;
    let failures = 0;
    let summaryDue = 0;
    let summaryFailures = 0;
    let baseline = true;
    let denied = false;

    function stop() {
      window.clearTimeout(timer);
      pending?.abort();
      pending = undefined;
      baseline = true;
    }

    async function poll() {
      if (pending || denied || paused || document.hidden || !navigator.onLine)
        return;
      pending = new AbortController();
      const { signal } = pending;
      const start = Date.now();
      let trafficOk = false;
      try {
        const counters = await fetchTraffic(token, signal);
        if (signal.aborted) return;
        const point = { ...counters, at: Date.now() };
        if (baseline) setHistory([point]);
        else setHistory((previous) => append(previous, point));
        baseline = false;
        setResuming(false);
        setFailed(false);
        trafficOk = true;
        failures = 0;
        // The paste inventory can be expensive. Only request it after access
        // succeeds and refresh it much less often than the process counter.
        if (start >= summaryDue) {
          const data = await fetchStatsSummary(token, signal);
          if (signal.aborted) return;
          setSnapshot({ data, at: Date.now() });
          setSummaryFailed(false);
          summaryDue = start + windowMs;
          summaryFailures = 0;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (
          error instanceof ApiError &&
          (error.status === 401 || error.status === 403)
        ) {
          denied = true;
          onDenied();
          return;
        }
        if (trafficOk) {
          setSummaryFailed(true);
          summaryDue =
            Date.now() + interval * 2 ** Math.min(++summaryFailures, 3);
        } else {
          baseline = true;
          setFailed(true);
          failures++;
        }
      } finally {
        if (!signal.aborted && !denied) {
          setResuming(false);
          pending = undefined;
          const delay = interval * 2 ** Math.min(failures, 3);
          timer = window.setTimeout(
            poll,
            failures ? delay : Math.max(1000, delay - (Date.now() - start)),
          );
        }
      }
    }

    function sync() {
      setOffline(!navigator.onLine);
      if (document.hidden || !navigator.onLine) stop();
      else if (!pending && baseline && !paused) {
        setResuming(true);
        window.clearTimeout(timer);
        // Coalesce mount/replay and simultaneous resume notifications.
        timer = window.setTimeout(poll, 0);
      }
    }

    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, [token, onDenied, paused]);

  return {
    history,
    snapshot,
    summaryFailed,
    failed,
    offline,
    resuming,
    paused,
    setPaused,
  };
}
