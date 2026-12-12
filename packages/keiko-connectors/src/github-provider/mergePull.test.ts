import { expect, it, vi } from "vitest";
import { previewGitHubMerge, executeGitHubMerge } from "./mergePull.js";
import type { GitHubReadBinding, GitHubHttpReadResult } from "./provider.js";
import type { GitHubReviewSubmitPorts } from "./reviewPublication.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const COMMIT = "c".repeat(40);
const ARGS = { number: 2, head: HEAD, strategy: "squash" };
const REPO = { id: 8, owner: "team", name: "product" };
const BINDING: GitHubReadBinding = {
  accountId: 7,
  scope: createGitHubRepositoryScope([REPO], 8, 1),
  endpoints: {
    restUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    webUrl: "https://github.com",
    deployment: "github-com",
  },
};

function response(body: unknown, status = 200): Promise<GitHubHttpReadResult> {
  return Promise.resolve({ kind: "response", body, status, headers: new Headers() });
}

interface Fixture {
  readonly pull: {
    baseRefOid: string;
    headRefOid: string;
    isInMergeQueue: boolean;
    mergeStateStatus: string;
    isDraft: boolean;
    reviewDecision: string | null;
    baseRef: { target: { oid: string }; branchProtectionRule: unknown };
  };
  readonly page: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  readonly state: { rules: unknown[]; graph: unknown; readback: { merge_commit_sha: string } };
  readonly ports: Pick<GitHubReviewSubmitPorts, "read" | "write" | "current" | "failureLog">;
}
function fixture(): Fixture {
  const page = { nodes: [] as unknown[], pageInfo: { hasNextPage: false, endCursor: null } };
  const pull = {
    number: 2,
    state: "OPEN",
    headRefOid: HEAD,
    baseRefOid: BASE,
    headRefName: "work",
    baseRefName: "main",
    isDraft: false,
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    baseRef: { target: { oid: BASE }, branchProtectionRule: null as unknown },
    commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: page } } }] },
  };
  const repo = {
    databaseId: 8,
    squashMergeAllowed: true,
    rebaseMergeAllowed: true,
    mergeCommitAllowed: true,
    pullRequest: pull,
  };
  const state = {
    rules: [] as unknown[],
    graph: { data: { node: repo } } as unknown,
    receipt: { merged: true, sha: COMMIT },
    readback: {
      number: 2,
      merged: true,
      merge_commit_sha: COMMIT,
      head: { sha: HEAD },
      base: { ref: "main", repo: { id: 8 } },
    },
  };
  let submitted = false;
  const read = vi.fn<GitHubReviewSubmitPorts["read"]>((request) => {
    if (request.kind === "merge-readiness") {
      submitted = false;
      return response(state.graph);
    }
    if (request.kind !== "rest") throw new Error("Unexpected request");
    if (request.path === "/repositories/8")
      return response({ id: 8, full_name: "team/product", node_id: "R_8" });
    if (request.path === "/repositories/8/branches/main")
      return response({
        name: "main",
        protected: state.rules.length > 0 || pull.baseRef.branchProtectionRule !== null,
        commit: { sha: pull.baseRef.target.oid },
      });
    if (request.path === "/repositories/8/rules/branches/main") return response(state.rules);
    if (request.path === "/repositories/8/pulls/2")
      return response(
        submitted
          ? state.readback
          : {
              number: pull.number,
              state: "open",
              merged: false,
              head: { sha: pull.headRefOid },
              base: { ref: pull.baseRefName, sha: pull.baseRefOid, repo: { id: repo.databaseId } },
            },
      );
    throw new Error("Unexpected merge read");
  });
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>(() => {
    submitted = true;
    return response(state.receipt);
  });
  return {
    pull,
    page,
    state,
    ports: { read, write, current: (): boolean => true, failureLog: { record: vi.fn() } },
  };
}

it("refuses an unbound target before the first read", async () => {
  const { ports } = fixture();
  expect(
    await previewGitHubMerge(BINDING, { ...ARGS, repository: "team/other" }, ports.read),
  ).toMatchObject({ reason: "repository-outside-scope" });
  expect(ports.read).not.toHaveBeenCalled();
});

