import type { ConnectorDraftStore } from "@oscharko-dev/keiko-connectors";
import type { GitHubReviewDraft } from "@oscharko-dev/keiko-connectors/github-provider";
import type { UiHandlerDeps } from "../deps.js";
import { connectorDraftsForStore } from "../store/connectorDrafts.js";

function extract(draft: ReturnType<ConnectorDraftStore["peek"]>): GitHubReviewDraft | undefined {
  const item = draft?.items[0]?.review;
  if (draft === undefined || item === undefined) return undefined;
  const review = item as Omit<GitHubReviewDraft, "id">;
  return { ...review, id: draft.id };
}

export function gitHubReviewDrafts(
  store: UiHandlerDeps["store"],
  owner: string,
  fingerprint: string,
): {
  readonly latest: () => GitHubReviewDraft | undefined;
  readonly stage: (review: Omit<GitHubReviewDraft, "id">) => GitHubReviewDraft | undefined;
  readonly read: (id: string, digest: string) => GitHubReviewDraft | undefined;
  readonly complete: (id: string) => void;
} {
  const drafts = connectorDraftsForStore(store);
  return {
    latest: (): GitHubReviewDraft | undefined => {
      const current = drafts.latest(owner);
      return current?.fingerprint === fingerprint ? extract(current) : undefined;
    },
    stage: (review): GitHubReviewDraft | undefined => {
      const staged = drafts.append(owner, undefined, fingerprint, [{ review, ref: "review" }]);
      return staged.ok ? extract(staged.draft) : undefined;
    },
    read: (id, digest): GitHubReviewDraft | undefined => {
      const current = drafts.get(id, owner);
      const draft = current?.fingerprint === fingerprint ? extract(current) : undefined;
      return draft?.digest === digest ? draft : undefined;
    },
    complete: (id): void => {
      const draft = drafts.peek(id, owner);
      if (draft?.fingerprint === fingerprint) drafts.complete(id, owner, draft.digest);
    },
  };
}
