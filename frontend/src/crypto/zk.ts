import type { PasteFormat } from "../api/types";

export const ZK_ENVELOPE_VERSION = 1 as const;
export const ZK_ALGORITHM = "AES-256-GCM" as const;
export const ZK_KDF = "PBKDF2-SHA256" as const;
export const ZK_DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const ZK_MIN_PBKDF2_ITERATIONS = 100_000;
export const ZK_MAX_PBKDF2_ITERATIONS = 2_000_000;

const KEY_BYTES = 32;
const IV_BYTES = 12;
const SALT_BYTES = 16;
const GCM_TAG_BYTES = 16;
const BASE64_CHUNK_BYTES = 0x8000;

export type ZkMode = "fragment" | "fragment+passphrase";

export interface ZkEnvelopeFragment {
  v: typeof ZK_ENVELOPE_VERSION;
  alg: typeof ZK_ALGORITHM;
  mode: "fragment";
  iv: string;
  ct: string;
}

export interface ZkEnvelopePassphrase {
  v: typeof ZK_ENVELOPE_VERSION;
  alg: typeof ZK_ALGORITHM;
  mode: "fragment+passphrase";
  kdf: typeof ZK_KDF;
  iter: number;
  salt: string;
  iv: string;
  ct: string;
}

export type ZkEnvelopeV1 = ZkEnvelopeFragment | ZkEnvelopePassphrase;

export type ZkCryptoErrorCode =
  | "invalid_envelope"
  | "invalid_key"
  | "passphrase_required"
  | "decrypt_failed"
  | "unsupported_version"
  | "crypto_unavailable";

export class ZkCryptoError extends Error {
  readonly code: ZkCryptoErrorCode;

  constructor(code: ZkCryptoErrorCode, message: string) {
    super(message);
    this.name = "ZkCryptoError";
    this.code = code;
  }
}

export interface ZkEncryptOptions {
  passphrase?: string;
  iterations?: number;
  contentType?: string;
}

export interface ZkEncryptResult {
  envelope: string;
  key: string;
  mode: ZkMode;
}

export interface ZkDecryptResult {
  text: string;
  format: PasteFormat;
  mode: ZkMode;
  contentType?: string;
}

const VALID_FORMATS = new Set<PasteFormat>([
  "plain_text",
  "markdown",
  "code",
  "json",
  "javascript",
  "typescript",
  "python",
  "rust",
  "go",
  "cpp",
  "kotlin",
  "java",
  "csharp",
  "php",
  "ruby",
  "bash",
  "yaml",
  "sql",
  "swift",
  "html",
  "css",
]);

const ALLOWED_ENVELOPE_KEYS = new Set(["v", "alg", "mode", "iv", "ct", "kdf", "iter", "salt"]);

const getSubtle = (): SubtleCrypto => {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new ZkCryptoError(
      "crypto_unavailable",
      "WebCrypto AES-256-GCM requires a secure browser context (HTTPS or localhost).",
    );
  }
  return subtle;
};

const randomBytes = (length: number): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(length));
  globalThis.crypto.getRandomValues(out);
  return out;
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
};

export const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_BYTES));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
};

export const base64UrlToBytes = (encoded: string): Uint8Array<ArrayBuffer> => {
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new ZkCryptoError("invalid_key", "Invalid base64url encoding.");
  }
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  if (mod === 1) {
    throw new ZkCryptoError("invalid_key", "Invalid base64url length.");
  }
  const normalized = mod === 0 ? padded : padded + "=".repeat(4 - mod);
  let binary: string;
  try {
    binary = atob(normalized);
  } catch {
    throw new ZkCryptoError("invalid_key", "Unable to decode base64url material.");
  }
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
};

const decodeKeyBytes = (keyB64Url: string): Uint8Array<ArrayBuffer> => {
  const trimmed = keyB64Url.trim();
  const normalized = trimmed.startsWith("v1.") ? trimmed.slice(3) : trimmed;
  if (!normalized) {
    throw new ZkCryptoError("invalid_key", "Missing zero-knowledge key.");
  }
  const bytes = base64UrlToBytes(normalized);
  if (bytes.byteLength !== KEY_BYTES) {
    throw new ZkCryptoError("invalid_key", "Zero-knowledge key must be 256 bits.");
  }
  return bytes;
};

