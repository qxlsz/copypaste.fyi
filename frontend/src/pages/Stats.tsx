import { useCallback, useEffect, useRef, useState } from "react";
import type { StatsSummary } from "../api/types";
import { format } from "date-fns";
import { AreaGroupChart } from "../components/charts/AreaGroupChart";
import { DistributionCard } from "../components/charts/DistributionCard";
import { useTraffic } from "./useTraffic";

const control =
  "min-h-11 rounded-md border border-border px-3 text-sm hover:bg-muted focus-visible:outline-accent";
const clock = (at: number) => format(at, "HH:mm:ss");

function duration(ms: number) {
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return [minutes && `${minutes} min`, seconds % 60 && `${seconds % 60} sec`]
    .filter(Boolean)
    .join(" ");
}

export const StatsPage = () => {
  // Empty probes the existing public opt-in. Null stops all requests.
  const [token, setToken] = useState<string | null>("");
  const tokenInput = useRef<HTMLInputElement>(null);
  const lock = useCallback(() => setToken(null), []);
  useEffect(() => {
    try {
      sessionStorage.removeItem("copypaste-admin-token");
    } catch {
      /* Storage may be disabled. */
    }
    // A history restore can retain the document, including an unfinished entry.
    const leave = () => {
      if (tokenInput.current) tokenInput.current.value = "";
      if (token) lock();
    };
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, [lock, token]);

  if (token !== null) return <StatsContent token={token} onDenied={lock} />;
  return (
    <section className="mx-auto max-w-md space-y-4">
      <h1 className="text-2xl font-medium tracking-tight text-text">
        Admin only
      </h1>
      <p
        role="status"
        className="text-sm leading-relaxed text-muted-foreground"
      >
        Access restricted. Enter an operator token to view stats. Leaving this
        page clears it.
      </p>
      <form
        className="space-y-3"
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
          className="h-12 w-full rounded-md border border-border bg-surface px-3"
          placeholder="COPYPASTE_ADMIN_TOKEN"
          autoComplete="off"
        />
        <button
          type="submit"
          className="inline-flex h-12 items-center rounded-md bg-accent px-4 text-sm text-accent-foreground"
        >
          Unlock
        </button>
      </form>
    </section>
  );
};

const StatsContent = ({
  token,
  onDenied,
}: {
  token: string;
  onDenied: () => void;
}) => {
  const {
    history,
    snapshot,
    summaryFailed,
    failed,
    offline,
    resuming,
    paused,
    setPaused,
  } = useTraffic(token, onDenied);
  const last = history.at(-1);
  const first = history[0];
  const deltas = history
    .slice(1)
    .map((point, i) => point.pageviews - history[i].pageviews);
  const peak = Math.max(0, ...deltas);
  const status = offline
    ? "Offline"
    : paused
      ? "Paused"
      : resuming && last
        ? "Refreshing…"
        : failed
          ? "Refresh failed · retrying"
          : !last
            ? "Checking access…"
            : "Updates every 15 seconds";
  return (
    <div className="mx-auto max-w-3xl space-y-8">
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-2xl font-medium tracking-tight">Pageviews</h1>
          <div className="flex gap-2">
            <button
              className={control}
              onClick={() => setPaused((value) => !value)}
            >
              {paused ? "Resume" : "Pause"}
            </button>
            {token && (
              <button className={control} onClick={onDenied}>
                Lock
              </button>
            )}
          </div>
        </div>
        <p className="text-sm text-muted-foreground">
          <span role="status">
            {status}
            {last && (failed || offline || resuming) && " · stale"}
          </span>
          {last && <> · Last updated {clock(last.at)}</>}
        </p>
        {last &&
          (deltas.length === 0 ? (
            <p className="py-6 text-sm">
              Waiting for a second reading to measure new pageviews.
            </p>
          ) : (
            <figure className="space-y-2">
              <figcaption className="text-sm">
                <strong className="mr-2 font-mono text-3xl font-medium">
                  {(last.pageviews - first.pageviews).toLocaleString()}
                </strong>{" "}
                new in {duration(last.at - first.at)}
              </figcaption>
              {peak ? (
                <>
                  <ol
                    className="flex h-24 items-end gap-1 border-b border-border"
                    aria-label="New pageviews per interval"
                  >
                    {deltas.map((count, i) => {
                      const label = `${clock(history[i].at)} – ${clock(history[i + 1].at)}: ${count} pageviews`;
                      return (
                        <li
                          key={history[i + 1].at}
                          title={label}
                          className="flex-1 rounded-t-sm bg-accent"
                          style={{ height: `${(100 * count) / peak}%` }}
                        >
                          <span className="sr-only">{label}</span>
                        </li>
                      );
                    })}
                  </ol>
                  <div className="flex justify-between font-mono text-xs text-muted-foreground">
                    <span>{clock(first.at)}</span>
                    <span>Peak {peak}</span>
                    <span>{clock(last.at)}</span>
                  </div>
                </>
              ) : (
                <p className="text-sm">No new pageviews in this window.</p>
              )}
            </figure>
          ))}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Each bar counts new pageviews on this process between readings. Up to
          five minutes of continuous observations, in local time.
        </p>
      </section>
      {summaryFailed && (
        <p role="status" className="text-sm">
          {snapshot
            ? "Paste snapshot is stale."
            : "Paste snapshot unavailable."}{" "}
          {!paused && !offline && "Retrying automatically."}
        </p>
      )}
      {snapshot && <Inventory summary={snapshot.data} at={snapshot.at} />}
    </div>
  );
};

const Inventory = ({ summary, at }: { summary: StatsSummary; at: number }) => {
  const encryptedCount = summary.encryptionUsage.reduce(
    (acc, item) => acc + item.count,
    0,
  );
  return (
    <section className="space-y-6 border-t border-border pt-6">
      <h2 className="font-medium">
        Paste snapshot{" "}
        <span className="text-sm font-normal text-muted-foreground">
          · {clock(at)}
        </span>
      </h2>
      <div className="grid grid-cols-3 gap-3">
        <Stat figure={summary.totalPastes} label="Pastes" />
        <Stat figure={summary.activePastes} label="Active" />
        <Stat figure={summary.expiredPastes} label="Expired" />
      </div>
      {summary.totalPastes === 0 ? (
        <p className="text-sm text-muted-foreground">
          No pastes on this instance yet.
        </p>
      ) : (
        <>
          <section className="grid gap-10 lg:grid-cols-2">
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
            <h2 className="text-base font-medium tracking-tight text-text">
              Created over time
            </h2>
            <AreaGroupChart
              data={summary.createdByDay.map((item) => ({
                date: item.date,
                value: item.count,
              }))}
              formatLabel={(date) => format(new Date(date), "MMM d")}
            />
          </section>

          <p className="text-sm text-muted-foreground">
            {encryptedCount.toLocaleString()} encrypted ·{" "}
            {summary.timeLockedCount.toLocaleString()} time-locked
          </p>
        </>
      )}
    </section>
  );
};

const Stat = ({ figure, label }: { figure: number; label: string }) => (
  <div>
    <p className="font-mono text-3xl font-medium tracking-tight text-text">
      {figure.toLocaleString()}
    </p>
    <p className="mt-1 text-xs text-muted-foreground">{label}</p>
  </div>
);
