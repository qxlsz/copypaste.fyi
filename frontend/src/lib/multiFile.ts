/**
 * Client-side multi-file & EXIF-scrubbed image bundle codec.
 *
 * Uses a self-describing JSON envelope (`application/vnd.copypaste.bundle+json`)
 * stored inside a standard paste so encryption, TTL, burn-after-reading, and
 * hardened backend policies stay completely untouched.
 */

import type { PasteFormat } from "../api/types";
import { sniffFormat } from "./composer";

export const BUNDLE_MEDIA_TYPE = "application/vnd.copypaste.bundle+json";
export const MAX_BUNDLE_FILES = 50;

export const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/webp", "image/jpeg"]);

export interface BundleFileEntry {
  name: string;
  format?: PasteFormat;
  content: string;
  mimeType?: string;
  encoding?: "utf-8" | "base64";
  exifScrubbed?: boolean;
  width?: number;
  height?: number;
}

export interface MultiFileBundle {
  mediaType: typeof BUNDLE_MEDIA_TYPE;
  version: 1;
  files: BundleFileEntry[];
}

const VALID_FORMATS = new Set<string>([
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

const sanitizeFileName = (raw: string, fallbackIndex: number): string => {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/gu, "")
    .replace(/\\/gu, "/")
    .replace(/^\/+/u, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `file-${fallbackIndex + 1}.txt`;
  }
  return cleaned.slice(0, 180);
};

export const isSafeImageEntry = (entry: BundleFileEntry): boolean =>
  entry.encoding === "base64" &&
  typeof entry.mimeType === "string" &&
  ALLOWED_IMAGE_MIMES.has(entry.mimeType);

/**
 * Parse a paste body if it conforms to `application/vnd.copypaste.bundle+json`.
 * Supports both the self-describing client envelope (`mediaType` + `files[].name`)
 * and the typed server/MCP bundle schema (`contentType === BUNDLE_MEDIA_TYPE` + `files[].path`).
 * Returns `null` for ordinary JSON or text pastes.
 */
export const parseMultiFileBundle = (
  raw: string,
  contentType?: string,
): MultiFileBundle | null => {
  const trimmed = raw.trim();
  const hasExplicitType = contentType === BUNDLE_MEDIA_TYPE;
  if (!trimmed.startsWith("{") || (!hasExplicitType && !trimmed.includes(BUNDLE_MEDIA_TYPE))) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  const mediaType = obj.mediaType ?? obj.type ?? obj.bundle;
  if (!hasExplicitType && mediaType !== BUNDLE_MEDIA_TYPE) return null;
  if (!Array.isArray(obj.files) || obj.files.length === 0 || obj.files.length > MAX_BUNDLE_FILES) {
    return null;
  }

  const files: BundleFileEntry[] = [];
  for (let i = 0; i < obj.files.length; i++) {
    const item = obj.files[i];
    if (!item || typeof item !== "object") return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec.content !== "string") return null;
    const rawName =
      typeof rec.name === "string"
        ? rec.name
        : typeof rec.path === "string"
          ? rec.path
          : "";
    const name = sanitizeFileName(rawName, i);

    const encoding = rec.encoding === "base64" ? "base64" : "utf-8";
    const mimeType = typeof rec.mimeType === "string" ? rec.mimeType.toLowerCase() : undefined;

    if (encoding === "base64") {
      // Strictly allow safe raster image MIME types only (never SVG/HTML).
      if (!mimeType || !ALLOWED_IMAGE_MIMES.has(mimeType)) {
        return null;
      }
      if (!/^[A-Za-z0-9+/=\s]+$/u.test(rec.content)) {
        return null;
      }
      files.push({
        name,
        content: rec.content.replace(/\s+/gu, ""),
        encoding: "base64",
        mimeType,
        exifScrubbed: Boolean(rec.exifScrubbed),
        width: typeof rec.width === "number" && rec.width > 0 ? Math.trunc(rec.width) : undefined,
        height: typeof rec.height === "number" && rec.height > 0 ? Math.trunc(rec.height) : undefined,
      });
      continue;
    }

    const rawFormat = typeof rec.format === "string" ? rec.format : rec.language;
    const explicitFormat =
      typeof rawFormat === "string" && VALID_FORMATS.has(rawFormat)
        ? (rawFormat as PasteFormat)
        : undefined;
    files.push({
      name,
      format: explicitFormat ?? sniffFormat(name) ?? "plain_text",
      content: rec.content,
      encoding: "utf-8",
    });
  }

  return {
    mediaType: BUNDLE_MEDIA_TYPE,
    version: 1,
    files,
  };
};

/** Serialize a list of files into a canonical multi-file bundle JSON string. */
export const serializeMultiFileBundle = (files: BundleFileEntry[]): string => {
  const payload: MultiFileBundle = {
    mediaType: BUNDLE_MEDIA_TYPE,
    version: 1,
    files: files.slice(0, MAX_BUNDLE_FILES).map((file, idx) => {
      const name = sanitizeFileName(file.name, idx);
      if (isSafeImageEntry(file)) {
        return {
          name,
          mimeType: file.mimeType,
          encoding: "base64",
          exifScrubbed: Boolean(file.exifScrubbed),
          ...(file.width ? { width: file.width } : {}),
          ...(file.height ? { height: file.height } : {}),
          content: file.content,
        };
      }
      return {
        name,
        format: file.format ?? sniffFormat(name) ?? "plain_text",
        content: file.content,
      };
    }),
  };
  return JSON.stringify(payload, null, 2);
};