type ZkAadInput =
  | Omit<ZkEnvelopeFragment, "iv" | "ct">
  | Omit<ZkEnvelopePassphrase, "iv" | "ct">;

const buildAad = (envelope: ZkAadInput): ArrayBuffer => {
  const canonical =
    envelope.mode === "fragment+passphrase"
      ? `copypaste-zk|v${envelope.v}|${envelope.alg}|${envelope.mode}|${envelope.kdf}|${envelope.iter}|${envelope.salt}`
      : `copypaste-zk|v${envelope.v}|${envelope.alg}|${envelope.mode}`;
  return toArrayBuffer(new TextEncoder().encode(canonical));
};

const importAesKey = async (
  keyBytes: Uint8Array<ArrayBuffer>,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> => {
  return getSubtle().importKey("raw", keyBytes, { name: "AES-GCM", length: 256 }, false, [usage]);
};

const derivePassphraseKey = async (
  fragmentKeyBytes: Uint8Array<ArrayBuffer>,
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> => {
  const subtle = getSubtle();
  const encoder = new TextEncoder();
  const prefix = encoder.encode("copypaste-zk-v1:");
  const sep = encoder.encode(":");
  const passBytes = encoder.encode(passphrase);

  const combined = new Uint8Array(
    new ArrayBuffer(prefix.byteLength + fragmentKeyBytes.byteLength + sep.byteLength + passBytes.byteLength),
  );
  let offset = 0;
  combined.set(prefix, offset);
  offset += prefix.byteLength;
  combined.set(fragmentKeyBytes, offset);
  offset += fragmentKeyBytes.byteLength;
  combined.set(sep, offset);
  offset += sep.byteLength;
  combined.set(passBytes, offset);

  const baseKey = await subtle.importKey("raw", combined, "PBKDF2", false, ["deriveKey"]);
  combined.fill(0);

  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
};

/**
 * Parse and strictly validate a serialized v1 zero-knowledge envelope without decrypting it.
 */
export const parseZkEnvelope = (raw: string): ZkEnvelopeV1 => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ZkCryptoError("invalid_envelope", "Corrupt zero-knowledge envelope.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ZkCryptoError("invalid_envelope", "Zero-knowledge envelope must be a JSON object.");
  }

  const record = parsed as Record<string, unknown>;
  for (const field of Object.keys(record)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(field)) {
      throw new ZkCryptoError("invalid_envelope", "Envelope contains unexpected fields.");
    }
  }

  if (record.v !== ZK_ENVELOPE_VERSION) {
    throw new ZkCryptoError("unsupported_version", "Unsupported zero-knowledge envelope version.");
  }
  if (record.alg !== ZK_ALGORITHM) {
    throw new ZkCryptoError("invalid_envelope", "Unsupported zero-knowledge cipher.");
  }
  if (typeof record.iv !== "string" || typeof record.ct !== "string") {
    throw new ZkCryptoError("invalid_envelope", "Missing ciphertext fields in envelope.");
  }

  const ivBytes = base64UrlToBytes(record.iv);
  const ctBytes = base64UrlToBytes(record.ct);
  if (ivBytes.byteLength !== IV_BYTES || ctBytes.byteLength < GCM_TAG_BYTES) {
    throw new ZkCryptoError("invalid_envelope", "Invalid ciphertext geometry in envelope.");
  }

  if (record.mode === "fragment") {
    if ("kdf" in record || "iter" in record || "salt" in record) {
      throw new ZkCryptoError("invalid_envelope", "Unexpected KDF metadata in fragment envelope.");
    }
    return {
      v: ZK_ENVELOPE_VERSION,
      alg: ZK_ALGORITHM,
      mode: "fragment",
      iv: record.iv,
      ct: record.ct,
    };
  }

  if (record.mode === "fragment+passphrase") {
    if (record.kdf !== ZK_KDF) {
      throw new ZkCryptoError("invalid_envelope", "Unsupported key derivation function.");
    }
    if (
      typeof record.iter !== "number" ||
      !Number.isSafeInteger(record.iter) ||
      record.iter < ZK_MIN_PBKDF2_ITERATIONS ||
      record.iter > ZK_MAX_PBKDF2_ITERATIONS
    ) {
      throw new ZkCryptoError("invalid_envelope", "Invalid key derivation iteration count.");
    }
    if (typeof record.salt !== "string") {
      throw new ZkCryptoError("invalid_envelope", "Missing key derivation salt.");
    }
    const saltBytes = base64UrlToBytes(record.salt);
    if (saltBytes.byteLength !== SALT_BYTES) {
      throw new ZkCryptoError("invalid_envelope", "Invalid key derivation salt length.");
    }
    return {
      v: ZK_ENVELOPE_VERSION,
      alg: ZK_ALGORITHM,
      mode: "fragment+passphrase",
      kdf: ZK_KDF,
      iter: record.iter,
      salt: record.salt,
      iv: record.iv,
      ct: record.ct,
    };
  }

  throw new ZkCryptoError("invalid_envelope", "Unknown zero-knowledge envelope mode.");
};

