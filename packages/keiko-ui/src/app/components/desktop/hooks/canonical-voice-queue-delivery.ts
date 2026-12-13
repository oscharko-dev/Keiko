// The queued canonical Voice delivery loop (ADR-0154), loaded on the first spoken turn so the Chat
// session's first load does not carry it. Only types come from the session module.
import { bffRequestErrorKind } from "@/lib/http";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { sleepUnlessAborted } from "./abortable-sleep";
import {
  CANONICAL_VOICE_RECONCILE_INTERVAL_MS,
  canonicalVoiceOutcomeIsPersisted,
  canonicalVoiceOutcomeIsTerminal,
} from "./canonical-voice-outcome";
import type { CanonicalVoiceQueueItem, SendMessage, SendMessageOutcome } from "./useChatSession";

const CANONICAL_VOICE_IN_PROGRESS_MAX_POLLS = 3;
const CANONICAL_VOICE_ADMISSION_MAX_ATTEMPTS = 3;

export interface CanonicalVoiceDeliveryRuntime {
  readonly signal: AbortSignal;
  readonly waitForSendSlot: () => Promise<void>;
  readonly send: SendMessage;
  readonly onDeliveryDelayed: () => void;
  readonly onUserPersisted: () => void;
}

export type CanonicalVoiceQueueDelivery =
  | { readonly kind: "terminal"; readonly outcome: SendMessageOutcome }
  | { readonly kind: "suspended" }
  | { readonly kind: "aborted" };

async function requestCanonicalVoiceQueueOutcome(
  item: CanonicalVoiceQueueItem,
  runtime: CanonicalVoiceDeliveryRuntime,
): Promise<SendMessageOutcome | undefined> {
  try {
    await runtime.waitForSendSlot();
    if (runtime.signal.aborted) return undefined;
    return await runtime.send({
      text: item.content,
      reportOutcome: true,
      clientTurnId: item.clientTurnId,
      ...(item.correlationId === undefined ? {} : { correlationId: item.correlationId }),
      canonicalVoiceTarget: item.target,
      optimisticMessage: item.optimistic,
      forceBuffered: true,
    });
  } catch (error) {
    // A stopped delivery is no failure; any other refusal is recorded and the turn is retried.
    if (!runtime.signal.aborted) {
      reportClientDiagnostic("Voice turn delivery attempt failed; it is retried.", {
        correlationId: correlationIdOf(error),
        errorKind: bffRequestErrorKind(error),
        errorEvidence: clientErrorEvidence(error),
      });
    }
    return undefined;
  }
}

function waitForCanonicalVoiceRetry(signal: AbortSignal): Promise<boolean> {
  return sleepUnlessAborted(CANONICAL_VOICE_RECONCILE_INTERVAL_MS, signal);
}

interface CanonicalVoiceDeliveryProgress {
  admissionAttempts: number;
  inProgressPolls: number;
}

function interpretCanonicalVoiceQueueOutcome(
  outcome: SendMessageOutcome,
  runtime: CanonicalVoiceDeliveryRuntime,
  progress: CanonicalVoiceDeliveryProgress,
): CanonicalVoiceQueueDelivery | undefined {
  if (canonicalVoiceOutcomeIsPersisted(outcome)) runtime.onUserPersisted();
  if (canonicalVoiceOutcomeIsTerminal(outcome)) return { kind: "terminal", outcome };
  if (outcome.status === "failed" && outcome.suspend === true) {
    runtime.onDeliveryDelayed();
    return { kind: "suspended" };
  }
  if (outcome.status !== "in-progress") {
    progress.admissionAttempts += 1;
    return undefined;
  }
  progress.inProgressPolls += 1;
  if (progress.inProgressPolls < CANONICAL_VOICE_IN_PROGRESS_MAX_POLLS) return undefined;
  runtime.onDeliveryDelayed();
  return { kind: "suspended" };
}

export async function deliverCanonicalVoiceQueueItem(
  item: CanonicalVoiceQueueItem,
  runtime: CanonicalVoiceDeliveryRuntime,
): Promise<CanonicalVoiceQueueDelivery> {
  const progress: CanonicalVoiceDeliveryProgress = { admissionAttempts: 0, inProgressPolls: 0 };
  while (!runtime.signal.aborted) {
    const outcome = await requestCanonicalVoiceQueueOutcome(item, runtime);
    if (outcome !== undefined) {
      const delivery = interpretCanonicalVoiceQueueOutcome(outcome, runtime, progress);
      if (delivery !== undefined) return delivery;
    } else if (!runtime.signal.aborted) {
      progress.admissionAttempts += 1;
    }
    if (progress.admissionAttempts >= CANONICAL_VOICE_ADMISSION_MAX_ATTEMPTS) {
      runtime.onDeliveryDelayed();
      return { kind: "suspended" };
    }
    if (!(await waitForCanonicalVoiceRetry(runtime.signal))) break;
  }
  return { kind: "aborted" };
}
