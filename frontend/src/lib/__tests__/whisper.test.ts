import { describe, expect, it } from "vitest";

import { sharePayload, whisperNote } from "../whisper";

describe("whisperNote", () => {
  it("carries the URL and refuses to promise a listing", () => {
    const note = whisperNote("https://www.copypaste.fyi/p/abc");
    expect(note).toContain("https://www.copypaste.fyi/p/abc");
    expect(note.toLowerCase()).toContain("not listed");
    expect(note.toLowerCase()).toContain("lost");
  });

  it("does not wrap the URL in a human-looking story that hides it", () => {
    const url = "https://www.copypaste.fyi/p/teHQyof5Ku";
    expect(whisperNote(url).startsWith(url)).toBe(true);
  });

  it("builds a share sheet payload without a key", () => {
    const payload = sharePayload(
      "https://www.copypaste.fyi/p/abc?key=legacy#key=nope",
    );
    expect(payload.url).toBe("https://www.copypaste.fyi/p/abc");
    expect(payload.text?.toLowerCase()).toContain("not listed");
    expect(JSON.stringify(payload)).not.toContain("nope");
    expect(JSON.stringify(payload)).not.toContain("legacy");
    expect(JSON.stringify(payload)).not.toContain("encryption");
  });
});

it("removes all private URL fields and rejects receipt text", () => {
  const clean = "https://example.test/p/id";
  const link = "https://user:fixture@example.test/p/id?key=fixture#key=fixture";
  expect(whisperNote(link)).toBe(whisperNote(clean));
  expect(sharePayload(link).url).toBe(clean);
  expect(() => sharePayload('{"key":"fixture"}')).toThrow("Invalid paste link");
});
