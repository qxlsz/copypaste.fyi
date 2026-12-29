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

const summary = {
  totalPastes: 0,
  formats: [],
  createdByDay: [],
  timeLockedCount: 0,
  activePastes: 0,
  expiredPastes: 0,
  encryptionUsage: [],
};
const traffic = (pageviews: number, startedAt = 1) =>
  Response.json({
    pageviews,
    startedAt,
    referrers: [{ name: "private.invalid", count: 4 }],
  });
const error = (status: number) =>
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

it("samples one public counter per interval, bounds the window and resets on restart", async () => {
  let counter = 9000;
  request.mockImplementation(async (url) =>
    String(url).endsWith("summary")
      ? Response.json(summary)
      : traffic(counter++),
  );
  await mount();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0][1]?.headers).toBeUndefined();
  expect(screen.getByText(/second reading/)).toBeVisible();
  expect(document.body.textContent).not.toMatch(/9000|private.invalid/);
  await advance(14999);
  expect(request).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(screen.getByText(/new in 15 sec/)).toHaveTextContent("1 new");
  await advance(300000);
  expect(screen.getByText(/new in 5 min/)).toHaveTextContent("20 new");
  expect(screen.getAllByRole("listitem")).toHaveLength(20);
  expect(request).toHaveBeenCalledTimes(24);
  request.mockResolvedValueOnce(traffic(10000, 2));
  await advance(15000);
  expect(screen.getByText(/second reading/)).toBeVisible();
  await advance(15000);
  expect(screen.getByText(/second reading/)).toBeVisible();
});

it("stops at denial, scopes credentials to this page and drops data on revocation", async () => {
  request
    .mockResolvedValueOnce(error(401))
    .mockResolvedValueOnce(traffic(9))
    .mockResolvedValueOnce(Response.json(summary))
    .mockResolvedValueOnce(error(403));
  await mount();
  await advance(120000);
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText("Admin token"), {
    target: { value: "fixture" },
  });
  fireEvent.click(screen.getByText("Unlock"));
  await advance();
  expect(sessionStorage.getItem("copypaste-admin-token")).toBeNull();
  expect(request.mock.calls[1]).toMatchObject([
    "/api/stats/traffic",
    {
      headers: { Authorization: "Bearer fixture" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    },
  ]);
  expect(screen.getByText(/Last updated/)).toBeVisible();
  await advance(120000);
  expect(screen.getByLabelText("Admin token")).toHaveValue("");
  expect(document.body.textContent).not.toMatch(
    /snapshot|Last updated|diagnostic/,
  );
  expect(request).toHaveBeenCalledTimes(4);
});

it("cancels in flight, ignores late results, and deduplicates wakeups", async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  request
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(traffic(1))
    .mockResolvedValueOnce(Response.json(summary));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await mount();
  hidden.mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  resolve(error(403));
  await advance(120000);
  expect(request).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  fireEvent(window, new Event("online"));
  await advance();
  fireEvent.click(screen.getByText("Pause"));
  await advance(120000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(screen.getByText("Paused")).toBeVisible();
});

it("distinguishes no activity, offline and stale, backing off failed reads", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  request
    .mockResolvedValueOnce(traffic(20))
    .mockResolvedValueOnce(Response.json(summary))
    .mockResolvedValueOnce(traffic(20))
    .mockImplementation(async () => error(503));
  await mount();
  await advance(15000);
  expect(screen.getByText(/No new pageviews/)).toBeVisible();
  const stamp = screen
    .getByText(/Last updated/)
    .textContent?.split("Last updated ")[1];
  await advance(15000);
  expect(screen.getByText(/Refresh failed/)).toHaveTextContent("stale");
  expect(screen.getByText(/Last updated/)).toHaveTextContent(stamp!);
  await advance(29999);
  expect(request).toHaveBeenCalledTimes(4);
  await advance(60000);
  expect(request).toHaveBeenCalledTimes(5);
  await advance(1);
  expect(request).toHaveBeenCalledTimes(6);
  online.mockReturnValue(false);
  fireEvent(window, new Event("offline"));
  await advance(180000);
  expect(screen.getByText(/Offline/)).toBeVisible();
  expect(request).toHaveBeenCalledTimes(6);
});

it("backs off a broken inventory independently and locks on summary denial", async () => {
  request
    .mockResolvedValueOnce(traffic(7))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(traffic(8))
    .mockResolvedValueOnce(traffic(10))
    .mockResolvedValueOnce(error(401));
  await mount();
  expect(screen.getByText(/snapshot unavailable/)).toBeVisible();
  await advance(15000);
  expect(screen.getByText(/new in 15 sec/)).toHaveTextContent("1 new");
  expect(request).toHaveBeenCalledTimes(3);
  await advance(60000);
  expect(screen.getByText("Admin only")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(5);
  expect(screen.queryByText(/Last updated/)).toBeNull();
});

it("discards pending entry and private readings on page hide or navigation", async () => {
  sessionStorage.setItem("copypaste-admin-token", "obsolete");
  request
    .mockResolvedValueOnce(error(401))
    .mockResolvedValueOnce(traffic(15))
    .mockResolvedValueOnce(Response.json(summary))
    .mockResolvedValueOnce(traffic(16))
    .mockResolvedValueOnce(Response.json(summary))
    .mockResolvedValueOnce(error(401));
  await mount();
  expect(sessionStorage.getItem("copypaste-admin-token")).toBeNull();
  const enter = () => fireEvent.change(screen.getByLabelText("Admin token"), {
    target: { value: "fixture" },
  });
  enter();
  fireEvent(window, new Event("pagehide"));
  expect(screen.getByLabelText("Admin token")).toHaveValue("");
  for (const exit of ["pagehide", "unmount"]) {
    enter();
    fireEvent.click(screen.getByText("Unlock"));
    await advance();
    expect(screen.getByText(/Last updated/)).toBeVisible();
    if (exit === "pagehide") fireEvent(window, new Event("pagehide"));
    else cleanup();
    expect(screen.queryByText(/Last updated/)).toBeNull();
    await advance(90000);
  }
  await mount();
  expect(request).toHaveBeenCalledTimes(6);
  expect(request.mock.calls[5][1]?.headers).toBeUndefined();
  expect(screen.getByLabelText("Admin token")).toHaveValue("");
  expect(screen.queryByText(/Last updated/)).toBeNull();
});
