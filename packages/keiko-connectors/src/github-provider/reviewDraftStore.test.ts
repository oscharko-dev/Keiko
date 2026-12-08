import { describe, expect, it } from "vitest";
import { createConnectorDraftStore } from "../jira-draft-store.js";
import { createGitHubReviewDrafts } from "./reviewDraftStore.js";
import type { GitHubReviewDraft } from "./reviewPublication.js";

type Review = Omit<GitHubReviewDraft, "id">;

function review(patch: Partial<Review> = {}): Review {
  return {
    repository: { id: 8, owner: "team", name: "product" },
    number: 12,
    head: "a".repeat(40),
    base: { sha: "b".repeat(40), ref: "dev" },
    body: "Looks fine.",
    comments: [],
    digest: "c".repeat(64),
    accountId: 5,
    pullUrl: "https://github.com/team/product/pull/12",
    instance: "https://api.github.com",
    ...patch,
  };
}

function setup(): {
  readonly store: ReturnType<typeof createConnectorDraftStore>;
  readonly drafts: ReturnType<typeof createGitHubReviewDrafts>;
} {
  const store = createConnectorDraftStore();
  return { store, drafts: createGitHubReviewDrafts(store, "chat-1", "connection-1") };
}

describe("staged GitHub review drafts", () => {
  it("replaces the person's earlier open draft of the same pull request explicitly", () => {
    const { drafts } = setup();
    const first = drafts.stage(review());
    const second = drafts.stage(review({ body: "Changed.", digest: "d".repeat(64) }));
    if (first === undefined || second === undefined) throw new Error("expected drafts");
    expect(first.replacedDraftId).toBeUndefined();
    expect(second.replacedDraftId).toBe(first.id);
    // The earlier digest can no longer be confirmed or read; only the new one can.
    expect(drafts.read(first.id, first.digest)).toBeUndefined();
    expect(drafts.read(second.id, second.digest)?.body).toBe("Changed.");
    expect(drafts.latest()?.id).toBe(second.id);
  });

  it("keeps drafts of another pull request, another account or another connection", () => {
    const { store, drafts } = setup();
    const kept = [
      drafts.stage(review({ number: 13 })),
      drafts.stage(review({ accountId: 6 })),
      drafts.stage(review({ repository: { id: 9, owner: "team", name: "other" } })),
      createGitHubReviewDrafts(store, "chat-1", "connection-2").stage(review()),
      createGitHubReviewDrafts(store, "chat-2", "connection-1").stage(review()),
    ];
    const replacing = drafts.stage(review());
    expect(replacing?.replacedDraftId).toBeUndefined();
    for (const draft of kept) expect(draft?.replacedDraftId).toBeUndefined();
    expect(store.open("chat-1")).toHaveLength(5);
  });

  it("leaves a completed draft readable so its outcome can still be reconciled", () => {
    const { drafts } = setup();
    const first = drafts.stage(review());
    if (first === undefined) throw new Error("expected draft");
    drafts.complete(first.id);
    const second = drafts.stage(review({ digest: "d".repeat(64) }));
    expect(second?.replacedDraftId).toBeUndefined();
    expect(drafts.read(first.id, first.digest)?.id).toBe(first.id);
  });

  it("discards one open draft so its digest can never be confirmed again", () => {
    const { drafts } = setup();
    const draft = drafts.stage(review());
    if (draft === undefined) throw new Error("expected draft");
    expect(drafts.discard("unknown-id")).toBe(false);
    expect(drafts.discard(draft.id)).toBe(true);
    expect(drafts.read(draft.id, draft.digest)).toBeUndefined();
    expect(drafts.latest()).toBeUndefined();
    expect(drafts.discard(draft.id)).toBe(false);
  });

  it("does not discard another connection's or another chat's draft", () => {
    const { store, drafts } = setup();
    const foreign = createGitHubReviewDrafts(store, "chat-1", "connection-2").stage(review());
    const other = createGitHubReviewDrafts(store, "chat-2", "connection-1").stage(review());
    if (foreign === undefined || other === undefined) throw new Error("expected drafts");
    expect(drafts.discard(foreign.id)).toBe(false);
    expect(drafts.discard(other.id)).toBe(false);
    expect(store.size()).toBe(2);
  });
});
