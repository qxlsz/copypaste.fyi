import { API_BASE, ApiError } from "./client";
import type { StatsSummary } from "./types";

export type DurableWindow = "1h" | "24h" | "7d";
export type TelemetryWindow = "live" | DurableWindow;

export interface LatencySummary {
  p50: number;
  p95: number;
  p99: number;
  samples: number;
}

export interface TelemetryTotals {
  creates: number;
  reads: number;
  burnReads: number;
  deniedRequests: number;
  burstBlocks: number;
}

export interface SourceCounts {
  web: number;
  mcp: number;
  cli: number;
  api: number;
  other: number;
}

export interface LiveBucketPoint {
  at: number;
  requests: number;
  creates: number;
  reads: number;
  burnReads: number;
  deniedRequests: number;
  burstBlocks: number;
}

export interface AggregateMetricTotals {
  creates: number;
  reads: number;
  burnReads: number;
  deniedRequests: number;
}

export interface AggregateMetricBucket {
  bucketMinute: number;
  source: string;
  creates: number;
  reads: number;
  burnReads: number;
  deniedRequests: number;
}

export interface AggregateMetricsSummary {
  windowSeconds: number;
  totals: AggregateMetricTotals;
  bySource: Record<string, AggregateMetricTotals>;
  buckets: AggregateMetricBucket[];
}

export interface DurableWindowTotals {
  "1h": AggregateMetricTotals;
  "24h": AggregateMetricTotals;
  "7d": AggregateMetricTotals;
}

export interface TelemetrySnapshot {
  timestamp: number;
  startedAt: number;
  uptimeSeconds: number;
  backend: string;
  pageviews: number;
  requestsPerMinute: number;
  latencyMs: LatencySummary;
  totals: TelemetryTotals;
  burnReadRatio: number;
  bySource: SourceCounts;
  liveSeries: LiveBucketPoint[];
  windows: DurableWindowTotals;
  summary: StatsSummary;
}

export class StreamUnsupportedError extends Error {
  constructor() {
    super("Streaming telemetry is unavailable");
    this.name = "StreamUnsupportedError";
  }
}

const requestOrigin = (url: string): string => {
  const frontendOrigin = globalThis.location?.origin ?? "http://localhost";
  return new URL(url, frontendOrigin).origin;
};

const statsRequestInit = (
  url: string,
  token: string,
  signal: AbortSignal,
  extraHeaders?: Record<string, string>,
): RequestInit => {
  if (requestOrigin(url) !== requestOrigin(API_BASE)) {
    throw new Error("Refusing to send operator credentials outside the API origin");
  }
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return {
    method: "GET",
    ...(Object.keys(headers).length > 0 ? { headers } : undefined),
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal,
  };
};

const nonNegInt = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

const nonNegNum = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

const parseAggregateTotals = (raw: unknown): AggregateMetricTotals => {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    creates: nonNegInt(obj.creates),
    reads: nonNegInt(obj.reads),
    burnReads: nonNegInt(obj.burnReads),
    deniedRequests: nonNegInt(obj.deniedRequests),
  };
};

