import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  SseParser,
  StreamUnsupportedError,
  fetchWindowMetrics,
  streamTelemetry,
  type TelemetrySnapshot,
} from "../statsClient";

const sampleSnapshot: TelemetrySnapshot = {
  timestamp: 1_735_490_000,
  startedAt: 1_735_489_000,
  uptimeSeconds: 1000,
  backend: "sqlite",
  pageviews: 12,
  requestsPerMinute: 4.5,
  latencyMs: { p50: 1.2, p95: 4.5, p99: 9.8, samples: 25 },
  totals: { creates: 6, reads: 10, burnReads: 2, deniedRequests: 1, burstBlocks: 1 },
  burnReadRatio: 0.1667,
  bySource: { web: 8, mcp: 3, cli: 4, api: 2, other: 0 },
  liveSeries: [
    {
      at: 1_735_489_990,
      requests: 5,
      creates: 2,
      reads: 2,
      burnReads: 1,
      deniedRequests: 0,
      burstBlocks: 0,
    },
  ],
  windows: {
    "1h": { creates: 6, reads: 10, burnReads: 2, deniedRequests: 1 },
    "24h": { creates: 20, reads: 40, burnReads: 5, deniedRequests: 2 },
    "7d": { creates: 80, reads: 150, burnReads: 15, deniedRequests: 4 },
  },
  summary: {
    totalPastes: 6,
    activePastes: 5,
    expiredPastes: 1,
    burnAfterReadingCount: 1,
    timeLockedCount: 0,
    formats: [{ format: "plain_text", count: 6 }],
    encryptionUsage: [{ algorithm: "none", count: 6 }],
    createdByDay: [{ date: "2026-12-29", count: 6 }],
  },
};

function streamResponse(chunks: string[], contentType = "text/event-stream; charset=utf-8") {
  const encoder = new TextEncoder();
  let idx = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]));
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": contentType },
  });
}

describe("SseParser", () => {
  it("parses split chunks, ignores keepalive comments, and emits named events", () => {
    const parser = new SseParser();
    expect(parser.feed(": keepalive\n\nevent: snap")).toEqual([]);
    expect(parser.feed("shot\ndata: {\"a\":")).toEqual([]);
    expect(parser.feed("1}\n\n")).toEqual([
      { event: "snapshot", data: '{"a":1}' },
    ]);
  });
});

describe("statsClient header-authenticated SSE", () => {
  const mockFetch = vi.fn<typeof fetch>();

  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams SSE using Authorization header and never puts token in URL", async () => {
    const payload = JSON.stringify(sampleSnapshot);
    const half = Math.floor(payload.length / 2);
    mockFetch.mockResolvedValueOnce(
      streamResponse([
        `: keepalive\n\nevent: snapshot\ndata: ${payload.slice(0, half)}`,
        `${payload.slice(half)}\n\n`,
      ]),
    );

    const received: TelemetrySnapshot[] = [];
    const controller = new AbortController();
    await streamTelemetry("secret-op-token", controller.signal, {
      onSnapshot: (snap) => received.push(snap),
    });

    expect(received).toHaveLength(1);
    expect(received[0].backend).toBe("sqlite");
    expect(received[0].totals.burstBlocks).toBe(1);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/stats/stream");
    expect(String(url)).not.toContain("secret-op-token");
    expect(String(url)).not.toContain("token=");
    expect(init).toMatchObject({
      method: "GET",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers: {
        Accept: "text/event-stream",
        Authorization: "Bearer secret-op-token",
      },
    });
  });

  it("throws StreamUnsupportedError when backend returns non-SSE content-type", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(
      streamTelemetry("", new AbortController().signal, { onSnapshot: vi.fn() }),
    ).rejects.toBeInstanceOf(StreamUnsupportedError);
  });

  it("fetches durable window metrics with bearer header and strict isolation", async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({
        windowSeconds: 86400,
        totals: { creates: 4, reads: 8, burnReads: 2, deniedRequests: 1 },
        bySource: {
          web: { creates: 3, reads: 5, burnReads: 1, deniedRequests: 0 },
          mcp: { creates: 1, reads: 3, burnReads: 1, deniedRequests: 1 },
        },
        buckets: [
          {
            bucketMinute: 1_735_489_980,
            source: "web",
            creates: 3,
            reads: 5,
            burnReads: 1,
            deniedRequests: 0,
          },
        ],
      }),
    );

    const metrics = await fetchWindowMetrics(
      "24h",
      "op-token",
      new AbortController().signal,
    );
    expect(metrics.totals.creates).toBe(4);
    expect(metrics.bySource.mcp.burnReads).toBe(1);
    expect(mockFetch.mock.calls[0][0]).toBe("/api/stats/metrics?window=24h");
    expect(mockFetch.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: "Bearer op-token" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  });
});
