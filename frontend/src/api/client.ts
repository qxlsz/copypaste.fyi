import type {
  CreatePastePayload,
  CreatePasteResponse,
  StatsSummary,
  AuthChallengeResponse,
  UserPasteListResponse,
} from "./types";
import type { PasteViewResponse } from "../server/types";

// In development, use relative /api paths (proxied by Vite)
// In production, use the configured API base
export const API_BASE = import.meta.env.DEV ? "/api" : (import.meta.env.VITE_API_BASE ?? "/api");

const requestOrigin = (url: string): string => {
  const frontendOrigin = globalThis.location?.origin ?? "http://localhost";
  return new URL(url, frontendOrigin).origin;
};

const guardedApiHeaderOptions = (
  url: string,
  headers: Record<string, string>,
): Pick<RequestInit, "credentials" | "headers" | "redirect"> => {
  if (requestOrigin(url) !== requestOrigin(API_BASE)) {
    throw new Error("Refusing to send secrets outside the API origin");
  }

  return {
    credentials: "omit",
    headers,
    redirect: "error",
  };
};

// Bearer credentials are opt-in per endpoint and are never attached unless the
// request targets the exact origin configured for the API. This prevents a
// future absolute-URL refactor from accidentally disclosing a live session.
const bearerRequestOptions = (
  url: string,
  token?: string | null,
): Pick<RequestInit, "credentials" | "headers" | "redirect"> => {
  if (!token) return {};
  return guardedApiHeaderOptions(url, { Authorization: `Bearer ${token}` });
};

// Typed error thrown for non-2xx API responses so callers can branch on
// status / machine-readable code instead of matching message strings.
export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

const jsonFetch = async <T>(input: RequestInfo, init?: RequestInit): Promise<T> => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000); // 10 second timeout

  try {
    const response = await fetch(input, {
      ...init,
      // API requests may contain paste bodies, login proofs, or decryption
      // material even when they do not carry an Authorization header. Never
      // attach ambient browser credentials and never replay them through an
      // HTTP redirect.
      credentials: "omit",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        ...(init?.headers ?? {}),
      },
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      if (response.status >= 500) {
        if (import.meta.env.DEV) {
          console.error(`[API] ${response.status} error:`, body);
        }
        throw new ApiError("Something went wrong. Please try again later.", response.status);
      }
      // For 4xx: use structured API error message if schema conforms {code, message}
      let userMessage = `Request failed (${response.status})`;
      let code: string | undefined;
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (typeof parsed.message === "string" && typeof parsed.code === "string") {
          userMessage = parsed.message;
          code = parsed.code;
        }
      } catch {
        // body is not JSON — use generic message
      }
      throw new ApiError(userMessage, response.status, code);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Request timed out. Please check if the backend is running.", { cause: error });
    }
    throw error;
  }
};

interface AuthProviders {
  challenge?: boolean;
  google?: string | null;
}

export const fetchAuthProviders = async (): Promise<AuthProviders | null> => {
  try {
    const response = await fetch(`${API_BASE}/auth/providers`, { credentials: "omit" });
    return response.ok ? await response.json() : null;
  } catch {
    // Provider discovery is optional on public and self-hosted instances.
    return null;
  }
};

let createChallengeRequired = false;

export const enableCreateChallenge = (on: boolean): void => {
  createChallengeRequired = on;
};

const fetchCreateChallenge = async (): Promise<string | null> => {
  if (!createChallengeRequired) {
    return null;
  }
  try {
    const ticket = await jsonFetch<{ required?: boolean; challenge?: string | null }>(
      `${API_BASE}/challenge`,
    );
    createChallengeRequired = Boolean(ticket.required);
    return ticket.required && ticket.challenge ? ticket.challenge : null;
  } catch {
    createChallengeRequired = false;
    return null;
  }
};