export const validateTelemetrySnapshot = (raw: unknown): TelemetrySnapshot => {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid telemetry snapshot");
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.timestamp !== "number" ||
    !Number.isFinite(obj.timestamp) ||
    typeof obj.startedAt !== "number" ||
    !Number.isFinite(obj.startedAt) ||
    !obj.summary ||
    typeof obj.summary !== "object"
  ) {
    throw new Error("Invalid telemetry snapshot");
  }

  const summaryRaw = obj.summary as Record<string, unknown>;
  if (
    ![
      summaryRaw.totalPastes,
      summaryRaw.activePastes,
      summaryRaw.expiredPastes,
      summaryRaw.timeLockedCount,
    ].every((count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0) ||
    ![summaryRaw.formats, summaryRaw.encryptionUsage, summaryRaw.createdByDay].every(Array.isArray)
  ) {
    throw new Error("Invalid paste snapshot");
  }

  const latencyRaw = (obj.latencyMs && typeof obj.latencyMs === "object"
    ? obj.latencyMs
    : {}) as Record<string, unknown>;
  const totalsRaw = (obj.totals && typeof obj.totals === "object"
    ? obj.totals
    : {}) as Record<string, unknown>;
  const sourcesRaw = (obj.bySource && typeof obj.bySource === "object"
    ? obj.bySource
    : {}) as Record<string, unknown>;
  const windowsRaw = (obj.windows && typeof obj.windows === "object"
    ? obj.windows
    : {}) as Record<string, unknown>;

  const rawBackend = typeof obj.backend === "string" ? obj.backend.toLowerCase() : "memory";
  const backend =
    rawBackend === "sqlite" || rawBackend === "redis" || rawBackend === "memory"
      ? rawBackend
      : "memory";

  const liveSeries: LiveBucketPoint[] = Array.isArray(obj.liveSeries)
    ? obj.liveSeries
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item) => ({
          at: nonNegInt(item.at),
          requests: nonNegInt(item.requests),
          creates: nonNegInt(item.creates),
          reads: nonNegInt(item.reads),
          burnReads: nonNegInt(item.burnReads),
          deniedRequests: nonNegInt(item.deniedRequests),
          burstBlocks: nonNegInt(item.burstBlocks),
        }))
        .slice(-30)
    : [];

  return {
    timestamp: Math.floor(obj.timestamp),
    startedAt: Math.floor(obj.startedAt),
    uptimeSeconds: nonNegInt(obj.uptimeSeconds),
    backend,
    pageviews: nonNegInt(obj.pageviews),
    requestsPerMinute: nonNegNum(obj.requestsPerMinute),
    latencyMs: {
      p50: nonNegNum(latencyRaw.p50),
      p95: nonNegNum(latencyRaw.p95),
      p99: nonNegNum(latencyRaw.p99),
      samples: nonNegInt(latencyRaw.samples),
    },
    totals: {
      creates: nonNegInt(totalsRaw.creates),
      reads: nonNegInt(totalsRaw.reads),
      burnReads: nonNegInt(totalsRaw.burnReads),
      deniedRequests: nonNegInt(totalsRaw.deniedRequests),
      burstBlocks: nonNegInt(totalsRaw.burstBlocks),
    },
    burnReadRatio: Math.min(1, nonNegNum(obj.burnReadRatio)),
    bySource: {
      web: nonNegInt(sourcesRaw.web),
      mcp: nonNegInt(sourcesRaw.mcp),
      cli: nonNegInt(sourcesRaw.cli),
      api: nonNegInt(sourcesRaw.api),
      other: nonNegInt(sourcesRaw.other),
    },
    liveSeries,
    windows: {
      "1h": parseAggregateTotals(windowsRaw["1h"]),
      "24h": parseAggregateTotals(windowsRaw["24h"]),
      "7d": parseAggregateTotals(windowsRaw["7d"]),
    },
    summary: {
      totalPastes: nonNegInt(summaryRaw.totalPastes),
      activePastes: nonNegInt(summaryRaw.activePastes),
      expiredPastes: nonNegInt(summaryRaw.expiredPastes),
      burnAfterReadingCount: nonNegInt(summaryRaw.burnAfterReadingCount),
      timeLockedCount: nonNegInt(summaryRaw.timeLockedCount),
      formats: summaryRaw.formats as StatsSummary["formats"],
      encryptionUsage: summaryRaw.encryptionUsage as StatsSummary["encryptionUsage"],
      createdByDay: summaryRaw.createdByDay as StatsSummary["createdByDay"],
    },
  };
};

export interface ParsedSseEvent {
  event: string;
  data: string;
}

/**
 * Incremental SSE parser for fetch() ReadableStream chunks.
 * Ignores comments (`: keepalive`) and handles arbitrary chunk boundaries.
 */
export class SseParser {
  private buffer = "";
  private eventName = "message";
  private dataLines: string[] = [];

