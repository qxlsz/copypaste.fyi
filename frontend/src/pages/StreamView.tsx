import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowDown, Copy, ExternalLink, GitFork, Share2, Terminal } from "lucide-react";
import { toast } from "sonner";

import { API_BASE } from "../api/client";
import { AnsiView } from "../components/AnsiView";
import { stripAnsi } from "../lib/ansi";
import { sharePayload, tryShare } from "../lib/whisper";

interface StreamInitData {
  id: string;
  status: "live" | "ended";
  title?: string;
  bytes_written: number;
  max_bytes: number;
  created_at: number;
  expires_at: number;
  ended_at?: number;
  paste_id?: string;
  paste_url?: string;
}

interface StreamChunkData {
  seq: number;
  data: string;
  bytes_written: number;
}

interface StreamDoneData {
  id: string;
  bytes_written: number;
  ended_at: number;
  paste_id?: string;
  paste_url?: string;
}

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
};

/**
 * Minimal real-time live terminal viewer (`/s/:id`).
 * Streams SSE output with pulsing LIVE -> ENDED status, auto-follow toggle
 * that pauses smoothly on manual scroll up, and strictly sanitized ANSI spans.
 */
export const StreamViewPage = () => {
  const { id } = useParams<{ id: string }>();
  if (!id) {
    return (
      <section className="flex min-h-0 flex-1 flex-col items-center justify-center px-6">
        <div className="w-full max-w-sm space-y-4">
          <h1 className="text-2xl font-medium tracking-tight text-text">Stream expired</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">
            This live terminal stream does not exist or its ephemeral TTL has elapsed.
          </p>
          <Link
            to="/"
            className="inline-flex h-11 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground"
          >
            New paste
          </Link>
        </div>
      </section>
    );
  }
  return <StreamReader key={id} id={id} />;
};

