import type { EncryptionAlgorithm } from "../api/types";
import type { PasteViewResponse } from "../server/types";
import type { AgentReceipt } from "./agent";
import { validateEncryptionKey } from "./pasteSecurity";

const algorithms = {
  aes256_gcm: "AES-256-GCM",
  chacha20_poly1305: "ChaCha20-Poly1305",
  xchacha20_poly1305: "XChaCha20-Poly1305",
  kyber_hybrid_aes256_gcm: "ML-KEM hybrid",
} satisfies Record<Exclude<EncryptionAlgorithm, "none">, string>;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

type Receipt = Pick<AgentReceipt, "id" | "key"> & { label: string };

export function parseReceipt(text: string): Receipt | null {
  if (text.length > 16384) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!record(data) || data.copypaste !== 1) return null;
  const { id, url, get, key, algorithm, headers } = data;
  const { origin, protocol, hostname } = window.location;
  if (
    protocol !== "https:" &&
    !(
      protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(hostname)
    )
  )
    return null;
  if (
    typeof id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(id) ||
    (url !== origin + "/p/" + id && url !== origin + "/" + id) ||
    get !== origin + "/api/pastes/" + id
  )
    return null;
  const size = Object.keys(data).length;
  if (size === 4) return { id, label: "Unencrypted" };
  if (
    size !== 7 ||
    typeof algorithm !== "string" ||
    !Object.hasOwn(algorithms, algorithm) ||
    typeof key !== "string" ||
    !/^[ -~]+$/u.test(key) ||
    key.trim() !== key ||
    validateEncryptionKey(key) ||
    !record(headers) ||
    Object.keys(headers).length !== 1 ||
    headers["X-Paste-Key"] !== key
  )
    return null;
  return { id, key, label: algorithms[algorithm as keyof typeof algorithms] };
}

const failures: Record<number, string> = {
  401: "This encrypted paste requires a key. Ask for the complete private receipt.",
  403: "The key was rejected or access is restricted. Check with the sender.",
  404: "Paste missing, expired or already consumed.",
  410: "This paste has expired or was already consumed.",
  423: "This paste is outside its allowed reading window.",
  429: "Too many requests. Wait before reading again.",
};

export type ReadResult = { error: string } | { content: string };

// The shared client can use a remote API base and log response bodies in development.
export async function readReceipt(
  { id, key }: Receipt,
  signal: AbortSignal,
): Promise<ReadResult> {
  try {
    const response = await fetch("/api/pastes/" + encodeURIComponent(id), {
      mode: "same-origin",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: key ? { "X-Paste-Key": key } : {},
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (!response.ok)
      return {
        error:
          failures[response.status] ??
          "Read failed. Check the service before trying again.",
      };
    const body: Partial<PasteViewResponse> | null = await response.json();
    if (body?.id === id && typeof body.content === "string")
      return { content: body.content };
    return {
      error:
        "Unexpected paste response. A one-time paste may have been consumed.",
    };
  } catch {
    return {
      error:
        "Could not confirm the read. A one-time paste may have been consumed.",
    };
  }
}