  feed(chunk: string): ParsedSseEvent[] {
    this.buffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const events: ParsedSseEvent[] = [];

    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (line === "") {
        if (this.dataLines.length > 0) {
          events.push({
            event: this.eventName || "message",
            data: this.dataLines.join("\n"),
          });
        }
        this.eventName = "message";
        this.dataLines = [];
      } else if (line.startsWith(":")) {
        // SSE comment / keepalive — ignore
      } else {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") {
          this.eventName = value;
        } else if (field === "data") {
          this.dataLines.push(value);
        }
      }

      newlineIndex = this.buffer.indexOf("\n");
    }

    return events;
  }
}

/**
 * Open a header-authenticated SSE telemetry stream via fetch() + ReadableStream.
 * Never passes operator tokens in URL query parameters.
 */
export async function streamTelemetry(
  token: string,
  signal: AbortSignal,
  handlers: {
    onOpen?: () => void;
    onSnapshot: (snapshot: TelemetrySnapshot) => void;
  },
): Promise<void> {
  const url = `${API_BASE}/stats/stream`;
  const response = await fetch(
    url,
    statsRequestInit(url, token, signal, { Accept: "text/event-stream" }),
  );

  if (!response.ok) {
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      throw new StreamUnsupportedError();
    }
    throw new ApiError("Stats unavailable", response.status);
  }

  const contentType = response.headers?.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    throw new StreamUnsupportedError();
  }

  handlers.onOpen?.();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const events = parser.feed(decoder.decode(value, { stream: true }));
      for (const evt of events) {
        if (evt.event === "snapshot" || evt.event === "message") {
          try {
            const parsed: unknown = JSON.parse(evt.data);
            handlers.onSnapshot(validateTelemetrySnapshot(parsed));
          } catch {
            // Ignore malformed individual frame without leaking diagnostics.
          }
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      await reader.cancel();
    } catch {
      /* Reader already closed or cancelled. */
    }
  }
}

export async function fetchTelemetrySnapshot(
  token: string,
  signal: AbortSignal,
): Promise<TelemetrySnapshot> {
  const url = `${API_BASE}/stats/telemetry`;
  const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const response = await fetch(url, statsRequestInit(url, token, timeoutSignal));
  if (!response.ok) {
    throw new ApiError("Stats unavailable", response.status);
  }
  return validateTelemetrySnapshot(await response.json());
}

export async function fetchWindowMetrics(
  window: DurableWindow,
  token: string,
  signal: AbortSignal,
): Promise<AggregateMetricsSummary> {
  const url = `${API_BASE}/stats/metrics?window=${encodeURIComponent(window)}`;
  const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const response = await fetch(url, statsRequestInit(url, token, timeoutSignal));
  if (!response.ok) {
    throw new ApiError("Metrics unavailable", response.status);
  }
  const raw = (await response.json()) as Record<string, unknown>;
  const bySourceRaw = (raw.bySource && typeof raw.bySource === "object"
    ? raw.bySource
    : {}) as Record<string, unknown>;
  const bySource: Record<string, AggregateMetricTotals> = {};
  for (const [key, value] of Object.entries(bySourceRaw)) {
    if (["web", "mcp", "cli", "api", "other"].includes(key)) {
      bySource[key] = parseAggregateTotals(value);
    }
  }
  const buckets: AggregateMetricBucket[] = Array.isArray(raw.buckets)
    ? raw.buckets
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item) => ({
          bucketMinute: nonNegInt(item.bucketMinute),
          source: typeof item.source === "string" ? item.source : "other",
          creates: nonNegInt(item.creates),
          reads: nonNegInt(item.reads),
          burnReads: nonNegInt(item.burnReads),
          deniedRequests: nonNegInt(item.deniedRequests),
        }))
    : [];

  return {
    windowSeconds: nonNegInt(raw.windowSeconds),
    totals: parseAggregateTotals(raw.totals),
    bySource,
    buckets,
  };
}