export const isZkEnvelope = (raw: string): boolean => {
  try {
    parseZkEnvelope(raw);
    return true;
  } catch {
    return false;
  }
};

/**
 * Encrypt plaintext + format purely client-side using WebCrypto AES-256-GCM.
 * Returns the opaque envelope (safe to upload) and the 256-bit fragment key (must stay in `#zk=`).
 */
export const encryptZeroKnowledge = async (
  text: string,
  format: PasteFormat,
  options: ZkEncryptOptions = {},
): Promise<ZkEncryptResult> => {
  const subtle = getSubtle();
  const keyBytes = randomBytes(KEY_BYTES);
  const ivBytes = randomBytes(IV_BYTES);
  const key = bytesToBase64Url(keyBytes);
  const iv = bytesToBase64Url(ivBytes);

  const passphrase = options.passphrase?.trim() ? options.passphrase : undefined;
  const innerPayload: { text: string; format: PasteFormat; content_type?: string } = {
    text,
    format,
  };
  if (options.contentType) {
    innerPayload.content_type = options.contentType;
  }
  const payloadBytes = toArrayBuffer(new TextEncoder().encode(JSON.stringify(innerPayload)));

  let cryptoKey: CryptoKey;
  let aad: ArrayBuffer;
  let envelopeObj: ZkEnvelopeV1;

  if (passphrase) {
    const iterations = options.iterations ?? ZK_DEFAULT_PBKDF2_ITERATIONS;
    if (
      !Number.isSafeInteger(iterations) ||
      iterations < ZK_MIN_PBKDF2_ITERATIONS ||
      iterations > ZK_MAX_PBKDF2_ITERATIONS
    ) {
      throw new ZkCryptoError("invalid_envelope", "PBKDF2 iterations out of allowed range.");
    }
    const saltBytes = randomBytes(SALT_BYTES);
    const salt = bytesToBase64Url(saltBytes);
    cryptoKey = await derivePassphraseKey(keyBytes, passphrase, saltBytes, iterations, "encrypt");
    aad = buildAad({
      v: ZK_ENVELOPE_VERSION,
      alg: ZK_ALGORITHM,
      mode: "fragment+passphrase",
      kdf: ZK_KDF,
      iter: iterations,
      salt,
    });
    const cipherBuffer = await subtle.encrypt(
      { name: "AES-GCM", iv: ivBytes, additionalData: aad, tagLength: 128 },
      cryptoKey,
      payloadBytes,
    );
    envelopeObj = {
      v: ZK_ENVELOPE_VERSION,
      alg: ZK_ALGORITHM,
      mode: "fragment+passphrase",
      kdf: ZK_KDF,
      iter: iterations,
      salt,
      iv,
      ct: bytesToBase64Url(new Uint8Array(cipherBuffer)),
    };
  } else {
    cryptoKey = await importAesKey(keyBytes, "encrypt");
    aad = buildAad({
      v: ZK_ENVELOPE_VERSION,
      alg: ZK_ALGORITHM,
      mode: "fragment",
    });
    const cipherBuffer = await subtle.encrypt(
      { name: "AES-GCM", iv: ivBytes, additionalData: aad, tagLength: 128 },
      cryptoKey,
      payloadBytes,
    );
    envelopeObj = {
      v: ZK_ENVELOPE_VERSION,
      alg: ZK_ALGORITHM,
      mode: "fragment",
      iv,
      ct: bytesToBase64Url(new Uint8Array(cipherBuffer)),
    };
  }

  keyBytes.fill(0);

  return {
    envelope: JSON.stringify(envelopeObj),
    key,
    mode: envelopeObj.mode,
  };
};

