// How a canonical Voice turn's send outcome settles its queued delivery: shared by the first-load
// Chat session and the lazily loaded Voice delivery loop.
import type { SendMessageOutcome } from "./useChatSession";

export const CANONICAL_VOICE_RECONCILE_INTERVAL_MS = 1_500;

export function canonicalVoiceOutcomeIsPersisted(outcome: SendMessageOutcome): boolean {
  return (
    outcome.status === "completed" ||
    outcome.status === "in-progress" ||
    (outcome.status === "failed" && outcome.userPersisted === true) ||
    (outcome.status === "cancelled" && outcome.userPersisted)
  );
}

export function canonicalVoiceOutcomeIsTerminal(outcome: SendMessageOutcome): boolean {
  return (
    outcome.status === "completed" ||
    // ADR-0154 D1/D4 keep a persisted cancellation terminal. A deliberate interruption is terminal
    // as well, with or without a persisted user row: the dialog generation has moved on, so a resend
    // could only produce an answer the user never hears (#2842).
    (outcome.status === "cancelled" && (outcome.userPersisted || outcome.interrupted === true)) ||
    (outcome.status === "failed" && outcome.retryable === false && outcome.suspend !== true)
  );
}
