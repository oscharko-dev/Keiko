import { expect, it, vi } from "vitest";
import type { GitHubHttpReadResult } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import {
  publishGitHubReviewReply,
  validateGitHubReviewReplyPublication,
  type GitHubReviewReply,
} from "./reviewReply.js";
import type { GitHubReviewSubmitPorts } from "./reviewPublication.js";

const REPOSITORY = { id: 8, owner: "team", name: "product" };
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const PULL_URL = "https://api.github.com/repos/team/product/pulls/2";
const REPLY_BODY = "A reply\nPrepared with Keiko";
const PARENT = {
  id: 10,
  path: "README.md",
  line: 3,
  body: "Can you describe the handling?",
  user: { login: "reviewer" },
  pull_request_url: PULL_URL,
};
const NATIVE_PULL = {
  number: 2,
  state: "open",
  head: { sha: HEAD },
  base: { sha: BASE, ref: "main" },
  user: { id: 3 },
  changed_files: 1,
  additions: 1,
  deletions: 1,
};

function response(body: unknown, status = 200): Promise<GitHubHttpReadResult> {
  return Promise.resolve({ kind: "response", status, headers: new Headers(), body });
}

function fixture(): {
  readonly ports: GitHubReviewSubmitPorts;
  readonly reply: GitHubReviewReply;
  readonly controls: {
    parent: typeof PARENT & { in_reply_to_id?: number };
    pull: typeof NATIVE_PULL;
    earlierReplies?: readonly unknown[];
    reply: unknown;
    status: number;
    applied: boolean;
    onWrite?: () => void;
  };
} {
  const controls: ReturnType<typeof fixture>["controls"] = {
    parent: PARENT,
    pull: NATIVE_PULL,
    reply: undefined,
    status: 201,
    applied: true,
  };
  const read: GitHubReviewSubmitPorts["read"] = (query) => {
    if (query.kind !== "rest") throw new Error("Unexpected request");
    if (query.path.endsWith("/comments/10")) return response(controls.parent);
    if (query.path.endsWith("/comments/11")) return response(controls.reply);
    if (query.path.endsWith("/comments"))
      return response(
        controls.earlierReplies ?? (controls.reply === undefined ? [] : [controls.reply]),
      );
    return response(controls.pull);
  };
  const reply: GitHubReviewReply = {
    comment: PARENT.id,
    body: REPLY_BODY,
    access: {
      args: {},
      read,
      pull: {
        number: 2,
        state: "open",
        repository: REPOSITORY,
        authorId: 3,
        files: 1,
        additions: 1,
        deletions: 1,
        merged: false,
        branch: "main",
        labels: [],
        snapshot: { head: HEAD, base: BASE },
      },
      binding: {
        accountId: 15,
        scope: createGitHubRepositoryScope([REPOSITORY], REPOSITORY.id, 1),
        endpoints: {
          webUrl: "https://github.com",
          restUrl: "https://api.github.com",
          graphqlUrl: "https://api.github.com/graphql",
          deployment: "github-com",
        },
      },
    },
  };
  return { reply, controls, ports: replyPorts(read, controls) };
}

function replyPorts(
  read: GitHubReviewSubmitPorts["read"],
  controls: ReturnType<typeof fixture>["controls"],
): GitHubReviewSubmitPorts {
  let state: ReturnType<GitHubReviewSubmitPorts["journal"]["state"]> = "fresh";
  let identity: string | undefined;
  let receipt: number | undefined;
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>((request) => {
    if (request.kind !== "reply-review-comment") throw new Error("Expected a review reply");
    expect(request).toEqual({
      kind: "reply-review-comment",
      repositoryId: REPOSITORY.id,
      number: 2,
      comment: PARENT.id,
      body: REPLY_BODY,
    });
    controls.onWrite?.();
    if (controls.applied) {
      controls.reply = {
        id: 11,
        in_reply_to_id: PARENT.id,
        body: " " + request.body.replaceAll("\n", "\r\n") + " ",
        user: { id: 15 },
        pull_request_url: PULL_URL,
      };
    }
    return response(
      controls.status === 403
        ? { message: "Forbidden", documentation_url: "https://docs.github.com/rest" }
        : controls.reply,
      controls.status,
    );
  });
  return {
    read,
    write,
    current: () => true,
    consume: () => true,
    failureLog: { record: vi.fn() },
    journal: {
      receipt: (_key, digest) => (digest === identity ? receipt : undefined),
      acknowledgeReceipt: (_key, id): void => {
        receipt = id;
      },
      state: (_key, digest) => (digest === identity ? state : "fresh"),
      owns: () => state !== "fresh",
      check: (): ReturnType<GitHubReviewSubmitPorts["journal"]["check"]> => {
        if (state === "rejected") return "review-rejected";
        return state === "attempted" ? "reply-already-attempted" : undefined;
      },
      begin: (_key, guard, digest): ReturnType<GitHubReviewSubmitPorts["journal"]["begin"]> => {
        if (state !== "fresh") return "reply-already-attempted";
        if (!guard()) return "confirmation-required";
        identity = digest;
        state = "attempted";
        return undefined;
      },
      settled: (_key, result): void => {
        if (result.outcome === "refused" && result.providerRejection !== undefined)
          state = "rejected";
      },
    },
  };
}

