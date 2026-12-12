import { expect, it, vi, type Mock } from "vitest";
import { GITHUB_REVIEW_INLINE_MAX } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { GitHubConnectionStorageError } from "../github-connection-custody.js";
import { gitHubReviewContentDigest } from "./reviewBody.js";
import {
  publishGitHubReview,
  validateGitHubReviewPublication,
  validateGitHubReviewPublicationResult,
} from "./reviewSubmit.js";
import type { GitHubReviewDraft, GitHubReviewSubmitPorts } from "./reviewPublication.js";
import type { GitHubHttpReadResult } from "./provider.js";
import { gitHubReviewRefusalMessage, gitHubReviewWorkflowMessage } from "./reviewTools.js";

const head = "a".repeat(40);
const body = "A review with independently collected facts.";
const draft: GitHubReviewDraft = {
  id: "fixed-draft",
  repository: { id: 8, owner: "team", name: "product" },
  number: 2,
  head,
  base: { sha: "b".repeat(40), ref: "main" },
  body,
  comments: [],
  digest: gitHubReviewContentDigest(body, []),
  accountId: 15,
  pullUrl: "https://github.com/team/product/pull/2",
  instance: "https://api.github.com",
};

const upstreamPull = {
  number: 2,
  state: "open",
  head: { sha: head },
  base: { sha: "b".repeat(40), ref: "main" },
  user: { id: 5 },
  changed_files: 1,
  additions: 1,
  deletions: 1,
};

function reply(body: unknown): Promise<GitHubHttpReadResult> {
  return Promise.resolve({ kind: "response", status: 200, headers: new Headers(), body });
}

function fixture(): {
  readonly ports: GitHubReviewSubmitPorts;
  readonly write: Mock<GitHubReviewSubmitPorts["write"]>;
  readonly consume: Mock<GitHubReviewSubmitPorts["consume"]>;
  readonly nextTurn: () => void;
  readonly loseResponseWithStatus: (status: number) => void;
} {
  let review: unknown;
  let turn = 1;
  let lostStatus: number | undefined;
  const seen = new Map<
    string,
    { turn: number; state: "attempted" | "rejected" | "not-dispatched" }
  >();
  const receipts = new Map<string, number>();
  const consume = vi.fn(() => true);
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>((operation) => {
    expect(operation).toEqual({
      kind: "create-review",
      repositoryId: draft.repository.id,
      number: draft.number,
      head,
      body,
      event: "APPROVE",
      comments: draft.comments,
    });
    review = { id: 42, user: { id: draft.accountId }, commit_id: head, state: "APPROVED", body };
    if (lostStatus !== undefined)
      return Promise.resolve({
        kind: "response",
        status: lostStatus,
        headers: new Headers(),
        body: {},
      });
    return reply(review);
  });
  const state: GitHubReviewSubmitPorts["journal"]["state"] = (key) => {
    const record = seen.get(key);
    if (record === undefined || (record.state !== "attempted" && record.turn !== turn))
      return "fresh";
    return record.state;
  };
  const ports: GitHubReviewSubmitPorts = {
    current: () => true,
    consume,
    write,
    failureLog: { record: vi.fn() },
    journal: {
      state,
      owns: (key) => seen.has(key),
      receipt: (key) => receipts.get(key),
      acknowledgeReceipt: (key, id): void => {
        receipts.set(key, id);
      },
      check: () => undefined,
      begin: (key, guard) => {
        if (state(key) !== "fresh") return "identity-conflict";
        if (!guard()) return "confirmation-required";
        seen.set(key, { turn, state: "attempted" });
        return undefined;
      },
      settled: (key, result) => {
        if (result.outcome === "refused") {
          if (result.providerRejection !== undefined) seen.set(key, { turn, state: "rejected" });
          if (result.notDispatched === true) seen.set(key, { turn, state: "not-dispatched" });
        }
      },
    },
    read: (operation) => {
      if (operation.kind !== "rest") throw new Error("Unexpected operation");
      if (operation.path.endsWith("/reviews")) return reply(review === undefined ? [] : [review]);
      if (operation.path.endsWith("/reviews/42")) return reply(review);
      if (operation.path.endsWith("/comments")) return reply([]);
      return reply(upstreamPull);
    },
  };
  return {
    ports,
    write,
    consume,
    nextTurn: (): void => {
      turn += 1;
    },
    loseResponseWithStatus: (status): void => {
      lostStatus = status;
    },
  };
}

it("does not write without a current confirmation or if one cannot be consumed", async () => {
  const { ports, write, consume } = fixture();
  await expect(
    publishGitHubReview({ ...ports, current: () => false }, draft, "APPROVE"),
  ).resolves.toEqual({ outcome: "refused", reason: "confirmation-required" });
  consume.mockReturnValue(false);
  await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toEqual({
    outcome: "refused",
    reason: "confirmation-required",
  });
  expect(write).not.toHaveBeenCalled();
});

