import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Braces, Copy, Download, ExternalLink, GitFork, Share2 } from "lucide-react";
import { toast } from "sonner";

import { ApiError, fetchPaste, rawPasteUrl, readOnce } from "../api/client";
import type { PasteViewResponse } from "../server/types";
import { MonacoEditor } from "../components/editor/MonacoEditor";
import { LostPaste } from "../components/LostPaste";
import { AgentHandoff } from "../components/AgentHandoff";
import { formatCountdown } from "../lib/countdown";
import { parseOpenAgentId, publicPasteUrl } from "../lib/openAgents";
import { sharePayload } from "../lib/whisper";

const formatLabel = (format: string) => {
  switch (format) {
    case "plain_text":
      return "Plain Text";
    case "markdown":
      return "Markdown";
    case "code":
      return "Code";
    case "json":
      return "JSON";
    case "javascript":
      return "JavaScript";
    case "typescript":
      return "TypeScript";
    case "python":
      return "Python";
    case "rust":
      return "Rust";
    case "go":
      return "Go";
    case "cpp":
      return "C++";
    case "kotlin":
      return "Kotlin";
    case "java":
      return "Java";
    case "csharp":
      return "C#";
    case "php":
      return "PHP";
    case "ruby":
      return "Ruby";
    case "bash":
      return "Bash";
    case "yaml":
      return "YAML";
    case "sql":
      return "SQL";
    case "swift":
      return "Swift";
    case "html":
      return "HTML";
    case "css":
      return "CSS";
    default:
      return format;
  }
};

const formatEncryption = (
  requiresKey: boolean,
  algorithm: PasteViewResponse["encryption"]["algorithm"],
) => {
  if (!requiresKey) {
    return "Plaintext";
  }
  switch (algorithm) {
    case "aes256_gcm":
      return "AES-256-GCM";
    case "chacha20_poly1305":
      return "ChaCha20-Poly1305";
    case "xchacha20_poly1305":
      return "XChaCha20-Poly1305";
    default:
      return algorithm;
  }
};