it.each([
  { outcome: "closed-pull-request", cached: true, upstream: NATIVE_PULL },
  { outcome: "closed-pull-request", cached: false, upstream: { ...NATIVE_PULL, state: "closed" } },
  {
    outcome: "pull-request-changed",
    cached: false,
    upstream: { ...NATIVE_PULL, head: { sha: BASE } },
  },
])(
  "refuses a stale or closed reply target with $outcome",
  async ({ outcome, cached, upstream }) => {
    const { ports, reply, controls } = fixture();
    controls.pull = upstream;
    const candidate: GitHubReviewReply = cached
      ? { ...reply, access: { ...reply.access, pull: { ...reply.access.pull, state: "closed" } } }
      : reply;
    await expect(publishGitHubReviewReply(ports, candidate)).resolves.toEqual({
      outcome: "refused",
      reason: outcome,
    });
    expect(ports.write).not.toHaveBeenCalled();
  },
);

it.each([{ ids: [11] }, { ids: [11, 12] }])(
  "keeps a replay uncertain with matching replies $ids and no receipt",
  async ({ ids }) => {
    const { ports, reply, controls } = fixture();
    controls.applied = false;
    controls.status = 503;
    controls.onWrite = (): void => {
      controls.earlierReplies = ids.map((id) => ({
        id,
        in_reply_to_id: PARENT.id,
        pull_request_url: PULL_URL,
        user: { id: reply.access.binding.accountId },
        body: REPLY_BODY,
      }));
    };
    await expect(publishGitHubReviewReply(ports, reply)).resolves.toMatchObject({
      reason: "outcome-unknown",
    });
    await expect(publishGitHubReviewReply(ports, reply)).resolves.toMatchObject({
      reason: "outcome-unknown",
      matchingEffectObserved: true,
    });
    expect(ports.write).toHaveBeenCalledOnce();
  },
);

it.each([
  { ...PARENT, in_reply_to_id: 7 },
  { ...PARENT, pull_request_url: PULL_URL.replace("/2", "/3") },
])("refuses a child or wrong-pull target before publishing a reply", async (parent) => {
  const { ports, reply, controls } = fixture();
  controls.parent = parent;
  await expect(validateGitHubReviewReplyPublication(ports.read, reply)).resolves.toEqual({
    reason: "reply-target-unavailable",
  });
  await expect(publishGitHubReviewReply(ports, reply)).resolves.toEqual({
    outcome: "refused",
    reason: "reply-target-unavailable",
  });
  expect(ports.write).not.toHaveBeenCalled();
});

it("refuses a parent edit after the exact reply was reviewed", async () => {
  const { ports, reply, controls } = fixture();
  const target = await validateGitHubReviewReplyPublication(ports.read, reply);
  if ("reason" in target) throw new Error("Expected the original parent");
  controls.parent = { ...PARENT, body: "Edited parent." };
  await expect(publishGitHubReviewReply(ports, reply, target)).resolves.toMatchObject({
    reason: "reply-target-unavailable",
  });
  expect(ports.write).not.toHaveBeenCalled();
});

it.each(["first\nsecond\nthird\nfourth\n", "x".repeat(640)])(
  "refuses edits outside the recorded reply excerpt",
  async (prefix) => {
    const { ports, reply, controls } = fixture();
    controls.parent = { ...PARENT, body: `${prefix}Original end.` };
    const target = await validateGitHubReviewReplyPublication(ports.read, reply);
    if ("reason" in target) throw new Error("Expected the approved parent");
    expect(target.excerptTruncated).toBe(true);
    controls.parent = { ...PARENT, body: `${prefix}Changed end.` };
    await expect(publishGitHubReviewReply(ports, reply, target)).resolves.toMatchObject({
      reason: "reply-target-unavailable",
    });
    expect(ports.write).not.toHaveBeenCalled();
  },
);

it.each([
  [201, true],
  [503, true],
  [503, false],
  [403, false],
] as const)("dispatches one reply with status %d and applied=%s", async (status, applied) => {
  const { ports, reply, controls } = fixture();
  Object.assign(controls, { status, applied });
  const outcome = await publishGitHubReviewReply(ports, reply);
  if (status === 201) {
    expect(outcome).toMatchObject({
      outcome: "published",
      reviewId: 11,
      reconciled: false,
    });
    await expect(publishGitHubReviewReply(ports, reply)).resolves.toMatchObject({
      outcome: "observed",
      reviewId: 11,
    });
  } else {
    expect(outcome).toMatchObject({
      outcome: "refused",
      reason: status === 403 ? "access-forbidden" : "outcome-unknown",
    });
    if (applied)
      await expect(publishGitHubReviewReply(ports, reply)).resolves.toMatchObject({
        outcome: "refused",
        reason: "outcome-unknown",
      });
  }
  if (applied)
    await expect(validateGitHubReviewReplyPublication(ports.read, reply)).resolves.toEqual({
      reason: "reply-already-published",
    });
  await expect(
    publishGitHubReviewReply(ports, { ...reply, body: "Different draft" }),
  ).resolves.toMatchObject({
    outcome: "refused",
    reason: status === 403 ? "review-rejected" : "reply-already-attempted",
  });
  expect(ports.write).toHaveBeenCalledTimes(1);
});
