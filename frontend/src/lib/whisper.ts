import { publicPasteUrl } from "./openAgents";

/** A share note that does not pretend the paste is listed or forever. */
export const whisperLine =
  "Not listed. If that page says you're lost, it burned, expired, or never existed.";

export const whisperNote = (url: string): string => `${publicPasteUrl(url)}\n\n${whisperLine}`;

/** Payload for navigator.share. Keys never belong here. */
export const sharePayload = (url: string): ShareData => ({
  title: "copypaste.fyi",
  text: whisperLine,
  url: publicPasteUrl(url),
});

/** Only an unavailable sheet or a genuine failure should trigger a fallback. */
export const tryShare = async (data: ShareData): Promise<boolean> => {
  try {
    if (!navigator.share || (data.files && !navigator.canShare)) return false;
    if (navigator.canShare && !navigator.canShare(data)) return false;
    await navigator.share(data);
    return true;
  } catch (error) {
    return (
      typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
    );
  }
};
