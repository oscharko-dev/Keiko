import { beforeEach, describe, expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  createGitHubMergeAdapter,
  readGitRemoteUrl,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { createGitHubMergeProvider } from "./githubMergeProvider.js";
import type { GitHubDeliveryTransportDeps } from "./githubDeliveryTransport.js";

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>()),
  readGitRemoteUrl: vi.fn(),
}));

const REPO = { id: 21, owner: "Team", name: "Project" };
const HEAD = "ab".repeat(20);
const MERGE_COMMIT = "12".repeat(20);
const BRANCH = "work/sample";
const BRANCH_NODE = "R_fixture";
const WORKSPACE = contentFreeWorkspaceFor("/workspace");
const WEB_URL = "https://forge.example/github";
const POD: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Project",
  connection: { id: "stored-connection", generation: 1 },
  connectionCurrent: true,
  revision: 1,
  generation: 1,
  repositories: [],
  defaultRepositoryId: REPO.id,
  templateSource: { kind: "repository" },
};
const READY = { ownerAndRepo: "team/project", prExternalId: "23", baseBranchName: "work/dev" };
const COMMAND = {
  ...READY,
  headBranchName: BRANCH,
  mergeStrategy: "squash",
  deleteBranchAfterMerge: true,
  expectedHeadRefHash: HEAD.toUpperCase(),
} as const;

function response(body: unknown, status = 200): GitHubHttpReadResult {
  return { kind: "response", status, headers: new Headers(), body };
}

function pull(merged: boolean, head = HEAD, mergeCommit = MERGE_COMMIT): unknown {
  return {
    state: merged ? "closed" : "open",
    number: 23,
    draft: false,
    mergeable_state: "clean",
    merged,
    ...(merged ? { merge_commit_sha: mergeCommit } : {}),
    base: { ref: READY.baseBranchName, repo: { id: REPO.id } },
    head: { ref: BRANCH, sha: head, repo: { id: REPO.id } },
  };
}

type Connections = NonNullable<GitHubDeliveryTransportDeps["githubConnections"]>;

function fixture(
  current = (): boolean => true,
  signal?: AbortSignal,
): {
  readonly adapter: ReturnType<typeof createGitHubMergeAdapter>;
  readonly request: ReturnType<typeof vi.fn<Connections["request"]>>;
  readonly write: ReturnType<typeof vi.fn<NonNullable<Connections["write"]>>>;
  readonly spawn: ReturnType<typeof vi.fn<() => never>>;
  readonly log: ReturnType<typeof captureActivityLog>;
} {
  const endpoints = githubConnectionEndpoints(WEB_URL);
  if (endpoints === undefined) throw new Error("Invalid fixture instance");
  const request = vi.fn<Connections["request"]>();
  const write = vi.fn<NonNullable<Connections["write"]>>();
  const spawn = vi.fn<() => never>(() => {
    throw new Error("Unexpected GitHub process");
  });
  const log = captureActivityLog();
  const provider = createGitHubMergeProvider(
    {
      serverPrincipal: () => "local-principal",
      activityLog: log.sink,
      githubConnections: { request, write },
      githubPods: {
        list: () => [POD],
        resolve: () => ({
          pod: POD,
          binding: {
            endpoints,
            scope: createGitHubRepositoryScope([REPO], REPO.id, POD.generation),
            accountId: 7,
          },
        }),
        isCurrent: current,
      },
    },
    { repositoryDigest: undefined, workspace: WORKSPACE },
  );
  const options = { provider, spawn, signal };
  const adapter = createGitHubMergeAdapter(options);
  return { adapter, spawn, request, write, log };
}

function mergeAck(): GitHubHttpReadResult {
  return response({ merged: true, sha: MERGE_COMMIT });
}

interface CleanupFacts {
  readonly defaultBranch?: string;
  readonly protectedBranch?: boolean;
  readonly openBaseCount?: number;
  readonly openHeadCount?: number;
  readonly commit?: string;
}

