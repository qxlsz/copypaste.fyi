import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Braces,
  Clipboard,
  FileUp,
  Clock3,
  SlidersHorizontal,
  KeyRound,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Flame,
  Image as ImageIcon,
  ImageDown,
  Link2,
  Lock,
  QrCode,
  RotateCcw,
  ScrollText,
  Share2,
  ShieldCheck,
  ShieldOff,
  Trash2,
  X,
} from "lucide-react";

import { ApiError, createPaste, createPasteAlias, mintClaimCode, revokePaste } from "../api/client";
import type { CreatePastePayload, EncryptionAlgorithm, PasteFormat } from "../api/types";
import { MonacoEditor } from "../components/editor/MonacoEditor";
import AgentWorkspace from "../components/AgentWorkspace";
import { AgentHandoff } from "../components/AgentHandoff";
import { useHotkeys } from "../hooks/useHotkeys";
import { buildZkShareUrl, encryptZeroKnowledge } from "../crypto/zk";
import { detectSecrets, redactSecrets } from "../utils/redact";
import {
  buildPasteShareUrl,
  generateEncryptionKey,
  validateEncryptionKey,
} from "../lib/pasteSecurity";
import {
  downloadBlob,
  pasteIdFromShareUrl,
  renderShareImage,
  shareImageColorsFromDocument,
} from "../lib/shareImage";
import { whisperNote, sharePayload, tryShare } from "../lib/whisper";

import { sniffFormatFromText } from "../lib/sniffFormat";
import { incomingShareText, withoutShareFields } from "../lib/shareIncoming";
import { isSupportedImageFile, scrubImageFile } from "../lib/exifScrub";
import {
  isSafeImageEntry,
  MAX_BUNDLE_FILES,
  serializeMultiFileBundle,
  type BundleFileEntry,
} from "../lib/multiFile";
import {
  composeSharedText,
  consumeShareHandoff,
  decodeShareFile,
} from "../lib/shareTargetSw";
import {
  MAX_PASTE_BYTES,
  composerStats,
  textFileAccept,
  isTextFile,
  sniffFormat,
  utf8Bytes,
} from "../lib/composer";
import { useAuth } from "../stores/auth";

const formatOptions: Array<{ label: string; value: PasteFormat }> = [
  { label: "Plain text", value: "plain_text" },
  { label: "Markdown", value: "markdown" },
  { label: "Generic code", value: "code" },
  { label: "JSON", value: "json" },
  { label: "JavaScript", value: "javascript" },
  { label: "TypeScript", value: "typescript" },
  { label: "Python", value: "python" },
  { label: "Rust", value: "rust" },
  { label: "Go", value: "go" },
  { label: "C++", value: "cpp" },
  { label: "Kotlin", value: "kotlin" },
  { label: "Java", value: "java" },
  { label: "C#", value: "csharp" },
  { label: "PHP", value: "php" },
  { label: "Ruby", value: "ruby" },
  { label: "Bash", value: "bash" },
  { label: "YAML", value: "yaml" },
  { label: "SQL", value: "sql" },
  { label: "Swift", value: "swift" },
  { label: "HTML", value: "html" },
  { label: "CSS", value: "css" },
];

const encryptionOptions: Array<{ label: string; value: EncryptionAlgorithm }> = [
  { label: "None", value: "none" },
  { label: "AES-256-GCM", value: "aes256_gcm" },
  { label: "ChaCha20-Poly1305", value: "chacha20_poly1305" },
  { label: "XChaCha20-Poly1305", value: "xchacha20_poly1305" },
  {
    label: "ML-KEM-768 hybrid AES-256-GCM",
    value: "kyber_hybrid_aes256_gcm",
  },
];

const encryptionChipLabel: Record<EncryptionAlgorithm, string> = {
  none: "",
  aes256_gcm: "aes-256-gcm",
  chacha20_poly1305: "chacha20-poly1305",
  xchacha20_poly1305: "xchacha20-poly1305",
  kyber_hybrid_aes256_gcm: "kyber-hybrid",
};

const retentionOptions: Array<{ label: string; value: number }> = [
  { label: "1 minute", value: 1 },
  { label: "10 minutes", value: 10 },
  { label: "1 hour", value: 60 },
  { label: "3 hours", value: 180 },
  { label: "1 day (default)", value: 1440 },
  { label: "7 days", value: 10080 },
  { label: "30 days", value: 43200 },
];

const fieldLabelClasses = "block text-xs font-medium text-muted-foreground";

const inputClasses =
  "w-full rounded-md border-0 bg-surface px-3 py-2 text-sm text-text shadow-soft placeholder:text-muted-foreground focus:outline-none focus:shadow-strong disabled:cursor-not-allowed disabled:opacity-50";

// State passed via `navigate("/", { state })` when forking an existing paste.
interface ForkState {
  content?: unknown;
  format?: unknown;
}

type EncryptionMode = "none" | "zero_knowledge" | "server_side";

interface RevokeReceipt {
  id: string;
  token: string;
}

const isPasteFormat = (value: unknown): value is PasteFormat =>
  typeof value === "string" && formatOptions.some((option) => option.value === value);

