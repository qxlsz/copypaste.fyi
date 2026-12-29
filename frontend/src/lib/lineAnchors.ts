/**
 * Composable line-range anchor parsing and serialization (`#L12`, `#L12-L24`,
 * `#k=...&L=12-24`, `#zk=...&L=12-24`).
 *
 * Preserves unrelated URL fragment parameters (such as `#k=...` or `#zk=...`)
 * so line highlighting never collides with or drops fragment parameters.
 */

export interface LineRange {
  start: number;
  end: number;
}

const STANDALONE_LINE_RE = /^L(\d+)(?:-L?(\d+))?$/iu;
const PARAM_LINE_RE = /^L?(\d+)(?:-L?(\d+))?$/iu;

const normalizeRange = (a: number, b?: number): LineRange | null => {
  if (!Number.isSafeInteger(a) || a < 1) return null;
  if (b === undefined) return { start: a, end: a };
  if (!Number.isSafeInteger(b) || b < 1) return null;
  return a <= b ? { start: a, end: b } : { start: b, end: a };
};

/**
 * Parse a 1-indexed inclusive line range from a URL hash.
 * Accepts `#L12`, `#L12-L24`, `#L12-24`, and composable `#k=abc&L=12-24`.
 */
export const parseLineRangeFromHash = (hash: string): LineRange | null => {
  const raw = hash.replace(/^#/u, "").trim();
  if (!raw) return null;

  const standalone = STANDALONE_LINE_RE.exec(raw);
  if (standalone) {
    const start = Number(standalone[1]);
    const end = standalone[2] ? Number(standalone[2]) : undefined;
    return normalizeRange(start, end);
  }

  // Composable fragment parameters (e.g. `#k=abc&L=12-24` or `#L12-L24&k=abc`).
  const parts = raw.split("&");
  for (const part of parts) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq === -1) {
      const m = STANDALONE_LINE_RE.exec(part);
      if (m) {
        return normalizeRange(Number(m[1]), m[2] ? Number(m[2]) : undefined);
      }
      continue;
    }
    const key = decodeURIComponent(part.slice(0, eq));
    if (key === "L" || key === "l") {
      const value = decodeURIComponent(part.slice(eq + 1));
      const m = PARAM_LINE_RE.exec(value);
      if (m) {
        return normalizeRange(Number(m[1]), m[2] ? Number(m[2]) : undefined);
      }
    }
  }

  return null;
};

/** Format a line range cleanly as `L12` or `L12-L24`. */
export const formatLineRange = (range: LineRange): string =>
  range.start === range.end ? `L${range.start}` : `L${range.start}-L${range.end}`;

/**
 * Build a URL hash (starting with `#`, or empty string when cleared) that
 * updates only the line range while preserving any other fragment parameters
 * such as `#k=...` or `#zk=...`.
 */
export const buildLineAnchorHash = (currentHash: string, range: LineRange | null): string => {
  const raw = currentHash.replace(/^#/u, "").trim();
  const kept: string[] = [];

  if (raw && !STANDALONE_LINE_RE.test(raw)) {
    for (const part of raw.split("&")) {
      if (!part) continue;
      const eq = part.indexOf("=");
      if (eq === -1) {
        if (STANDALONE_LINE_RE.test(part)) continue;
        kept.push(part);
        continue;
      }
      const key = decodeURIComponent(part.slice(0, eq));
      if (key === "L" || key === "l") continue;
      kept.push(part);
    }
  }

  if (!range) {
    return kept.length > 0 ? `#${kept.join("&")}` : "";
  }

  const normalized = normalizeRange(range.start, range.end);
  if (!normalized) {
    return kept.length > 0 ? `#${kept.join("&")}` : "";
  }

  if (kept.length === 0) {
    return `#${formatLineRange(normalized)}`;
  }

  const rangeValue =
    normalized.start === normalized.end
      ? `${normalized.start}`
      : `${normalized.start}-${normalized.end}`;
  return `#${kept.join("&")}&L=${rangeValue}`;
};

export const isLineInRange = (lineNumber: number, range: LineRange | null): boolean =>
  range !== null && lineNumber >= range.start && lineNumber <= range.end;
