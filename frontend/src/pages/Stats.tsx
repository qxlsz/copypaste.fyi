import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { format } from "date-fns";
import type { StatsSummary } from "../api/types";
import type {
  AggregateMetricBucket,
  AggregateMetricsSummary,
  LiveBucketPoint,
  SourceCounts,
  TelemetrySnapshot,
  TelemetryWindow,
} from "../api/statsClient";
import { AreaGroupChart } from "../components/charts/AreaGroupChart";
import { DistributionCard } from "../components/charts/DistributionCard";
import { useTelemetry, type StreamMode } from "./useTelemetry";

const controlBtn =
  "min-h-10 rounded-md border border-border bg-surface px-3 text-xs font-medium text-text hover:bg-muted focus-visible:outline-accent";
const clock = (at: number) => format(at, "HH:mm:ss");
const clockEpoch = (sec: number) => format(sec * 1000, "HH:mm");

const WINDOWS: Array<{ id: TelemetryWindow; label: string }> = [
  { id: "live", label: "Live 5m" },
  { id: "1h", label: "1h" },
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
];

const SOURCE_LABELS: Array<{ key: keyof SourceCounts; label: string }> = [
  { key: "web", label: "Web" },
  { key: "mcp", label: "MCP" },
  { key: "cli", label: "CLI" },
  { key: "api", label: "API" },
  { key: "other", label: "Other" },
];

