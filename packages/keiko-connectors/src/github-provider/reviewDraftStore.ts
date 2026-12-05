import type { ConnectorDraftStore } from "../jira-draft-store.js";
import type { GitHubReviewDraft } from "./reviewPublication.js";

function extract(draft: ReturnType<ConnectorDraftStore["peek"]>): GitHubReviewDraft | undefined {
  const item = draft?.items[0]?.review;
  if (draft === undefined || item === undefined) return undefined;
  const review = item as Omit<GitHubReviewDraft, "id">;
  return { ...review, id: draft.id };
}

export function createGitHubReviewDrafts(
  drafts: ConnectorDraftStore,
  owner: string,
  fingerprint: string,
): {
  readonly latest: () => GitHubReviewDraft | undefined;
  readonly stage: (review: Omit<GitHubReviewDraft, "id">) => GitHubReviewDraft | undefined;
  readonly read: (id: string, digest: string) => GitHubReviewDraft | undefined;
  readonly complete: (id: string) => void;
} {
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