/**
 * Decrypt a zero-knowledge envelope purely in browser memory.
 * Verifies AES-256-GCM authentication tag and AAD metadata binding.
 */
export const decryptZeroKnowledge = async (
  envelopeRaw: string,
  keyB64Url: string,
  passphrase?: string,
): Promise<ZkDecryptResult> => {
  const envelope = parseZkEnvelope(envelopeRaw);
  const keyBytes = decodeKeyBytes(keyB64Url);
  const ivBytes = base64UrlToBytes(envelope.iv);
  const ctBytes = base64UrlToBytes(envelope.ct);

  let cryptoKey: CryptoKey;
  let aad: ArrayBuffer;

  try {
    if (envelope.mode === "fragment+passphrase") {
      if (!passphrase) {
        throw new ZkCryptoError(
          "passphrase_required",
          "Enter the passphrase to decrypt this paste locally.",
        );
      }
      const saltBytes = base64UrlToBytes(envelope.salt);
      cryptoKey = await derivePassphraseKey(
        keyBytes,
        passphrase,
        saltBytes,
        envelope.iter,
        "decrypt",
      );
      aad = buildAad({
        v: envelope.v,
        alg: envelope.alg,
        mode: envelope.mode,
        kdf: envelope.kdf,
        iter: envelope.iter,
        salt: envelope.salt,
      });
    } else {
      cryptoKey = await importAesKey(keyBytes, "decrypt");
      aad = buildAad({
        v: envelope.v,
        alg: envelope.alg,
        mode: envelope.mode,
      });
    }
  } finally {
    keyBytes.fill(0);
  }

  let plainBuffer: ArrayBuffer;
  try {
    plainBuffer = await getSubtle().decrypt(
      { name: "AES-GCM", iv: ivBytes, additionalData: aad, tagLength: 128 },
      cryptoKey,
      ctBytes,
    );
  } catch {
    throw new ZkCryptoError(
      "decrypt_failed",
      envelope.mode === "fragment+passphrase"
        ? "Could not decrypt locally. Check the passphrase or link."
        : "Could not decrypt locally. The link key is invalid or the data was altered.",
    );
  }

  const decodedText = new TextDecoder("utf-8", { fatal: true }).decode(plainBuffer);
  let payload: unknown;
  try {
    payload = JSON.parse(decodedText);
  } catch {
    throw new ZkCryptoError("decrypt_failed", "Decrypted payload is malformed.");
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    typeof (payload as Record<string, unknown>).text !== "string"
  ) {
    throw new ZkCryptoError("decrypt_failed", "Decrypted payload is missing text.");
  }

  const rawFormat = (payload as Record<string, unknown>).format;
  const format: PasteFormat =
    typeof rawFormat === "string" && VALID_FORMATS.has(rawFormat as PasteFormat)
      ? (rawFormat as PasteFormat)
      : "plain_text";
  const rawContentType = (payload as Record<string, unknown>).content_type;
  const contentType =
    typeof rawContentType === "string" && rawContentType.trim().length > 0
      ? rawContentType
      : undefined;

  return {
    text: (payload as { text: string }).text,
    format,
    mode: envelope.mode,
    ...(contentType ? { contentType } : {}),
  };
};

