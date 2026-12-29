export type SecretKind =
  | "PRIVATE_KEY"
  | "JWT"
  | "OPENAI_KEY"
  | "ANTHROPIC_KEY"
  | "GITHUB_TOKEN"
  | "AWS_KEY"
  | "AWS_SECRET"
  | "STRIPE_KEY"
  | "SLACK_TOKEN"
  | "GOOGLE_API_KEY"
  | "PASSWORD"
  | "BEARER_TOKEN"
  | "PASTE_KEY"
  | "TOKEN";

export interface SecretMatch {
  kind: SecretKind;
  label: string;
  start: number;
  end: number;
}

export interface RedactionResult {
  redacted: string;
  count: number;
  kinds: SecretKind[];
  labels: string[];
}

interface SecretRule {
  kind: SecretKind;
  label: string;
  regex: RegExp;
  /** Group index containing ONLY the sensitive value to replace (0 = whole match). */
  valueGroup?: number;
  /** Optional document-level precondition (e.g. copypaste receipt JSON). */
  precondition?: (text: string) => boolean;
}

const PLACEHOLDER_VALUE =
  /^(?:<[^>]+>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\[REDACTED(?::[A-Z0-9_]+)?\]|your[-_a-z0-9]*|changeme|placeholder)$/iu;

const SECRET_RULES: SecretRule[] = [
  // Full PEM private key blocks (and truncated BEGIN private key lines)
  {
    kind: "PRIVATE_KEY",
    label: "private key",
    regex:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|[^\n]*)/gu,
  },
  // JWTs (header.payload.signature starting with base64url JSON `eyJ`)
  {
    kind: "JWT",
    label: "JWT",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
  },
  // Anthropic API keys (match before generic sk- OpenAI rule)
  {
    kind: "ANTHROPIC_KEY",
    label: "Anthropic key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/gu,
  },
  // OpenAI API keys
  {
    kind: "OPENAI_KEY",
    label: "OpenAI key",
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/gu,
  },
  // GitHub personal access tokens & fine-grained PATs
  {
    kind: "GITHUB_TOKEN",
    label: "GitHub token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/gu,
  },
  // AWS access key IDs
  {
    kind: "AWS_KEY",
    label: "AWS key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  },
  // AWS secret access key assignments
  {
    kind: "AWS_SECRET",
    label: "AWS secret",
    regex:
      /(\b(?:AWS_SECRET_ACCESS_KEY|aws_secret_access_key)["']?\s*[:=]\s*["']?)([A-Za-z0-9/+=]{32,})/gu,
    valueGroup: 2,
  },
  // Stripe live / test secret & restricted keys
  {
    kind: "STRIPE_KEY",
    label: "Stripe key",
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/gu,
  },
  // Slack bot / user / app tokens
  {
    kind: "SLACK_TOKEN",
    label: "Slack token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
  },
  // Google API keys
  {
    kind: "GOOGLE_API_KEY",
    label: "Google API key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  },
  // Connection strings with embedded password (`scheme://user:password@host`)
  {
    kind: "PASSWORD",
    label: "connection password",
    regex:
      /(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|https?):\/\/[^\s:@/"']+:)(?!\[REDACTED)([^@\s/"']{4,})(@)/giu,
    valueGroup: 2,
  },
  // Authorization: Bearer <token>
  {
    kind: "BEARER_TOKEN",
    label: "Bearer token",
    regex: /(\bAuthorization["']?\s*[:=]\s*["']?Bearer\s+)([\w.+/=-]{12,})/giu,
    valueGroup: 2,
  },
  // copypaste.fyi URL fragments carrying #key= / #zk= / #k=
  {
    kind: "PASTE_KEY",
    label: "paste link key",
    regex: /(\/p\/[\w-]+(?:\?[^\s#]{0,256})?#(?:key|zk|k)=)([^\s"'`<>]+)/giu,
    valueGroup: 2,
  },
  // copypaste.fyi JSON receipt `"copypaste": 1` with `"key": "..."`
  {
    kind: "PASTE_KEY",
    label: "private receipt",
    regex: /("key"\s*:\s*")([^"\n]+)(")/gu,
    valueGroup: 2,
    precondition: (text) => /"copypaste"\s*:\s*1\b/u.test(text),
  },
  // copypaste.fyi environment variables
  {
    kind: "TOKEN",
    label: "service token",
    regex:
      /(\b(?:COPYPASTE_ADMIN_TOKEN|COPYPASTE_AUTH_TOKEN|COPYPASTE_ENCRYPTION_KEY)["']?\s*[:=]\s*["']?)([\w+/=-]+)/gu,
    valueGroup: 2,
  },
  // copypaste.fyi sensitive HTTP headers
  {
    kind: "TOKEN",
    label: "service header",
    regex:
      /(\bX-(?:Paste-Key|CopyPaste-Write-Token|Revoke-Token)["']?\s*:\s*["']?)([\w+/=-]+)/giu,
    valueGroup: 2,
  },
];

/**
 * Scan text locally for likely secrets. Returns non-overlapping byte-safe character spans
 * without ever echoing secret values in metadata.
 */
export const detectSecrets = (text: string): SecretMatch[] => {
  if (!text) return [];
  const rawMatches: SecretMatch[] = [];

  for (const rule of SECRET_RULES) {
    if (rule.precondition && !rule.precondition(text)) {
      continue;
    }
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      let start = match.index;
      let value = match[0];

      if (rule.valueGroup && rule.valueGroup > 0) {
        const prefix = match[1] ?? "";
        const captured = match[rule.valueGroup];
        if (!captured) continue;
        start = match.index + prefix.length;
        value = captured;
      }

      if (!value || PLACEHOLDER_VALUE.test(value) || value.startsWith("[REDACTED")) {
        continue;
      }

      rawMatches.push({
        kind: rule.kind,
        label: rule.label,
        start,
        end: start + value.length,
      });

      if (match[0].length === 0) {
        regex.lastIndex += 1;
      }
    }
  }

  if (rawMatches.length <= 1) {
    return rawMatches;
  }

  // Sort by earliest start, then longest span first, and drop overlapping inner matches.
  rawMatches.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SecretMatch[] = [];
  for (const item of rawMatches) {
    const prev = merged[merged.length - 1];
    if (!prev || item.start >= prev.end) {
      merged.push(item);
    }
  }
  return merged;
};

export const hasSecrets = (text: string): boolean => detectSecrets(text).length > 0;

/**
 * Replace only detected secret values in place with deterministic `[REDACTED:<KIND>]` tags,
 * preserving surrounding code, logs, JSON, and line breaks.
 */
export const redactSecrets = (text: string): RedactionResult => {
  const matches = detectSecrets(text);
  if (matches.length === 0) {
    return { redacted: text, count: 0, kinds: [], labels: [] };
  }

  let cursor = 0;
  let out = "";
  const seenKinds = new Set<SecretKind>();
  const seenLabels = new Set<string>();

  for (const match of matches) {
    out += text.slice(cursor, match.start);
    out += `[REDACTED:${match.kind}]`;
    cursor = match.end;
    seenKinds.add(match.kind);
    seenLabels.add(match.label);
  }
  out += text.slice(cursor);

  return {
    redacted: out,
    count: matches.length,
    kinds: Array.from(seenKinds),
    labels: Array.from(seenLabels),
  };
};