function cleanupFacts({
  defaultBranch = READY.baseBranchName,
  openBaseCount = 0,
  openHeadCount = 0,
  commit = HEAD,
}: CleanupFacts): unknown {
  return {
    data: {
      node: {
        databaseId: REPO.id,
        defaultBranchRef: { name: defaultBranch },
        pullRequests: { totalCount: openBaseCount },
        ref: {
          name: BRANCH,
          prefix: "refs/heads/",
          target: { oid: commit },
          associatedPullRequests: {
            totalCount: openHeadCount,
            pageInfo: { hasNextPage: false },
            nodes: Array.from({ length: openHeadCount }, (_, index) => ({
              id: `PR_${String(index)}`,
            })),
          },
        },
      },
    },
  };
}

function mockCleanup(
  request: ReturnType<typeof vi.fn<Connections["request"]>>,
  facts: CleanupFacts = {},
  later?: CleanupFacts,
): void {
  let observedImpact = 0;
  request.mockResolvedValueOnce(response(pull(false)));
  request.mockImplementation((_connection, operation) => {
    if (operation.kind === "branch-deletion") {
      expect(operation.variables).toMatchObject({
        repository: BRANCH_NODE,
        branch: BRANCH,
        ref: `refs/heads/${BRANCH}`,
      });
      const impact = observedImpact++ === 0 ? facts : (later ?? facts);
      return Promise.resolve(response(cleanupFacts(impact)));
    }
    if (operation.kind !== "rest") throw new Error("Unexpected operation");
    const byPath: Record<string, GitHubHttpReadResult> = {
      "/repositories/21": response({
        id: REPO.id,
        full_name: `${REPO.owner}/${REPO.name}`,
        node_id: BRANCH_NODE,
      }),
      "/repositories/21/pulls/23": response(pull(true)),
      "/repositories/21/branches/work%2Fsample": response({
        name: BRANCH,
        protected: facts.protectedBranch ?? false,
        commit: { sha: facts.commit ?? HEAD },
      }),
      "/repositories/21/git/ref/heads/work/sample": response({
        ref: `refs/heads/${BRANCH}`,
        object: { sha: HEAD, type: "commit" },
      }),
    };
    return Promise.resolve(byPath[operation.path] ?? response({}, 500));
  });
}

beforeEach(() => {
  vi.mocked(readGitRemoteUrl).mockReset().mockResolvedValue(`${WEB_URL}/team/project.git`);
});