export const PasteFormPage = () => {
  const { token } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const agents = location.hash === "#agents";
  // Seed the editor from router state (fork flow) on mount only; the lazy
  // initializers never re-run, so later navigation state changes can't loop.
  const [content, setContent] = useState(() => {
    const state = location.state as ForkState | null;
    if (typeof state?.content === "string" && state.content) {
      return state.content;
    }
    return incomingShareText(location.search);
  });
  useEffect(() => {
    const search = withoutShareFields(location.search);
    if (search !== location.search) {
      void navigate(
        { pathname: location.pathname, search, hash: location.hash },
        { replace: true, state: location.state },
      );
    }
  }, [location, navigate]);

  const [format, setFormat] = useState<PasteFormat>(() => {
    const state = location.state as ForkState | null;
    return isPasteFormat(state?.format) ? state.format : "plain_text";
  });
  const [autoFormat, setAutoFormat] = useState(
    () => !isPasteFormat((location.state as ForkState | null)?.format),
  );
  const [retentionMinutes, setRetentionMinutes] = useState<number>(1440);
  const [encryptionMode, setEncryptionMode] = useState<EncryptionMode>("none");
  const [encryption, setEncryption] = useState<EncryptionAlgorithm>("none");
  const [encryptionKey, setEncryptionKey] = useState("");
  const [zkPassphrase, setZkPassphrase] = useState("");
  const [writeCredential, setWriteCredential] = useState(() => {
    if (typeof window === "undefined") return "";
    return sessionStorage.getItem("copypaste.write-token") ?? "";
  });
  const [burnAfterReading, setBurnAfterReading] = useState(false);
  const [shareLink, setShareLink] = useState<string | null>(null);
  const [shortShareUrl, setShortShareUrl] = useState<string | null>(null);
  const [createdPasteId, setCreatedPasteId] = useState<string | null>(null);
  const [isMintingShort, setIsMintingShort] = useState(false);
  const [claimCode, setClaimCode] = useState<string | null>(null);
  const [isMintingClaim, setIsMintingClaim] = useState(false);
  const [claimCopied, setClaimCopied] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [isCopying, setIsCopying] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const [isSavingImage, setIsSavingImage] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [pasteEncryption, setPasteEncryption] = useState<EncryptionAlgorithm>("none");
  const [pasteEncryptionKey, setPasteEncryptionKey] = useState("");
  const [pasteZeroKnowledge, setPasteZeroKnowledge] = useState(false);
  const [pasteZkPassphraseUsed, setPasteZkPassphraseUsed] = useState(false);
  const [pasteZkKey, setPasteZkKey] = useState("");
  const [revokeReceipt, setRevokeReceipt] = useState<RevokeReceipt | null>(null);
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [preRedactionDraft, setPreRedactionDraft] = useState<string | null>(null);
  const [lastRedactedCount, setLastRedactedCount] = useState(0);
  const [showWriteToken, setShowWriteToken] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Lock the exact draft synchronously, before React Query schedules the request.
  const submitting = useRef<string | null>(null);
  const [review, setReview] = useState<string | null>(null);
  const focusEditor = () =>
    formRef.current
      ?.querySelector<HTMLElement>(".editor-area textarea, .editor-area [role=textbox]")
      ?.focus();
  const contentRef = useRef(content);
  const idleRef = useRef(0);
  const [agentMode, setAgentMode] = useState(false);
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [reading, setReading] = useState(false);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [stagedFiles, setStagedFiles] = useState<BundleFileEntry[]>([]);
  const [activeFileIndex, setActiveFileIndex] = useState(0);
  const stagedFilesRef = useRef<BundleFileEntry[]>([]);

  useEffect(() => () => window.clearTimeout(idleRef.current), []);

  // Keep revocation receipts and ZK fragment keys strictly in volatile memory.
  useEffect(() => {
    const clearSecrets = () => {
      setRevokeReceipt(null);
      setPasteZkKey("");
      setPasteEncryptionKey("");
    };
    window.addEventListener("pagehide", clearSecrets);
    return () => {
      window.removeEventListener("pagehide", clearSecrets);
    };
  }, []);

  const syncStagedBundle = (files: BundleFileEntry[], nextIndex = 0) => {
    stagedFilesRef.current = files;
    setStagedFiles(files);
    if (files.length === 0) {
      setActiveFileIndex(0);
      return;
    }
    const clamped = Math.max(0, Math.min(nextIndex, files.length - 1));
    setActiveFileIndex(clamped);
    const serialized = serializeMultiFileBundle(files);
    window.clearTimeout(idleRef.current);
    setIssue("");
    setReview(null);
    contentRef.current = serialized;
    setContent(serialized);
    setAutoFormat(false);
    setFormat("json");
  };

  // Only typing may defer rendering. Replacements must cancel any earlier edit.
  const updateContent = (next: string, defer = false, preserveUndo = false) => {
    window.clearTimeout(idleRef.current);
    setIssue("");
    setNotice("");
    setReview(null);
    if (!preserveUndo) {
      setPreRedactionDraft(null);
      setLastRedactedCount(0);
    }
    if (stagedFilesRef.current.length > 0) {
      const idx = Math.min(activeFileIndex, stagedFilesRef.current.length - 1);
      const current = stagedFilesRef.current[idx];
      if (current && !isSafeImageEntry(current)) {
        const updated = stagedFilesRef.current.map((entry, i) =>
          i === idx ? { ...entry, content: next } : entry,
        );
        stagedFilesRef.current = updated;
        setStagedFiles(updated);
        const serialized = serializeMultiFileBundle(updated);
        contentRef.current = serialized;
        if (defer) {
          idleRef.current = window.setTimeout(() => setContent(serialized), 200);
        } else {
          setContent(serialized);
        }
        return;
      }
    }
    contentRef.current = next;
    if (defer) {
      idleRef.current = window.setTimeout(() => setContent(next), 200);
    } else {
      setContent(next);
    }
  };

  const setLiveContent = (next: string) => {
    updateContent(next, window.matchMedia?.("(max-width: 768px)").matches);
  };

  // Preserve the last detected format when the next edit has no clear match.
  const stats = useMemo(() => composerStats(content), [content]);
  const liveSecrets = useMemo(
    () => (stats.bytes <= MAX_PASTE_BYTES ? detectSecrets(content) : []),
    [content, stats.bytes],
  );
  const reviewSecrets = useMemo(() => (review ? detectSecrets(review) : []), [review]);
  const reviewSecretLabels = useMemo(
    () => Array.from(new Set(reviewSecrets.map((match) => match.label))).slice(0, 3),
    [reviewSecrets],
  );
  const sniffedFormat = useMemo(
    () =>
      autoFormat && stagedFiles.length === 0 && stats.bytes <= MAX_PASTE_BYTES
        ? sniffFormatFromText(content)
        : null,
    [autoFormat, content, stagedFiles.length, stats.bytes],
  );
  if (sniffedFormat && sniffedFormat !== format) setFormat(sniffedFormat);

  const handleRedactSecrets = () => {
    const live = contentRef.current;
    const result = redactSecrets(live);
    if (result.count === 0) return;
    setPreRedactionDraft(live);
    setLastRedactedCount(result.count);
    updateContent(result.redacted, false, true);
    setNotice(`Redacted ${result.count} secret${result.count === 1 ? "" : "s"}`);
    focusEditor();
  };

  const handleUndoRedaction = () => {
    if (preRedactionDraft === null) return;
    const restored = preRedactionDraft;
    setPreRedactionDraft(null);
    setLastRedactedCount(0);
    updateContent(restored);
    setNotice("Redaction undone");
    focusEditor();
  };

  const importFiles = async (fileList: File[]) => {
    if (fileList.length === 0) return;
    const previous = contentRef.current;
    setIssue("");
    setNotice("");
    setReading(true);
    try {
      const incoming = fileList.slice(0, MAX_BUNDLE_FILES);
      const hasImage = incoming.some((f) => isSupportedImageFile(f));

      // Single text/code file with no existing staged bundle preserves the exact direct flow.
      if (incoming.length === 1 && !hasImage && stagedFilesRef.current.length === 0) {
        const file = incoming[0];
        if (!isTextFile(file)) return setIssue("Choose a text, code, or image file.");
        if (file.size > MAX_PASTE_BYTES) return setIssue("That file exceeds 1 MiB.");
        const next = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
        if (contentRef.current !== previous) return;
        if (utf8Bytes(next) > MAX_PASTE_BYTES) return setIssue("That file exceeds 1 MiB.");
        if (next.includes("\0")) return setIssue("Choose plain text or code without binary data.");
        if (!next.trim()) return setIssue("That file is empty.");
        updateContent(next);
        const detected = sniffFormat(file.name);
        if (detected) {
          setAutoFormat(false);
          setFormat(detected);
        }
        setNotice("File opened");
        return;
      }

      const nextEntries: BundleFileEntry[] = [...stagedFilesRef.current];
      let scrubbedCount = 0;

      for (const file of incoming) {
        if (nextEntries.length >= MAX_BUNDLE_FILES) break;
        if (isSupportedImageFile(file)) {
          const scrubbed = await scrubImageFile(file);
          scrubbedCount += 1;
          nextEntries.push({
            name: scrubbed.name,
            mimeType: scrubbed.mimeType,
            encoding: "base64",
            exifScrubbed: true,
            width: scrubbed.width || undefined,
            height: scrubbed.height || undefined,
            content: scrubbed.base64,
          });
        } else if (isTextFile(file)) {
          if (file.size > MAX_PASTE_BYTES) {
            return setIssue(`${file.name} exceeds 1 MiB.`);
          }
          const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
          if (text.includes("\0")) {
            return setIssue(`${file.name} contains binary data.`);
          }
          nextEntries.push({
            name: file.name || `file-${nextEntries.length + 1}.txt`,
            format: sniffFormat(file.name) ?? "plain_text",
            content: text,
            encoding: "utf-8",
          });
        } else {
          return setIssue("Unsupported file type. Drop text, code, PNG, JPEG, or WebP files.");
        }
      }

      if (nextEntries.length === 0) return;
      const serialized = serializeMultiFileBundle(nextEntries);
      if (utf8Bytes(serialized) > MAX_PASTE_BYTES) {
        return setIssue("Combined files exceed the 1 MiB paste limit.");
      }

      syncStagedBundle(nextEntries, nextEntries.length - 1);
      setNotice(
        scrubbedCount > 0
          ? `${nextEntries.length} file${nextEntries.length === 1 ? "" : "s"} ready · EXIF stripped`
          : `${nextEntries.length} files staged`,
      );
    } catch (err) {
      if (contentRef.current !== previous) return;
      setIssue(
        err instanceof Error && err.message
          ? err.message
          : "Could not read these files. Choose UTF-8 text or PNG/JPEG/WebP images.",
      );
    } finally {
      setReading(false);
    }
  };

  // Consume zero-leak POST share-target handoff from private Cache API once.
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    if (query.get("shared") !== "1") return;
    let cancelled = false;
    void consumeShareHandoff().then(async (payload) => {
      if (cancelled || !payload) return;
      if (payload.files && payload.files.length > 0) {
        const files = payload.files.map(decodeShareFile);
        await importFiles(files);
        return;
      }
      const text = composeSharedText(payload);
      if (text && !contentRef.current) {
        updateContent(text);
        setNotice("Shared via zero-leak handoff");
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search]);

  const removeStagedFile = (index: number) => {
    const remaining = stagedFilesRef.current.filter((_, i) => i !== index);
    if (remaining.length === 0) {
      stagedFilesRef.current = [];
      setStagedFiles([]);
      setActiveFileIndex(0);
      contentRef.current = "";
      setContent("");
      setAutoFormat(true);
      setFormat("plain_text");
      return;
    }
    if (remaining.length === 1 && !isSafeImageEntry(remaining[0])) {
      const only = remaining[0];
      stagedFilesRef.current = [];
      setStagedFiles([]);
      setActiveFileIndex(0);
      contentRef.current = only.content;
      setContent(only.content);
      setFormat(only.format ?? "plain_text");
      setAutoFormat(false);
      return;
    }
    syncStagedBundle(remaining, Math.min(index, remaining.length - 1));
  };

  const importText = async (file?: File) => {
    if (file) {
      await importFiles([file]);
      return;
    }
    const previous = contentRef.current;
    setIssue("");
    setNotice("");
    setReading(true);
    try {
      const next = await navigator.clipboard.readText();
      if (contentRef.current !== previous) return;
      if (utf8Bytes(next) > MAX_PASTE_BYTES) {
        return setIssue("Clipboard text exceeds 1 MiB. Paste directly in the editor to shorten it.");
      }
      if (next.includes("\0")) return setIssue("Choose plain text or code without binary data.");
      if (!next.trim()) return setIssue("Clipboard is empty.");
      updateContent(next);
      setNotice("Pasted");
    } catch {
      if (contentRef.current !== previous) return;
      focusEditor();
      setIssue("Clipboard unavailable. Paste directly in the editor.");
    } finally {
      setReading(false);
    }
  };

  const mutation = useMutation({
    mutationFn: async () => {
      const live = submitting.current;
      if (live === null) throw new Error("Missing draft.");
      const resolvedFormat =
        autoFormat && live !== content ? (sniffFormatFromText(live) ?? format) : format;

      if (encryptionMode === "zero_knowledge") {
        const passphrase = zkPassphrase.trim() ? zkPassphrase : undefined;
        const encrypted = await encryptZeroKnowledge(live, resolvedFormat, {
          passphrase,
          contentType:
            stagedFilesRef.current.length > 0
              ? "application/vnd.copypaste.bundle+json"
              : undefined,
        });
        if (utf8Bytes(encrypted.envelope) > MAX_PASTE_BYTES) {
          throw new ApiError("Encrypted paste exceeds 1 MiB. Shorten your draft slightly.", 413);
        }
        const payload: CreatePastePayload = {
          content: encrypted.envelope,
          format: "plain_text",
          retention_minutes: retentionMinutes ? Number(retentionMinutes) : undefined,
          burn_after_reading: burnAfterReading || undefined,
          zero_knowledge: true,
        };
        const result = await createPaste(payload, {
          sessionToken: token,
          writeCredential: writeCredential.trim() || undefined,
        });
        return {
          ...result,
          shareableUrl: buildZkShareUrl(result.shareableUrl, encrypted.key, window.location.origin),
          zkKey: encrypted.key,
          zkPassphraseUsed: Boolean(passphrase),
          modeUsed: "zero_knowledge" as const,
        };
      }

      const payload: CreatePastePayload = {
        content: live,
        format: resolvedFormat,
        retention_minutes: retentionMinutes ? Number(retentionMinutes) : undefined,
        burn_after_reading: burnAfterReading || undefined,
        claim_code: agentMode || undefined,
      };

      if (encryptionMode === "server_side" && encryption !== "none") {
        payload.encryption = {
          algorithm: encryption,
          key: encryptionKey,
        };
      }

      const result = await createPaste(payload, {
        sessionToken: token,
        writeCredential: writeCredential.trim() || undefined,
      });
      return {
        ...result,
        shareableUrl: buildPasteShareUrl(result.shareableUrl, "", window.location.origin),
        zkKey: "",
        zkPassphraseUsed: false,
        modeUsed: encryptionMode,
      };
    },
    onSuccess: (result) => {
      submitting.current = null;
      const usedServerEncryption =
        result.modeUsed === "server_side" ? encryption : ("none" as EncryptionAlgorithm);
      const usedServerKey = usedServerEncryption === "none" ? "" : encryptionKey;
      const usedZk = result.modeUsed === "zero_knowledge";
      try {
        navigator.vibrate?.(16);
      } catch {
        /* ignore */
      }
      setPasteEncryption(usedServerEncryption);
      setPasteEncryptionKey(usedServerKey);
      setPasteZeroKnowledge(usedZk);
      setPasteZkPassphraseUsed(result.zkPassphraseUsed);
      setPasteZkKey(result.zkKey);
      setRevokeReceipt(
        result.revokeToken ? { id: result.id, token: result.revokeToken } : null,
      );
      setConfirmingRevoke(false);
      setRevoked(false);
      stagedFilesRef.current = [];
      setStagedFiles([]);
      setActiveFileIndex(0);
      updateContent("");
      setShareLink(result.shareableUrl);
      setCreatedPasteId(result.id);
      setShortShareUrl(result.shortUrl ?? null);
      setClaimCode(result.claimCode ?? null);
      setClaimCopied(false);
      // Only plain links auto-copy. Receipts, separate keys, and passphrase ZK require a gesture.
      if (usedServerEncryption === "none" && !result.zkPassphraseUsed) {
        void copyLink(result.shareableUrl, false);
      }
      setEncryptionKey("");
      setZkPassphrase("");
      if (usedServerEncryption !== "none" || usedZk) {
        setEncryption("none");
        setEncryptionMode("none");
      }
    },
    onError: (error: unknown) => {
      submitting.current = null;
      if (
        error instanceof ApiError &&
        error.status === 400 &&
        error.message === "Crypto verification service unreachable"
      ) {
        setIssue(
          "Encryption verification is unavailable. Your draft is still here. Try Get link again later.",
        );
        return;
      }
      if (error instanceof ApiError && error.status === 401) {
        setShowWriteToken(true);
        setIssue("This server requires a write token.");
        return;
      }
      if (error instanceof ApiError && error.status === 413) {
        setIssue(error.message);
        return;
      }
      setIssue("Could not create the paste. Check your connection and try again.");
    },
  });

  const submit = (confirmed = false) => {
    if (submitting.current !== null || mutation.isPending || reading || shareLink) return;
    const live = contentRef.current;
    setIssue("");
    setNotice("");
    if (utf8Bytes(live) > MAX_PASTE_BYTES) return setIssue("Shorten your paste to 1 MiB or less.");
    if (!live.trim()) {
      setIssue("Type or paste something first.");
      focusEditor();
      return;
    }
    if (encryptionMode === "server_side" && encryption !== "none") {
      const encryptionKeyError = validateEncryptionKey(encryptionKey);
      if (encryptionKeyError) {
        setOptionsOpen(true);
        setIssue(encryptionKeyError);
        return;
      }
    }
    if (utf8Bytes(writeCredential) > 4096) {
      toast.error("Invalid write credential", {
        description: "Write credentials must be 4096 bytes or smaller.",
      });
      return;
    }
    if (
      encryptionMode === "none" &&
      !(confirmed && review === live) &&
      detectSecrets(live).length > 0
    ) {
      setOptionsOpen(false);
      setReview(live);
      return;
    }
    submitting.current = live;
    setReview(null);
    mutation.mutate();
  };

  const submitForm = (event: KeyboardEvent) => {
    if (event.repeat || event.isComposing) return;
    // A hash navigation can precede React committing the new workspace.
    if (window.location.hash === "#agents") return;
    if (!document.querySelector("[aria-modal=true]")) formRef.current?.requestSubmit();
  };

  // ⌘⏎ / Ctrl+⏎ submits the composer from anywhere on the page.
  useHotkeys({ shortcut: "meta+enter", handler: submitForm, enabled: !agents });
  useHotkeys({ shortcut: "ctrl+enter", handler: submitForm, enabled: !agents });

  const isEncrypted = encryptionMode !== "none";
  const isZkMode = encryptionMode === "zero_knowledge";
  const isServerEncrypted = encryptionMode === "server_side";

  const createSecureEncryptionKey = () => {
    try {
      return generateEncryptionKey();
    } catch {
      toast.error("Unable to generate a secure encryption key");
      return null;
    }
  };

  const handleGenerateEncryptionKey = () => {
    const key = createSecureEncryptionKey();
    if (!key) return;
    setEncryptionKey(key);
    setEncryptionMode("server_side");
    if (encryption === "none") {
      setOptionsOpen(true);
      setEncryption("aes256_gcm");
    }
    toast.message("Secure 256-bit encryption key generated", {
      description: "The key was added to the encryption field.",
    });
  };

  const selectEncryptionMode = (nextMode: Exclude<EncryptionMode, "none">) => {
    setEncryptionMode(nextMode);
    if (nextMode === "zero_knowledge") {
      setEncryption("none");
      setEncryptionKey("");
    } else {
      setZkPassphrase("");
      if (encryption === "none") setEncryption("aes256_gcm");
      if (!encryptionKey) {
        const key = createSecureEncryptionKey();
        if (key) setEncryptionKey(key);
      }
    }
  };

  const toggleEncryption = () => {
    if (encryptionMode === "none") {
      setOptionsOpen(true);
      setEncryptionMode("zero_knowledge");
      setEncryption("none");
      setEncryptionKey("");
      return;
    }
    setEncryptionMode("none");
    setEncryption("none");
    setEncryptionKey("");
    setZkPassphrase("");
  };

  useEffect(() => {
    if (shareLink) resultHeading.current?.focus();
  }, [shareLink]);

  const shortShareLink = useMemo(() => {
    if (!shortShareUrl) return null;
    try {
      return pasteZeroKnowledge && pasteZkKey
        ? buildZkShareUrl(shortShareUrl, pasteZkKey, window.location.origin)
        : buildPasteShareUrl(shortShareUrl, "", window.location.origin);
    } catch {
      return null;
    }
  }, [shortShareUrl, pasteZeroKnowledge, pasteZkKey]);

  const handleMintShortLink = async () => {
    if (!createdPasteId || shortShareLink) return;
    try {
      setIsMintingShort(true);
      const minted = await createPasteAlias(createdPasteId);
      setShortShareUrl(minted.shortUrl ?? minted.shareableUrl);
      toast.success("Short link ready");
    } catch {
      toast.error("Unable to mint a short link.");
    } finally {
      setIsMintingShort(false);
    }
  };

  const handleCopyRevokeReceipt = async () => {
    if (!revokeReceipt) return;
    setCopyStatus("");
    try {
      const receipt = JSON.stringify({
        id: revokeReceipt.id,
        revokeToken: revokeReceipt.token,
        method: "DELETE",
        path: `/api/pastes/${revokeReceipt.id}`,
        header: "X-Revoke-Token",
      });
      await navigator.clipboard.writeText(receipt);
      setIssue("");
      setCopyStatus("Revoke receipt copied. Keep it private.");
    } catch {
      toast.error("Unable to copy revoke receipt.");
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeReceipt || isRevoking) return;
    setIsRevoking(true);
    setIssue("");
    try {
      await revokePaste(revokeReceipt.id, revokeReceipt.token);
      setRevoked(true);
      setRevokeReceipt(null);
      setConfirmingRevoke(false);
      setPasteZkKey("");
      setPasteEncryptionKey("");
      setShowQr(false);
      setQrDataUrl(null);
      setCopyStatus("Link permanently revoked");
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setRevoked(true);
        setRevokeReceipt(null);
        setConfirmingRevoke(false);
        setCopyStatus("Link was already destroyed");
      } else {
        setIssue("Could not revoke the link right now. Check your connection and try again.");
      }
    } finally {
      setIsRevoking(false);
    }
  };

  const handleMintClaimCode = async () => {
    if (!createdPasteId || claimCode) return;
    try {
      setIsMintingClaim(true);
      const minted = await mintClaimCode(createdPasteId);
      setClaimCode(minted.claimCode);
      setClaimCopied(false);
      toast.success("Claim code ready (10m · single-use)");
    } catch {
      toast.error("Unable to mint a claim code.");
    } finally {
      setIsMintingClaim(false);
    }
  };

  const handleCopyClaimCode = async () => {
    if (!claimCode) return;
    try {
      await navigator.clipboard.writeText(claimCode);
      setClaimCopied(true);
      setCopyStatus("Claim code copied");
      window.setTimeout(() => setClaimCopied(false), 2400);
    } catch {
      setIssue("Could not copy the claim code. Copy it manually.");
    }
  };

  const copyLink = async (url: string, selectOnFailure = true) => {
    setIssue("");
    setIsCopying(true);
    setCopyStatus("");
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus("Link copied");
    } catch {
      if (selectOnFailure) {
        const input = formRef.current?.querySelector<HTMLInputElement>("#share-url");
        input?.focus();
        input?.select();
      }
      setIssue("Select the link to copy it manually.");
    } finally {
      setIsCopying(false);
    }
  };

  const handleCopyWhisper = async () => {
    const urlToCopy = shareLink;
    if (!urlToCopy) return;
    setCopyStatus("");
    try {
      await navigator.clipboard.writeText(whisperNote(urlToCopy));
      setIssue("");
      setCopyStatus("Share note copied");
    } catch {
      toast.error("Unable to copy note.");
    }
  };

  const handleCopyKey = async () => {
    setCopyStatus("");
    try {
      await navigator.clipboard.writeText(pasteEncryptionKey);
      setIssue("");
      setCopyStatus("Key copied. Send it separately.");
    } catch {
      toast.error("Unable to copy key. Allow clipboard access and try again.");
    }
  };

  const handleShareLink = async () => {
    if (!shareLink || sharing) return;
    setSharing(true);
    setIssue("");
    setCopyStatus("");
    try {
      if (!(await tryShare(sharePayload(shareLink)))) await copyLink(shareLink);
    } finally {
      setSharing(false);
    }
  };

  const handleSaveImage = async () => {
    const urlToShare = shareLink;
    if (!urlToShare) return;
    try {
      setIsSavingImage(true);
      const blob = await renderShareImage(urlToShare, shareImageColorsFromDocument(), {
        burn: burnAfterReading,
        encryptionLabel: pasteZeroKnowledge
          ? "zero-knowledge"
          : pasteEncryption !== "none"
            ? encryptionChipLabel[pasteEncryption]
            : undefined,
      });
      const file = new File([blob], `copypaste-${pasteIdFromShareUrl(urlToShare)}.png`, {
        type: "image/png",
      });
      if (await tryShare({ files: [file], title: "copypaste.fyi" })) return;
      downloadBlob(file, file.name);
    } catch {
      toast.error("Unable to make share image.");
    } finally {
      setIsSavingImage(false);
    }
  };

  // Render the QR code lazily — only once the toggle is opened.
  useEffect(() => {
    if (!shareLink || !showQr) return;
    let cancelled = false;
    void import("qrcode")
      .then((QRCode) => QRCode.toDataURL(shareLink, { margin: 1, width: 160 }))
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (cancelled) return;
        setQrDataUrl(null);
        toast.error("Unable to generate QR code.");
      });
    return () => {
      cancelled = true;
    };
  }, [shareLink, showQr]);

  const newPaste = () => {
    submitting.current = null;
    setShareLink(null);
    setShortShareUrl(null);
    setCreatedPasteId(null);
    setClaimCode(null);
    setClaimCopied(false);
    setCopyStatus("");
    setIssue("");
    setPasteEncryption("none");
    setPasteEncryptionKey("");
    setPasteZeroKnowledge(false);
    setPasteZkPassphraseUsed(false);
    setPasteZkKey("");
    setRevokeReceipt(null);
    setConfirmingRevoke(false);
    setRevoked(false);
    setAgentMode(false);
    setOptionsOpen(false);
    setShowQr(false);
    setQrDataUrl(null);
  };

  const composeForAgent = () => {
    if (mutation.isPending) return;
    if (!isServerEncrypted) {
      const key = createSecureEncryptionKey();
      if (!key) return;
      if (shareLink) newPaste();
      setZkPassphrase("");
      setEncryptionMode("server_side");
      setEncryptionKey(key);
      setEncryption("aes256_gcm");
    } else if (validateEncryptionKey(encryptionKey)) {
      setIssue("Enter a valid key before selecting AI agent.");
      setOptionsOpen(true);
      return;
    }
    setOptionsOpen(false);
    setAgentMode(true);
  };

  if (agents) {
    return (
      <AgentWorkspace
        onCompose={() => {
          composeForAgent();
          navigate("/");
        }}
      />
    );
  }

  return (
    <form
      ref={formRef}
      aria-label={shareLink ? "Share paste" : "New paste"}
      className="workspace flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {shareLink ? (
        <section
          className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-5 sm:py-10"
          aria-label={revoked ? "Paste revoked" : "Paste created"}
        >
          {revoked ? (
            <div className="result my-auto w-full max-w-md space-y-5">
              <div className="space-y-2">
                <p className="inline-flex items-center gap-2 text-sm font-medium text-danger">
                  <ShieldOff className="h-4 w-4" aria-hidden="true" />
                  <span role="status">{copyStatus || "Link revoked"}</span>
                </p>
                <h1
                  tabIndex={-1}
                  ref={resultHeading}
                  className="text-2xl font-semibold tracking-tight outline-none"
                >
                  Paste destroyed
                </h1>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  This paste and any short aliases have been permanently deleted. Opening the link
                  now returns 404.
                </p>
              </div>
              <button type="button" onClick={newPaste} className="primary w-full sm:w-auto">
                New paste
              </button>
            </div>
          ) : (
            <div className="result my-auto w-full max-w-2xl space-y-4">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="inline-flex items-center gap-2 text-sm font-medium text-success">
                    {pasteZeroKnowledge ? (
                      <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Check className="h-4 w-4" aria-hidden="true" />
                    )}
                    <span role="status">
                      {copyStatus || (pasteZeroKnowledge ? "Encrypted locally" : "Paste created")}
                    </span>
                  </p>
                  {pasteZeroKnowledge && (
                    <span className="zk-pill">
                      Zero-knowledge · key in #zk
                      {pasteZkPassphraseUsed ? " + passphrase" : ""}
                    </span>
                  )}
                </div>
                <h1
                  tabIndex={-1}
                  ref={resultHeading}
                  className="text-2xl font-semibold tracking-tight outline-none"
                >
                  {agentMode ? "Agent receipt ready" : "Your link is ready"}
                </h1>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {pasteZeroKnowledge
                    ? pasteZkPassphraseUsed
                      ? "Encrypted in your browser (AES-256-GCM). The key lives only in the #zk link fragment; recipients also need your passphrase."
                      : "Encrypted in your browser (AES-256-GCM). The key lives only in the #zk link fragment and never reached the server."
                    : pasteEncryptionKey
                      ? "This link needs a separate key. Save the key or receipt before leaving."
                      : "Anyone with the link can read this unlisted paste."}
                  {burnAfterReading
                    ? " The first successful read uses the link."
                    : " Expires in " +
                      retentionOptions
                        .find((item) => item.value === retentionMinutes)
                        ?.label.replace(" (default)", "") +
                      "."}
                </p>
              </div>
              {agentMode && !pasteZeroKnowledge && (
                <AgentHandoff
                  primary
                  url={shareLink}
                  secret={pasteEncryptionKey}
                  algorithm={pasteEncryption}
                  burn={burnAfterReading}
                />
              )}
              {issue && (
                <p role="alert" className="text-danger">
                  {issue}
                </p>
              )}
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="share-url"
                  type="text"
                  readOnly
                  aria-label="Share link"
                  value={shareLink}
                  onFocus={(event) => event.target.select()}
                  className={`${inputClasses} min-h-12 font-mono text-xs sm:min-h-11`}
                />
                <button
                  type="button"
                  onClick={() => void copyLink(shareLink)}
                  disabled={isCopying}
                  className={agentMode ? "tool" : "primary"}
                  aria-label="Copy link"
                >
                  <Copy className="h-4 w-4" aria-hidden="true" />
                  {isCopying ? "Copying" : "Copy link"}
                </button>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                {pasteEncryptionKey && (
                  <button className="tool" type="button" onClick={handleCopyKey}>
                    <KeyRound />
                    Copy encryption key
                  </button>
                )}
                {shortShareLink ? (
                  <div className="min-w-48 flex-1 space-y-1">
                    <label htmlFor="short-share-url" className="text-xs text-muted-foreground">
                      Short link
                    </label>
                    <input
                      id="short-share-url"
                      readOnly
                      aria-label="Short link"
                      value={shortShareLink}
                      onFocus={(event) => event.target.select()}
                      className={`${inputClasses} min-h-12 font-mono text-xs sm:min-h-11`}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleMintShortLink()}
                    disabled={isMintingShort || !createdPasteId}
                    className="inline-flex h-12 items-center justify-center gap-2 rounded-md bg-muted px-3 text-sm text-text disabled:opacity-60 sm:h-11"
                  >
                    <Link2 className="h-4 w-4" aria-hidden="true" />
                    {isMintingShort ? "Making short link…" : "Make short link"}
                  </button>
                )}
                {claimCode ? (
                  <div className="flex min-h-12 min-w-52 flex-1 items-center gap-2 rounded-md bg-muted px-3 sm:min-h-11">
                    <div className="min-w-0 flex-1">
                      <span className="block text-[11px] uppercase tracking-wider text-muted-foreground">
                        Claim code · 10m single-use
                      </span>
                      <code
                        data-testid="claim-code-value"
                        className="block truncate font-mono text-sm font-semibold tracking-wider text-text"
                      >
                        {claimCode}
                      </code>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCopyClaimCode()}
                      className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-surface px-2.5 text-xs font-medium text-text shadow-soft"
                      aria-label="Copy claim code"
                    >
                      {claimCopied ? (
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      {claimCopied ? "Copied" : "Copy"}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleMintClaimCode()}
                    disabled={isMintingClaim || !createdPasteId}
                    className="inline-flex h-12 items-center justify-center gap-2 rounded-md bg-muted px-3 text-sm text-text disabled:opacity-60 sm:h-11"
                    aria-label="Get claim code"
                  >
                    <Braces className="h-4 w-4" aria-hidden="true" />
                    {isMintingClaim ? "Minting code…" : "Claim code"}
                  </button>
                )}
              </div>
              <div className="share-actions grid grid-cols-4 gap-2 sm:flex sm:flex-wrap">
                <button
                  type="button"
                  onClick={handleShareLink}
                  disabled={sharing || isSavingImage}
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-md bg-muted px-3 text-sm text-text sm:h-11"
                  aria-label="Share link"
                >
                  <Share2 className="h-4 w-4" aria-hidden="true" />
                  Share
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setQrDataUrl(null);
                    setShowQr((open) => !open);
                  }}
                  aria-pressed={showQr}
                  className={`inline-flex h-12 items-center justify-center gap-2 rounded-md px-3 text-sm sm:h-11 ${
                    showQr ? "bg-text text-background" : "bg-muted text-text"
                  }`}
                  aria-label={showQr ? "Hide QR code" : "Show QR code"}
                >
                  <QrCode className="h-4 w-4" aria-hidden="true" />
                  QR
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveImage()}
                  disabled={isSavingImage || sharing}
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-md bg-muted px-3 text-sm text-text disabled:opacity-60 sm:h-11"
                  aria-label={isSavingImage ? "Saving share image…" : "Save share image"}
                >
                  <ImageDown className="h-4 w-4" aria-hidden="true" />
                  {isSavingImage ? "Saving" : "Image"}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyWhisper()}
                  disabled={isCopying}
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-md bg-muted px-3 text-sm text-text disabled:opacity-60 sm:h-11"
                  aria-label="Copy a share note"
                >
                  <ScrollText className="h-4 w-4" aria-hidden="true" />
                  Note
                </button>
              </div>
              {showQr && qrDataUrl && (
                <div className="w-fit rounded-lg bg-surface p-2 shadow-soft">
                  <img
                    src={qrDataUrl}
                    alt="QR code for the paste share link"
                    width={160}
                    height={160}
                    className="block h-40 w-40 rounded-md"
                  />
                </div>
              )}
              {revokeReceipt && (
                <div
                  className="flex flex-wrap items-center gap-2 border-t border-border pt-3"
                  aria-label="Sender kill switch"
                >
                  {confirmingRevoke ? (
                    <>
                      <span className="text-sm font-medium text-text">
                        Permanently destroy this paste now?
                      </span>
                      <div className="ml-auto flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmingRevoke(false)}
                          disabled={isRevoking}
                          className="tool"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleConfirmRevoke()}
                          disabled={isRevoking}
                          className="danger-confirm inline-flex min-h-11 items-center gap-2 rounded-md px-3.5 text-sm"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                          {isRevoking ? "Revoking…" : "Confirm revoke"}
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setConfirmingRevoke(true)}
                        className="tool text-danger"
                      >
                        <ShieldOff className="h-4 w-4" aria-hidden="true" />
                        <span className="text-danger">Revoke link</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCopyRevokeReceipt()}
                        className="tool"
                        title="Copy one-time revoke receipt before closing this tab"
                      >
                        <KeyRound className="h-4 w-4" aria-hidden="true" />
                        Copy revoke receipt
                      </button>
                    </>
                  )}
                </div>
              )}
              {!agentMode && !pasteZeroKnowledge && (
                <AgentHandoff
                  url={shareLink}
                  secret={pasteEncryptionKey}
                  algorithm={pasteEncryption}
                  burn={burnAfterReading}
                />
              )}
              <div className="flex gap-2 border-t border-border pt-4">
                <button
                  type="button"
                  onClick={newPaste}
                  className="inline-flex h-12 flex-1 items-center justify-center rounded-md bg-muted text-sm font-medium sm:h-11"
                >
                  New paste
                </button>
                <a
                  href={shareLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-12 flex-1 items-center justify-center rounded-md text-sm font-medium text-muted-foreground hover:bg-muted hover:text-text sm:h-11"
                >
                  Open <ArrowUpRight className="ml-2 size-4" />
                </a>
              </div>
            </div>
          )}
        </section>
      ) : (
        <>
          <h1 className="sr-only">New paste</h1>
          <fieldset className="sheet" disabled={mutation.isPending}>
            <legend className="sr-only">Paste content and sharing options</legend>
            <label className="sr-only" htmlFor="content">
              Content
            </label>
            <div
              inert={mutation.isPending}
              onFocus={() => {
                if (window.matchMedia?.("(max-width: 820px)").matches) setOptionsOpen(false);
              }}
              onBlur={() => {
                // Flush mobile edits before switching workspaces or changing format.
                window.clearTimeout(idleRef.current);
                setContent(contentRef.current);
              }}
              onPaste={(event) => {
                if (reading || mutation.isPending) return;
                const items = Array.from(event.clipboardData?.items ?? []);
                const images = items
                  .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
                  .map((item) => item.getAsFile())
                  .filter((file): file is File => Boolean(file));
                if (images.length > 0) {
                  event.preventDefault();
                  void importFiles(images);
                }
              }}
              onKeyDownCapture={(event) => {
                if (
                  event.key === "Enter" &&
                  (event.metaKey || event.ctrlKey) &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  submitForm(event.nativeEvent);
                }
              }}
              className={`editor-area relative flex min-h-0 flex-1 flex-col overflow-hidden ${isDragging ? "bg-muted/40" : ""}`}
              onDragEnter={(event) => {
                event.preventDefault();
                setIsDragging(true);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(event) => {
                event.preventDefault();
                setIsDragging(false);
                const files = Array.from(event.dataTransfer.files ?? []);
                if (files.length > 0 && !reading && !mutation.isPending) {
                  void importFiles(files);
                }
              }}
            >
              {stagedFiles.length > 0 && (
                <div
                  role="tablist"
                  aria-label="Staged files"
                  className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border pb-1"
                >
                  {stagedFiles.map((entry, idx) => {
                    const active = idx === activeFileIndex;
                    const isImg = isSafeImageEntry(entry);
                    return (
                      <div
                        key={`${entry.name}-${idx}`}
                        className={
                          active
                            ? "inline-flex h-8 shrink-0 items-center gap-1.5 border-b-2 border-accent px-2.5 font-mono text-xs text-text"
                            : "inline-flex h-8 shrink-0 items-center gap-1.5 border-b-2 border-transparent px-2.5 font-mono text-xs text-muted-foreground hover:text-text"
                        }
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setActiveFileIndex(idx)}
                          className="inline-flex items-center gap-1.5"
                        >
                          {isImg && <ImageIcon className="h-3.5 w-3.5 text-accent" aria-hidden="true" />}
                          <span>{entry.name}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove ${entry.name}`}
                          onClick={() => removeStagedFile(idx)}
                          className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-text"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {stagedFiles.length > 0 &&
              stagedFiles[activeFileIndex] &&
              isSafeImageEntry(stagedFiles[activeFileIndex]) ? (
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto p-4">
                  <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
                    <span className="text-text">{stagedFiles[activeFileIndex].name}</span>
                    {stagedFiles[activeFileIndex].width && stagedFiles[activeFileIndex].height && (
                      <span>
                        {stagedFiles[activeFileIndex].width}×{stagedFiles[activeFileIndex].height}
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1 rounded bg-accent/10 px-2 py-0.5 text-accent">
                      <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      EXIF stripped
                    </span>
                  </div>
                  <img
                    src={`data:${stagedFiles[activeFileIndex].mimeType};base64,${stagedFiles[activeFileIndex].content}`}
                    alt={stagedFiles[activeFileIndex].name}
                    className="max-h-[42vh] max-w-full rounded-md border border-border bg-surface object-contain"
                  />
                </div>
              ) : (
                <div className="relative min-h-0 flex-1">
                  <MonacoEditor
                    value={
                      stagedFiles.length > 0 && stagedFiles[activeFileIndex]
                        ? stagedFiles[activeFileIndex].content
                        : content
                    }
                    onChange={setLiveContent}
                    format={
                      stagedFiles.length > 0 && stagedFiles[activeFileIndex]?.format
                        ? stagedFiles[activeFileIndex].format!
                        : format
                    }
                    height="100%"
                    className="absolute inset-0 h-full min-h-0 w-full"
                  />
                </div>
              )}

              {isDragging ? (
                <p className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/80 text-sm text-muted-foreground">
                  Drop text, code, or image files (EXIF stripped locally)
                </p>
              ) : null}
            </div>
            <div className="editor-info">
              <span className="empty:hidden" role="status">
                {reading ? "Reading…" : notice}
              </span>
              <span>
                {stats.chars
                  ? `${stats.chars} chars · ${stats.lines} line${stats.lines === 1 ? "" : "s"}`
                  : "Drop files or images · 1 MiB max"}
              </span>
              {stats.bytes > MAX_PASTE_BYTES * 0.9 && (
                <span className="text-danger">{Math.ceil(stats.bytes / 1024)} / 1024 KiB</span>
              )}
              {preRedactionDraft !== null && (
                <button
                  type="button"
                  className="inline-action"
                  onClick={handleUndoRedaction}
                  aria-label="Undo redaction"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  Undo redaction ({lastRedactedCount})
                </button>
              )}
              {!isEncrypted &&
                preRedactionDraft === null &&
                review === null &&
                liveSecrets.length > 0 && (
                  <button
                    type="button"
                    className="inline-action"
                    onClick={handleRedactSecrets}
                  >
                    <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                    Redact {liveSecrets.length} secret{liveSecrets.length === 1 ? "" : "s"}
                  </button>
                )}
              {agentMode ? (
                <span className="agent-note" role="status">
                  Server-side encryption · The private receipt includes the key.
                </span>
              ) : isZkMode ? (
                <span className="ml-auto hidden text-accent md:inline-flex md:items-center md:gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  Zero-knowledge E2EE · key stays in #zk
                </span>
              ) : (
                <span className="ml-auto hidden md:block">
                  Unlisted ·{" "}
                  {isServerEncrypted ? "Server-side encryption" : "Anyone with the link can read"}
                </span>
              )}
            </div>
            <div className={optionsOpen ? "settings expanded" : "settings"}>
              {(showWriteToken || writeCredential) && (
                <div className="space-y-1.5 px-3 pt-3 sm:px-4">
                  <label className={fieldLabelClasses} htmlFor="write-credential">
                    Write token
                  </label>
                  <input
                    id="write-credential"
                    type="password"
                    autoComplete="off"
                    value={writeCredential}
                    onChange={(event) => {
                      const next = event.target.value;
                      setWriteCredential(next);
                      sessionStorage.setItem("copypaste.write-token", next);
                    }}
                    placeholder="Operator credential for this instance"
                    className={`${inputClasses} min-h-12 sm:min-h-10`}
                  />
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    Sent as X-CopyPaste-Write-Token. Stored only in this browser session.
                  </p>
                </div>
              )}
              {isEncrypted && !agentMode && (
                <div className="encryption-fields space-y-2.5 px-3 pt-3 sm:px-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="mode-switch" role="group" aria-label="Encryption mode">
                      <button
                        type="button"
                        aria-pressed={isZkMode}
                        onClick={() => selectEncryptionMode("zero_knowledge")}
                      >
                        <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                        Zero-knowledge (E2EE)
                      </button>
                      <button
                        type="button"
                        aria-pressed={isServerEncrypted}
                        onClick={() => selectEncryptionMode("server_side")}
                      >
                        <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                        Server-side
                      </button>
                    </div>
                  </div>
                  {isZkMode ? (
                    <div className="space-y-1.5">
                      <label className={fieldLabelClasses} htmlFor="zkPassphrase">
                        Passphrase (optional)
                      </label>
                      <input
                        id="zkPassphrase"
                        type="password"
                        autoComplete="new-password"
                        value={zkPassphrase}
                        onChange={(event) => setZkPassphrase(event.target.value)}
                        placeholder="Optional extra passphrase (PBKDF2-SHA256)"
                        className={`${inputClasses} min-h-12 font-mono sm:min-h-10`}
                      />
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        Encrypted in your browser (AES-256-GCM). The decryption key stays in the{" "}
                        <code>#zk</code> fragment and is never sent to the server.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="grid gap-2 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto] sm:items-end">
                        <div className="min-w-0">
                          <label className={fieldLabelClasses} htmlFor="encryption">
                            Algorithm
                          </label>
                          <select
                            id="encryption"
                            value={encryption}
                            onChange={(event) =>
                              setEncryption(event.target.value as EncryptionAlgorithm)
                            }
                            className={`${inputClasses} min-h-12 sm:min-h-10`}
                          >
                            {encryptionOptions
                              .filter((option) => option.value !== "none")
                              .map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                          </select>
                        </div>
                        <div className="min-w-0">
                          <label className={fieldLabelClasses} htmlFor="encryptionKey">
                            Encryption key
                          </label>
                          <input
                            id="encryptionKey"
                            type="password"
                            autoComplete="new-password"
                            value={encryptionKey}
                            onChange={(event) => setEncryptionKey(event.target.value)}
                            placeholder="Shared secret or passphrase"
                            className={`${inputClasses} min-h-12 font-mono sm:min-h-10`}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={handleGenerateEncryptionKey}
                          className="inline-flex h-12 w-full shrink-0 items-center justify-center rounded-md bg-muted px-3 text-sm font-medium text-text hover:bg-border sm:h-10 sm:w-auto"
                        >
                          Generate
                        </button>
                      </div>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        Server-side encryption. Send the key separately from the link.
                      </p>
                    </>
                  )}
                </div>
              )}
            </div>
            {(issue || stats.bytes > MAX_PASTE_BYTES) && (
              <p className="issue" role="alert">
                {issue || "Shorten your paste to 1 MiB or less."}
              </p>
            )}
            {burnAfterReading && (
              <p className="issue text-warning">
                The page asks before opening. API and raw reads use the link. Deletion is best-effort.
              </p>
            )}
            {review !== null && !isEncrypted && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1 text-sm">
                <p role="alert" className="min-w-52 flex-1">
                  Detected{" "}
                  {reviewSecrets.length > 0
                    ? `${reviewSecrets.length} likely secret${reviewSecrets.length === 1 ? "" : "s"} (${reviewSecretLabels.join(", ")})`
                    : "a possible key or private receipt"}
                  . Anyone with the link could read it.
                </p>
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    className="tool text-accent"
                    onClick={handleRedactSecrets}
                  >
                    <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                    <span className="text-accent">Redact secrets</span>
                  </button>
                  <button
                    type="button"
                    className="tool"
                    onClick={() => {
                      setReview(null);
                      focusEditor();
                    }}
                  >
                    Edit
                  </button>
                  <button type="button" className="tool" onClick={() => submit(true)}>
                    <span className="text-danger">Share anyway</span>
                  </button>
                </div>
              </div>
            )}
            <div className="dock">
              <div className="imports">
                <DockSelect
                  id="format"
                  label="Format"
                  value={format}
                  onChange={(value) => {
                    setAutoFormat(value === "auto");
                    setFormat(value === "auto" ? "plain_text" : (value as PasteFormat));
                  }}
                >
                  <option value="auto">Detect automatically</option>
                  {formatOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </DockSelect>
                {autoFormat && <span className="auto-label">Auto</span>}
                <button
                  type="button"
                  className="tool"
                  title="Open file"
                  aria-label="Open file"
                  disabled={reading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileUp />
                </button>
                <button
                  type="button"
                  disabled={reading}
                  title="Paste from clipboard"
                  aria-label="Paste"
                  onClick={() => void importText()}
                  className="tool"
                >
                  <Clipboard />
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={`${textFileAccept},image/png,image/jpeg,image/webp`}
                  className="hidden"
                  aria-label="Choose files"
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = "";
                    if (files.length > 0) void importFiles(files);
                  }}
                />
                <button
                  className="tool"
                  type="button"
                  aria-pressed={agentMode}
                  title={
                    agentMode
                      ? "Return to link sharing and keep encryption on"
                      : "Create a private JSON receipt for a trusted agent"
                  }
                  onClick={() => {
                    if (agentMode) {
                      setOptionsOpen(true);
                      setAgentMode(false);
                    } else composeForAgent();
                  }}
                >
                  <Braces /> AI agent
                </button>
              </div>
              <button
                type="button"
                className="options-toggle"
                aria-expanded={optionsOpen}
                aria-controls="paste-options"
                onClick={() => setOptionsOpen(!optionsOpen)}
              >
                <SlidersHorizontal size={16} /> Options{" "}
                <span className="summary">
                  {retentionOptions
                    .find((item) => item.value === retentionMinutes)
                    ?.label.replace(" (default)", "")}
                  {burnAfterReading ? " · Burn" : ""} ·{" "}
                  {isZkMode ? "Zero-knowledge" : isServerEncrypted ? "Server-encrypted" : "Unencrypted"}
                </span>
                <ChevronDown size={16} />
              </button>
              <div id="paste-options" className={optionsOpen ? "options expanded" : "options"}>
                <div className="expiry">
                  <Clock3 size={17} />
                  <DockSelect
                    id="retention"
                    label="Expires in"
                    value={String(retentionMinutes)}
                    onChange={(value) => setRetentionMinutes(Number(value))}
                  >
                    {retentionOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label.replace(" (default)", "")}
                      </option>
                    ))}
                  </DockSelect>
                </div>
                <button
                  className="tool"
                  type="button"
                  role="switch"
                  aria-checked={burnAfterReading}
                  onClick={() => setBurnAfterReading(!burnAfterReading)}
                >
                  <Flame />
                  <span>
                    Burn<span className="sr-only"> after reading</span>
                  </span>
                </button>
                <button
                  className="tool"
                  type="button"
                  onClick={() => {
                    setAgentMode(false);
                    toggleEncryption();
                  }}
                  aria-pressed={isEncrypted}
                  aria-label="Encrypt"
                >
                  {isZkMode ? <ShieldCheck /> : <Lock />}
                  {isZkMode ? "Zero-knowledge" : "Encrypt"}
                </button>
              </div>
              <button
                type="submit"
                className="primary"
                disabled={mutation.isPending || reading}
                aria-label="Get link"
                aria-keyshortcuts="Meta+Enter Control+Enter"
                title="Get link (⌘ Enter or Ctrl Enter)"
              >
                {mutation.isPending ? "Creating…" : "Get link"}
                <kbd aria-hidden="true">
                  {/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"} ↵
                </kbd>
              </button>
            </div>
          </fieldset>
        </>
      )}
    </form>
  );
};

function DockSelect({
  id,
  label,
  value,
  onChange,
  children,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <label className="sr-only" htmlFor={id}>
        {label}
      </label>
      <div className="relative">
        <select
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="picker"
        >
          {children}
        </select>
        <ChevronDown
          className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
      </div>
    </div>
  );
}
