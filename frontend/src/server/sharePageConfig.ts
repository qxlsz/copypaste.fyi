export interface SharePageConfig {
  /** Built index.html. */
  shell: string;
  /** Absolute backend API base, without a trailing slash. */
  apiBase: string;
  /** Headers vercel.json assigns to /p/{id}. */
  headers: Record<string, string>;
}

export interface VercelConfig {
  rewrites: { source: string; destination: string }[];
  headers: { source: string; headers: { key: string; value: string }[] }[];
}

/** Use the same API the browser uses, resolving `/api` through the Vercel rewrite. */
export const sharePageConfig = (
  shell: string,
  vercel: VercelConfig,
  apiBase: string | undefined,
): SharePageConfig => {
  const rewrite = vercel.rewrites.find((rule) => rule.source === "/api/:path*")?.destination;
  const base =
    apiBase && /^https?:\/\//u.test(apiBase) ? apiBase : rewrite?.replace(/\/:path\*$/u, "");
  if (!base) throw new Error("No backend API base for server-rendered share pages");

  const headers: Record<string, string> = {};
  for (const rule of vercel.headers) {
    if (rule.source !== "/(.*)" && rule.source !== "/p/(.*)") continue;
    for (const { key, value } of rule.headers) headers[key] = value;
  }
  return { shell, apiBase: base.replace(/\/+$/u, ""), headers };
};
