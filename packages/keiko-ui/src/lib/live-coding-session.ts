import type { LiveCodingSessionMemoryHold } from "@oscharko-dev/keiko-contracts/bff-wire";

export type { LiveCodingSessionMemoryHold };

export type LiveCodingSessionSentenceKey =
  | "memory.liveCodingSessionKeeps"
  | "memory.liveCodingSessionKeepsMany"
  | "memory.liveCodingSessionMayKeep"
  | "memory.liveCodingSessionMayKeepMany";

/**
 * The sentence a Forget adds when a running Coding task holds, or may hold, the forgotten memory
 * text (#4698 review): it never promises that the running session lets go of it.
 */
export function liveCodingSessionSentenceKey(
  hold: LiveCodingSessionMemoryHold | undefined,
  many = false,
): LiveCodingSessionSentenceKey | undefined {
  if (hold === "certain")
    return many ? "memory.liveCodingSessionKeepsMany" : "memory.liveCodingSessionKeeps";
  if (hold === "possible")
    return many ? "memory.liveCodingSessionMayKeepMany" : "memory.liveCodingSessionMayKeep";
  return undefined;
}
