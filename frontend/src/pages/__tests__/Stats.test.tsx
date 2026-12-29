import { StrictMode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { StatsPage } from "../Stats";
import type { TelemetrySnapshot } from "../../api/statsClient";

const makeSnapshot = (overrides: Partial<TelemetrySnapshot> = {}): TelemetrySnapshot => ({
  timestamp: 1_735_490_000,
  startedAt: 1_735_489_000,
  uptimeSeconds: 1200,
  backend: "sqlite",
  pageviews: 18,
  requestsPerMinute: 6.4,
  latencyMs: { p50: 1.4, p95: 5.2, p99: 11.3, samples: 40 },
  totals: {
    creates: 7,
    reads: 12,
    burnReads: 3,
    deniedRequests: 2,
    burstBlocks: 1,
  },
  burnReadRatio: 0.2,
  bySource: { web: 10, mcp: 4, cli: 5, api: 3, other: 0 },
  liveSeries: [
    {
      at: 1_735_489_980,
      requests: 4,
      creates: 2,
      reads: 2,
      burnReads: 0,
      deniedRequests: 0,
      burstBlocks: 0,
    },
    {
      at: 1_735_489_990,
      requests: 8,
      creates: 3,
      reads: 3,
      burnReads: 1,
      deniedRequests: 1,
      burstBlocks: 1,
    },
  ],
  windows: {
    "1h": { creates: 7, reads: 12, burnReads: 3, deniedRequests: 2 },
    "24h": { creates: 22, reads: 48, burnReads: 9, deniedRequests: 4 },
    "7d": { creates: 90, reads: 210, burnReads: 31, deniedRequests: 8 },
  },
  summary: {
    totalPastes: 7,
    activePastes: 6,
    expiredPastes: 1,
    burnAfterReadingCount: 2,
    timeLockedCount: 0,
    formats: [{ format: "plain_text", count: 7 }],
    encryptionUsage: [{ algorithm: "none", count: 7 }],
    createdByDay: [{ date: "2026-12-29", count: 7 }],
  },
  ...overrides,
});

function createOpenSseResponse(initial: TelemetrySnapshot) {
  const encoder = new TextEncoder();
  let pushFn: ((chunk: string) => void) | undefined;
  let closeFn: (() => void) | undefined;
  let cancelled = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(`event: snapshot\ndata: ${JSON.stringify(initial)}\n\n`),
      );
      pushFn = (chunk: string) => {
        if (!cancelled) controller.enqueue(encoder.encode(chunk));
      };
      closeFn = () => {
        if (!cancelled) controller.close();
      };
    },
    cancel() {
      cancelled = true;
    },
  });

  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }),
    push: (next: TelemetrySnapshot) =>
      pushFn?.(`event: snapshot\ndata: ${JSON.stringify(next)}\n\n`),
    close: () => closeFn?.(),
    isCancelled: () => cancelled,
  };
}

const errorResponse = (status: number) =>
  new Response("private diagnostic", { status });
