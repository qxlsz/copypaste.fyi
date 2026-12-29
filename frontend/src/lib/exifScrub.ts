/**
 * Client-side image EXIF / GPS / metadata scrubbing.
 *
 * 1. Re-encodes dropped or pasted raster images (`image/jpeg`, `image/png`,
 *    `image/webp`) through an HTML `<canvas>` to clean PNG/WebP pixel buffers,
 *    inherently discarding EXIF, GPS, XMP, IPTC, ICC, and camera metadata.
 * 2. Verifies (and strips if needed) binary JPEG APP1/APPn/COM markers and
 *    PNG ancillary metadata chunks (`eXIf`, `tEXt`, `zTXt`, `iTXt`, `tIME`)
 *    before returning bytes for upload.
 */

export const MAX_IMAGE_INPUT_BYTES = 4 * 1024 * 1024; // 4 MiB raw drop cap
export const MAX_SCRUBBED_IMAGE_BYTES = 700 * 1024; // keeps base64 JSON safely under 1 MiB paste cap
export const SUPPORTED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export interface ScrubbedImageResult {
  name: string;
  mimeType: "image/png" | "image/webp" | "image/jpeg";
  bytes: Uint8Array;
  base64: string;
  width: number;
  height: number;
  exifScrubbed: true;
  hadMetadata: boolean;
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_METADATA_CHUNKS = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME", "iCCP"]);

const isJpeg = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;

const isPng = (bytes: Uint8Array): boolean => {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
};

const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;

const readChunkType = (bytes: Uint8Array, offset: number): string =>
  String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);

/**
 * Inspect JPEG or PNG bytes for EXIF, GPS, XMP, comment, or text metadata segments.
 */
export const hasImageMetadata = (bytes: Uint8Array): boolean => {
  if (isJpeg(bytes)) {
    let offset = 2;
    while (offset + 3 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) break;
      const marker = bytes[offset];
      offset += 1;
      // Standalone markers (SOI, EOI, RST0-RST7) or Start of Scan (image entropy follows)
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 1 >= bytes.length) break;
      const length = (bytes[offset] << 8) | bytes[offset + 1];
      if (length < 2) break;
      // APP1..APP15 (0xE1..0xEF, includes EXIF/GPS/XMP/IPTC/ICC) and COM (0xFE)
      if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) {
        return true;
      }
      offset += length;
    }
    return false;
  }

  if (isPng(bytes)) {
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = readUint32BE(bytes, offset);
      const chunkType = readChunkType(bytes, offset + 4);
      if (PNG_METADATA_CHUNKS.has(chunkType)) {
        return true;
      }
      offset += 12 + length;
      if (chunkType === "IEND") break;
    }
    return false;
  }

  return false;
};

/**
 * Strip JPEG APP1..APP15 (EXIF/GPS/XMP/IPTC) and COM segments at the byte level.
 */
export const stripJpegMetadata = (bytes: Uint8Array): Uint8Array => {
  if (!isJpeg(bytes)) return bytes;
  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      parts.push(bytes.subarray(offset));
      break;
    }
    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset += 1;

    if (marker === 0xd9) {
      parts.push(bytes.subarray(markerStart, offset));
      break;
    }
    if (marker === 0xda) {
      // Start of Scan: copy remaining compressed image data + EOI intact.
      parts.push(bytes.subarray(markerStart));
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(markerStart, offset));
      continue;
    }
    if (offset + 1 >= bytes.length) break;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) break;
    const segmentEnd = offset + length;

    const isMetadata = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!isMetadata) {
      parts.push(bytes.subarray(markerStart, segmentEnd));
    }
    offset = segmentEnd;
  }

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
};

/**
 * Strip PNG ancillary metadata chunks (`eXIf`, `tEXt`, `zTXt`, `iTXt`, `tIME`, `iCCP`).
 */
export const stripPngMetadata = (bytes: Uint8Array): Uint8Array => {
  if (!isPng(bytes)) return bytes;
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let offset = 8;

  while (offset + 12 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const totalChunk = 12 + length;
    if (offset + totalChunk > bytes.length) break;
    const chunkType = readChunkType(bytes, offset + 4);
    if (!PNG_METADATA_CHUNKS.has(chunkType)) {
      parts.push(bytes.subarray(offset, offset + totalChunk));
    }
    offset += totalChunk;
    if (chunkType === "IEND") break;
  }

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
};

export const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
};

export const isSupportedImageFile = (file: File): boolean =>
  SUPPORTED_IMAGE_TYPES.has(file.type.toLowerCase());