/** Format `#zk=v1.<key>` fragment value (without leading `#`). */
export const formatZkFragment = (keyB64Url: string): string => {
  decodeKeyBytes(keyB64Url);
  const normalized = keyB64Url.startsWith("v1.") ? keyB64Url.slice(3) : keyB64Url;
  return `zk=v1.${normalized}`;
};

/**
 * Extract and validate a 256-bit zero-knowledge key from `#zk=v1.<key>` or `#k=<key>`.
 * Returns `null` if absent or malformed.
 */
export const parseZkFragment = (hash: string): string | null => {
  if (!hash) return null;
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const raw = params.get("zk") ?? params.get("k");
  if (!raw) return null;
  const key = raw.startsWith("v1.") ? raw.slice(3) : raw;
  try {
    decodeKeyBytes(key);
    return key;
  } catch {
    return null;
  }
};

/**
 * Remove `zk`, `k`, and `key` secret parameters from a URL hash while cleanly
 * preserving unrelated parameters and composable `#L` line anchors
 * (e.g. `#zk=v1.<key>&L=2-5` -> `L2-L5`, `#L2-L5&zk=v1.<key>` -> `L2-L5`).
 */
export const stripZkHash = (hash: string): string => {
  if (!hash) return "";
  const raw = hash.replace(/^#/u, "").trim();
  if (!raw) return "";

  const kept: string[] = [];
  let lineRange: { start: number; end: number } | null = null;

  for (const part of raw.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq === -1) {
      const standalone = /^L(\d+)(?:-L?(\d+))?$/iu.exec(part);
      if (standalone) {
        const a = Number(standalone[1]);
        const b = standalone[2] ? Number(standalone[2]) : a;
        if (Number.isSafeInteger(a) && a >= 1 && Number.isSafeInteger(b) && b >= 1) {
          lineRange = a <= b ? { start: a, end: b } : { start: b, end: a };
          continue;
        }
      }
      kept.push(part);
      continue;
    }
    const name = decodeURIComponent(part.slice(0, eq));
    if (name === "zk" || name === "k" || name === "key") {
      continue;
    }
    if (name === "L" || name === "l") {
      const value = decodeURIComponent(part.slice(eq + 1));
      const match = /^L?(\d+)(?:-L?(\d+))?$/iu.exec(value);
      if (match) {
        const a = Number(match[1]);
        const b = match[2] ? Number(match[2]) : a;
        if (Number.isSafeInteger(a) && a >= 1 && Number.isSafeInteger(b) && b >= 1) {
          lineRange = a <= b ? { start: a, end: b } : { start: b, end: a };
          continue;
        }
      }
    }
    kept.push(part);
  }

  if (lineRange) {
    if (kept.length === 0) {
      return lineRange.start === lineRange.end
        ? `L${lineRange.start}`
        : `L${lineRange.start}-L${lineRange.end}`;
    }
    const rangeParam =
      lineRange.start === lineRange.end
        ? `${lineRange.start}`
        : `${lineRange.start}-${lineRange.end}`;
    kept.push(`L=${rangeParam}`);
  }

  return kept.join("&");
};

/** Build a canonical `/p/<id>#zk=v1.<key>` URL where the key lives ONLY in the `#fragment`. */
export const buildZkShareUrl = (
  shareableUrl: string,
  keyB64Url: string,
  frontendOrigin: string,
): string => {
  const expectedOrigin = new URL(frontendOrigin).origin;
  const url = new URL(shareableUrl, expectedOrigin);
  if (
    url.origin !== expectedOrigin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/p\/[A-Za-z0-9_-]+$/u.test(url.pathname)
  ) {
    throw new Error("The server returned an unsafe paste share URL.");
  }
  url.hash = formatZkFragment(keyB64Url);
  return url.toString();
};

/** Remove any `#fragment` from a URL before passing it to third-party surfaces or logs. */
export const stripZkFragment = (url: string): string => {
  const parsed = new URL(url, globalThis.location?.origin ?? "https://www.copypaste.fyi");
  parsed.hash = "";
  return parsed.toString();
};