const request = vi.fn<typeof fetch>();
const advance = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const mount = async () => {
  render(
    <StrictMode>
      <StatsPage />
    </StrictMode>,
  );
  await advance();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request.mockReset());
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("streams live SSE snapshots, updates metrics in real time, and supports window switching", async () => {
  const sse = createOpenSseResponse(makeSnapshot());
  request.mockImplementation(async (url) => {
    const href = String(url);
    if (href.includes("/api/stats/stream")) {
      return sse.response;
    }
    if (href.includes("/api/stats/metrics?window=24h")) {
      return Response.json({
        windowSeconds: 86400,
        totals: { creates: 22, reads: 48, burnReads: 9, deniedRequests: 4 },
        bySource: {
          web: { creates: 10, reads: 20, burnReads: 4, deniedRequests: 1 },
          mcp: { creates: 12, reads: 28, burnReads: 5, deniedRequests: 3 },
        },
        buckets: [
          {
            bucketMinute: 1_735_489_920,
            source: "web",
            creates: 10,
            reads: 20,
            burnReads: 4,
            deniedRequests: 1,
          },
        ],
      });
    }
    return errorResponse(404);
  });

  await mount();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toBe("/api/stats/stream");
  expect(screen.getByTestId("storage-backend-badge")).toHaveTextContent("sqlite");
  expect(screen.getByText("Live SSE")).toBeVisible();
  expect(screen.getByText("6.4/m")).toBeVisible();
  expect(screen.getByText("1.4 / 5.2ms")).toBeVisible();
  expect(screen.getByText("20.0%")).toBeVisible();

  // Push a live SSE update and verify the console updates without making any new fetch
  await act(async () => {
    sse.push(
      makeSnapshot({
        timestamp: 1_735_490_010,
        requestsPerMinute: 12.5,
        totals: { creates: 9, reads: 15, burnReads: 5, deniedRequests: 3, burstBlocks: 2 },
      }),
    );
    await Promise.resolve();
  });
  expect(screen.getByText("12.5/m")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(1);

  // Switch to durable 24h window -> fetches /api/stats/metrics?window=24h
  fireEvent.click(screen.getByRole("tab", { name: "24h" }));
  await advance();
  expect(
    request.mock.calls.some(([url]) => String(url) === "/api/stats/metrics?window=24h"),
  ).toBe(true);
  expect(screen.getByText(/Durable activity · 24h/)).toBeVisible();
});

it("makes at most one request on denied visit, authenticates via header only, and clears on leave", async () => {
  sessionStorage.setItem("copypaste-admin-token", "stale-secret");
  const sse = createOpenSseResponse(makeSnapshot());
  request
    .mockResolvedValueOnce(errorResponse(401))
    .mockResolvedValueOnce(sse.response);

  await mount();
  expect(sessionStorage.getItem("copypaste-admin-token")).toBeNull();
  await advance(120_000);
  // Strictly 1 request on denied visit — zero retries, zero summary/metrics calls
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Admin only")).toBeVisible();
  expect(document.body.textContent).not.toContain("private diagnostic");

  // Unlock with operator token
  fireEvent.change(screen.getByLabelText("Admin token"), {
    target: { value: "operator-secret-token" },
  });
  fireEvent.click(screen.getByText("Unlock"));
  await advance();

  expect(request).toHaveBeenCalledTimes(2);
  const [streamUrl, streamInit] = request.mock.calls[1];
  expect(streamUrl).toBe("/api/stats/stream");
  expect(String(streamUrl)).not.toContain("operator-secret-token");
  expect(streamInit).toMatchObject({
    headers: {
      Accept: "text/event-stream",
      Authorization: "Bearer operator-secret-token",
    },
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  expect(screen.getByText("Live SSE")).toBeVisible();

  // Leaving page (pagehide) clears token & aborts stream with zero further traffic
  fireEvent(window, new Event("pagehide"));
  await advance(60_000);
  expect(screen.getByLabelText("Admin token")).toHaveValue("");
  expect(request).toHaveBeenCalledTimes(2);
  expect(streamInit?.signal?.aborted).toBe(true);
});

it("aborts SSE immediately on Pause with zero network traffic while paused", async () => {
  const sse1 = createOpenSseResponse(makeSnapshot());
  const sse2 = createOpenSseResponse(makeSnapshot({ requestsPerMinute: 9.1 }));
  request
    .mockResolvedValueOnce(sse1.response)
    .mockResolvedValueOnce(sse2.response);

  await mount();
  expect(request).toHaveBeenCalledTimes(1);
  const firstSignal = request.mock.calls[0][1]?.signal;
  expect(firstSignal?.aborted).toBe(false);

  // Pause aborts active stream immediately and produces ZERO requests
  fireEvent.click(screen.getByRole("button", { name: "Pause" }));
  await advance(180_000);
  expect(firstSignal?.aborted).toBe(true);
  expect(screen.getByText("Paused")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(1);

  // Resume reconnects cleanly
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  await advance();
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByText("9.1/m")).toBeVisible();
});

it("falls back cleanly to /api/stats/telemetry when streaming is unavailable and backs off on transient failure", async () => {
  request
    .mockResolvedValueOnce(new Response("{}", { status: 405 }))
    .mockResolvedValueOnce(Response.json(makeSnapshot({ requestsPerMinute: 3.3 })))
    .mockResolvedValueOnce(errorResponse(503))
    .mockResolvedValueOnce(Response.json(makeSnapshot({ requestsPerMinute: 4.4 })));

  await mount();
  expect(screen.getByText("Polling fallback")).toBeVisible();
  expect(screen.getByText("3.3/m")).toBeVisible();

  // Next poll fails with 503 -> switches to Reconnecting · stale and backs off 2s
  await advance(10_000);
  expect(screen.getByText(/Reconnecting · stale/)).toBeVisible();
  await advance(1_999);
  expect(request).toHaveBeenCalledTimes(3);
  await advance(1);
  expect(request).toHaveBeenCalledTimes(4);
  expect(screen.getByText("4.4/m")).toBeVisible();
});