function StreamReader({ id }: { id: string }) {
  const navigate = useNavigate();

  const [status, setStatus] = useState<"connecting" | "live" | "ended" | "missing">("connecting");
  const [title, setTitle] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [bytesWritten, setBytesWritten] = useState(0);
  const [maxBytes, setMaxBytes] = useState(1_048_576);
  const [pasteUrl, setPasteUrl] = useState<string | null>(null);
  const [autoFollow, setAutoFollow] = useState(true);
  const [rawMode, setRawMode] = useState(false);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const lastSeqRef = useRef(0);
  const programmaticScrollRef = useRef(false);

  useEffect(() => {
    let closed = false;
    lastSeqRef.current = 0;

    const eventsUrl = `${API_BASE}/streams/${encodeURIComponent(id)}/events`;
    const snapshotUrl = `${API_BASE}/streams/${encodeURIComponent(id)}`;

    // Fetch metadata/snapshot first if EventSource is unavailable (e.g. test envs)
    // or fails with 404 so missing streams show a clean empty state immediately.
    const loadSnapshotFallback = async () => {
      try {
        const res = await fetch(snapshotUrl, {
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
        });
        if (closed) return;
        if (res.status === 404) {
          setStatus("missing");
          return;
        }
        if (!res.ok) return;
        const snap = (await res.json()) as StreamInitData & { content: string; seq: number };
        if (closed) return;
        setTitle(snap.title ?? null);
        setBytesWritten(snap.bytes_written);
        setMaxBytes(snap.max_bytes);
        setPasteUrl(snap.paste_url ?? null);
        setContent(snap.content ?? "");
        lastSeqRef.current = snap.seq ?? 0;
        setStatus(snap.status);
      } catch {
        if (!closed) setStatus("missing");
      }
    };

    if (typeof EventSource === "undefined") {
      void loadSnapshotFallback();
      return () => {
        closed = true;
      };
    }

    const source = new EventSource(eventsUrl);

    source.addEventListener("init", (event) => {
      if (closed) return;
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as StreamInitData;
        setTitle(payload.title ?? null);
        setBytesWritten(payload.bytes_written);
        setMaxBytes(payload.max_bytes);
        setPasteUrl(payload.paste_url ?? null);
        setStatus(payload.status);
      } catch {
        /* ignore malformed event */
      }
    });

    source.addEventListener("chunk", (event) => {
      if (closed) return;
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as StreamChunkData;
        if (payload.seq > 0 && payload.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, payload.seq);
        setContent((prev) => prev + payload.data);
        setBytesWritten(payload.bytes_written);
        setStatus((prev) => (prev === "connecting" ? "live" : prev));
      } catch {
        /* ignore malformed event */
      }
    });

    source.addEventListener("sync", (event) => {
      if (closed) return;
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as StreamChunkData;
        lastSeqRef.current = Math.max(lastSeqRef.current, payload.seq);
        setContent(payload.data);
        setBytesWritten(payload.bytes_written);
      } catch {
        /* ignore malformed event */
      }
    });

    source.addEventListener("done", (event) => {
      if (closed) return;
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as StreamDoneData;
        setBytesWritten(payload.bytes_written);
        if (payload.paste_url) setPasteUrl(payload.paste_url);
      } catch {
        /* ignore malformed event */
      }
      setStatus("ended");
      source.close();
    });

    source.onerror = () => {
      if (closed) return;
      // Verify whether the stream ended or vanished rather than looping forever.
      source.close();
      void loadSnapshotFallback();
    };

    return () => {
      closed = true;
      source.close();
    };
  }, [id]);

  // Smooth auto-follow while pinned to the bottom.
  useEffect(() => {
    if (!autoFollow) return;
    const node = scrollerRef.current;
    if (!node) return;
    programmaticScrollRef.current = true;
    node.scrollTop = node.scrollHeight;
    window.requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }, [content, autoFollow]);

  const handleScroll = () => {
    if (programmaticScrollRef.current) return;
    const node = scrollerRef.current;
    if (!node) return;
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    if (distanceFromBottom > 36 && autoFollow) {
      setAutoFollow(false);
    } else if (distanceFromBottom <= 12 && !autoFollow) {
      setAutoFollow(true);
    }
  };

  const handleCopy = async () => {
    if (!content) return;
    const textToCopy = rawMode ? content : stripAnsi(content);
    try {
      await navigator.clipboard.writeText(textToCopy);
      toast.success("Output copied to clipboard");
    } catch {
      toast.error("Unable to copy output");
    }
  };

  const handleShare = async () => {
    if (!id) return;
    const url = `${window.location.origin}/s/${id}`;
    if (await tryShare(sharePayload(url))) return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Stream link copied");
    } catch {
      toast.error("Unable to copy stream link");
    }
  };

  const handleFork = () => {
    navigate("/", {
      state: { content: stripAnsi(content), format: "plain_text" },
    });
  };

  if (status === "missing") {
    return (
      <section className="flex min-h-0 flex-1 flex-col items-center justify-center px-6">
        <div className="w-full max-w-sm space-y-4">
          <h1 className="text-2xl font-medium tracking-tight text-text">Stream expired</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">
            This live terminal stream does not exist or its ephemeral TTL has elapsed.
          </p>
          <Link
            to="/"
            className="inline-flex h-11 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground"
          >
            New paste
          </Link>
        </div>
      </section>
    );
  }

  const lineCount = content ? content.split(/\r?\n/u).length : 0;

  return (
    <>
      <meta name="robots" content="noindex, nofollow, noarchive, nosnippet" />
      <article className="workspace">
        <div className="workspace-heading gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              role="status"
              data-stream-status={status}
              className={
                status === "live"
                  ? "inline-flex items-center gap-1.5 rounded-full bg-accent/12 px-2.5 py-1 font-mono text-[11px] font-semibold tracking-wider text-accent"
                  : "inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 font-mono text-[11px] font-semibold tracking-wider text-muted-foreground"
              }
            >
              <span
                aria-hidden="true"
                className={
                  status === "live"
                    ? "h-2 w-2 rounded-full bg-accent animate-pulse"
                    : "h-2 w-2 rounded-full bg-muted-foreground/60"
                }
              />
              {status === "live" ? "LIVE" : status === "ended" ? "ENDED" : "CONNECTING"}
            </span>
            <h1 className="truncate">{title || "Live terminal stream"}</h1>
          </div>
          <button
            className="primary shrink-0"
            type="button"
            aria-label="Copy output"
            disabled={!content}
            onClick={() => void handleCopy()}
          >
            <Copy />
            Copy
          </button>
        </div>

        <div className="sheet">
          <div className="toolbar flex-wrap text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 text-text">
              <Terminal className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              {lineCount} line{lineCount === 1 ? "" : "s"}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {formatBytes(bytesWritten)} / {formatBytes(maxBytes)}
            </span>
            {pasteUrl && (
              <>
                <span aria-hidden="true">·</span>
                <Link
                  to={pasteUrl}
                  className="text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent"
                >
                  Open frozen paste
                </Link>
              </>
            )}
          </div>

          <div
            ref={scrollerRef}
            onScroll={handleScroll}
            className="relative min-h-0 flex-1 overflow-auto rounded-md border border-border bg-surface p-4"
            aria-live="polite"
            aria-label="Live terminal output"
          >
            {content ? (
              <AnsiView text={content} raw={rawMode} />
            ) : (
              <p className="font-mono text-xs text-muted-foreground">
                {status === "ended"
                  ? "Stream ended with no output."
                  : "Waiting for terminal output…"}
              </p>
            )}
          </div>

          <footer className="reader-actions">
            <button
              type="button"
              aria-pressed={autoFollow}
              onClick={() => {
                setAutoFollow((prev) => !prev);
                if (!autoFollow && scrollerRef.current) {
                  scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight;
                }
              }}
              className="tool"
              title="Auto-scroll as output arrives"
            >
              <ArrowDown className="h-4 w-4" aria-hidden="true" />
              {autoFollow ? "Following" : "Follow"}
            </button>
            <button
              type="button"
              aria-pressed={rawMode}
              onClick={() => setRawMode((prev) => !prev)}
              className="tool"
              title="Toggle ANSI formatting vs raw text"
            >
              {rawMode ? "Raw" : "ANSI"}
            </button>
            {id && (
              <a
                href={`${API_BASE}/streams/${encodeURIComponent(id)}/raw`}
                target="_blank"
                rel="noopener noreferrer"
                className="tool"
                title="Open raw plaintext"
              >
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
                Raw text
              </a>
            )}
            <button type="button" onClick={() => void handleShare()} className="tool">
              <Share2 className="h-4 w-4" aria-hidden="true" />
              Share
            </button>
            <button type="button" onClick={handleFork} className="tool ml-auto" disabled={!content}>
              <GitFork className="h-4 w-4" aria-hidden="true" />
              Fork
            </button>
          </footer>
        </div>
      </article>
    </>
  );
}
