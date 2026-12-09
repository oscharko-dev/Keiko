import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";

/**
 * The generated release notes Keiko showed in this process, by digest. A draft release whose body
 * is one of them says so on its card: Keiko computes that fact from the text, never from a claim
 * the model makes. Only digests are kept, never text, and the oldest are dropped first.
 */
const MAX_REMEMBERED = 64;
const shown = new Map<string, true>();

function key(repositoryId: number, text: string): string {
  return sha256Hex(`${String(repositoryId)}\n${text.trim()}`);
}

export function rememberGeneratedReleaseNotes(repositoryId: number, text: string): void {
  if (text.trim() === "") return;
  const digest = key(repositoryId, text);
  shown.delete(digest);
  shown.set(digest, true);
  for (const oldest of shown.keys()) {
    if (shown.size <= MAX_REMEMBERED) break;
    shown.delete(oldest);
  }
}

export function wereReleaseNotesGenerated(repositoryId: number, text: string): boolean {
  return text.trim() !== "" && shown.has(key(repositoryId, text));
}
