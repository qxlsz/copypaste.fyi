export type PasteFormat =
  | "plain_text"
  | "markdown"
  | "code"
  | "json"
  | "javascript"
  | "typescript"
  | "python"
  | "rust"
  | "go"
  | "cpp"
  | "kotlin"
  | "java"
  | "csharp"
  | "php"
  | "ruby"
  | "bash"
  | "yaml"
  | "sql"
  | "swift"
  | "html"
  | "css";

export type EncryptionAlgorithm =
  | "none"
  | "aes256_gcm"
  | "chacha20_poly1305"
  | "xchacha20_poly1305"
  | "kyber_hybrid_aes256_gcm";

export interface CreatePastePayload {
  content: string;
  format: PasteFormat;
  retention_minutes?: number;
  encryption?: {
    algorithm: Exclude<EncryptionAlgorithm, "none">;
    key: string;
  };
  burn_after_reading?: boolean;
  short_link?: boolean;
  zero_knowledge?: boolean;
  claim_code?: boolean;
  claim_code_ttl_seconds?: number;
  content_type?: string;
  time_lock?: {
    not_before?: string;
    not_after?: string;
  };
}

export interface CreatePasteResponse {
  id: string;
  path: string;
  shareableUrl: string;
  shortUrl?: string;
  /** Only present when `live: true` was set in the request. */
  token?: string;
  isLive: boolean;
  /** One-time sender revocation secret; held in memory only. */
  revokeToken?: string;
  zeroKnowledge?: boolean;
  claimCode?: string;
  claimCodeExpiresAt?: number;
  contentType?: string;
}

export interface RevokePasteResponse {
  id: string;
  revoked: boolean;
}

export interface MintClaimCodeResponse {
  id: string;
  claimCode: string;
  expiresAt: number;
}

export interface AuthChallengeResponse {
  challenge: string;
}

export interface AuthLoginResponse {
  token: string;
  pubkeyHash: string;
}

export interface UserPasteListItem {
  id: string;
  url: string;
  createdAt: number;
  expiresAt?: number | null;
  retentionMinutes?: number | null;
  burnAfterReading: boolean;
  format: string;
}

export interface UserPasteListResponse {
  pastes: UserPasteListItem[];
}

export interface StatsSummary {
  totalPastes: number;
  activePastes: number;
  expiredPastes: number;
  formats: Array<{
    format: PasteFormat;
    count: number;
  }>;
  encryptionUsage: Array<{
    algorithm: EncryptionAlgorithm;
    count: number;
  }>;
  burnAfterReadingCount: number;
  timeLockedCount: number;
  createdByDay: Array<{
    date: string;
    count: number;
  }>;
}