it("reconciles the acknowledged review after the first native readback is lost", async () => {
  const { ports, write, consume } = fixture();
  let first = true;
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (first && operation.kind === "rest" && operation.path.endsWith("/reviews/42")) {
      first = false;
      return Promise.reject(new Error("Synthetic lost readback"));
    }
    return ports.read(operation);
  };
  const current = { ...ports, read };
  await expect(publishGitHubReview(current, draft, "APPROVE")).resolves.toEqual({
    outcome: "refused",
    reason: "outcome-unknown",
    url: draft.pullUrl,
  });
  await expect(
    publishGitHubReview(current, { ...draft, id: "second-draft" }, "APPROVE"),
  ).resolves.toMatchObject({ outcome: "observed", reviewId: 42, reconciled: true });
  expect(write).toHaveBeenCalledTimes(1);
  expect(consume).toHaveBeenCalledTimes(1);
});

it("keeps an edited historical review out of immediate and later readback", async () => {
  const { ports } = fixture();
  const previous = {
    id: 21,
    user: { id: draft.accountId },
    commit_id: head,
    state: "APPROVED",
    body: "A different historical review.",
  };
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>(() => {
    previous.body = draft.body;
    return Promise.reject(new Error("Synthetic lost response without a new review"));
  });
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (operation.kind !== "rest") return ports.read(operation);
    if (operation.path.endsWith("/reviews")) return reply([previous]);
    if (operation.path.endsWith("/reviews/21")) return reply(previous);
    return ports.read(operation);
  };
  const current = { ...ports, read, write };
  const uncertain = { outcome: "refused", reason: "outcome-unknown", url: draft.pullUrl };
  await expect(publishGitHubReview(current, draft, "APPROVE")).resolves.toEqual(uncertain);
  await expect(publishGitHubReview(current, draft, "APPROVE")).resolves.toEqual({
    ...uncertain,
    matchingEffectObserved: true,
  });
  expect(write).toHaveBeenCalledOnce();
});

it("keeps a concurrent identical review unconfirmed without this attempt's native receipt", async () => {
  const { ports } = fixture();
  const concurrent = {
    id: 21,
    user: { id: draft.accountId },
    commit_id: head,
    state: "APPROVED",
    body,
  };
  let visible = false;
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>(() => {
    visible = true;
    return Promise.reject(new Error("Synthetic lost response without a new review"));
  });
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (operation.kind !== "rest") return ports.read(operation);
    if (operation.path.endsWith("/reviews")) return reply(visible ? [concurrent] : []);
    if (operation.path.endsWith("/reviews/21")) return reply(concurrent);
    return ports.read(operation);
  };
  const current = { ...ports, read, write };
  const uncertain = { outcome: "refused", reason: "outcome-unknown", url: draft.pullUrl };
  await expect(publishGitHubReview(current, draft, "APPROVE")).resolves.toEqual(uncertain);
  await expect(publishGitHubReview(current, draft, "APPROVE")).resolves.toEqual({
    ...uncertain,
    matchingEffectObserved: true,
  });
  expect(write).toHaveBeenCalledOnce();
});

it("retains the verified native review when local readback settlement fails", async () => {
  const { ports, write } = fixture();
  await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toMatchObject({
    outcome: "published",
  });
  const record = vi.fn();
  const journal = {
    ...ports.journal,
    settled: (): never => {
      throw new Error("Synthetic storage failure");
    },
  };
  await expect(
    publishGitHubReview({ ...ports, journal, failureLog: { record } }, draft, "APPROVE"),
  ).resolves.toMatchObject({ outcome: "observed", reviewId: 42, journalStatus: "unavailable" });
  expect(record).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
});

it("keeps an identical historical review out of a new dispatch", async () => {
  const { ports, write, consume } = fixture();
  const existing = {
    id: 21,
    user: { id: draft.accountId },
    commit_id: head,
    state: "APPROVED",
    body,
  };
  const read: GitHubReviewSubmitPorts["read"] = (operation) =>
    operation.kind === "rest" && operation.path.endsWith("/reviews")
      ? reply([existing])
      : ports.read(operation);
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toEqual({
    outcome: "refused",
    reason: "review-already-published",
  });
  expect(write).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
});

it("keeps a historical review with a different inline count separate from the exact effect", async () => {
  const { ports, write } = fixture();
  const previous = {
    id: 21,
    user: { id: draft.accountId },
    commit_id: head,
    state: "APPROVED",
    body,
  };
  const read: GitHubReviewSubmitPorts["read"] = async (operation) => {
    if (operation.kind !== "rest") return ports.read(operation);
    if (operation.path.endsWith("/reviews")) {
      const current = await ports.read(operation);
      if (current.kind !== "response" || !Array.isArray(current.body))
        throw new Error("Expected chronological review history");
      const published: readonly unknown[] = current.body;
      return reply([previous, ...published]);
    }
    if (operation.path.endsWith("/21/comments")) {
      return reply([
        {
          id: 7,
          pull_request_review_id: 21,
          original_commit_id: head,
          path: "README.md",
          body: "Earlier comment",
          original_line: 2,
          side: "RIGHT",
        },
      ]);
    }
    return ports.read(operation);
  };
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toMatchObject({
    outcome: "published",
    reviewId: 42,
  });
  expect(write).toHaveBeenCalledOnce();
});

