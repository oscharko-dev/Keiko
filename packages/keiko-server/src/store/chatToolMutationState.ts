import {
  mutationIntentError as validateIntent,
  type ChatToolMutationIntent,
  type MutationJournalError,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import { UiStoreError } from "./errors.js";

export {
  definitiveRejectionStatus,
  mutationAcknowledged,
  mutationHasResponse,
  observedChatToolMutationOutcome,
  sameMutationIdentity,
} from "@oscharko-dev/keiko-connector-runtime/journal";

export function uiJournalError(error: MutationJournalError): UiStoreError {
  return new UiStoreError(error.code, error.message, error.status);
}

export function journalConflict(): UiStoreError {
  return new UiStoreError(
    "INVALID_REQUEST",
    "The mutation journal state conflicts with this action.",
    409,
  );
}

export function mutationIntentError(intent: ChatToolMutationIntent): UiStoreError | undefined {
  const error = validateIntent(intent);
  return error === undefined ? undefined : uiJournalError(error);
}