export const createPaste = async (
  payload: CreatePastePayload,
  credentials?: {
    sessionToken?: string | null;
    writeCredential?: string | null;
  },
): Promise<CreatePasteResponse> => {
  const url = `${API_BASE}/pastes`;
  const credentialHeaders: Record<string, string> = {};
  if (credentials?.sessionToken) {
    credentialHeaders.Authorization = `Bearer ${credentials.sessionToken}`;
  }
  if (credentials?.writeCredential) {
    credentialHeaders["X-CopyPaste-Write-Token"] = credentials.writeCredential;
  }
  const challenge = await fetchCreateChallenge();
  if (challenge) {
    credentialHeaders["X-CopyPaste-Challenge"] = challenge;
  }
  try {
    return await jsonFetch<CreatePasteResponse>(url, {
      ...(Object.keys(credentialHeaders).length > 0
        ? guardedApiHeaderOptions(url, credentialHeaders)
        : undefined),
      method: "POST",
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      throw new ApiError(
        "Posting requires an operator-issued write credential.",
        401,
        "write_credential_required",
      );
    }
    throw error;
  }
};

export const createPasteAlias = async (id: string): Promise<CreatePasteResponse> => {
  if (!/^[A-Za-z0-9_-]+$/u.test(id)) {
    throw new Error("Invalid paste id");
  }
  return jsonFetch<CreatePasteResponse>(`${API_BASE}/pastes/${id}/alias`, {
    method: "POST",
    body: "{}",
  });
};

const adminToken = (): string | null => {
  try {
    return sessionStorage.getItem("copypaste-admin-token");
  } catch {
    return null;
  }
};

export const setAdminToken = (token: string): void => {
  sessionStorage.setItem("copypaste-admin-token", token);
};

export const fetchStatsSummary = async (): Promise<StatsSummary> => {
  const url = `${API_BASE}/stats/summary`;
  return jsonFetch<StatsSummary>(url, bearerRequestOptions(url, adminToken()));
};

export interface TrafficSummary {
  pageviews: number;
  startedAt?: number;
  pages: Array<{ name: string; count: number }>;
  referrers: Array<{ name: string; count: number }>;
  devices: Array<{ name: string; count: number }>;
  oses?: Array<{ name: string; count: number }>;
  countries?: Array<{ name: string; count: number }>;
}

export const fetchTraffic = async (): Promise<TrafficSummary> => {
  const url = `${API_BASE}/stats/traffic`;
  return jsonFetch<TrafficSummary>(url, bearerRequestOptions(url, adminToken()));
};

export const fetchPaste = async (id: string, key?: string): Promise<PasteViewResponse> => {
  const url = `${API_BASE}/pastes/${encodeURIComponent(id)}`;
  return jsonFetch<PasteViewResponse>(url, {
    ...(key ? guardedApiHeaderOptions(url, { "X-Paste-Key": key }) : undefined),
  });
};

export const rawPasteUrl = (id: string): string => {
  const frontendOrigin = globalThis.location?.origin ?? "http://localhost";
  const apiDirectory = new URL(`${API_BASE.replace(/\/$/, "")}/`, frontendOrigin);
  return new URL(`../raw/${encodeURIComponent(id)}`, apiDirectory).toString();
};

export const fetchAuthChallenge = async (): Promise<AuthChallengeResponse> => {
  const url = `${API_BASE}/auth/challenge`;
  return jsonFetch<AuthChallengeResponse>(url);
};

export const fetchUserPasteCount = async (
  pubkeyHash: string,
  token?: string | null,
): Promise<{ pasteCount: number }> => {
  const url = `${API_BASE}/user/paste-count?pubkey_hash=${encodeURIComponent(pubkeyHash)}`;
  return jsonFetch<{ pasteCount: number }>(url, bearerRequestOptions(url, token));
};

export const fetchUserPastes = async (
  pubkeyHash: string,
  token?: string | null,
): Promise<UserPasteListResponse> => {
  const url = `${API_BASE}/user/pastes?pubkey_hash=${encodeURIComponent(pubkeyHash)}`;
  return jsonFetch<UserPasteListResponse>(url, bearerRequestOptions(url, token));
};

export const loginWithSignature = async (
  challenge: string,
  signature: string,
  pubkey: string,
): Promise<{ token: string; pubkeyHash: string }> => {
  const url = `${API_BASE}/auth/login`;
  return jsonFetch<{ token: string; pubkeyHash: string }>(url, {
    method: "POST",
    body: JSON.stringify({ challenge, signature, pubkey }),
  });
};

export const logoutUser = async (token?: string | null): Promise<{ success: boolean }> => {
  const url = `${API_BASE}/auth/logout`;
  return jsonFetch<{ success: boolean }>(url, {
    ...bearerRequestOptions(url, token),
    method: "POST",
    body: JSON.stringify({}),
  });
};
