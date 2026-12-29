import { describe, expect, it } from "vitest";

import {
  MAX_PASTE_BYTES,
  composerStats,
  sniffFormat,
  isTextFile,
  textFileAccept,
} from "../composer";

describe("composer", () => {
  it("counts chars, lines, and bytes", () => {
    expect(composerStats("")).toEqual({ chars: 0, lines: 0, bytes: 0 });
    expect(composerStats("hi\nthere")).toEqual({ chars: 8, lines: 2, bytes: 8 });
    expect(composerStats("é").bytes).toBe(2);
  });

  it("sniffs a format from the filename", () => {
    expect(sniffFormat("notes.md")).toBe("markdown");
    expect(sniffFormat("app.rs")).toBe("rust");
    expect(sniffFormat("/tmp/foo.JSON")).toBe("json");
    expect(sniffFormat("mystery.bin")).toBe("code");
    expect(sniffFormat("Makefile")).toBeNull();
  });

  it("matches the file picker to supported extensions despite misleading MIME types", () => {
    expect(isTextFile(new File(["sample"], "example.ts", { type: "video/mp2t" }))).toBe(true);
    expect(
      isTextFile(new File(["sample"], "example.cpp", { type: "application/octet-stream" })),
    ).toBe(true);
    expect(textFileAccept).toContain(".tsx");
    expect(isTextFile(new File([], "sample.png", { type: "image/png" }))).toBe(false);
  });

  it("keeps the public 1 MiB cap", () => {
    expect(MAX_PASTE_BYTES).toBe(1048576);
  });
});

it("distinguishes Unicode code points from UTF-8 bytes", () => {
  expect(composerStats("😀é\r\n")).toEqual({ chars: 4, lines: 2, bytes: 8 });
});
