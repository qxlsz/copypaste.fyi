/**
 * Unified diff auto-detection and pure-data parser.
 *
 * All parsed line text is plain string data rendered via React text nodes
 * (never HTML), eliminating XSS risk even when diffs contain `<script>` tags.
 */

export type DiffLineKind = "add" | "del" | "context" | "hunk" | "meta";

export interface DiffLine {
  /** 1-based line number in the original diff text (for `#L` anchors). */
  sourceLine: number;
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  /** Raw text content (including leading `+`/`-`/` ` prefix for copy fidelity). */
  text: string;
}

export interface DiffFile {
  id: string;
  oldPath: string;
  newPath: string;
  displayPath: string;
  additions: number;
  deletions: number;
  lines: DiffLine[];
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/u;
const GIT_DIFF_RE = /^diff --git a\/(.+?) b\/(.+)$/u;

const cleanPath = (raw: string): string => {
  const trimmed = raw.trim().replace(/\t.*$/u, "");
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
};

/**
 * Detect whether a text payload is a unified diff (`diff --git` or `---`/`+++`/`@@`).
 */
export const isUnifiedDiff = (content: string): boolean => {
  if (!content || content.length < 16) return false;
  const lines = content.split(/\r?\n/u);
  let sawGitHeader = false;
  let sawOldHeader = false;
  let sawNewHeader = false;
  let sawHunk = false;

  for (let i = 0; i < lines.length && i < 400; i++) {
    const line = lines[i];
    if (GIT_DIFF_RE.test(line)) {
      sawGitHeader = true;
    } else if (line.startsWith("--- ")) {
      sawOldHeader = true;
    } else if (sawOldHeader && line.startsWith("+++ ")) {
      sawNewHeader = true;
    } else if (HUNK_HEADER_RE.test(line)) {
      sawHunk = true;
    }
    if ((sawGitHeader && sawHunk) || (sawOldHeader && sawNewHeader && sawHunk)) {
      return true;
    }
  }
  return false;
};

/** Parse unified diff text into per-file sections with line numbers and +/- stats. */
export const parseUnifiedDiff = (content: string): DiffFile[] => {
  const rawLines = content.split(/\r?\n/u);
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  const startFile = (oldPath = "file", newPath = "file"): DiffFile => {
    const displayPath = newPath !== "/dev/null" ? newPath : oldPath;
    const file: DiffFile = {
      id: `file-${files.length}`,
      oldPath,
      newPath,
      displayPath,
      additions: 0,
      deletions: 0,
      lines: [],
    };
    files.push(file);
    inHunk = false;
    return file;
  };

  for (let index = 0; index < rawLines.length; index++) {
    const line = rawLines[index];
    const sourceLine = index + 1;

    const gitMatch = GIT_DIFF_RE.exec(line);
    if (gitMatch) {
      current = startFile(gitMatch[1], gitMatch[2]);
      current.lines.push({
        sourceLine,
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: line,
      });
      continue;
    }

    if (line.startsWith("--- ") && rawLines[index + 1]?.startsWith("+++ ")) {
      const oldPath = cleanPath(line.slice(4));
      const newPath = cleanPath(rawLines[index + 1].slice(4));
      if (!current || inHunk || (current.oldPath !== oldPath && current.newPath !== newPath)) {
        current = startFile(oldPath, newPath);
      } else {
        current.oldPath = oldPath;
        current.newPath = newPath;
        current.displayPath = newPath !== "/dev/null" ? newPath : oldPath;
      }
      current.lines.push({
        sourceLine,
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: line,
      });
      continue;
    }

    if (line.startsWith("+++ ") && current && !inHunk) {
      const newPath = cleanPath(line.slice(4));
      current.newPath = newPath;
      if (newPath !== "/dev/null") {
        current.displayPath = newPath;
      }
      current.lines.push({
        sourceLine,
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: line,
      });
      continue;
    }

    if (!current) {
      current = startFile();
    }
    const active = current;

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      active.lines.push({
        sourceLine,
        kind: "hunk",
        oldLine: null,
        newLine: null,
        text: line,
      });
      continue;
    }

    if (!inHunk) {
      active.lines.push({
        sourceLine,
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: line,
      });
      continue;
    }

    if (line.startsWith("+")) {
      active.additions += 1;
      active.lines.push({
        sourceLine,
        kind: "add",
        oldLine: null,
        newLine,
        text: line,
      });
      newLine += 1;
    } else if (line.startsWith("-")) {
      active.deletions += 1;
      active.lines.push({
        sourceLine,
        kind: "del",
        oldLine,
        newLine: null,
        text: line,
      });
      oldLine += 1;
    } else if (line.startsWith("\\")) {
      active.lines.push({
        sourceLine,
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: line,
      });
    } else {
      active.lines.push({
        sourceLine,
        kind: "context",
        oldLine,
        newLine,
        text: line,
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  return files;
};