it("reports a verified review on the confirmed revision if the pull request moves at dispatch", async () => {
  const { ports, write } = fixture();
  const read: GitHubReviewSubmitPorts["read"] = (operation) =>
    operation.kind === "rest" && operation.path.endsWith("/pulls/2") && write.mock.calls.length > 0
      ? reply({ ...upstreamPull, head: { sha: "f".repeat(40) } })
      : ports.read(operation);
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toMatchObject({
    outcome: "published",
    reviewId: 42,
    reconciled: false,
    revisionState: "superseded",
  });
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([
  { sha: "b".repeat(40), ref: "release" },
  { sha: "f".repeat(40), ref: "main" },
])("requires a fresh draft when the staged base becomes $ref at $sha", async (base) => {
  const { ports, write, consume } = fixture();
  let upstream = upstreamPull;
  const read: GitHubReviewSubmitPorts["read"] = (operation) =>
    operation.kind === "rest" && operation.path.endsWith("/pulls/2")
      ? reply(upstream)
      : ports.read(operation);
  await expect(validateGitHubReviewPublication(read, draft, "APPROVE")).resolves.toBeUndefined();
  upstream = { ...upstreamPull, base };
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toEqual({
    outcome: "refused",
    reason: "pull-request-changed",
  });
  expect(write).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
});

it("marks a verified review superseded if the base changes during publication", async () => {
  const { ports, write } = fixture();
  const read: GitHubReviewSubmitPorts["read"] = (operation) =>
    operation.kind === "rest" && operation.path.endsWith("/pulls/2") && write.mock.calls.length > 0
      ? reply({ ...upstreamPull, base: { ...upstreamPull.base, ref: "release" } })
      : ports.read(operation);
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toMatchObject({
    outcome: "published",
    revisionState: "superseded",
  });
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([
  [422, "review-rejected", "Validation Failed", {}],
  [
    429,
    "secondary-rate-limit",
    "You have exceeded a secondary rate limit.",
    { "retry-after": "60" },
  ],
] as const)(
  "keeps a native %i refusal retryable with fresh confirmation",
  async (status, reason, message, headers) => {
    const { ports, write, consume, nextTurn } = fixture();
    write.mockResolvedValueOnce({
      kind: "response",
      status,
      headers: new Headers(headers),
      body: {
        message,
        documentation_url:
          "https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request",
      },
    });
    await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toMatchObject({
      outcome: "refused",
      reason,
      providerRejection: status,
    });
    await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toMatchObject({
      outcome: "refused",
      reason: "review-rejected",
    });
    expect(write).toHaveBeenCalledTimes(1);
    nextTurn();
    await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toMatchObject({
      outcome: "published",
      reviewId: 42,
    });
    expect(write).toHaveBeenCalledTimes(2);
    expect(consume).toHaveBeenCalledTimes(2);
  },
);

it.each([
  {
    reason: "missing-permission",
    headers: { "x-accepted-github-permissions": "pull_requests=write" },
    nextStep: "permission to write pull requests",
  },
  {
    reason: "primary-rate-limit",
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" },
    nextStep: "Wait for the limit to reset",
  },
] as const)("reports a native $reason confirmation failure in plain language", async (entry) => {
  const { ports, write } = fixture();
  write.mockResolvedValueOnce({
    kind: "response",
    status: 403,
    headers: new Headers(entry.headers),
    body: { message: "Synthetic refusal", documentation_url: "https://docs.github.com/rest" },
  });
  const result = await publishGitHubReview(ports, draft, "APPROVE");
  expect(result).toEqual({ outcome: "refused", reason: entry.reason, providerRejection: 403 });
  if (result.outcome !== "refused") throw new Error("Expected a refusal");
  expect(gitHubReviewWorkflowMessage(result.reason)).toContain(entry.nextStep);
  expect(write).toHaveBeenCalledOnce();
});

it("leaves an applied review unknown if the creation receipt was lost", async () => {
  const { ports, write, loseResponseWithStatus, nextTurn } = fixture();
  loseResponseWithStatus(503);
  const unknown = { outcome: "refused", reason: "outcome-unknown", url: draft.pullUrl };
  await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toEqual(unknown);
  nextTurn();
  await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toEqual({
    ...unknown,
    matchingEffectObserved: true,
  });
  await expect(
    ports.read({ kind: "rest", accept: "json", path: "/reviews", query: new URLSearchParams() }),
  ).resolves.toMatchObject({ body: [{ id: 42, body }] });
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([
  { response: { kind: "stale-connection", notDispatched: true }, reason: "connection-changed" },
  {
    response: { kind: "transport-failure", reason: "target-refused", notDispatched: true },
    reason: "target-refused",
  },
  {
    response: {
      kind: "storage-unavailable",
      notDispatched: true,
      error: new GitHubConnectionStorageError(
        "read",
        "permission-denied",
        new Error("Fixture fault"),
      ),
    },
    reason: "storage-unavailable",
  },
  {
    response: {
      kind: "response",
      status: 401,
      headers: new Headers(),
      body: undefined,
      notDispatched: true,
    },
    reason: "invalid-or-expired-token",
  },
] as const)(
  "keeps a proved pre-dispatch refusal ($reason) retryable only with a fresh approval",
  async ({ response, reason }) => {
    const { ports, write, nextTurn, consume } = fixture();
    write.mockResolvedValueOnce(response);
    await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toEqual({
      outcome: "refused",
      reason,
      notDispatched: true,
    });
    if (response.kind === "storage-unavailable")
      expect(ports.failureLog.record).toHaveBeenCalledExactlyOnceWith(response.error);
    await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toEqual({
      outcome: "refused",
      reason: "confirmation-required",
    });
    nextTurn();
    await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toMatchObject({
      outcome: "published",
      reviewId: 42,
    });
    expect(write).toHaveBeenCalledTimes(2);
    expect(consume).toHaveBeenCalledTimes(2);
  },
);

it("keeps a write read-only across turns when connection storage fails during readback", async () => {
  const { ports, write, nextTurn, consume } = fixture();
  let blocked = true;
  const fault = new GitHubConnectionStorageError(
    "read",
    "permission-denied",
    new Error("Fixture fault"),
  );
  const read: GitHubReviewSubmitPorts["read"] = (operation) =>
    blocked && write.mock.calls.length > 0 ? Promise.reject(fault) : ports.read(operation);
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toEqual({
    outcome: "refused",
    reason: "outcome-unknown",
    url: draft.pullUrl,
  });
  expect(ports.failureLog.record).toHaveBeenCalledWith(fault);
  blocked = false;
  nextTurn();
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toMatchObject({
    outcome: "observed",
    reviewId: 42,
  });
  expect(write).toHaveBeenCalledOnce();
  expect(consume).toHaveBeenCalledOnce();
});

it.each([503, 408, 429])(
  "keeps an unproven HTTP %i uncertain without sending again",
  async (status) => {
    const { ports, write, consume } = fixture();
    write.mockResolvedValueOnce({ kind: "response", status, headers: new Headers(), body: {} });
    await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toEqual({
      outcome: "refused",
      reason: "outcome-unknown",
      url: draft.pullUrl,
    });
    await expect(publishGitHubReview(ports, draft, "APPROVE")).resolves.toEqual({
      outcome: "refused",
      reason: "outcome-unknown",
      url: draft.pullUrl,
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["pull-request-changed", { ...upstreamPull, head: { sha: "f".repeat(40) } }],
  ["closed-pull-request", { ...upstreamPull, state: "closed" }],
  ["own-pull-request", { ...upstreamPull, user: { id: draft.accountId } }],
] as const)("reports %s before consuming a confirmation", async (reason, pull) => {
  const { ports, write, consume } = fixture();
  await expect(
    publishGitHubReview({ ...ports, read: () => reply(pull) }, draft, "APPROVE"),
  ).resolves.toEqual({ outcome: "refused", reason });
  expect(write).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
});

it("leaves a pending review untouched and refuses an anchor outside a complete hunk", async () => {
  const { ports, write, consume } = fixture();
  const pending: GitHubReviewSubmitPorts["read"] = (operation) =>
    operation.kind === "rest" && operation.path.endsWith("/reviews")
      ? reply([{ state: "PENDING", user: { id: draft.accountId } }])
      : ports.read(operation);
  await expect(
    publishGitHubReview({ ...ports, read: pending }, draft, "APPROVE"),
  ).resolves.toMatchObject({ reason: "review-already-pending" });
  const files: GitHubReviewSubmitPorts["read"] = (operation) =>
    operation.kind === "rest" && operation.path.endsWith("/files")
      ? reply([
          {
            filename: "README.md",
            patch: "+leading text\n@@ -1,0 +1,1 @@\n+real line\n+out-of-hunk line",
          },
        ])
      : ports.read(operation);
  const comments = [
    { path: "README.md", side: "RIGHT", line: 2, body: "Please clarify." },
  ] as const;
  const anchored = { ...draft, comments, digest: gitHubReviewContentDigest(draft.body, comments) };
  await expect(
    publishGitHubReview({ ...ports, read: files }, anchored, "APPROVE"),
  ).resolves.toMatchObject({ reason: "inline-anchor-invalid" });
  expect(write).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
});

it("checks a thousand historical reviews before dispatch and reads only the acknowledged ID on replay", async () => {
  const { ports, write, consume } = fixture();
  const requestedPages: number[] = [];
  const published = {
    id: 42,
    user: { id: draft.accountId },
    commit_id: head,
    state: "APPROVED",
    body,
  };
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (operation.kind !== "rest" || !operation.path.endsWith("/reviews"))
      return ports.read(operation);
    const page = Number(operation.query.get("page") ?? 1);
    requestedPages.push(page);
    const more = page <= 10;
    const rows = more
      ? Array.from({ length: 100 }, (_, index) => ({
          id: 100 * page + index,
          state: "COMMENTED",
          user: { id: 12 },
        }))
      : write.mock.calls.length === 0
        ? []
        : [published];
    return Promise.resolve({
      kind: "response",
      status: 200,
      headers: new Headers(),
      body: rows,
      more,
    });
  };
  const current = { ...ports, read };
  await expect(publishGitHubReview(current, draft, "APPROVE")).resolves.toMatchObject({
    outcome: "published",
    reviewId: 42,
    reconciled: false,
  });
  await expect(publishGitHubReview(current, draft, "APPROVE")).resolves.toMatchObject({
    outcome: "observed",
    reviewId: 42,
    reconciled: true,
  });
  expect(requestedPages).toEqual(Array.from({ length: 11 }, (_, index) => index + 1));
  expect(write).toHaveBeenCalledOnce();
  expect(consume).toHaveBeenCalledOnce();
});

type Side = "RIGHT" | "LEFT";

function nativeAnchorThreads(path: string, line: number, diffSide: Side): unknown {
  const threads = Array.from({ length: 600 }, (_, index) => ({
    path,
    diffSide,
    originalLine: line,
    originalStartLine: null,
    comments: { nodes: [{ databaseId: 10_000 + index }] },
  }));
  const last = threads.at(-1);
  if (last === undefined) throw new Error("Missing recent thread");
  last.comments.nodes = [{ databaseId: 99 }];
  return {
    data: {
      node: {
        databaseId: draft.repository.id,
        pullRequest: {
          number: draft.number,
          reviewThreads: {
            pageInfo: { hasPreviousPage: true, startCursor: "earlier" },
            nodes: threads.slice(-50),
          },
        },
      },
    },
  };
}

function inlineReadback(
  side: Side,
  diffSide: Side,
  restAnchor?: {
    readonly side: Side;
    readonly original_line: number;
    readonly original_start_line?: number;
    readonly start_side?: Side;
  },
): {
  readonly anchored: GitHubReviewDraft;
  readonly write: Mock<GitHubReviewSubmitPorts["write"]>;
  readonly read: Mock<GitHubReviewSubmitPorts["read"]>;
  readonly ports: GitHubReviewSubmitPorts;
} {
  const { ports } = fixture();
  const comment = { path: "README.md", side, line: 2, body: "Please clarify." };
  const comments = [comment];
  const anchored = { ...draft, comments, digest: gitHubReviewContentDigest(draft.body, comments) };
  const review = {
    id: 42,
    user: { id: draft.accountId },
    commit_id: head,
    state: "APPROVED",
    body,
  };
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>(() => reply(review));
  const read = vi.fn<GitHubReviewSubmitPorts["read"]>((operation) => {
    if (operation.kind === "review-thread-anchors") {
      expect(operation.variables).toMatchObject({ last: 50, cursor: null });
      return reply(nativeAnchorThreads(comment.path, comment.line, diffSide));
    }
    if (operation.kind !== "rest") throw new Error("Unexpected GraphQL operation");
    if (operation.path.endsWith("/files"))
      return reply([
        { filename: comment.path, patch: "@@ -1,2 +1,2 @@\n existing\n-removed\n+added" },
      ]);
    if (operation.path.endsWith("/reviews"))
      return reply(write.mock.calls.length === 0 ? [] : [review]);
    if (operation.path.endsWith("/reviews/42")) return reply(review);
    if (operation.path.endsWith("/comments"))
      return reply([
        {
          id: 99,
          pull_request_review_id: 42,
          original_commit_id: head,
          body: comment.body,
          path: comment.path,
          original_position: 2,
          ...restAnchor,
        },
      ]);
    if (operation.path === "/repositories/8")
      return reply({ id: 8, full_name: "team/product", node_id: "R_fixture" });
    return ports.read(operation);
  });
  return { anchored, write, read, ports };
}

it.each(["RIGHT", "LEFT"] as const)(
  "verifies a %s inline anchor in the most recent page of a 600-thread pull request",
  async (side) => {
    const { ports, write, read, anchored } = inlineReadback(side, side);
    await expect(
      publishGitHubReview({ ...ports, read, write }, anchored, "APPROVE"),
    ).resolves.toMatchObject({ outcome: "published", reviewId: 42 });
    expect(
      read.mock.calls.filter(([operation]) => operation.kind === "review-thread-anchors"),
    ).toHaveLength(1);
    expect(write).toHaveBeenCalledTimes(1);
  },
);

it("sends a multi-line comment to GitHub and verifies its start and end on readback", async () => {
  const { ports, write, read, anchored } = inlineReadback("RIGHT", "RIGHT", {
    side: "RIGHT",
    original_line: 2,
    original_start_line: 1,
    start_side: "RIGHT",
  });
  const comments = [
    {
      path: "README.md",
      side: "RIGHT",
      line: 2,
      body: "Please clarify.",
      startLine: 1,
      startSide: "RIGHT",
    },
  ] as const;
  const ranged = { ...anchored, comments, digest: gitHubReviewContentDigest(draft.body, comments) };
  await expect(
    publishGitHubReview({ ...ports, read, write }, ranged, "APPROVE"),
  ).resolves.toMatchObject({ outcome: "published", reviewId: 42 });
  const sent = write.mock.calls[0]?.[0];
  expect(sent?.kind).toBe("create-review");
  expect(sent?.kind === "create-review" ? sent.comments : undefined).toEqual(comments);
});

const replacedLine = [
  {
    path: "README.md",
    side: "RIGHT",
    line: 2,
    body: "Please clarify.",
    startLine: 2,
    startSide: "LEFT",
  },
] as const;

it("verifies a range from old line N to new line N on the REST readback", async () => {
  const { ports, write, read, anchored } = inlineReadback("RIGHT", "RIGHT", {
    side: "RIGHT",
    original_line: 2,
    original_start_line: 2,
    start_side: "LEFT",
  });
  const ranged = {
    ...anchored,
    comments: replacedLine,
    digest: gitHubReviewContentDigest(draft.body, replacedLine),
  };
  await expect(
    publishGitHubReview({ ...ports, read, write }, ranged, "APPROVE"),
  ).resolves.toMatchObject({ outcome: "published", reviewId: 42 });
  expect(write).toHaveBeenCalledOnce();
});

it("verifies a range from old line N to new line N on the GraphQL readback", async () => {
  const { ports, write, read, anchored } = inlineReadback("RIGHT", "RIGHT", {
    side: "RIGHT",
    original_line: 2,
    original_start_line: 1,
  });
  const graph: GitHubReviewSubmitPorts["read"] = async (operation) => {
    const result = await read(operation);
    if (operation.kind !== "review-thread-anchors" || result.kind !== "response") return result;
    const text = JSON.stringify(result.body).replaceAll(
      '"originalStartLine":null',
      '"originalStartLine":2,"startDiffSide":"LEFT"',
    );
    return { ...result, body: JSON.parse(text) as unknown };
  };
  const ranged = {
    ...anchored,
    comments: replacedLine,
    digest: gitHubReviewContentDigest(draft.body, replacedLine),
  };
  await expect(
    publishGitHubReview({ ...ports, read: graph, write }, ranged, "APPROVE"),
  ).resolves.toMatchObject({ outcome: "published", reviewId: 42 });
});

const ordinaryRange = [
  {
    path: "README.md",
    side: "RIGHT",
    line: 2,
    body: "Please clarify.",
    startLine: 1,
    startSide: "RIGHT",
  },
] as const;

/** The REST readback has no start side, so the range is read from the GraphQL anchor of the thread. */
function graphRange(
  start: { readonly line: number | null; readonly side?: Side },
  run: ReturnType<typeof inlineReadback>,
): GitHubReviewSubmitPorts["read"] {
  return async (operation) => {
    const result = await run.read(operation);
    if (operation.kind !== "review-thread-anchors" || result.kind !== "response") return result;
    const text = JSON.stringify(result.body).replaceAll(
      '"originalStartLine":null',
      `"originalStartLine":${String(start.line)},"startDiffSide":"${start.side ?? "RIGHT"}"`,
    );
    return { ...result, body: JSON.parse(text) as unknown };
  };
}

it("verifies an ordinary multi-line range on the GraphQL readback", async () => {
  const run = inlineReadback("RIGHT", "RIGHT", {
    side: "RIGHT",
    original_line: 2,
    original_start_line: 1,
  });
  const ranged = {
    ...run.anchored,
    comments: ordinaryRange,
    digest: gitHubReviewContentDigest(draft.body, ordinaryRange),
  };
  const read = graphRange({ line: 1, side: "RIGHT" }, run);
  await expect(
    publishGitHubReview({ ...run.ports, read, write: run.write }, ranged, "APPROVE"),
  ).resolves.toMatchObject({ outcome: "published", reviewId: 42 });
  expect(
    run.read.mock.calls.filter(([operation]) => operation.kind === "review-thread-anchors"),
  ).toHaveLength(1);
});

it.each([
  ["another start line", { line: 3, side: "RIGHT" as const }],
  ["another start side", { line: 1, side: "LEFT" as const }],
  ["no start at all", { line: null }],
])("does not verify an ordinary range when GraphQL reports %s", async (_name, start) => {
  const run = inlineReadback("RIGHT", "RIGHT", {
    side: "RIGHT",
    original_line: 2,
    original_start_line: 1,
  });
  const ranged = {
    ...run.anchored,
    comments: ordinaryRange,
    digest: gitHubReviewContentDigest(draft.body, ordinaryRange),
  };
  const read = start.line === null ? run.read : graphRange(start, run);
  await expect(
    publishGitHubReview({ ...run.ports, read, write: run.write }, ranged, "APPROVE"),
  ).resolves.toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
});

it("does not verify a ranged draft against a native single-line comment", async () => {
  const { ports, write, read, anchored } = inlineReadback("RIGHT", "RIGHT", {
    side: "RIGHT",
    original_line: 2,
  });
  const comments = [
    {
      path: "README.md",
      side: "RIGHT",
      line: 2,
      body: "Please clarify.",
      startLine: 1,
      startSide: "RIGHT",
    },
  ] as const;
  const ranged = { ...anchored, comments, digest: gitHubReviewContentDigest(draft.body, comments) };
  const result = await publishGitHubReview({ ...ports, read, write }, ranged, "APPROVE");
  expect(result).toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
});

interface InlineReadbackCase {
  readonly count: number;
  readonly nativeCount?: number;
  readonly repeatedId?: boolean;
  readonly long?: boolean;
}

interface TestPage {
  readonly page: number;
  readonly size: number;
  readonly truncated: boolean;
}

function nativeTestPage(
  query: URLSearchParams,
  native: readonly unknown[],
  pages: TestPage[],
): Promise<GitHubHttpReadResult> {
  const page = Number(query.get("page"));
  const size = Number(query.get("per_page"));
  const rows = native.slice((page - 1) * size, page * size);
  const truncated = Buffer.byteLength(JSON.stringify(rows)) > 1_000_000;
  pages.push({ page, size, truncated });
  return Promise.resolve({
    kind: "response",
    headers: new Headers(),
    status: 200,
    body: truncated ? undefined : rows,
    truncated,
    more: page * size < native.length,
  });
}

function nativePageFixture(options: InlineReadbackCase): {
  readonly anchored: GitHubReviewDraft;
  readonly pages: TestPage[];
  readonly ports: GitHubReviewSubmitPorts;
  readonly write: Mock<GitHubReviewSubmitPorts["write"]>;
} {
  const { ports } = fixture();
  const path = "README.md";
  const text = options.long === true ? "review evidence ".repeat(730) : "Review note";
  const comments = Array.from({ length: options.count }, (_, index) => ({
    body: text,
    path,
    side: "RIGHT" as const,
    line: index + 1,
  }));
  const anchored = { ...draft, comments, digest: gitHubReviewContentDigest(draft.body, comments) };
  const native = comments.slice(0, options.nativeCount).map(({ path, body, line, side }) => ({
    id: options.repeatedId === true && line === 201 ? 200 : line,
    pull_request_review_id: 42,
    original_commit_id: head,
    original_line: line,
    path,
    body,
    side,
  }));
  const pages: TestPage[] = [];
  const review = {
    id: 42,
    user: { id: draft.accountId },
    commit_id: head,
    state: "APPROVED",
    body,
  };
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>(() => reply(review));
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (operation.kind !== "rest") throw new Error("Unexpected anchor fallback");
    if (operation.path.endsWith("/reviews/42/comments"))
      return nativeTestPage(operation.query, native, pages);
    if (operation.path.endsWith("/files")) {
      const patch = `@@ -1,0 +1,${String(comments.length)} @@\n${"+line\n".repeat(comments.length)}`;
      return reply([{ filename: path, patch }]);
    }
    if (operation.path.endsWith("/reviews"))
      return reply(write.mock.calls.length > 0 ? [review] : []);
    if (operation.path.endsWith("/reviews/42")) return reply(review);
    return ports.read(operation);
  };
  return { anchored, pages, ports: { ...ports, read, write }, write };
}

it.each([201, 513, 1000, GITHUB_REVIEW_INLINE_MAX])(
  "reads all %i confirmed inline comments on publication and replay",
  async (count) => {
    const { anchored, pages, ports, write } = nativePageFixture({ count });
    await expect(publishGitHubReview(ports, anchored, "APPROVE")).resolves.toMatchObject({
      outcome: "published",
      reviewId: 42,
    });
    const last = Math.ceil(count / 100);
    expect(pages.map(({ page }) => page)).toEqual(
      Array.from({ length: last }, (_, index) => index + 1),
    );
    pages.length = 0;
    await expect(publishGitHubReview(ports, anchored, "APPROVE")).resolves.toMatchObject({
      outcome: "observed",
      reviewId: 42,
    });
    expect(pages.at(-1)?.page).toBe(last);
    expect(write).toHaveBeenCalledOnce();
  },
);

it("keeps a historical review with another page separate after the confirmed inline count", async () => {
  const { anchored, ports, write } = nativePageFixture({ count: 100 });
  const previous = {
    id: 21,
    user: { id: draft.accountId },
    commit_id: head,
    state: "APPROVED",
    body,
  };
  const earlier = anchored.comments.map((comment, index) => ({
    id: index + 1000,
    pull_request_review_id: 21,
    original_commit_id: head,
    original_line: comment.line,
    ...comment,
  }));
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (operation.kind !== "rest") return ports.read(operation);
    if (operation.path.endsWith("/reviews") && write.mock.calls.length === 0)
      return reply([previous]);
    if (operation.path.endsWith("/21/comments")) {
      expect(operation.query.get("page")).toBe("1");
      return Promise.resolve({
        kind: "response",
        headers: new Headers(),
        status: 200,
        body: earlier,
        more: true,
      });
    }
    return ports.read(operation);
  };
  await expect(publishGitHubReview({ ...ports, read }, anchored, "APPROVE")).resolves.toMatchObject(
    {
      outcome: "published",
      reviewId: 42,
    },
  );
  expect(write).toHaveBeenCalledOnce();
});

it("shrinks the native page after a byte-truncated response", async () => {
  const { anchored, pages, ports, write } = nativePageFixture({ count: 100, long: true });
  await expect(publishGitHubReview(ports, anchored, "APPROVE")).resolves.toMatchObject({
    outcome: "published",
    reviewId: 42,
  });
  expect(pages[0]).toEqual({ page: 1, size: 100, truncated: true });
  expect(pages.slice(1)).toEqual([
    { page: 1, size: 50, truncated: false },
    { page: 2, size: 50, truncated: false },
  ]);
  expect(write).toHaveBeenCalledOnce();
});

it.each([{ nativeCount: 200 }, { repeatedId: true }])(
  "retains uncertainty for an incomplete or repeated native comment",
  async (options) => {
    const { anchored, ports, write } = nativePageFixture({ count: 201, ...options });
    await expect(publishGitHubReview(ports, anchored, "APPROVE")).resolves.toEqual({
      outcome: "refused",
      reason: "outcome-unknown",
      url: draft.pullUrl,
    });
    expect(write).toHaveBeenCalledOnce();
  },
);

it("does not verify a comment when the native thread names the wrong side", async () => {
  const { ports, write, read, anchored } = inlineReadback("RIGHT", "LEFT");
  await expect(
    publishGitHubReview({ ...ports, read, write }, anchored, "APPROVE"),
  ).resolves.toEqual({ outcome: "refused", reason: "outcome-unknown", url: draft.pullUrl });
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([
  { anchor: { side: "RIGHT", original_line: 2 }, readGraph: 0, outcome: "published" },
  { anchor: { side: "LEFT", original_line: 2 }, readGraph: 0, outcome: "refused" },
  {
    anchor: { side: "RIGHT", original_line: 2, original_start_line: 1 },
    readGraph: 1,
    outcome: "published",
  },
] as const)(
  "checks REST anchor $anchor and uses GraphQL $readGraph times",
  async ({ anchor, readGraph, outcome }) => {
    const { ports, write, read, anchored } = inlineReadback("RIGHT", "RIGHT", anchor);
    const result = await publishGitHubReview({ ...ports, read, write }, anchored, "APPROVE");
    expect(result.outcome).toBe(outcome);
    expect(
      read.mock.calls.filter(([operation]) => operation.kind === "review-thread-anchors"),
    ).toHaveLength(readGraph);
    expect(write).toHaveBeenCalledOnce();
  },
);

it("refuses a moved head with the commits and files that arrived since the staged head", async () => {
  const { ports, write } = fixture();
  const moved = "d".repeat(40);
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (operation.kind !== "rest") return ports.read(operation);
    if (operation.path.endsWith("/pulls/2"))
      return reply({ ...upstreamPull, head: { ...upstreamPull.head, sha: moved } });
    if (operation.path.includes("/compare/"))
      return reply({ total_commits: 2, behind_by: 0, files: [{ filename: "a.ts" }] });
    return ports.read(operation);
  };
  const expected = {
    outcome: "refused",
    reason: "pull-request-changed",
    headDelta: { commits: 2, files: 1, filesAtLeast: false, rewritten: false },
  };
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toEqual(
    expected,
  );
  await expect(validateGitHubReviewPublicationResult(read, draft, "APPROVE")).resolves.toEqual(
    expected,
  );
  await expect(validateGitHubReviewPublication(read, draft, "APPROVE")).resolves.toBe(
    "pull-request-changed",
  );
  expect(write).not.toHaveBeenCalled();
});

it.each([
  [
    "history was rewritten",
    { total_commits: 0, behind_by: 5, files: [] },
    { rewritten: true, behindBy: 5 },
    /history was rewritten.*5 commits.*no count of changes/iu,
  ],
  [
    "the change is too large to count",
    undefined,
    { rewritten: false, tooLarge: true },
    /too large to count/iu,
  ],
])("refuses a moved head and says when %s, with no count", async (_name, body, headDelta, text) => {
  const { ports } = fixture();
  const moved = "d".repeat(40);
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (operation.kind !== "rest") return ports.read(operation);
    if (operation.path.endsWith("/pulls/2"))
      return reply({ ...upstreamPull, head: { ...upstreamPull.head, sha: moved } });
    if (operation.path.includes("/compare/"))
      return body === undefined
        ? Promise.resolve({
            kind: "response",
            status: 200,
            headers: new Headers(),
            body: undefined,
            truncated: true,
          })
        : reply(body);
    return ports.read(operation);
  };
  const result = await publishGitHubReview({ ...ports, read }, draft, "APPROVE");
  expect(result).toEqual({ outcome: "refused", reason: "pull-request-changed", headDelta });
  if (result.outcome !== "refused" || result.headDelta === undefined)
    throw new Error("Expected a refusal with a delta");
  expect(gitHubReviewRefusalMessage(result.reason, result.headDelta)).toMatch(text);
  expect(gitHubReviewRefusalMessage(result.reason, result.headDelta)).not.toMatch(/0 commits/u);
});

it("keeps the plain refusal when the comparison cannot be read", async () => {
  const { ports } = fixture();
  const read: GitHubReviewSubmitPorts["read"] = (operation) => {
    if (operation.kind !== "rest") return ports.read(operation);
    if (operation.path.endsWith("/pulls/2"))
      return reply({ ...upstreamPull, head: { ...upstreamPull.head, sha: "d".repeat(40) } });
    if (operation.path.includes("/compare/"))
      return Promise.resolve({
        kind: "response",
        status: 404,
        headers: new Headers(),
        body: { message: "Not Found" },
      });
    return ports.read(operation);
  };
  await expect(publishGitHubReview({ ...ports, read }, draft, "APPROVE")).resolves.toEqual({
    outcome: "refused",
    reason: "pull-request-changed",
  });
});

it("tells the model that a draft after an unknown outcome must carry different text", () => {
  // No-replay keeps the same text locked, so the remedy has to say the text must change.
  expect(gitHubReviewWorkflowMessage("outcome-unknown")).toContain("text differs");
  expect(gitHubReviewWorkflowMessage("outcome-unknown")).toContain("stays locked too");
});
