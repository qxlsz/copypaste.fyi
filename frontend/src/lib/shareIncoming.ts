/** Browsers often include the title and URL in the text as well. */
export const incomingShareText = (search: string): string => {
  const query = new URLSearchParams(search);
  const title = query.get("title")?.trim();
  const text = query.get("text") ?? "";
  const url = query.get("url")?.trim();
  const body = text.trim();
  const parts = [];
  const firstLine = body.split(/\r?\n/u, 1)[0];
  if (title && title !== firstLine && (!url || firstLine !== title + " " + url)) parts.push(title);
  if (body) parts.push(text);
  if (url && url !== title && !body.split(/\s+/u).includes(url)) parts.push(url);
  return parts.join("\n");
};

export const withoutShareFields = (search: string) => {
  const query = new URLSearchParams(search);
  const fields = ["title", "text", "url", "shared"];
  if (!fields.some((field) => query.has(field))) return search;
  for (const field of fields) query.delete(field);
  return query.toString();
};
