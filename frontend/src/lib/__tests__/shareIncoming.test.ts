import { describe, expect, it } from "vitest";

import { incomingShareText } from "../shareIncoming";

describe("incomingShareText", () => {
  it("joins title, text, and url from a share-target query", () => {
    expect(incomingShareText("?title=note&text=hello&url=https://example.com")).toBe(
      "note\nhello\nhttps://example.com",
    );
  });

  it("dedupes identical fields", () => {
    expect(incomingShareText("text=same&title=same")).toBe("same");
  });
});

it("preserves code indentation and avoids a repeated title and embedded URL", () => {
  const text = "  heading\n  see https://example.test here\n";
  const query = new URLSearchParams({ title: "heading", text, url: "https://example.test" });
  expect(incomingShareText(query.toString())).toBe(text);
});