export const StatsPage = () => {
  // Empty string probes public opt-in with at most one request. Null locks all requests.
  const [token, setToken] = useState<string | null>("");
  const tokenInput = useRef<HTMLInputElement>(null);
  const lock = useCallback(() => setToken(null), []);

  useEffect(() => {
    try {
      sessionStorage.removeItem("copypaste-admin-token");
    } catch {
      /* Storage may be disabled. */
    }
    const leave = () => {
      if (tokenInput.current) tokenInput.current.value = "";
      if (token) lock();
    };
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, [lock, token]);

  if (token !== null) {
    return <StatsContent token={token} onDenied={lock} />;
  }

  return (
    <section className="mx-auto max-w-md space-y-5 pt-4">
      <div className="space-y-1.5">
        <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
          Operator telemetry
        </p>
        <h1 className="text-2xl font-medium tracking-tight text-text">
          Admin only
        </h1>
      </div>
      <p
        role="status"
        className="text-sm leading-relaxed text-muted-foreground"
      >
        Access restricted. Enter an operator token to stream aggregate telemetry.
        Credentials stay in memory and clear automatically when you leave this page.
      </p>
      <form
        className="space-y-3 rounded-lg border border-border bg-surface p-4"
        onSubmit={(event) => {
          event.preventDefault();
          const input = tokenInput.current;
          if (!input) return;
          const value = input.value.trim();
          input.value = "";
          if (value) setToken(value);
        }}
      >
        <input
          ref={tokenInput}
          type="password"
          aria-label="Admin token"
          required
          className="h-11 w-full rounded-md border border-border bg-background px-3 font-mono text-sm text-text"
          placeholder="COPYPASTE_ADMIN_TOKEN"
          autoComplete="off"
        />
        <button
          type="submit"
          className="inline-flex h-11 w-full items-center justify-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground sm:w-auto"
        >
          Unlock
        </button>
      </form>
    </section>
  );
};

function statusLabel(mode: StreamMode, hasSnapshot: boolean): string {
  switch (mode) {
    case "live":
      return "Live SSE";
    case "fallback":
      return "Polling fallback";
    case "paused":
      return "Paused";
    case "offline":
      return "Offline";
    case "reconnecting":
      return hasSnapshot ? "Reconnecting · stale" : "Reconnecting…";
    case "connecting":
    default:
      return hasSnapshot ? "Connecting…" : "Checking access…";
  }
}

function statusDotClass(mode: StreamMode): string {
  switch (mode) {
    case "live":
      return "bg-accent";
    case "fallback":
      return "bg-success";
    case "reconnecting":
      return "bg-warning";
    case "offline":
      return "bg-danger";
    case "paused":
    case "connecting":
    default:
      return "bg-muted-foreground";
  }
}

const StatsContent = ({
  token,
  onDenied,
}: {
  token: string;
  onDenied: () => void;
}) => {
  const {
    snapshot,
    lastUpdatedAt,
    mode,
    paused,
    setPaused,
    window: activeWindow,
    setWindow,
    activeWindowMetrics,
    windowLoading,
    windowError,
  } = useTelemetry(token, onDenied);

  const displaySources = useMemo<SourceCounts>(() => {
    if (activeWindow === "live" || !activeWindowMetrics) {
      return (
        snapshot?.bySource ?? { web: 0, mcp: 0, cli: 0, api: 0, other: 0 }
      );
    }
    const sum = (key: keyof SourceCounts) => {
      const entry = activeWindowMetrics.bySource[key];
      if (!entry) return 0;
      return entry.creates + entry.reads + entry.burnReads + entry.deniedRequests;
    };
    return {
      web: sum("web"),
      mcp: sum("mcp"),
      cli: sum("cli"),
      api: sum("api"),
      other: sum("other"),
    };
  }, [activeWindow, activeWindowMetrics, snapshot]);

  const activeTotals = useMemo(() => {
    if (activeWindow === "live") {
      return {
        creates: snapshot?.totals.creates ?? 0,
        reads: snapshot?.totals.reads ?? 0,
        burnReads: snapshot?.totals.burnReads ?? 0,
        deniedRequests: snapshot?.totals.deniedRequests ?? 0,
        burstBlocks: snapshot?.totals.burstBlocks ?? 0,
      };
    }
    const durable = activeWindowMetrics?.totals ?? snapshot?.windows[activeWindow];
    return {
      creates: durable?.creates ?? 0,
      reads: durable?.reads ?? 0,
      burnReads: durable?.burnReads ?? 0,
      deniedRequests: durable?.deniedRequests ?? 0,
      burstBlocks: snapshot?.totals.burstBlocks ?? 0,
    };
  }, [activeWindow, activeWindowMetrics, snapshot]);

  const totalReads = activeTotals.reads + activeTotals.burnReads;
  const burnRatePct =
    totalReads > 0
      ? ((activeTotals.burnReads / totalReads) * 100).toFixed(1)
      : "0.0";

  return (
    <div className="mx-auto max-w-4xl space-y-6 pb-8">
      <header className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-medium tracking-tight text-text">
              Telemetry
            </h1>
            {snapshot && (
              <span
                className="inline-flex items-center rounded border border-border bg-surface px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-muted-foreground"
                data-testid="storage-backend-badge"
              >
                {snapshot.backend}
              </span>
            )}
          </div>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span role="status" className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`h-2 w-2 rounded-full ${statusDotClass(mode)}`}
              />
              {statusLabel(mode, snapshot !== null)}
            </span>
            {lastUpdatedAt && (
              <span className="font-mono tabular-nums">
                · Last updated {clock(lastUpdatedAt)}
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Telemetry time window"
            className="inline-flex rounded-md border border-border bg-surface p-0.5"
          >
            {WINDOWS.map((item) => {
              const selected = activeWindow === item.id;
              return (
                <button
                  key={item.id}
                  role="tab"
                  type="button"
                  aria-selected={selected}
                  onClick={() => setWindow(item.id)}
                  className={`min-h-9 rounded px-2.5 font-mono text-xs transition-colors ${
                    selected
                      ? "bg-accent font-medium text-accent-foreground"
                      : "text-muted-foreground hover:text-text"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className={controlBtn}
            onClick={() => setPaused((value) => !value)}
          >
            {paused ? "Resume" : "Pause"}
          </button>

          {token && (
            <button type="button" className={controlBtn} onClick={onDenied}>
              Lock
            </button>
          )}
        </div>
      </header>

      {snapshot ? (
        <>
          <section
            aria-label="Key telemetry metrics"
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
          >
            {activeWindow === "live" ? (
              <MetricCard
                label="Request rate"
                value={`${snapshot.requestsPerMinute.toFixed(1)}/m`}
                detail={`${snapshot.pageviews.toLocaleString()} pageviews`}
              />
            ) : (
              <MetricCard
                label={`Ops (${activeWindow})`}
                value={(activeTotals.creates + totalReads).toLocaleString()}
                detail={`${activeTotals.creates.toLocaleString()} create · ${totalReads.toLocaleString()} read`}
              />
            )}

            <MetricCard
              label="Latency p50 / p95"
              value={`${snapshot.latencyMs.p50.toFixed(1)} / ${snapshot.latencyMs.p95.toFixed(1)}ms`}
              detail={`p99 ${snapshot.latencyMs.p99.toFixed(1)}ms · ${snapshot.latencyMs.samples.toLocaleString()} req`}
            />

            <MetricCard
              label="Burn-read rate"
              value={`${burnRatePct}%`}
              detail={`${activeTotals.burnReads.toLocaleString()} of ${totalReads.toLocaleString()} reads`}
            />

            <MetricCard
              label="Burst blocks"
              value={activeTotals.burstBlocks.toLocaleString()}
              detail={`${activeTotals.deniedRequests.toLocaleString()} denied`}
            />
          </section>

          <section className="grid gap-4 lg:grid-cols-3">
            <div className="space-y-3 rounded-lg border border-border bg-surface p-4 lg:col-span-2">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  {activeWindow === "live"
                    ? "Live activity · 5m"
                    : `Durable activity · ${activeWindow}`}
                </h2>
                <span className="font-mono text-xs text-muted-foreground">
                  {activeWindow === "live"
                    ? `${activeTotals.creates.toLocaleString()} creates · ${totalReads.toLocaleString()} reads`
                    : windowLoading
                      ? "Loading window…"
                      : windowError
                        ? "Window unavailable"
                        : `${activeTotals.creates.toLocaleString()} creates · ${totalReads.toLocaleString()} reads`}
                </span>
              </div>

              {activeWindow === "live" ? (
                <LiveSeriesBars series={snapshot.liveSeries} />
              ) : (
                <DurableSeriesBars
                  metrics={activeWindowMetrics}
                  windowLabel={activeWindow}
                />
              )}
            </div>

            <div className="space-y-3 rounded-lg border border-border bg-surface p-4">
              <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Source mix
              </h2>
              <SourceMixList sources={displaySources} />
            </div>
          </section>

          <Inventory
            summary={snapshot.summary}
            snapshot={snapshot}
            at={lastUpdatedAt ?? snapshot.timestamp * 1000}
          />
        </>
      ) : (
        <p className="py-8 text-sm text-muted-foreground">
          {paused
            ? "Stream paused. Resume to receive live telemetry."
            : "Connecting to telemetry stream…"}
        </p>
      )}
    </div>
  );
};

const MetricCard = ({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) => (
  <div className="rounded-lg border border-border bg-surface p-3.5">
    <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
      {label}
    </p>
    <p className="mt-1.5 font-mono text-xl font-medium tracking-tight text-text tabular-nums sm:text-2xl">
      {value}
    </p>
    <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground tabular-nums">
      {detail}
    </p>
  </div>
);

const LiveSeriesBars = ({ series }: { series: LiveBucketPoint[] }) => {
  if (series.length === 0) {
    return (
      <p className="py-8 text-xs text-muted-foreground">
        Waiting for aggregate requests in the live 5-minute ring.
      </p>
    );
  }
  const peak = Math.max(
    1,
    ...series.map((point) =>
      Math.max(point.requests, point.creates + point.reads + point.burnReads),
    ),
  );
  const first = series[0];
  const last = series[series.length - 1];

  return (
    <div className="space-y-2">
      <ol
        className="flex h-24 items-end gap-1.5 border-b border-border pb-0.5"
        aria-label="Live aggregate request rate"
      >
        {series.map((point) => {
          const volume = Math.max(
            point.requests,
            point.creates + point.reads + point.burnReads,
          );
          const pct = Math.max(6, Math.round((volume / peak) * 100));
          const label = `${clockEpoch(point.at)}: ${point.requests} req, ${point.creates} creates, ${point.reads} reads, ${point.burnReads} burns`;
          return (
            <li
              key={point.at}
              title={label}
              className="max-w-7 flex-1 rounded-t-[2px] bg-accent/85 transition-[height]"
              style={{ height: `${pct}%` }}
            >
              <span className="sr-only">{label}</span>
            </li>
          );
        })}
      </ol>
      <div className="flex justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
        <span>{clockEpoch(first.at)}</span>
        <span>Peak {peak}</span>
        <span>{clockEpoch(last.at)}</span>
      </div>
    </div>
  );
};

interface GroupedBar {
  at: number;
  ops: number;
  denied: number;
}

function groupDurableBuckets(
  buckets: AggregateMetricBucket[],
  maxBars = 28,
): GroupedBar[] {
  if (buckets.length === 0) return [];
  const byMinute = new Map<number, GroupedBar>();
  for (const bucket of buckets) {
    const existing = byMinute.get(bucket.bucketMinute) ?? {
      at: bucket.bucketMinute,
      ops: 0,
      denied: 0,
    };
    existing.ops += bucket.creates + bucket.reads + bucket.burnReads;
    existing.denied += bucket.deniedRequests;
    byMinute.set(bucket.bucketMinute, existing);
  }
  const ordered = Array.from(byMinute.values()).sort((a, b) => a.at - b.at);
  if (ordered.length <= maxBars) return ordered;

  const stride = Math.ceil(ordered.length / maxBars);
  const compressed: GroupedBar[] = [];
  for (let i = 0; i < ordered.length; i += stride) {
    const slice = ordered.slice(i, i + stride);
    compressed.push({
      at: slice[0].at,
      ops: slice.reduce((acc, item) => acc + item.ops, 0),
      denied: slice.reduce((acc, item) => acc + item.denied, 0),
    });
  }
  return compressed;
}

const DurableSeriesBars = ({
  metrics,
  windowLabel,
}: {
  metrics: AggregateMetricsSummary | null;
  windowLabel: string;
}) => {
  const bars = useMemo(
    () => groupDurableBuckets(metrics?.buckets ?? []),
    [metrics],
  );
  if (bars.length === 0) {
    return (
      <p className="py-8 text-xs text-muted-foreground">
        No recorded durable aggregate buckets in the {windowLabel} window yet.
      </p>
    );
  }
  const peak = Math.max(1, ...bars.map((bar) => bar.ops + bar.denied));
  const first = bars[0];
  const last = bars[bars.length - 1];

  return (
    <div className="space-y-2">
      <ol
        className="flex h-24 items-end gap-1.5 border-b border-border pb-0.5"
        aria-label={`Durable aggregate activity over ${windowLabel}`}
      >
        {bars.map((bar) => {
          const total = bar.ops + bar.denied;
          const pct = Math.max(6, Math.round((total / peak) * 100));
          const label = `${clockEpoch(bar.at)}: ${bar.ops} ops, ${bar.denied} denied`;
          return (
            <li
              key={bar.at}
              title={label}
              className="max-w-7 flex-1 rounded-t-[2px] bg-accent/85"
              style={{ height: `${pct}%` }}
            >
              <span className="sr-only">{label}</span>
            </li>
          );
        })}
      </ol>
      <div className="flex justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
        <span>{clockEpoch(first.at)}</span>
        <span>Peak {peak}</span>
        <span>{clockEpoch(last.at)}</span>
      </div>
    </div>
  );
};

const SourceMixList = ({ sources }: { sources: SourceCounts }) => {
  const total =
    sources.web + sources.mcp + sources.cli + sources.api + sources.other;

  return (
    <ul className="space-y-2.5" aria-label="Client source breakdown">
      {SOURCE_LABELS.map(({ key, label }) => {
        const count = sources[key];
        const pct = total > 0 ? Math.round((count / total) * 100) : 0;
        return (
          <li key={key} className="space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-text">{label}</span>
              <span className="font-mono text-muted-foreground tabular-nums">
                {count.toLocaleString()} · {pct}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-accent transition-[width]"
                style={{ width: `${pct}%` }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
};

const Inventory = ({
  summary,
  snapshot,
  at,
}: {
  summary: StatsSummary;
  snapshot: TelemetrySnapshot;
  at: number;
}) => {
  const encryptedCount = summary.encryptionUsage.reduce(
    (acc, item) => acc + item.count,
    0,
  );
  return (
    <section className="space-y-5 border-t border-border pt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium text-text">
          Store inventory{" "}
          <span className="font-mono text-xs font-normal text-muted-foreground">
            · {clock(at)}
          </span>
        </h2>
        <p className="font-mono text-xs text-muted-foreground tabular-nums">
          Uptime {Math.floor(snapshot.uptimeSeconds / 60)}m · Zero PII
        </p>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <Stat figure={summary.totalPastes} label="Total pastes" />
        <Stat figure={summary.activePastes} label="Active" />
        <Stat figure={summary.expiredPastes} label="Expired" />
      </div>
      {summary.totalPastes === 0 ? (
        <p className="text-xs text-muted-foreground">
          No pastes stored on this instance yet.
        </p>
      ) : (
        <>
          <section className="grid gap-8 lg:grid-cols-2">
            <DistributionCard
              title="Formats"
              data={summary.formats.map((item) => ({
                label: item.format,
                value: item.count,
              }))}
              palette="formats"
            />
            <DistributionCard
              title="Encryption"
              data={summary.encryptionUsage.map((item) => ({
                label: item.algorithm,
                value: item.count,
              }))}
              palette="encryption"
            />
          </section>

          <section className="space-y-3">
            <h3 className="text-sm font-medium tracking-tight text-text">
              Created over time
            </h3>
            <AreaGroupChart
              data={summary.createdByDay.map((item) => ({
                date: item.date,
                value: item.count,
              }))}
              formatLabel={(date) => format(new Date(date), "MMM d")}
            />
          </section>

          <p className="font-mono text-xs text-muted-foreground">
            {encryptedCount.toLocaleString()} encrypted ·{" "}
            {summary.burnAfterReadingCount.toLocaleString()} burn-after-read ·{" "}
            {summary.timeLockedCount.toLocaleString()} time-locked
          </p>
        </>
      )}
    </section>
  );
};

const Stat = ({ figure, label }: { figure: number; label: string }) => (
  <div className="rounded-lg border border-border bg-surface p-3">
    <p className="font-mono text-2xl font-medium tracking-tight text-text tabular-nums">
      {figure.toLocaleString()}
    </p>
    <p className="mt-1 text-xs text-muted-foreground">{label}</p>
  </div>
);
