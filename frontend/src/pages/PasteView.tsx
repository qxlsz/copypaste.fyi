import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Braces,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  GitFork,
  Share2,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";

import { ApiError, fetchPaste, rawPasteUrl, readOnce } from "../api/client";
import type { PasteViewResponse } from "../server/types";
import { CodeLinesView } from "../components/CodeLinesView";
import { DiffViewer } from "../components/DiffViewer";
import { MultiFileViewer } from "../components/MultiFileViewer";
import { LostPaste } from "../components/LostPaste";
import { AgentHandoff } from "../components/AgentHandoff";
import {
  ZkCryptoError,
  decryptZeroKnowledge,
  isZkEnvelope,
  parseZkEnvelope,
  parseZkFragment,
  stripZkHash,
  type ZkDecryptResult,
} from "../crypto/zk";
import { formatCountdown } from "../lib/countdown";
import { isUnifiedDiff } from "../lib/diff";
import {
  buildLineAnchorHash,
  formatLineRange,
  parseLineRangeFromHash,
  type LineRange,
} from "../lib/lineAnchors";
import { parseMultiFileBundle } from "../lib/multiFile";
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
  const suppliedZkKey = parseZkFragment(location.hash);
  const [attempt, setAttempt] = useState({ key: suppliedKey, number: 0 });
  const [zkKey, setZkKey] = useState<string | null>(() => suppliedZkKey);
  const [zkDecrypted, setZkDecrypted] = useState<ZkDecryptResult | null>(null);
  const [zkDecrypting, setZkDecrypting] = useState(false);
  const [zkError, setZkError] = useState<string | null>(null);
  const key = attempt.key;
  const openAgent = parseOpenAgentId(searchParams.get("open"));
  const [showAgent, setShowAgent] = useState(Boolean(openAgent));
  const [showRawView, setShowRawView] = useState(false);

  const selectedRange = useMemo(
    () => parseLineRangeFromHash(location.hash),
    [location.hash],
  );

  const handleSelectRange = (nextRange: LineRange | null) => {
    const nextHash = buildLineAnchorHash(location.hash, nextRange);
    navigate(
      {
        pathname: location.pathname,
        search: location.search,
        hash: nextHash,
      },
      { replace: true },
    );
  };

  const handleCopyLineLink = async (range: LineRange) => {
    if (!id) return;
    const base = publicPasteUrl(`${window.location.origin}/p/${id}`);
    // Strip any `zk`, `k`, or `key` secret params before composing the line anchor.
    const cleanBaseHash = stripZkHash(location.hash);
    const nextHash = buildLineAnchorHash(cleanBaseHash ? `#${cleanBaseHash}` : "", range);
    const safeHash = nextHash || `#${formatLineRange(range)}`;
    const url = `${base}${safeHash}`;
    try {
      await navigator.clipboard.writeText(url);
      toast.success(`Link copied for ${formatLineRange(range)}`);
    } catch {
      toast.error("Unable to copy line link");
    }
  };

  // Immediately scrub `#zk=`, `#k=`, `#key=`, and `?key=` from the URL bar
  // before any network fetch so secrets never remain in history or referrers,
  // while preserving composable `#L` line anchors (e.g. `#zk=v1.<key>&L=2-5` -> `#L2-L5`).
  useEffect(() => {
    if (suppliedKey === undefined && suppliedZkKey === null) return;
    const query = new URLSearchParams(location.search);
    query.delete("key");
    const cleanedHash = stripZkHash(location.hash);
    navigate(
      {
        pathname: location.pathname,
        search: query.toString(),
        hash: cleanedHash ? `#${cleanedHash}` : "",
      },
      { replace: true },
    );
  }, [location.pathname, location.search, location.hash, navigate, suppliedKey, suppliedZkKey]);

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
    enabled: Boolean(id) && suppliedKey === undefined && suppliedZkKey === null,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryKey,
    // NEVER send zkKey to the server; only legacy server-side `key` may go in X-Paste-Key.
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
  const isZeroKnowledge = Boolean(data && (data.zeroKnowledge || isZkEnvelope(data.content)));
  const zkEnvelope = useMemo(() => {
    if (!data || !isZeroKnowledge) return null;
    try {
      return parseZkEnvelope(data.content);
    } catch {
      return null;
    }
  }, [data, isZeroKnowledge]);

  const autoDecryptPending = Boolean(
    data && isZeroKnowledge && zkEnvelope?.mode === "fragment" && zkKey && !zkDecrypted && !zkError,
  );

  // Automatically decrypt fragment-only zero-knowledge envelopes locally in WebCrypto.
  useEffect(() => {
    if (!autoDecryptPending || !data || !zkKey) {
      return;
    }
    let cancelled = false;
    void decryptZeroKnowledge(data.content, zkKey)
      .then((result) => {
        if (!cancelled) {
          setZkDecrypted(result);
          setZkError(null);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setZkError(
            cause instanceof ZkCryptoError
              ? cause.message
              : "Could not decrypt locally. The link key is invalid or the ciphertext was altered.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [autoDecryptPending, data, zkKey]);

  const handleZkUnlock = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!data || !zkEnvelope || zkDecrypting) return;
    const formData = new FormData(event.currentTarget);
    const rawEnteredKey = String(formData.get("zkManualKey") ?? "").trim();
    const passphrase = String(formData.get("zkPassphrase") ?? "");

    let candidateKey = zkKey;
    if (!candidateKey && rawEnteredKey) {
      if (rawEnteredKey.includes("#")) {
        candidateKey = parseZkFragment(rawEnteredKey.slice(rawEnteredKey.indexOf("#")));
      } else {
        candidateKey = parseZkFragment(`#zk=${rawEnteredKey}`);
      }
    }

    if (!candidateKey) {
      setZkError("Enter a valid #zk link or 256-bit zero-knowledge key.");
      return;
    }

    setZkDecrypting(true);
    setZkError(null);
    try {
      const result = await decryptZeroKnowledge(
        data.content,
        candidateKey,
        zkEnvelope.mode === "fragment+passphrase" ? passphrase : undefined,
      );
      setZkKey(candidateKey);
      setZkDecrypted(result);
    } catch (cause) {
      setZkError(
        cause instanceof ZkCryptoError
          ? cause.message
          : "Could not decrypt locally. Check the passphrase or link.",
      );
    } finally {
      setZkDecrypting(false);
    }
  };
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
  const displayContent = isZeroKnowledge ? (zkDecrypted?.text ?? "") : (data?.content ?? "");
  const displayFormat = isZeroKnowledge ? (zkDecrypted?.format ?? "plain_text") : (data?.format ?? "plain_text");
  const displayContentType = isZeroKnowledge ? zkDecrypted?.contentType : data?.contentType;
  const detectedBundle = useMemo(
    () => (displayContent ? parseMultiFileBundle(displayContent, displayContentType) : null),
    [displayContent, displayContentType],
  );
  const detectedDiff = useMemo(
    () => (!detectedBundle && displayContent ? isUnifiedDiff(displayContent) : false),
    [detectedBundle, displayContent],
  );

  useEffect(() => {
    const clearCache = () => {
      queryClient.removeQueries({
        queryKey: sensitiveQueryPrefix,
        exact: false,
      });
    };

    const handlePageHide = () => {
      // A page restored from the back-forward cache must not redisplay
      // a consumed body or retain zero-knowledge keys in memory.
      if (submitted.current) setOpened(null);
      setZkKey(null);
      setZkDecrypted(null);
      setZkError(null);
      clearCache();
    };

    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      clearCache();
    };
  }, [queryClient, sensitiveQueryPrefix]);

  const handleCopyContent = async () => {
    if (!displayContent) return;
    try {
      await navigator.clipboard.writeText(displayContent);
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
    if (!data || (isZeroKnowledge && !zkDecrypted)) return;
    navigate("/", {
      state: { content: displayContent, format: displayFormat },
    });
  };

  const handleDownload = () => {
    if (!data || !displayContent) return;
    const blob = new Blob([displayContent], {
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

  if (preview.isLoading || opening || suppliedKey !== undefined || suppliedZkKey !== null) {
    return <PasteViewSkeleton />;
  }

  if (!data) {
    const once = needsKey || (preview.error instanceof ApiError && preview.error.code === "read_once");
    if (once && (!failure || (needsKey && isKeyFailure(failure)))) {
      return (
        <section className="flex min-h-0 flex-1 overflow-auto px-6 py-5">
          <form className="m-auto w-full max-w-sm space-y-5" onSubmit={confirmRead}>
            <div className="space-y-2">
              {zkKey && (
                <span className="zk-pill">
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  Zero-knowledge · decrypts locally
                </span>
              )}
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

  if (isZeroKnowledge && !zkDecrypted) {
    if (!zkEnvelope) {
      return (
        <EmptyState
          title="Could not decrypt locally"
          body="This zero-knowledge paste envelope is invalid or unsupported."
        />
      );
    }

    if (autoDecryptPending || (zkEnvelope.mode === "fragment" && zkKey && zkDecrypting)) {
      return <PasteViewSkeleton />;
    }

    if (zkEnvelope.mode === "fragment" && zkKey && zkError) {
      return <EmptyState title="Could not decrypt locally" body={zkError} />;
    }

    return (
      <section className="flex min-h-0 flex-1 flex-col items-center justify-center px-6">
        <form onSubmit={(event) => void handleZkUnlock(event)} className="w-full max-w-sm space-y-5">
          <div className="space-y-2">
            <span className="zk-pill">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Zero-knowledge E2EE
            </span>
            <h1 className="text-2xl font-medium tracking-tight text-text">
              {!zkKey ? "Decryption key missing" : "Passphrase required"}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {!zkKey
                ? "The decryption key lives only in the #zk link fragment. Paste the full link or key below to decrypt locally."
                : "Decrypted purely in your browser (PBKDF2-SHA256 + AES-256-GCM). Your passphrase never leaves this device."}
            </p>
          </div>
          {!zkKey && (
            <div className="space-y-1.5">
              <label
                className="block text-xs font-medium text-muted-foreground"
                htmlFor="zkManualKey"
              >
                Full #zk link or key
              </label>
              <input
                id="zkManualKey"
                type="password"
                name="zkManualKey"
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste link with #zk=… or 256-bit key"
                className="min-h-12 w-full rounded-md bg-surface px-3 font-mono text-base text-text shadow-soft placeholder:text-muted-foreground focus:outline-none focus:shadow-strong sm:min-h-11 sm:text-sm"
                required
                autoFocus
              />
            </div>
          )}
          {zkEnvelope.mode === "fragment+passphrase" && (
            <div className="space-y-1.5">
              <label
                className="block text-xs font-medium text-muted-foreground"
                htmlFor="zkPassphrase"
              >
                Passphrase
              </label>
              <input
                id="zkPassphrase"
                type="password"
                name="zkPassphrase"
                autoComplete="off"
                spellCheck={false}
                placeholder="Enter passphrase"
                className="min-h-12 w-full rounded-md bg-surface px-3 font-mono text-base text-text shadow-soft placeholder:text-muted-foreground focus:outline-none focus:shadow-strong sm:min-h-11 sm:text-sm"
                required
                autoFocus={Boolean(zkKey)}
              />
            </div>
          )}
          {zkError && (
            <p role="alert" className="text-sm text-danger">
              {zkError}
            </p>
          )}
          <button
            type="submit"
            disabled={zkDecrypting}
            className="primary w-full"
          >
            {zkDecrypting ? "Decrypting locally…" : "Decrypt locally"}
          </button>
        </form>
      </section>
    );
  }

  return (
    <article className="workspace">
      <div className="workspace-heading gap-3">
        <div className="flex min-w-0 flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:gap-2.5">
          <h1>
            {detectedBundle
              ? `${detectedBundle.files.length} file${detectedBundle.files.length === 1 ? "" : "s"}`
              : detectedDiff
                ? "Unified diff"
                : "Shared paste"}
          </h1>
          {isZeroKnowledge && (
            <span className="zk-pill">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Zero-knowledge decrypted locally
              {zkDecrypted?.mode === "fragment+passphrase" ? " · passphrase" : ""}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {(detectedBundle || detectedDiff) && (
            <button
              type="button"
              className="tool"
              aria-pressed={showRawView}
              onClick={() => setShowRawView((prev) => !prev)}
            >
              {showRawView ? (
                <>
                  <FileCode2 className="h-4 w-4" aria-hidden="true" />
                  {detectedBundle ? "Files" : "Diff"}
                </>
              ) : (
                <>
                  <Code2 className="h-4 w-4" aria-hidden="true" />
                  Raw
                </>
              )}
            </button>
          )}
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
      </div>
      <div className="sheet">
        <div className="editor-area flex min-h-0 flex-1 flex-col overflow-hidden">
          {detectedBundle && !showRawView ? (
            <MultiFileViewer
              bundle={detectedBundle}
              selectedRange={selectedRange}
              onSelectRange={handleSelectRange}
              onCopyLineLink={handleCopyLineLink}
            />
          ) : detectedDiff && !showRawView ? (
            <DiffViewer
              content={displayContent}
              selectedRange={selectedRange}
              onSelectRange={handleSelectRange}
              onCopyLineLink={handleCopyLineLink}
            />
          ) : (
            <CodeLinesView
              content={displayContent}
              selectedRange={selectedRange}
              onSelectRange={handleSelectRange}
              onCopyLineLink={handleCopyLineLink}
            />
          )}
        </div>

        <footer className="reader-tools">
          <div className="toolbar flex-wrap text-muted-foreground">
            <span className="text-text">{formatLabel(displayFormat)}</span>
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
            {isZeroKnowledge ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-accent">AES-256-GCM (local)</span>
              </>
            ) : data.encryption.requiresKey ? (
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
            {!isZeroKnowledge && !data.encryption.requiresKey && !data.burnAfterReading ? (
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
            {!isZeroKnowledge && !data.burnAfterReading && (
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
            {!isZeroKnowledge && !data.burnAfterReading && (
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
          {!isZeroKnowledge && !data.burnAfterReading && data.encryption.requiresKey && (
            <p className="px-4 pb-2 text-xs text-muted-foreground">
              Shared links require the separate key.
            </p>
          )}
          {!isZeroKnowledge && !data.burnAfterReading && showAgent && (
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
