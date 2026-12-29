import { describe, expect, it } from "vitest";
import { looksPrivate } from "../privateDraft";

describe("private draft warning", () => {
  it("recognizes private receipts, credentials and key-bearing paste URLs", () => {
    for (const text of [
      '{"copypaste": 1, "key": "fixture"}',
      '{"headers":{"X-Paste-Key":"fixture"}}',
      "X-CopyPaste-Write-Token: fixture",
      "COPYPASTE_ADMIN_TOKEN=fixture",
      "https://example.test/p/sample#key=fixture",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "Authorization: Bearer example-fixture-only",
      "ghp_" + "a".repeat(36),
      "sk-proj-" + "x".repeat(32),
    ])
      expect(looksPrivate(text)).toBe(true);
  });

  it("allows public receipts, ordinary code and header documentation", () => {
    for (const text of [
      '{"copypaste":1,"url":"/p/demo"}',
      'const key = "map key";',
      'headers["X-Paste-Key"] = value;',
      "X-Paste-Key: <key>",
      "Authorization: Bearer $TOKEN",
      "export COPYPASTE_ADMIN_TOKEN=$TOKEN",
    ])
      expect(looksPrivate(text)).toBe(false);
  });
});
