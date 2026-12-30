import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface VercelConfig {
  rewrites: { source: string; destination: string }[];
  headers: { source: string; headers: { key: string; value: string }[] }[];
}

const config = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../../../vercel.json"),
    "utf8",
  ),
) as VercelConfig;

const destination = (source: string) =>
  config.rewrites.find((rewrite) => rewrite.source === source)?.destination;

const header = (source: string, key: string) =>
  config.headers
    .filter((rule) => rule.source === source)
    .flatMap((rule) => rule.headers)
    .find((entry) => entry.key === key)?.value;

describe("Vercel raw paste route", () => {
  it("forwards /raw to the same backend as /api", () => {
    const api = destination("/api/:path*");
    expect(api).toBeDefined();
    expect(destination("/raw/:path*")).toBe(api?.replace("/api/", "/raw/"));

    const fallback = config.rewrites.find(
      (rewrite) => rewrite.destination === "/index.html",
    );
    const pattern = new RegExp(`^${fallback?.source}$`);
    expect(pattern.test("/p/abc")).toBe(true);
    expect(pattern.test("/raw/abc")).toBe(false);
  });

  it("keeps raw responses private and unindexed", () => {
    for (const key of ["Cache-Control", "X-Robots-Tag"]) {
      expect(header("/raw/(.*)", key)).toBeDefined();
      expect(header("/raw/(.*)", key)).toBe(header("/p/(.*)", key));
    }
    expect(header("/raw/(.*)", "Content-Security-Policy")).toContain(
      "script-src 'none'",
    );
  });
});