const formatTimeLock = (timeLock?: PasteViewResponse["timeLock"]) => {
  if (!timeLock) return "Not configured";
  const parts: string[] = [];
  if (timeLock.notBefore) {
    parts.push(`After ${new Date(timeLock.notBefore * 1000).toLocaleString()}`);
  }
  if (timeLock.notAfter) {
    parts.push(`Before ${new Date(timeLock.notAfter * 1000).toLocaleString()}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "Configured";
};

// Extract the encryption key from a URL fragment of the form `#key=...`.
const parseHashKey = (hash: string): string | undefined => {
  if (!hash) return undefined;
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const key = params.get("key");
  return key ?? undefined;
};

const isKeyFailure = (cause: unknown) =>
  cause instanceof ApiError && (cause.code === "key_required" || cause.code === "invalid_key");

const iconActionClasses = "tool";

const useHasExpired = (expiresAt: number | null | undefined): boolean => {
  const [now, setNow] = useState(() => Date.now());
  const expired = typeof expiresAt === "number" && now >= expiresAt * 1000;

  useEffect(() => {
    if (typeof expiresAt !== "number" || expired) {
      return;
    }
    const delay = Math.max(0, expiresAt * 1000 - Date.now());
    const timeoutId = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timeoutId);
  }, [expiresAt, expired]);

  return expired;
};

// Live "expires in …" countdown for the metadata row. Ticks every second
// under an hour (seconds are visible), every minute otherwise, and stops
// once the paste has expired.
const ExpiryCountdown = ({ expiresAt }: { expiresAt: number }) => {
  const [now, setNow] = useState(() => Date.now());
  const remainingMs = expiresAt * 1000 - now;
  const expired = remainingMs <= 0;
  const underHour = remainingMs < 3_600_000;

  useEffect(() => {
    if (expired) {
      return;
    }
    const intervalId = window.setInterval(() => setNow(Date.now()), underHour ? 1_000 : 60_000);
    return () => window.clearInterval(intervalId);
  }, [expired, underHour]);

  const absolute = new Date(expiresAt * 1000).toLocaleString();
  if (expired) {
    return (
      <span className="text-danger" title={absolute}>
        expired
      </span>
    );
  }
  return <span title={absolute}>expires in {formatCountdown(remainingMs)}</span>;
};

const PasteViewSkeleton = () => (
  <div
    className="flex min-h-0 flex-1 items-center justify-center"
    role="status"
    aria-label="Loading paste"
  >
    <span className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-accent" />
  </div>
);

const EmptyState = ({ title, body }: { title: string; body: string }) => (
  <section className="flex min-h-0 flex-1 flex-col items-center justify-center px-6">
    <div className="w-full max-w-sm space-y-4">
      <h1 className="text-2xl font-medium tracking-tight text-text">{title}</h1>
      <p className="text-sm leading-relaxed text-muted-foreground">{body}</p>
      <Link
        to="/"
        className="inline-flex h-11 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground"
      >
        New paste
      </Link>
    </div>
  </section>
);

export const PasteViewPage = () => {
  const location = useLocation();
  return (
    <>
      <meta name="robots" content="noindex, nofollow, noarchive, nosnippet" />
      <Reader key={location.pathname} />
    </>
  );
};

function Reader() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const legacyQueryKey = searchParams.get("key") ?? undefined;
  const suppliedKey = parseHashKey(location.hash) ?? legacyQueryKey;
  const [attempt, setAttempt] = useState({ key: suppliedKey, number: 0 });
  const key = attempt.key;
  const openAgent = parseOpenAgentId(searchParams.get("open"));
  const [showAgent, setShowAgent] = useState(Boolean(openAgent));

  // Consume legacy inputs without generating another URL containing the secret.
  useEffect(() => {
    if (suppliedKey === undefined) return;
    const query = new URLSearchParams(location.search);
    query.delete("key");
    const fragment = new URLSearchParams(location.hash.slice(1));
    fragment.delete("key");
    navigate(
      {
        pathname: location.pathname,
        search: query.toString(),
        hash: fragment.toString(),
      },
      { replace: true },
    );
  }, [location.pathname, location.search, location.hash, navigate, suppliedKey]);

  const handleKeySubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const submitted = String(new FormData(event.currentTarget).get("pasteKey") ?? "");
    if (submitted.trim()) setAttempt({ key: submitted, number: attempt.number + 1 });
  };

  const sensitiveQueryPrefix = useMemo(() => ["paste", id] as const, [id]);
  const queryKey = useMemo(
    () => [
      ...sensitiveQueryPrefix,
      key ? `key-attempt:${location.key}:${attempt.number}` : "without-key",
    ],
    [key, location.key, attempt.number, sensitiveQueryPrefix],
  );

  const preview = useQuery({
    enabled: Boolean(id) && suppliedKey === undefined,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryKey,
    queryFn: () => fetchPaste(id!, key),
  });

  // Consuming requests belong only to the submit event. Query invalidation,
  // remounts and reconnects must never replay them.
  const submitted = useRef(false);
  const [opened, setOpened] = useState<PasteViewResponse | null>();
  const [opening, setOpening] = useState(false);
  const [failure, setFailure] = useState<Error>();
  const data = opened ?? (preview.isSuccess ? preview.data : undefined);
  const error = failure ?? preview.error;
  const needsKey = preview.error instanceof ApiError && preview.error.code === "read_once_with_key";
  const confirmRead = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!id || submitted.current) return;
    const entered = new FormData(event.currentTarget).get("pasteKey");
    submitted.current = true;
    setOpening(true);
    try {
      const result = await readOnce(id, needsKey ? String(entered ?? "") : undefined);
      setOpened((previous) => previous === null ? null : result);
    } catch (cause) {
      if (isKeyFailure(cause)) {
        submitted.current = false;
      }
      setFailure(cause instanceof Error ? cause : new Error());
    } finally {
      setOpening(false);
    }
  };

  const clientExpired = useHasExpired(data?.expiresAt);

  useEffect(() => {
    const clearSensitiveQuery = () => {
      // A page restored from the back-forward cache must not redisplay
      // a consumed body, even when its response arrived after pagehide.
      if (submitted.current) setOpened(null);
      queryClient.removeQueries({
        queryKey: sensitiveQueryPrefix,
        exact: false,
      });
    };

    window.addEventListener("pagehide", clearSensitiveQuery);
    return () => {
      window.removeEventListener("pagehide", clearSensitiveQuery);
      clearSensitiveQuery();
    };
  }, [queryClient, sensitiveQueryPrefix]);

  const handleCopyContent = async () => {
    if (!data?.content) return;
    try {
      await navigator.clipboard.writeText(data.content);
      toast.success("Content copied to clipboard");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      toast.error("Unable to copy content", { description: message });
    }
  };

  const handleShare = async () => {
    const url = publicPasteUrl(`${window.location.origin}/p/${id}`);
    if (typeof navigator.share === "function") {
      try {
        await navigator.share(sharePayload(url));
      } catch (err) {
        // The user dismissing the share sheet is not an error worth surfacing.
        if (err instanceof Error && err.name === "AbortError") return;
        const message = err instanceof Error ? err.message : "Unknown error";
        toast.error("Unable to share link", { description: message });
      }
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Link copied to clipboard");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      toast.error("Unable to copy link", { description: message });
    }
  };

  const handleFork = () => {
    if (!data) return;
    navigate("/", {
      state: { content: data.content, format: data.format },
    });
  };

  const handleDownload = () => {
    if (!data?.content) return;
    const blob = new Blob([data.content], {
      type: "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `copypaste-${data.id}.txt`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  if (!id) {
    return <LostPaste />;
  }

  if (opened === null) return <LostPaste seed={id} />;

  if (preview.isLoading || opening || suppliedKey !== undefined) {
    return <PasteViewSkeleton />;
  }

  if (!data) {
    const once = needsKey || (preview.error instanceof ApiError && preview.error.code === "read_once");
    if (once && (!failure || (needsKey && isKeyFailure(failure)))) {
      return (
        <section className="flex min-h-0 flex-1 overflow-auto px-6 py-5">
          <form className="m-auto w-full max-w-sm space-y-5" onSubmit={confirmRead}>
            <div className="space-y-2">
              <h1 className="text-2xl font-medium tracking-tight">One-time paste</h1>
              <p id="warning" className="leading-relaxed text-muted-foreground">
                After you open this paste, the link stops working. Save what you need before leaving.
              </p>
            </div>
            {needsKey && (
              <div className="space-y-2">
                <label htmlFor="pasteKey">Encryption key</label>
                <input
                  type="password"
                  id="pasteKey"
                  name="pasteKey"
                  autoComplete="off"
                  required
                  defaultValue={failure ? "" : key}
                  className="min-h-12 w-full rounded-md bg-surface px-3 font-mono text-base shadow-soft"
                />
                {failure && <p role="alert" className="text-danger">That key does not decrypt this paste.</p>}
              </div>
            )}
            <button type="submit" className="primary w-full" aria-describedby="warning">
              Read once
            </button>
          </form>
        </section>
      );
    }
    if (failure && !(failure instanceof ApiError && failure.status === 404)) {
      return (
        <EmptyState
          title="Could not confirm the read"
          body="The link may have been used. We didn’t retry the request."
        />
      );
    }
    // Legacy Rocket can return the HTML app shell for unknown API routes.
    if (error instanceof SyntaxError) {
      return (
        <EmptyState
          title="Preview unavailable"
          body="This server didn’t return a safe preview. Ask the operator to update it."
        />
      );
    }
    const message = error instanceof Error ? error.message : "Unknown error";
    const isBackendDown = message.includes("timed out") || message.includes("Failed to fetch");
    const attestationRequired =
      error instanceof ApiError &&
      (error.code === "attestation_required" || error.code === "attestation_invalid");
    const keyRequired =
      error instanceof ApiError &&
      (error.code === "key_required" || (error.status === 401 && !error.code));
    const keyRejected =
      error instanceof ApiError &&
      (error.code === "invalid_key" || (error.status === 403 && !error.code));

    if (attestationRequired) {
      return (
        <EmptyState
          title="Additional verification required"
          body="This paste uses a legacy attestation gate that this web client does not submit through URL parameters. Ask the sender for a supported sharing method."
        />
      );
    }

    if (keyRequired || keyRejected) {
      return (
        <section className="flex min-h-0 flex-1 flex-col items-center justify-center px-6">
          <form onSubmit={handleKeySubmit} className="w-full max-w-sm space-y-5">
            <div className="space-y-2">
              <h1 className="text-2xl font-medium tracking-tight text-text">Encrypted paste</h1>
              <p className="text-sm leading-relaxed text-muted-foreground">
                Ask the sender for the separate key. The server uses it to decrypt this paste.
              </p>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="pasteKey">
                encryption key
              </label>
              <input
                key={location.key}
                id="pasteKey"
                type="password"
                name="pasteKey"
                defaultValue={key ?? ""}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="Shared secret"
                className="min-h-12 w-full rounded-md bg-surface px-3 font-mono text-base text-text shadow-soft placeholder:text-muted-foreground focus:outline-none focus:shadow-strong sm:min-h-11 sm:text-sm"
                required
                autoFocus
              />
              {keyRejected && key && (
                <p className="text-sm text-danger">That key does not decrypt this paste.</p>
              )}
            </div>
            <button
              type="submit"
              className="inline-flex h-12 w-full items-center justify-center rounded-md bg-accent text-sm font-medium text-accent-foreground sm:h-11"
            >
              Decrypt
            </button>
          </form>
        </section>
      );
    }

    const isAbsence =
      error instanceof ApiError &&
      (error.status === 404 ||
        error.status === 410 ||
        error.code === "paste_not_found" ||
        error.code === "gone");
    if (isAbsence) {
      return <LostPaste seed={id} />;
    }

    return (
      <EmptyState
        title={isBackendDown ? "Could not load this paste" : "Unable to load paste"}
        body={
          isBackendDown
            ? "The store did not respond. Check your connection and try again."
            : message
        }
      />
    );
  }

  if (clientExpired) {
    return <LostPaste seed={id} />;
  }

  return (
    <article className="workspace">
      <div className="workspace-heading">
        <h1>Shared paste</h1>
        <button
          className="primary"
          type="button"
          aria-label="Copy content"
          onClick={handleCopyContent}
        >
          <Copy />
          Copy
        </button>
      </div>
      <div className="sheet">
        <div className="editor-area min-h-0 flex-1">
          <MonacoEditor
            value={data.content}
            format={data.format}
            readOnly
            height="100%"
            className="min-h-0 h-full w-full"
          />
        </div>

        <footer className="reader-tools">
          <div className="toolbar flex-wrap text-muted-foreground">
            <span className="text-text">{formatLabel(data.format)}</span>
            {data.expiresAt ? (
              <>
                <span aria-hidden="true">·</span>
                <ExpiryCountdown expiresAt={data.expiresAt} />
              </>
            ) : (
              <>
                <span aria-hidden="true">·</span>
                <span>no expiry</span>
              </>
            )}
            {data.burnAfterReading ? <span className="text-danger">link used</span> : null}
            {data.encryption.requiresKey ? (
              <span>
                {formatEncryption(data.encryption.requiresKey, data.encryption.algorithm)}
              </span>
            ) : null}
            {data.timeLock ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{formatTimeLock(data.timeLock)}</span>
              </>
            ) : null}
          </div>
          <div className="reader-actions">
            {!data.encryption.requiresKey && !data.burnAfterReading ? (
              <a
                href={rawPasteUrl(data.id)}
                target="_blank"
                rel="noopener noreferrer"
                className={iconActionClasses}
                aria-label="Open raw plaintext"
                title="Raw"
              >
                <ExternalLink className="h-4 w-4" aria-hidden="true" /> Raw
              </a>
            ) : null}
            <button
              type="button"
              onClick={handleDownload}
              className={iconActionClasses}
              aria-label="Download content"
              title="Download"
            >
              <Download className="h-4 w-4" aria-hidden="true" />{" "}
              <span className="max-sm:sr-only">Download</span>
            </button>
            {!data.burnAfterReading && (
              <button
                type="button"
                onClick={handleShare}
                className={iconActionClasses}
                aria-label="Share link"
                title="Share"
              >
                <Share2 className="h-4 w-4" aria-hidden="true" /> Share
              </button>
            )}
            <button
              type="button"
              onClick={handleFork}
              className={iconActionClasses}
              aria-label="New paste from this content"
              title="Fork into a new paste"
            >
              <GitFork className="h-4 w-4" aria-hidden="true" /> Fork
            </button>
            {!data.burnAfterReading && (
              <button
                className="tool ml-auto"
                type="button"
                aria-expanded={showAgent}
                onClick={() => setShowAgent(!showAgent)}
              >
                <Braces />
                AI agent
              </button>
            )}
          </div>
          {!data.burnAfterReading && data.encryption.requiresKey && (
            <p className="px-4 pb-2 text-xs text-muted-foreground">
              Shared links require the separate key.
            </p>
          )}
          {!data.burnAfterReading && showAgent && (
            <AgentHandoff
              suggested={openAgent}
              url={`${window.location.origin}/p/${data.id}`}
              secret={data.encryption.requiresKey ? key : undefined}
              algorithm={data.encryption.algorithm}
            />
          )}
        </footer>
      </div>
    </article>
  );
}
