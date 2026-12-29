import { describe, expect, it } from "vitest";

import {
  buildLineAnchorHash,
  formatLineRange,
  isLineInRange,
  parseLineRangeFromHash,
} from "../lineAnchors";

describe("lineAnchors", () => {
  it("parses standalone #L5 and #L5-L12 anchors", () => {
    expect(parseLineRangeFromHash("#L5")).toEqual({ start: 5, end: 5 });
    expect(parseLineRangeFromHash("#L5-L12")).toEqual({ start: 5, end: 12 });
    expect(parseLineRangeFromHash("#L12-L5")).toEqual({ start: 5, end: 12 });
    expect(parseLineRangeFromHash("#L0")).toBeNull();
    expect(parseLineRangeFromHash("")).toBeNull();
  });

  it("parses composable fragment params without colliding with #k= or #zk=", () => {
    expect(parseLineRangeFromHash("#k=secretKey123&L=5-12")).toEqual({ start: 5, end: 12 });
    expect(parseLineRangeFromHash("#zk=encKey&L=9")).toEqual({ start: 9, end: 9 });
    expect(parseLineRangeFromHash("#panel=details&L=L3-L7")).toEqual({ start: 3, end: 7 });
  });

  it("preserves #k= and #zk= fragment params when updating or clearing line anchors", () => {
    expect(buildLineAnchorHash("", { start: 5, end: 5 })).toBe("#L5");
    expect(buildLineAnchorHash("#L5", { start: 5, end: 12 })).toBe("#L5-L12");
    expect(buildLineAnchorHash("#k=abc123", { start: 12, end: 24 })).toBe("#k=abc123&L=12-24");
    expect(buildLineAnchorHash("#zk=xyz&L=1-2", { start: 8, end: 8 })).toBe("#zk=xyz&L=8");
    expect(buildLineAnchorHash("#k=abc123&L=12-24", null)).toBe("#k=abc123");
    expect(buildLineAnchorHash("#L12-L24", null)).toBe("");
  });

  it("formats and checks membership cleanly", () => {
    expect(formatLineRange({ start: 5, end: 5 })).toBe("L5");
    expect(formatLineRange({ start: 5, end: 12 })).toBe("L5-L12");
    expect(isLineInRange(7, { start: 5, end: 12 })).toBe(true);
    expect(isLineInRange(13, { start: 5, end: 12 })).toBe(false);
  });
});