describe("workspace GitHub merge connector", () => {
  it("uses the immutable repository for readiness and confirms an opaque protection 404", async () => {
    const { adapter, spawn, request } = fixture();
    request.mockImplementation((_connection, operation) => {
      if (operation.kind !== "rest") throw new Error("Unexpected graph request");
      const byPath: Record<string, GitHubHttpReadResult> = {
        "/repositories/21/pulls/23": response(pull(false)),
        "/repositories/21": response({
          allow_squash_merge: true,
          allow_rebase_merge: false,
          allow_merge_commit: false,
        }),
        "/repositories/21/pulls/23/reviews": response([]),
        "/repositories/21/branches/work%2Fdev/protection": response({}, 404),
        "/repositories/21/branches/work%2Fdev": response({ name: "work/dev", protected: false }),
      };
      return Promise.resolve(byPath[operation.path] ?? response({}, 500));
    });
    await expect(adapter.readMergeReadiness(READY)).resolves.toMatchObject({
      headRefHash: HEAD,
      providerCapableStrategies: ["squash"],
    });
    expect(request).toHaveBeenCalledTimes(5);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("distinguishes partial repository strategy settings from an observed empty set", async () => {
    const { adapter, request } = fixture();
    let settings: Record<string, boolean> = { allow_squash_merge: false };
    request.mockImplementation((_connection, operation) => {
      if (operation.kind !== "rest") throw new Error("Unexpected graph request");
      const byPath: Record<string, GitHubHttpReadResult> = {
        "/repositories/21/pulls/23": response(pull(false)),
        "/repositories/21": response(settings),
        "/repositories/21/pulls/23/reviews": response([]),
        "/repositories/21/branches/work%2Fdev/protection": response({}, 404),
        "/repositories/21/branches/work%2Fdev": response({ name: "work/dev", protected: false }),
      };
      return Promise.resolve(byPath[operation.path] ?? response({}, 500));
    });
    const partial = await adapter.readMergeReadiness(READY);
    settings = { allow_squash_merge: false, allow_rebase_merge: false, allow_merge_commit: false };
    const complete = await adapter.readMergeReadiness(READY);
    expect(complete.providerError).toBeUndefined();
    expect(complete.providerCapableStrategies).toEqual([]);
    expect(partial.providerError).toBe(true);
  });

  it("refuses to dispatch when the approved base changed after readiness", async () => {
    const { adapter, request, write } = fixture();
    const approvedPull = pull(false);
    const currentPull = {
      number: 23,
      state: "open",
      draft: false,
      merged: false,
      head: { sha: HEAD, ref: BRANCH, repo: { id: REPO.id } },
      base: { ref: "another-base", repo: { id: REPO.id } },
    };
    let changed = false;
    request.mockImplementation((_connection, operation) => {
      if (operation.kind !== "rest") throw new Error("Unexpected graph request");
      const byPath: Record<string, GitHubHttpReadResult> = {
        "/repositories/21/pulls/23": response(changed ? currentPull : approvedPull),
        "/repositories/21": response({
          allow_squash_merge: true,
          allow_rebase_merge: false,
          allow_merge_commit: false,
        }),
        "/repositories/21/pulls/23/reviews": response([]),
        "/repositories/21/branches/work%2Fdev/protection": response({}),
      };
      return Promise.resolve(byPath[operation.path] ?? response({}, 500));
    });
    write.mockResolvedValue(mergeAck());
    await expect(adapter.readMergeReadiness(READY)).resolves.toMatchObject({ headRefHash: HEAD });
    changed = true;
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "failed",
      rejectionReason: "head-modified",
    });
    expect(write).not.toHaveBeenCalled();
  });

  const openPull = pull(false) as Record<string, unknown>;
  const transport = { kind: "transport-failure", reason: "unreachable" } as const;
  it.each([
    [
      "moved head",
      response({ ...openPull, head: { ref: BRANCH, sha: "cd".repeat(20) } }),
      "head-moved",
      "head-modified",
      "target-mutated",
      undefined,
    ],
    [
      "moved base",
      response({ ...openPull, base: { ref: "another", repo: { id: REPO.id } } }),
      "base-moved",
      "head-modified",
      "target-mutated",
      undefined,
    ],
    [
      "another pull number",
      response({ ...openPull, number: 24 }),
      "destination-changed",
      "not-mergeable",
      "target-mutated",
      undefined,
    ],
    [
      "another base repository",
      response({ ...openPull, base: { ref: READY.baseBranchName, repo: { id: 99 } } }),
      "destination-changed",
      "not-mergeable",
      "target-mutated",
      undefined,
    ],
    [
      "merged pull",
      response(pull(true)),
      "already-merged",
      "already-merged",
      "target-mutated",
      undefined,
    ],
    [
      "closed pull",
      response({ ...openPull, state: "closed" }),
      "closed",
      "not-mergeable",
      "target-mutated",
      undefined,
    ],
    [
      "draft pull",
      response({ ...openPull, draft: true }),
      "draft",
      "not-mergeable",
      "target-mutated",
      undefined,
    ],
    [
      "revoked token",
      response({}, 401),
      "verification-unavailable",
      "permission-denied",
      "authority-denied",
      "4xx",
    ],
    [
      "forbidden token",
      response({}, 403),
      "verification-unavailable",
      "permission-denied",
      "authority-denied",
      "4xx",
    ],
    [
      "missing pull",
      response({}, 404),
      "verification-unavailable",
      "not-found",
      "unavailable",
      "4xx",
    ],
    [
      "rate limit",
      response({}, 429),
      "verification-unavailable",
      "rate-limited",
      "rate-limited",
      "4xx",
    ],
    [
      "provider outage",
      response({}, 502),
      "verification-unavailable",
      "provider-unavailable",
      "unavailable",
      "5xx",
    ],
    [
      "an unreadable success status",
      response({}, 204),
      "verification-unavailable",
      "provider-unavailable",
      "unavailable",
      "2xx",
    ],
    [
      "a redirect",
      response({}, 301),
      "verification-unavailable",
      "provider-unavailable",
      "unavailable",
      "3xx",
    ],
    [
      "a 200 without an object body",
      response("not a pull"),
      "verification-unavailable",
      "provider-unavailable",
      "unavailable",
      "malformed",
    ],
    [
      "a truncated body",
      { ...response(openPull), truncated: true },
      "verification-unavailable",
      "provider-unavailable",
      "unavailable",
      "truncated",
    ],
    [
      "a transport failure",
      transport,
      "verification-unavailable",
      "provider-unavailable",
      "unavailable",
      "transport",
    ],
  ] as const)(
    "refuses to dispatch after %s and names why",
    async (_, current, reason, rejectionReason, errorKind, statusClass) => {
      const { adapter, request, write, log } = fixture();
      request.mockResolvedValueOnce(current);
      await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
        outcome: "failed",
        rejectionReason,
      });
      expect(write).not.toHaveBeenCalled();
      const [event] = log.withOp("github.merge.dispatch-refused");
      expect(event).toMatchObject({ level: "warn", errorKind });
      const fields = expectActivityLogProof(
        "github.merge.dispatch-refused.body-free",
        formatActivityLogProofLine(event ?? {}),
      );
      expect(fields).toMatchObject({
        reason,
        ...(statusClass === undefined ? {} : { statusClass }),
      });
      expect(JSON.stringify(event)).not.toContain(BRANCH);
    },
  );

  it.each([
    ["its deadline", new DOMException("deadline", "TimeoutError"), "timed-out", "timeout"],
    ["a cancelled request", undefined, "cancelled", "cancelled"],
  ] as const)(
    "names a merge stopped by %s while it verifies, not as an authority change",
    async (_, abortReason, reason, errorKind) => {
      const controller = new AbortController();
      const { adapter, request, write, log } = fixture(() => true, controller.signal);
      request.mockImplementationOnce(() => {
        controller.abort(abortReason);
        return Promise.resolve(response(openPull));
      });
      await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
        outcome: "aborted",
      });
      expect(write).not.toHaveBeenCalled();
      const [event] = log.withOp("github.merge.dispatch-refused");
      expect(event).toMatchObject({ level: "warn", errorKind });
      expect(
        expectActivityLogProof(
          "github.merge.dispatch-refused.body-free",
          formatActivityLogProofLine(event ?? {}),
        ),
      ).toMatchObject({ reason });
      expect(log.withOp("git.delivery.dispatch.no-spawn")).toHaveLength(0);
    },
  );

  it("names a merge stopped before its scope was bound, not as an authority change", async () => {
    const controller = new AbortController();
    const { adapter, request, write, log } = fixture(() => true, controller.signal);
    controller.abort();
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({ outcome: "aborted" });
    expect(request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    const [event] = log.withOp("github.merge.dispatch-refused");
    expect(event).toMatchObject({ level: "warn", errorKind: "cancelled" });
  });

  it("reads repository settings without any merge-method field as unknown, not as no strategy", async () => {
    const { adapter, request } = fixture();
    request.mockImplementation((_connection, operation) => {
      if (operation.kind !== "rest") throw new Error("Unexpected graph request");
      const byPath: Record<string, GitHubHttpReadResult> = {
        "/repositories/21/pulls/23": response(pull(false)),
        "/repositories/21": response({ name: "project" }),
        "/repositories/21/pulls/23/reviews": response([]),
        "/repositories/21/branches/work%2Fdev/protection": response({}),
      };
      return Promise.resolve(byPath[operation.path] ?? response({}, 500));
    });
    await expect(adapter.readMergeReadiness(READY)).resolves.toMatchObject({
      providerError: true,
    });
  });

  it("writes the exact head, reads back the merge and verifies the branch before deleting it", async () => {
    const { adapter, request, write, spawn } = fixture();
    write.mockResolvedValueOnce(mergeAck()).mockResolvedValueOnce(response(null, 204));
    mockCleanup(request);
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "succeeded",
      merged: true,
      branchDeleted: true,
    });
    expect(write.mock.calls.map(([, operation]) => operation)).toEqual([
      { kind: "merge-pull", repositoryId: REPO.id, number: 23, head: HEAD, strategy: "squash" },
      {
        kind: "everyday",
        repositoryId: REPO.id,
        tool: "github.delete-branch",
        args: { branch: BRANCH },
      },
    ]);
    expect(request.mock.calls.map(([, operation]) => operation)).toMatchObject([
      { path: "/repositories/21/pulls/23" },
      { path: "/repositories/21/pulls/23" },
      { path: "/repositories/21" },
      { path: "/repositories/21/branches/work%2Fsample" },
      { kind: "branch-deletion" },
      { path: "/repositories/21/git/ref/heads/work/sample" },
      { path: "/repositories/21" },
      { path: "/repositories/21/branches/work%2Fsample" },
      { kind: "branch-deletion" },
    ]);
    const [mergeOrder, deleteOrder] = write.mock.invocationCallOrder;
    const [verifyOrder, ...followUpOrders] = request.mock.invocationCallOrder;
    expect(verifyOrder).toBeLessThan(mergeOrder ?? 0);
    for (const order of followUpOrders) {
      expect(order).toBeGreaterThan(mergeOrder ?? Infinity);
      expect(order).toBeLessThan(deleteOrder ?? 0);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["unavailable", response(null, 503)],
    ["mismatched head", response(pull(true, "cd".repeat(20)))],
    ["mismatched merge commit", response(pull(true, HEAD, "34".repeat(20)))],
  ])("reports an accepted merge and never deletes after %s readback", async (_reason, readback) => {
    const { adapter, request, write } = fixture();
    write.mockResolvedValueOnce(mergeAck());
    request.mockResolvedValueOnce(response(pull(false))).mockResolvedValueOnce(readback);
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "partial",
      mergeConfirmation: "unconfirmed",
      partialDetail: { attemptedUnitCount: 2, succeededUnitCount: 1 },
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("preserves a merge accepted before a readback exception", async () => {
    const { adapter, request, write } = fixture();
    write.mockResolvedValueOnce(mergeAck());
    request
      .mockResolvedValueOnce(response(pull(false)))
      .mockRejectedValueOnce(new Error("Synthetic readback failure"));
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "partial",
      mergeConfirmation: "unconfirmed",
    });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["timeout", { kind: "transport-failure", reason: "unreachable", timedOut: true }],
    ["connection reset", { kind: "transport-failure", reason: "unreachable" }],
    ["proxy failure", response(null, 502)],
    ["truncated response", { ...response({ merged: true }), truncated: true }],
    ["missing response fields", response({})],
    ["missing merge commit", response({ merged: true })],
  ] as const)("requires confirmation after a dispatched merge has a %s", async (_label, ack) => {
    const { adapter, request, write } = fixture();
    write.mockResolvedValueOnce(ack);
    request
      .mockResolvedValueOnce(response(pull(false)))
      .mockResolvedValueOnce(response(pull(false)));
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "partial",
      mergeConfirmation: "unknown",
      partialDetail: { attemptedUnitCount: 2, succeededUnitCount: 0 },
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("reports uncertainty after a merge write aborts without an acknowledgement", async () => {
    const controller = new AbortController();
    const { adapter, request, write } = fixture(undefined, controller.signal);
    request.mockResolvedValueOnce(response(pull(false)));
    write.mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(controller.signal.reason as Error);
    });
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "partial",
      mergeConfirmation: "unknown",
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("confirms the exact merged pull after an acknowledgement is lost", async () => {
    const { adapter, request, write } = fixture();
    write.mockResolvedValueOnce({ kind: "transport-failure", reason: "unreachable" });
    request
      .mockResolvedValueOnce(response(pull(false)))
      .mockResolvedValueOnce(response(pull(true)));
    await expect(
      adapter.mergePullRequest({ ...COMMAND, deleteBranchAfterMerge: false }),
    ).resolves.toMatchObject({
      outcome: "succeeded",
      merged: true,
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("keeps a native refusal distinct from an unknown merge", async () => {
    const { adapter, request, write } = fixture();
    request.mockResolvedValueOnce(response(pull(false)));
    write.mockResolvedValueOnce(
      response(
        {
          message: "Head branch was modified",
          documentation_url: "https://docs.github.com/rest/pulls/pulls#merge-a-pull-request",
        },
        409,
      ),
    );
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "failed",
      rejectionReason: "head-modified",
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  // #4614: the retired `gh` lane redacted a refusal at the process boundary; the connector provider
  // withholds a credential-bearing refusal message itself and keeps only the status.
  it("keeps a credential in a refused merge's message out of the result and the log", async () => {
    const credential = "ghp_" + "MERGEPROVIDERCANARY0123456789ABCDEFG";
    const { adapter, request, write, log } = fixture();
    request.mockResolvedValueOnce(response(pull(false)));
    write.mockResolvedValueOnce(
      response(
        {
          message: `Policy refused ${credential}`,
          documentation_url: "https://docs.github.com/rest/pulls/pulls#merge-a-pull-request",
        },
        405,
      ),
    );
    const result = await adapter.mergePullRequest(COMMAND);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(JSON.stringify(log.events)).not.toContain(credential);
  });

  it("keeps a timed-out request known not to have dispatched retryable", async () => {
    const { adapter, request, write } = fixture();
    request.mockResolvedValueOnce(response(pull(false)));
    write.mockResolvedValueOnce({
      kind: "transport-failure",
      reason: "unreachable",
      timedOut: true,
      notDispatched: true,
    });
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "failed",
      errorCode: "timeout",
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the default branch", { defaultBranch: BRANCH }],
    ["a protected branch", { protectedBranch: true }],
    ["a branch used as the base of another open pull", { openBaseCount: 1 }],
    ["a branch used as the head of another open pull", { openHeadCount: 1 }],
  ] as const)("preserves the merge and retains %s", async (_label, facts) => {
    const { adapter, request, write } = fixture();
    write.mockResolvedValueOnce(mergeAck());
    mockCleanup(request, facts);
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "succeeded",
      merged: true,
      branchDeleted: false,
    });
    expect(
      request.mock.calls.filter(
        ([, operation]) =>
          operation.kind === "rest" && operation.path === "/repositories/21/branches/work%2Fsample",
      ),
    ).toHaveLength(1);
    expect(
      request.mock.calls.filter(([, operation]) => operation.kind === "branch-deletion"),
    ).toHaveLength("protectedBranch" in facts ? 0 : 1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("retains the head branch when its impact changes before deletion", async () => {
    const { adapter, request, write } = fixture();
    write.mockResolvedValueOnce(mergeAck());
    mockCleanup(request, {}, { openBaseCount: 1 });
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "succeeded",
      merged: true,
      branchDeleted: false,
    });
    expect(
      request.mock.calls.filter(([, operation]) => operation.kind === "branch-deletion"),
    ).toHaveLength(2);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("refuses a stale or foreign binding before any connector write", async () => {
    const { adapter, request, write, spawn } = fixture(() => false);
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({ outcome: "failed" });
    expect(request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("workspace GitHub merge review pagination", () => {
  it.each([
    { pages: [99], count: 99 },
    { pages: [100, 0], count: 100 },
    { pages: [100, 1], count: 101 },
    { pages: [100, 1, 0], count: 101 },
    { pages: Array.from({ length: 10 }, () => 100), count: undefined },
  ])(
    "uses the complete sequence of review pages $pages or reports it as unknown",
    async ({ pages, count }) => {
      const { adapter, request, write, spawn } = fixture();
      request.mockImplementation((_connection, operation) => {
        if (operation.kind !== "rest") throw new Error("Unexpected graph request");
        if (operation.path.endsWith("/reviews"))
          return Promise.resolve(reviewPage(operation.query, pages));
        const byPath: Record<string, GitHubHttpReadResult> = {
          "/repositories/21/pulls/23": response(pull(false)),
          "/repositories/21": response({
            allow_squash_merge: true,
            allow_rebase_merge: false,
            allow_merge_commit: false,
          }),
          "/repositories/21/branches/work%2Fdev/protection": response({}),
        };
        return Promise.resolve(byPath[operation.path] ?? response({}, 500));
      });
      const readiness = await adapter.readMergeReadiness(READY);
      if (count === undefined) {
        expect(readiness.providerError).toBe(true);
      } else {
        expect(readiness.providerError).toBeUndefined();
        expect(readiness.pullRequest?.mergeReadiness.receivedApprovalCount).toBe(count);
      }
      const reviewCalls = request.mock.calls.flatMap(([connection, operation]) =>
        operation.kind === "rest" && operation.path === "/repositories/21/pulls/23/reviews"
          ? [
              {
                connection,
                page: operation.query.get("page"),
                perPage: operation.query.get("per_page"),
              },
            ]
          : [],
      );
      expect(reviewCalls).toEqual(
        pages.map((_size, index) => ({
          connection: POD.connection,
          page: String(index + 1),
          perPage: "100",
        })),
      );
      expect(write).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    },
  );
});

function reviewPage(query: URLSearchParams, pages: readonly number[]): GitHubHttpReadResult {
  const index = Number(query.get("page") ?? "1") - 1;
  const length = pages[index];
  if (length === undefined) return response({}, 500);
  return {
    kind: "response",
    status: 200,
    headers: new Headers(),
    more: length < 100 && index + 1 < pages.length,
    body: Array.from({ length }, (_, row) => ({
      id: index * 100 + row + 1,
      user: { login: `reviewer-${String(index * 100 + row)}` },
      state: "APPROVED",
    })),
  };
}

describe("workspace GitHub merge check pagination", () => {
  it.each(["complete", "count-changed", "duplicate-id"] as const)(
    "verifies readiness when the required check is on the second page (%s)",
    async (sequence) => {
      const { adapter, request, write } = fixture();
      const first = Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        name: `additional-${String(index)}`,
        app: { id: 8 },
        status: "completed",
        conclusion: "success",
      }));
      request.mockImplementation((_connection, operation) => {
        if (operation.kind !== "rest") throw new Error("Unexpected graph request");
        if (operation.path.endsWith("/check-runs")) {
          const second = operation.query.get("page") === "2";
          return Promise.resolve(
            response({
              total_count: second && sequence === "count-changed" ? 102 : 101,
              check_runs: second
                ? [
                    {
                      id: sequence === "duplicate-id" ? 100 : 101,
                      name: "Required build",
                      app: { id: 8 },
                      status: "completed",
                      conclusion: "success",
                    },
                  ]
                : first,
            }),
          );
        }
        const byPath: Record<string, GitHubHttpReadResult> = {
          "/repositories/21/pulls/23": response(pull(false)),
          "/repositories/21": response({
            allow_squash_merge: true,
            allow_rebase_merge: false,
            allow_merge_commit: false,
          }),
          "/repositories/21/pulls/23/reviews": response([]),
          "/repositories/21/branches/work%2Fdev/protection": response({
            required_status_checks: { checks: [{ context: "Required build", app_id: 8 }] },
          }),
        };
        return Promise.resolve(byPath[operation.path] ?? response({}, 500));
      });
      const readiness = await adapter.readMergeReadiness(READY);
      if (sequence === "complete") {
        expect(readiness.providerError).toBeUndefined();
        expect(readiness.checks).toMatchObject({ total: 1, passing: 1, pending: 0 });
      } else {
        expect(readiness.checks).toBeUndefined();
        expect(readiness.providerError).toBe(true);
      }
      const pages = request.mock.calls.flatMap(([, operation]) =>
        operation.kind === "rest" && operation.path.endsWith("/check-runs")
          ? [operation.query.get("page")]
          : [],
      );
      expect(pages).toEqual(["1", "2"]);
      expect(write).not.toHaveBeenCalled();
    },
  );
});
