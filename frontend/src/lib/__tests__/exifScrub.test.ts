import { describe, expect, it } from "vitest";

import { hasImageMetadata, scrubImageFile, stripJpegMetadata, stripPngMetadata } from "../exifScrub";

/** Build a minimal valid JPEG containing a synthetic APP1 EXIF/GPS segment. */
const buildSyntheticExifJpeg = (): Uint8Array => {
  const soi = [0xff, 0xd8];
  const jfif = [
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
  ];
  const exifPayload = Array.from(
    new TextEncoder().encode("Exif\0\0GPS_LAT=37.7749,GPS_LON=-122.4194,CAMERA=SecretPhone"),
  );
  const app1Len = exifPayload.length + 2;
  const app1 = [0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff, ...exifPayload];

  const commentPayload = Array.from(new TextEncoder().encode("private-comment"));
  const comLen = commentPayload.length + 2;
  const com = [0xff, 0xfe, (comLen >> 8) & 0xff, comLen & 0xff, ...commentPayload];

  // Minimal Start of Scan + dummy entropy + EOI
  const sosAndEoi = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0xff, 0xd9];
  return new Uint8Array([...soi, ...jfif, ...app1, ...com, ...sosAndEoi]);
};

/** Build a minimal PNG containing an eXIf chunk and tEXt chunk. */
const buildSyntheticMetadataPng = (): Uint8Array => {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const chunk = (type: string, data: Uint8Array): number[] => {
    const len = data.length;
    return [
      (len >>> 24) & 0xff,
      (len >>> 16) & 0xff,
      (len >>> 8) & 0xff,
      len & 0xff,
      type.charCodeAt(0),
      type.charCodeAt(1),
      type.charCodeAt(2),
      type.charCodeAt(3),
      ...Array.from(data),
      0,
      0,
      0,
      0,
    ];
  };
  const ihdr = chunk("IHDR", new Uint8Array(13));
  const exif = chunk("eXIf", new TextEncoder().encode("GPS_SECRET_COORD"));
  const text = chunk("tEXt", new TextEncoder().encode("Author\0SecretUser"));
  const idat = chunk("IDAT", new Uint8Array([0x08, 0x1d, 0x01, 0x00]));
  const iend = chunk("IEND", new Uint8Array(0));
  return new Uint8Array([...sig, ...ihdr, ...exif, ...text, ...idat, ...iend]);
};

describe("Client-side EXIF & metadata scrubbing", () => {
  it("detects and strips synthetic JPEG EXIF/GPS APP1 and COM bytes", async () => {
    const dirtyJpeg = buildSyntheticExifJpeg();
    expect(hasImageMetadata(dirtyJpeg)).toBe(true);

    const stripped = stripJpegMetadata(dirtyJpeg);
    expect(hasImageMetadata(stripped)).toBe(false);
    const decodedText = new TextDecoder("latin1").decode(stripped);
    expect(decodedText).not.toContain("GPS_LAT");
    expect(decodedText).not.toContain("SecretPhone");
    expect(decodedText).not.toContain("private-comment");

    const file = new File([new Uint8Array(dirtyJpeg)], "photo.jpg", { type: "image/jpeg" });
    const result = await scrubImageFile(file);
    expect(result.exifScrubbed).toBe(true);
    expect(result.hadMetadata).toBe(true);
    expect(hasImageMetadata(result.bytes)).toBe(false);
    const resultText = new TextDecoder("latin1").decode(result.bytes);
    expect(resultText).not.toContain("GPS_LAT");
    expect(resultText).not.toContain("SecretPhone");
  });

  it("strips PNG eXIf and tEXt metadata chunks", () => {
    const dirtyPng = buildSyntheticMetadataPng();
    expect(hasImageMetadata(dirtyPng)).toBe(true);

    const cleanPng = stripPngMetadata(dirtyPng);
    expect(hasImageMetadata(cleanPng)).toBe(false);
    const decodedText = new TextDecoder("latin1").decode(cleanPng);
    expect(decodedText).not.toContain("GPS_SECRET_COORD");
    expect(decodedText).not.toContain("SecretUser");
  });

  it("rejects unsupported SVG images", async () => {
    const svgFile = new File(["<svg/>"], "icon.svg", { type: "image/svg+xml" });
    await expect(scrubImageFile(svgFile)).rejects.toThrow(/PNG, JPEG, and WebP/);
  });
});
