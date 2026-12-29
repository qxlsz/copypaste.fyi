/**
 * Safe ANSI SGR parser for live terminal output.
 *
 * Converts SGR escape sequences (`\x1b[...m`) into pure data spans rendered as
 * React text nodes (never HTML / `dangerouslySetInnerHTML`) and strips all
 * other escape sequences (OSC, CSI cursor/title control, NUL, etc.).
 */

export interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface AnsiSegment {
  text: string;
  style: AnsiStyle;
}

const STANDARD_COLORS: Record<number, string> = {
  0: "var(--ansi-black, #525866)",
  1: "var(--ansi-red, #d9464c)",
  2: "var(--ansi-green, var(--color-accent))",
  3: "var(--ansi-yellow, #c28527)",
  4: "var(--ansi-blue, #3b7be0)",
  5: "var(--ansi-magenta, #a855c7)",
  6: "var(--ansi-cyan, #1a9aa6)",
  7: "var(--ansi-white, var(--color-text))",
};

const BRIGHT_COLORS: Record<number, string> = {
  0: "var(--ansi-bright-black, var(--color-muted-foreground))",
  1: "var(--ansi-bright-red, #f26d72)",
  2: "var(--ansi-bright-green, var(--color-success))",
  3: "var(--ansi-bright-yellow, #e2aa4b)",
  4: "var(--ansi-bright-blue, #6ea4ff)",
  5: "var(--ansi-bright-magenta, #cc84eb)",
  6: "var(--ansi-bright-cyan, #4cc5d1)",
  7: "var(--ansi-bright-white, var(--color-text))",
};

const xterm256Color = (index: number): string | undefined => {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 8) return STANDARD_COLORS[index];
  if (index < 16) return BRIGHT_COLORS[index - 8];
  if (index >= 232) {
    const gray = 8 + (index - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  const cube = index - 16;
  const r = Math.floor(cube / 36);
  const g = Math.floor((cube % 36) / 6);
  const b = cube % 6;
  const map = [0, 95, 135, 175, 215, 255];
  return `rgb(${map[r]}, ${map[g]}, ${map[b]})`;
};

const clampByte = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.min(255, Math.trunc(value))) : 0;

// Matches OSC (`\x1b]...\x07` or `\x1b]...\x1b\\`), CSI (`\x1b[...<final>`),
// or stray 2-byte ESC sequences.
// eslint-disable-next-line no-control-regex
const ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[([0-9;?]*)([@-~])|[@-Z\\-_])/gu;

// Strip unsafe non-printable C0/C1 control characters while preserving \t, \n, \r.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu;

const cloneStyle = (style: AnsiStyle): AnsiStyle => ({ ...style });

const applySgr = (current: AnsiStyle, rawParams: string): AnsiStyle => {
  const next = cloneStyle(current);
  const codes = rawParams.length === 0 ? [0] : rawParams.split(";").map((part) => (part === "" ? 0 : Number(part)));

  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (!Number.isFinite(code)) continue;
    if (code === 0) {
      return {};
    }
    if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code >= 30 && code <= 37) {
      next.fg = STANDARD_COLORS[code - 30];
    } else if (code === 39) {
      delete next.fg;
    } else if (code >= 40 && code <= 47) {
      next.bg = STANDARD_COLORS[code - 40];
    } else if (code === 49) {
      delete next.bg;
    } else if (code >= 90 && code <= 97) {
      next.fg = BRIGHT_COLORS[code - 90];
    } else if (code >= 100 && code <= 107) {
      next.bg = BRIGHT_COLORS[code - 100];
    } else if (code === 38 || code === 48) {
      const target = code === 38 ? "fg" : "bg";
      const mode = codes[i + 1];
      if (mode === 5 && i + 2 < codes.length) {
        const color = xterm256Color(codes[i + 2]);
        if (color) next[target] = color;
        i += 2;
      } else if (mode === 2 && i + 4 < codes.length) {
        const r = clampByte(codes[i + 2]);
        const g = clampByte(codes[i + 3]);
        const b = clampByte(codes[i + 4]);
        next[target] = `rgb(${r}, ${g}, ${b})`;
        i += 4;
      }
    }
  }
  return next;
};

/** Parse terminal text into safe styled segments with all non-SGR escapes removed. */
export const parseAnsi = (input: string): AnsiSegment[] => {
  if (!input) return [];

  const segments: AnsiSegment[] = [];
  let style: AnsiStyle = {};
  let lastIndex = 0;
  ESCAPE_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = ESCAPE_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      const text = input.slice(lastIndex, match.index).replace(CONTROL_RE, "");
      if (text) {
        segments.push({ text, style: cloneStyle(style) });
      }
    }
    const params = match[1];
    const finalByte = match[2];
    if (finalByte === "m" && params !== undefined && !params.includes("?")) {
      style = applySgr(style, params);
    }
    lastIndex = ESCAPE_RE.lastIndex;
  }

  if (lastIndex < input.length) {
    const text = input.slice(lastIndex).replace(CONTROL_RE, "");
    if (text) {
      segments.push({ text, style: cloneStyle(style) });
    }
  }

  return segments;
};

/** Strip all ANSI/terminal escape sequences for clean clipboard copying. */
export const stripAnsi = (input: string): string =>
  input.replace(ESCAPE_RE, "").replace(CONTROL_RE, "");
