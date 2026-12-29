import { hasSecrets } from "../utils/redact";

// Check locally on submit only. Never return matching text or inspect ordinary code for entropy.
export const looksPrivate = (text: string): boolean => hasSecrets(text);