it("requires the same approved target, strategy and head and independently reads back the merge", async () => {
  const { ports, state } = fixture();
  const preview = await previewGitHubMerge(BINDING, ARGS, ports.read);
  if ("reason" in preview) throw new Error(preview.reason);
  expect(preview.readiness.mergeable).toBe(true);
  expect(await executeGitHubMerge(BINDING, ARGS, preview.pin, ports)).toEqual({
    outcome: "merged",
    mergeCommit: COMMIT,
  });
  expect(ports.write).toHaveBeenCalledWith({
    kind: "merge-pull",
    repositoryId: 8,
    number: 2,
    head: HEAD,
    strategy: "squash",
  });
  state.readback.merge_commit_sha = BASE;
  expect(await executeGitHubMerge(BINDING, ARGS, preview.pin, ports)).toMatchObject({
    outcome: "unknown",
  });
});

it("refuses movement, expired authority and changed readiness without dispatch", async () => {
  const { ports, pull, state } = fixture();
  const preview = await previewGitHubMerge(BINDING, ARGS, ports.read);
  if ("reason" in preview) throw new Error(preview.reason);
  expect(
    await executeGitHubMerge(BINDING, ARGS, preview.pin, { ...ports, current: () => false }),
  ).toMatchObject({ outcome: "refused" });
  pull.baseRef.target.oid = COMMIT;
  expect(await executeGitHubMerge(BINDING, ARGS, preview.pin, ports)).toMatchObject({
    outcome: "refused",
  });
  pull.baseRef.target.oid = BASE;
  state.rules.push({
    type: "required_status_checks",
    parameters: { required_status_checks: [{ context: "ci", integration_id: 12 }] },
  });
  const blocked = await executeGitHubMerge(BINDING, ARGS, preview.pin, ports);
  expect(blocked).toMatchObject({ outcome: "refused", readiness: { mergeable: false } });
  expect(ports.write).not.toHaveBeenCalled();
});

it("refuses merge queues, noneligible strategies, incomplete provider facts and changed heads", async () => {
  const { ports, pull, state } = fixture();
  pull.isInMergeQueue = true;
  expect(await previewGitHubMerge(BINDING, ARGS, ports.read)).toMatchObject({
    readiness: { blockers: [{ code: "merge-queue-position" }] },
  });
  pull.isInMergeQueue = false;
  state.rules.push({ type: "required_linear_history" });
  expect(
    await previewGitHubMerge(BINDING, { ...ARGS, strategy: "merge-commit" }, ports.read),
  ).toMatchObject({ readiness: { blockers: [{ code: "strategy-unavailable" }] } });
  pull.headRefOid = BASE;
  expect(await previewGitHubMerge(BINDING, ARGS, ports.read)).toMatchObject({
    reason: "pull-request-changed",
  });
  state.graph = { errors: [{ message: "hidden" }] };
  expect(await previewGitHubMerge(BINDING, ARGS, ports.read)).toMatchObject({
    reason: "github-response-unavailable",
  });
});

it("requires the selected check provider and successful required conclusion on the pinned head", async () => {
  const { ports, page, state } = fixture();
  state.rules.push({
    type: "required_status_checks",
    parameters: { required_status_checks: [{ context: "CI", integration_id: 12 }] },
  });
  const run = {
    __typename: "CheckRun",
    name: "CI",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    isRequired: true,
    checkSuite: { app: { databaseId: 11 } },
  };
  page.nodes.push(run);
  const preview = (): ReturnType<typeof previewGitHubMerge> =>
    previewGitHubMerge(BINDING, ARGS, ports.read);
  expect(await preview()).toMatchObject({ readiness: { blockers: [{ code: "checks-failing" }] } });
  run.checkSuite.app.databaseId = 12;
  expect(await preview()).toMatchObject({ readiness: { mergeable: true } });
  run.status = "IN_PROGRESS";
  expect(await preview()).toMatchObject({ readiness: { mergeable: false } });
  page.nodes.push({ __typename: "FutureCheck" });
  expect(await preview()).toMatchObject({ reason: "github-response-unavailable" });
});

it("refuses unknown active protection, unapproved review, a draft and uncertain readiness", async () => {
  const { ports, pull, state } = fixture();
  const preview = (): ReturnType<typeof previewGitHubMerge> =>
    previewGitHubMerge(BINDING, ARGS, ports.read);
  state.rules.push({ type: "unknown_future_merge_requirement" });
  expect(await preview()).toMatchObject({ readiness: { blockers: [{ code: "provider-policy" }] } });
  state.rules.length = 0;
  pull.reviewDecision = "CHANGES_REQUESTED";
  expect(await preview()).toMatchObject({
    readiness: { blockers: [{ code: "approvals-missing" }] },
  });
  pull.reviewDecision = null;
  pull.isDraft = true;
  expect(await preview()).toMatchObject({ readiness: { blockers: [{ code: "draft-pr" }] } });
  pull.isDraft = false;
  pull.mergeStateStatus = "UNKNOWN";
  expect(await preview()).toMatchObject({
    readiness: { blockers: [{ code: "readiness-unknown" }] },
  });
});

