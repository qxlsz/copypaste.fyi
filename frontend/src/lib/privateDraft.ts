// Check locally on submit only. Never return matching text or inspect ordinary code for entropy.
export const looksPrivate = (text: string): boolean =>
  (/"copypaste"\s*:\s*1\b/u.test(text) && /"key"\s*:\s*"[^"]+/u.test(text)) ||
  /\bCOPYPASTE_ADMIN_TOKEN["']?\s*[:=]\s*["']?[\w+/=-]+/u.test(text) ||
  /\bX-(?:Paste-Key|CopyPaste-Write-Token)["']?\s*:\s*["']?[\w+/=-]+/iu.test(text) ||
  /\/p\/[\w-]+(?:\?[^\s#]{0,256})?#key=\S+/iu.test(text) ||
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u.test(text) ||
  /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[\w-]{20,}/u.test(text) ||
  /\b(?:sk|rk)_live_[a-zA-Z0-9]{16,}/u.test(text) ||
  /\bAKIA[A-Z0-9]{16}\b/u.test(text) ||
  /\bAuthorization["']?\s*:\s*["']?Bearer\s+[\w.+/=-]{12,}/iu.test(text);
