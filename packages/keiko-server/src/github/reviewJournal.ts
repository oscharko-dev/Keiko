import type { GitHubReviewJournal } from "@oscharko-dev/keiko-connectors/github-provider";
import {
  gitHubReviewJournal as createJournal,
  type GitHubJournalIdentity,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import { UiStoreError } from "../store/errors.js";
import type { ChatToolMutationStore } from "../store/chatToolMutationTypes.js";
import { journalConflict } from "../store/chatToolMutationState.js";

export function gitHubReviewJournal(
  store: ChatToolMutationStore,
  identity: GitHubJournalIdentity,
): GitHubReviewJournal {
  return createJournal(
    store,
    identity,
    (error) => error instanceof UiStoreError && error.status === 409,
    journalConflict,
  );
}