it("reads every required review conversation before issuing a merge", async () => {
  const { ports, state } = fixture();
  let resolved = false;
  const read: GitHubReviewSubmitPorts["read"] = (request) =>
    request.kind === "review-threads"
      ? response({
          data: {
            node: {
              databaseId: 8,
              pullRequest: {
                number: 2,
                reviewThreads: {
                  nodes: [{ isResolved: resolved }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        })
      : ports.read(request);
  state.rules.push({
    type: "pull_request",
    parameters: { required_approving_review_count: 0, required_review_thread_resolution: true },
  });
  expect(await previewGitHubMerge(BINDING, ARGS, read)).toMatchObject({
    readiness: { blockers: [{ code: "branch-protection" }] },
  });
  resolved = true;
  expect(await previewGitHubMerge(BINDING, ARGS, read)).toMatchObject({
    readiness: { mergeable: true },
  });
});

it("treats a lost acknowledgement as unknown and a confirmed rejection as refused", async () => {
  const { ports } = fixture();
  const preview = await previewGitHubMerge(BINDING, ARGS, ports.read);
  if ("reason" in preview) throw new Error(preview.reason);
  const error = new Error("Synthetic transport failure");
  const uncertain = vi.fn<GitHubReviewSubmitPorts["write"]>(() => Promise.reject(error));
  expect(
    await executeGitHubMerge(BINDING, ARGS, preview.pin, { ...ports, write: uncertain }),
  ).toMatchObject({ outcome: "unknown" });
  expect(uncertain).toHaveBeenCalledTimes(1);
  expect(ports.failureLog.record).toHaveBeenCalledExactlyOnceWith(error);
  const write: GitHubReviewSubmitPorts["write"] = () =>
    response({ message: "Head moved", documentation_url: "https://docs.github.com/rest" }, 409);
  expect(await executeGitHubMerge(BINDING, ARGS, preview.pin, { ...ports, write })).toMatchObject({
    outcome: "refused",
    reason: "merge-rejected",
  });
});
it("uses the journal's native proof for cancellation and rejects only a complete native refusal", async () => {
  const { ports } = fixture();
  const preview = await previewGitHubMerge(BINDING, ARGS, ports.read);
  if ("reason" in preview) throw new Error(preview.reason);
  const execute = (
    write: GitHubReviewSubmitPorts["write"],
  ): ReturnType<typeof executeGitHubMerge> =>
    executeGitHubMerge(BINDING, ARGS, preview.pin, { ...ports, write });
  expect(await execute(() => Promise.reject(new DOMException("Aborted", "AbortError")))).toEqual({
    outcome: "unknown",
    reason: "outcome-unknown",
  });
  expect(await execute(() => Promise.resolve({ kind: "cancelled", notDispatched: true }))).toEqual({
    outcome: "refused",
    reason: "approval-stale",
  });
  const doc = { message: "Synthetic refusal", documentation_url: "https://docs.github.com/rest" };
  for (const status of [400, 405, 409, 422, 429])
    expect(await execute(() => response(doc, status))).toEqual({
      outcome: "refused",
      reason: "merge-rejected",
    });
  for (const status of [408, 500])
    expect(await execute(() => response(doc, status))).toEqual({
      outcome: "unknown",
      reason: "outcome-unknown",
    });
  expect(await execute(() => response({ ...doc, message: "" }, 409))).toEqual({
    outcome: "unknown",
    reason: "outcome-unknown",
  });
});
it("merges from the current base ref even when both PR records retain the opening base", async () => {
  const { ports, pull } = fixture();
  pull.baseRef.target.oid = COMMIT;
  const preview = await previewGitHubMerge(BINDING, ARGS, ports.read);
  expect(preview).toMatchObject({ pin: { base: COMMIT }, readiness: { mergeable: true } });
  if ("reason" in preview) throw new Error(preview.reason);
  expect(await executeGitHubMerge(BINDING, ARGS, preview.pin, ports)).toMatchObject({
    outcome: "merged",
  });
  expect(ports.write).toHaveBeenCalledOnce();
});

it("refuses a live base advance after readiness with the REST PR base still unchanged", async () => {
  const { ports } = fixture();
  const preview = await previewGitHubMerge(BINDING, ARGS, ports.read);
  if ("reason" in preview) throw new Error(preview.reason);
  let observations = 0;
  const read: GitHubReviewSubmitPorts["read"] = (request) => {
    if (request.kind === "rest" && request.path === "/repositories/8/branches/main") {
      observations++;
      if (observations === 2) return response({ name: "main", commit: { sha: COMMIT } });
    }
    return ports.read(request);
  };
  expect(await executeGitHubMerge(BINDING, ARGS, preview.pin, { ...ports, read })).toMatchObject({
    outcome: "refused",
    reason: "pull-request-changed",
  });
  expect(ports.write).not.toHaveBeenCalled();
});

it.each(["base-ref", "head"] as const)("rechecks the open PR %s before dispatch", async (drift) => {
  const { ports } = fixture();
  const preview = await previewGitHubMerge(BINDING, ARGS, ports.read);
  if ("reason" in preview) throw new Error(preview.reason);
  const read: GitHubReviewSubmitPorts["read"] = (request) =>
    request.kind === "rest" && request.path === "/repositories/8/pulls/2"
      ? response({
          number: 2,
          state: "open",
          merged: false,
          head: { sha: drift === "head" ? COMMIT : HEAD },
          base: { ref: drift === "base-ref" ? "other" : "main", sha: BASE, repo: { id: 8 } },
        })
      : ports.read(request);
  expect(await executeGitHubMerge(BINDING, ARGS, preview.pin, { ...ports, read })).toMatchObject({
    outcome: "refused",
    reason: "pull-request-changed",
  });
  expect(ports.write).not.toHaveBeenCalled();
});

it.each(["contexts", "rules", "oversize-contexts", "oversize-rules"] as const)(
  "does not dispatch when the approved merge has an incomplete %s inventory",
  async (kind) => {
    const f = fixture();
    const previous = await previewGitHubMerge(BINDING, ARGS, f.ports.read);
    if ("reason" in previous) throw new Error(previous.reason);
    let pages = 0;
    f.state.rules = [{ type: "required_linear_history" }];
    const oversized = kind.startsWith("oversize");
    const contextRows = oversized ? 51 : 1;
    const ruleRows = oversized ? 101 : 1;
    const read: GitHubReviewSubmitPorts["read"] = async (request) => {
      const result = await f.ports.read(request);
      if (result.kind !== "response") return result;
      if (kind.endsWith("contexts") && request.kind === "merge-readiness") {
        pages++;
        if (pages > 10) throw new Error("Unbounded check pages");
        f.page.nodes = Array.from({ length: contextRows }, () => ({}));
        f.page.pageInfo = { hasNextPage: true, endCursor: String(pages) };
      }
      if (kind.endsWith("rules") && request.kind === "rest" && request.path.includes("/rules/")) {
        pages++;
        if (pages > 10) throw new Error("Unbounded branch rule pages");
        return {
          ...result,
          more: true,
          body: Array.from({ length: ruleRows }, () => ({
            id: pages,
          })),
        };
      }
      return result;
    };
    expect(
      await executeGitHubMerge(BINDING, ARGS, previous.pin, { ...f.ports, read }),
    ).toMatchObject({
      outcome: "refused",
      reason: "page-limit",
    });
    expect(pages).toBe(kind.startsWith("oversize") ? 1 : 10);
    expect(f.ports.write).not.toHaveBeenCalled();
  },
);

// The REST accounting grades these routes for github.merge-pull-request (SECONDARY_READS in
// scripts/testing/github-chat-lab/openapi-inventory.mjs): a new read changes both lists (#4617).
it("reads the branch routes the REST accounting grades for it", async () => {
  const { ports, state } = fixture();
  state.rules.push({ type: "deletion" });
  const paths: string[] = [];
  const read: GitHubReviewSubmitPorts["read"] = (request) => {
    if (request.kind === "rest") paths.push(request.path);
    return ports.read(request);
  };
  await previewGitHubMerge(BINDING, ARGS, read);
  expect(paths).toEqual(
    expect.arrayContaining([
      "/repositories/8/branches/main",
      "/repositories/8/rules/branches/main",
    ]),
  );
});
