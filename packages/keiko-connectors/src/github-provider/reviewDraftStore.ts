import type { ConnectorDraftStore } from "../jira-draft-store.js";
import type { GitHubReviewDraft } from "./reviewPublication.js";

function extract(draft: ReturnType<ConnectorDraftStore["peek"]>): GitHubReviewDraft | undefined {
  const item = draft?.items[0]?.review;
  if (draft === undefined || item === undefined) return undefined;
  const review = item as Omit<GitHubReviewDraft, "id">;
  return { ...review, id: draft.id };
}

/** A stored draft; `replacedDraftId` names the earlier open draft this one replaced, when any. */
export type StagedGitHubReview = GitHubReviewDraft & { readonly replacedDraftId?: string };

type Held = NonNullable<ReturnType<ConnectorDraftStore["peek"]>>;

/** Open drafts of the same person for the same pull request: a new stage replaces them. */
function supersededBy(
  held: readonly Held[],
  review: Omit<GitHubReviewDraft, "id">,
  fingerprint: string,
): readonly Held[] {
  return held.filter((draft) => {
    const earlier = draft.fingerprint === fingerprint ? extract(draft) : undefined;
    return (
      earlier?.repository.id === review.repository.id &&
      earlier.number === review.number &&
      earlier.accountId === review.accountId
    );
  });
}

export function createGitHubReviewDrafts(
  drafts: ConnectorDraftStore,
  owner: string,
  fingerprint: string,
): {
  readonly latest: () => GitHubReviewDraft | undefined;
  /** Stores the draft and explicitly replaces the person's earlier open draft of this pull request. */
  readonly stage: (review: Omit<GitHubReviewDraft, "id">) => StagedGitHubReview | undefined;
  readonly read: (id: string, digest: string) => GitHubReviewDraft | undefined;
  readonly complete: (id: string) => void;
} {
  return {
    latest: (): GitHubReviewDraft | undefined => {
      const current = drafts.latest(owner);
      return current?.fingerprint === fingerprint ? extract(current) : undefined;
    },
    stage: (review): StagedGitHubReview | undefined => {
      const earlier = supersededBy(drafts.open(owner), review, fingerprint);
      // The replaced drafts go first: the store holds a bounded number per person and drops the
      // oldest when a new one would exceed it, which must never be an unrelated draft.
      let replaced: (typeof earlier)[number] | undefined;
      for (const draft of earlier) if (drafts.discard(draft.id, owner)) replaced = draft;
      const staged = drafts.append(owner, undefined, fingerprint, [{ review, ref: "review" }]);
      const stored = staged.ok ? extract(staged.draft) : undefined;
      if (stored === undefined) {
        // Nothing replaced it: the person's earlier draft of this pull request stays theirs.
        for (const draft of earlier) drafts.append(owner, undefined, fingerprint, draft.items);
        return undefined;
      }
      return replaced === undefined ? stored : { ...stored, replacedDraftId: replaced.id };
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
