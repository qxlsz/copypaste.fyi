import { describe, expect, it } from "vitest";
import { detectSecrets, hasSecrets, redactSecrets } from "../redact";

describe("smart local secret redaction", () => {
  it("masks API keys, JWTs, private keys, connection passwords, and bearer headers in place", () => {
    const openAi = "sk-proj-" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6";
    const github = "ghp_" + "9876543210abcdefABCDEF0123456789abcd";
    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const slack = ["xoxb", "123456789012", "123456789012", "aBcDeFgHiJkLmNoPqRsTuVwX"].join("-");
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const bearer = "tok_live_9a8b7c6d5e4f3g2h1i0j";
    const sample = [
      `OPENAI_API_KEY=${openAi}`,
      `GITHUB_TOKEN="${github}"`,
      `AWS_ACCESS_KEY_ID=${awsKey}`,
      `SLACK_BOT_TOKEN=${slack}`,
      `DATABASE_URL=postgres://appuser:Sup3rS3cretPass!@db.internal:5432/prod`,
      `Authorization: Bearer ${bearer}`,
      `X-JWT: ${jwt}`,
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB",
      "-----END OPENSSH PRIVATE KEY-----",
      "console.log('keep surrounding code intact');",
    ].join("\n");

    const result = redactSecrets(sample);

    expect(result.count).toBe(8);
    expect(result.redacted).toContain("OPENAI_API_KEY=[REDACTED:OPENAI_KEY]");
    expect(result.redacted).toContain('GITHUB_TOKEN="[REDACTED:GITHUB_TOKEN]"');
    expect(result.redacted).toContain("AWS_ACCESS_KEY_ID=[REDACTED:AWS_KEY]");
    expect(result.redacted).toContain("SLACK_BOT_TOKEN=[REDACTED:SLACK_TOKEN]");
    expect(result.redacted).toContain(
      "DATABASE_URL=postgres://appuser:[REDACTED:PASSWORD]@db.internal:5432/prod",
    );
    expect(result.redacted).toContain("Authorization: Bearer [REDACTED:BEARER_TOKEN]");
    expect(result.redacted).toContain("X-JWT: [REDACTED:JWT]");
    expect(result.redacted).toContain("[REDACTED:PRIVATE_KEY]");
    expect(result.redacted).toContain("console.log('keep surrounding code intact');");

    for (const secret of [openAi, github, awsKey, slack, jwt, bearer, "Sup3rS3cretPass!"]) {
      expect(result.redacted).not.toContain(secret);
    }
    // Redacted output should have zero remaining secrets.
    expect(hasSecrets(result.redacted)).toBe(false);
  });

  it("redacts standalone JWTs, copypaste link keys, and receipts cleanly", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiYWxpY2UifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const input = `token=${jwt}\nurl=https://copypaste.fyi/p/abc123#zk=v1.SuperSecretKeyMaterial1234567890\n{"copypaste":1,"key":"receipt-secret"}`;
    const result = redactSecrets(input);

    expect(result.count).toBe(3);
    expect(result.redacted).toContain("token=[REDACTED:JWT]");
    expect(result.redacted).toContain("url=https://copypaste.fyi/p/abc123#zk=[REDACTED:PASTE_KEY]");
    expect(result.redacted).toContain('{"copypaste":1,"key":"[REDACTED:PASTE_KEY]"}');
  });

  it("ignores placeholders and ordinary source code without false positives", () => {
    const clean = [
      'const key = "map key";',
      'headers["X-Paste-Key"] = value;',
      "X-Paste-Key: <key>",
      "Authorization: Bearer $TOKEN",
      "export COPYPASTE_ADMIN_TOKEN=$TOKEN",
      "DATABASE_URL=postgres://app:[REDACTED:PASSWORD]@localhost/app",
    ].join("\n");

    expect(detectSecrets(clean)).toEqual([]);
    expect(redactSecrets(clean)).toEqual({
      redacted: clean,
      count: 0,
      kinds: [],
      labels: [],
    });
  });
});