const loadBitmapOrImage = async (
  blob: Blob,
): Promise<{ width: number; height: number; draw: (ctx: CanvasRenderingContext2D) => void; cleanup: () => void }> => {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    return {
      width: bitmap.width,
      height: bitmap.height,
      draw: (ctx) => ctx.drawImage(bitmap, 0, 0),
      cleanup: () => bitmap.close(),
    };
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Could not decode image."));
      img.src = url;
    });
    return {
      width: image.naturalWidth || image.width,
      height: image.naturalHeight || image.height,
      draw: (ctx) => ctx.drawImage(image, 0, 0),
      cleanup: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
};

const encodeCanvas = (
  canvas: HTMLCanvasElement,
  mimeType: "image/png" | "image/webp",
  quality?: number,
): Promise<Uint8Array | null> =>
  new Promise((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        void blob.arrayBuffer().then(
          (buf) => resolve(new Uint8Array(buf)),
          () => resolve(null),
        );
      },
      mimeType,
      quality,
    );
  });

const renameWithExtension = (name: string, mimeType: string): string => {
  const base = (name.trim() || "screenshot").replace(/\.[^.]+$/u, "");
  const ext = mimeType === "image/webp" ? "webp" : mimeType === "image/jpeg" ? "jpg" : "png";
  return `${base}.${ext}`;
};

/**
 * Scrub EXIF/GPS/XMP metadata from a dropped or pasted image file via Canvas
 * re-encoding plus binary segment verification.
 */
export const scrubImageFile = async (file: File): Promise<ScrubbedImageResult> => {
  const mime = file.type.toLowerCase();
  if (!SUPPORTED_IMAGE_TYPES.has(mime)) {
    throw new Error("Only PNG, JPEG, and WebP images are supported.");
  }
  if (file.size === 0) {
    throw new Error("That image file is empty.");
  }
  if (file.size > MAX_IMAGE_INPUT_BYTES) {
    throw new Error("Images must be 4 MiB or smaller before scrubbing.");
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  const hadMetadata = hasImageMetadata(rawBytes);

  // Try Canvas re-encoding first (completely rebuilds pixel buffer, zero metadata).
  let scrubbedBytes: Uint8Array | null = null;
  let outputMime: "image/png" | "image/webp" | "image/jpeg" = "image/png";
  let width = 0;
  let height = 0;

  if (typeof document !== "undefined") {
    try {
      const decoded = await loadBitmapOrImage(file);
      try {
        width = decoded.width;
        height = decoded.height;
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          decoded.draw(ctx);
          let encoded = await encodeCanvas(canvas, "image/png");
          if (encoded && encoded.length <= MAX_SCRUBBED_IMAGE_BYTES) {
            scrubbedBytes = encoded;
            outputMime = "image/png";
          } else {
            // Try WebP compression if PNG exceeded the paste budget.
            for (const quality of [0.88, 0.72, 0.55]) {
              encoded = await encodeCanvas(canvas, "image/webp", quality);
              if (encoded && encoded.length <= MAX_SCRUBBED_IMAGE_BYTES) {
                scrubbedBytes = encoded;
                outputMime = "image/webp";
                break;
              }
            }
          }
        }
      } finally {
        decoded.cleanup();
      }
    } catch {
      // Fall through to binary metadata stripping below (e.g. headless jsdom tests).
    }
  }

  if (!scrubbedBytes) {
    if (isJpeg(rawBytes)) {
      scrubbedBytes = stripJpegMetadata(rawBytes);
      outputMime = "image/jpeg";
    } else if (isPng(rawBytes)) {
      scrubbedBytes = stripPngMetadata(rawBytes);
      outputMime = "image/png";
    } else {
      throw new Error("Could not scrub image metadata in this browser.");
    }
  }

  // Defense-in-depth: guarantee no EXIF/GPS/text metadata chunks survive.
  if (isJpeg(scrubbedBytes)) {
    scrubbedBytes = stripJpegMetadata(scrubbedBytes);
  } else if (isPng(scrubbedBytes)) {
    scrubbedBytes = stripPngMetadata(scrubbedBytes);
  }

  if (hasImageMetadata(scrubbedBytes)) {
    throw new Error("Failed to verify metadata removal.");
  }

  if (scrubbedBytes.length > MAX_SCRUBBED_IMAGE_BYTES) {
    throw new Error("Scrubbed image exceeds 700 KiB paste limit. Resize or crop it first.");
  }

  return {
    name: renameWithExtension(file.name, outputMime),
    mimeType: outputMime,
    bytes: scrubbedBytes,
    base64: bytesToBase64(scrubbedBytes),
    width,
    height,
    exifScrubbed: true,
    hadMetadata,
  };
};
