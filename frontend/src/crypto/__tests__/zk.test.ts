import { describe, expect, it } from "vitest";
import {
  ZkCryptoError,
  buildZkShareUrl,
  decryptZeroKnowledge,
  encryptZeroKnowledge,
  parseZkEnvelope,
  parseZkFragment,
  stripZkFragment,
  stripZkHash,
} from "../zk";
import { publicPasteUrl } from "../../lib/openAgents";

describe("zero-knowledge client-side WebCrypto", () => {
  it("round-trips plain fragment mode and hides format inside ciphertext", async () => {
    const secretText = "fn main() { println!(\"zero-knowledge rust\"); }";
    const encrypted = await encryptZeroKnowledge(secretText, "rust");

    expect(encrypted.mode).toBe("fragment");
    expect(encrypted.envelope).not.toContain("zero-knowledge rust");
    expect(encrypted.envelope).not.toContain("rust");
    expect(encrypted.envelope).not.toContain(encrypted.key);

    const parsed = parseZkEnvelope(encrypted.envelope);
    expect(parsed.v).toBe(1);
    expect(parsed.alg).toBe("AES-256-GCM");
    expect(parsed.mode).toBe("fragment");

    const decrypted = await decryptZeroKnowledge(encrypted.envelope, encrypted.key);
    expect(decrypted.text).toBe(secretText);
    expect(decrypted.format).toBe("rust");
    expect(decrypted.mode).toBe("fragment");
  });

  it("round-trips passphrase mode combining fragment key and PBKDF2-SHA256 passphrase", async () => {
    const secretText = "launch-codes: 42-alpha-omega";
    const passphrase = "correct horse battery staple";
    const encrypted = await encryptZeroKnowledge(secretText, "yaml", {
      passphrase,
      iterations: 100_000,
    });

    expect(encrypted.mode).toBe("fragment+passphrase");
    expect(encrypted.envelope).not.toContain(secretText);
    expect(encrypted.envelope).not.toContain(passphrase);
    expect(encrypted.envelope).not.toContain(encrypted.key);

    // Missing passphrase -> passphrase_required
    await expect(decryptZeroKnowledge(encrypted.envelope, encrypted.key)).rejects.toMatchObject({
      code: "passphrase_required",
    });

    // Wrong passphrase -> decrypt_failed
    await expect(
      decryptZeroKnowledge(encrypted.envelope, encrypted.key, "wrong passphrase"),
    ).rejects.toMatchObject({ code: "decrypt_failed" });

    // Correct passphrase + correct fragment key -> succeeds
    const decrypted = await decryptZeroKnowledge(encrypted.envelope, encrypted.key, passphrase);
    expect(decrypted.text).toBe(secretText);
    expect(decrypted.format).toBe("yaml");
    expect(decrypted.mode).toBe("fragment+passphrase");
  });

  it("rejects wrong key and tampered ciphertext or AAD metadata without leaking secrets", async () => {
    const encrypted = await encryptZeroKnowledge("integrity check", "plain_text");
    const other = await encryptZeroKnowledge("other", "plain_text");

    try {
      await decryptZeroKnowledge(encrypted.envelope, other.key);
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(ZkCryptoError);
      expect((err as ZkCryptoError).code).toBe("decrypt_failed");
      expect((err as Error).message).not.toContain(other.key);
      expect((err as Error).message).not.toContain(encrypted.key);
    }

    // Tamper ciphertext byte
    const parsed = JSON.parse(encrypted.envelope) as Record<string, unknown>;
    const ct = String(parsed.ct);
    const flipped = (ct[0] === "A" ? "B" : "A") + ct.slice(1);
    const tamperedCt = JSON.stringify({ ...parsed, ct: flipped });
    await expect(decryptZeroKnowledge(tamperedCt, encrypted.key)).rejects.toMatchObject({
      code: "decrypt_failed",
    });

    // Tamper PBKDF2 iteration count in AAD
    const passEnc = await encryptZeroKnowledge("aad bound", "plain_text", {
      passphrase: "secret",
      iterations: 100_000,
    });
    const passObj = JSON.parse(passEnc.envelope) as Record<string, unknown>;
    const tamperedIter = JSON.stringify({ ...passObj, iter: 100_001 });
    await expect(
      decryptZeroKnowledge(tamperedIter, passEnc.key, "secret"),
    ).rejects.toMatchObject({ code: "decrypt_failed" });
  });

  it("handles Unicode and large (~200 KiB) payloads cleanly", async () => {
    const unicodePayload = `🔐 こんにちは世界 — café naïve résumé\n${"🚀αβγδε".repeat(20_000)}`;
    const encrypted = await encryptZeroKnowledge(unicodePayload, "markdown");
    const decrypted = await decryptZeroKnowledge(encrypted.envelope, encrypted.key);
    expect(decrypted.text).toBe(unicodePayload);
    expect(decrypted.format).toBe("markdown");
  });

  it("formats, parses, and strips #zk URL fragments safely", async () => {
    const encrypted = await encryptZeroKnowledge("url check", "plain_text");
    const url = buildZkShareUrl("/p/demo-paste-123", encrypted.key, "https://www.copypaste.fyi");
    expect(url).toBe(`https://www.copypaste.fyi/p/demo-paste-123#zk=v1.${encrypted.key}`);

    const parsedUrl = new URL(url);
    expect(parseZkFragment(parsedUrl.hash)).toBe(encrypted.key);
    expect(parseZkFragment(`#k=${encrypted.key}`)).toBe(encrypted.key);
    expect(parseZkFragment("#zk=too-short")).toBeNull();
    expect(stripZkHash(`#panel=1&zk=v1.${encrypted.key}&k=${encrypted.key}`)).toBe("panel=1");
    expect(stripZkHash(`#zk=v1.${encrypted.key}&L=2-5`)).toBe("L2-L5");
    expect(stripZkHash(`#L2-L5&zk=v1.${encrypted.key}`)).toBe("L2-L5");
    expect(stripZkHash(`#k=${encrypted.key}&L=7`)).toBe("L7");
    expect(stripZkHash(`#zk=v1.${encrypted.key}&panel=1&L=2-5`)).toBe("panel=1&L=2-5");
    expect(stripZkFragment(url)).toBe("https://www.copypaste.fyi/p/demo-paste-123");
    expect(publicPasteUrl(url)).toBe("https://www.copypaste.fyi/p/demo-paste-123");
  });

  it("carries optional semantic content_type inside encrypted ZkEnvelopeV1 payload", async () => {
    const bundleJson = JSON.stringify({
      files: [{ path: "main.rs", language: "rust", content: "fn main() {}\n" }],
    });
    const encrypted = await encryptZeroKnowledge(bundleJson, "json", {
      contentType: "application/vnd.copypaste.bundle+json",
    });
    expect(encrypted.envelope).not.toContain("main.rs");
    expect(encrypted.envelope).not.toContain("vnd.copypaste.bundle");
    const decrypted = await decryptZeroKnowledge(encrypted.envelope, encrypted.key);
    expect(decrypted.text).toBe(bundleJson);
    expect(decrypted.format).toBe("json");
    expect(decrypted.contentType).toBe("application/vnd.copypaste.bundle+json");
  });
});
