import { beforeEach, describe, expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  createNodeGitMergeAdapter,
  readGitRemoteUrl,
  type NodeGitMergeAdapterDeps,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { createGitHubMergeProvider } from "./githubMergeProvider.js";
import type { GitHubDeliveryTransportDeps } from "./githubDeliveryTransport.js";

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>()),
  readGitRemoteUrl: vi.fn(),
}));

const REPO = { id: 21, owner: "Team", name: "Project" };
const HEAD = "ab".repeat(20);
const BRANCH = "work/sample";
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

function pull(merged: boolean, head = HEAD): unknown {
  return {
    state: merged ? "closed" : "open",
    number: 23,
    draft: false,
    mergeable_state: "clean",
    merged,
    base: { ref: READY.baseBranchName, repo: { id: REPO.id } },
    head: { ref: BRANCH, sha: head, repo: { id: REPO.id } },
  };
}

type Connections = NonNullable<GitHubDeliveryTransportDeps["githubConnections"]>;

function fixture(current = (): boolean => true): {
  readonly adapter: ReturnType<typeof createNodeGitMergeAdapter>;
  readonly request: ReturnType<typeof vi.fn<Connections["request"]>>;
  readonly write: ReturnType<typeof vi.fn<NonNullable<Connections["write"]>>>;
  readonly spawn: ReturnType<typeof vi.fn<NonNullable<NodeGitMergeAdapterDeps["spawn"]>>>;
} {
  const endpoints = githubConnectionEndpoints(WEB_URL);
  if (endpoints === undefined) throw new Error("Invalid fixture instance");
  const request = vi.fn<Connections["request"]>();
  const write = vi.fn<NonNullable<Connections["write"]>>();
  const spawn = vi.fn<NonNullable<NodeGitMergeAdapterDeps["spawn"]>>(() => {
    throw new Error("Unexpected GitHub process");
  });
  const provider = createGitHubMergeProvider(
    {
      serverPrincipal: () => "local-principal",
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
    { workspace: WORKSPACE },
  );
  const adapter = createNodeGitMergeAdapter({ workspace: WORKSPACE, provider, spawn });
  return { adapter, spawn, request, write };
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
        "/repositories/21": response({ allow_squash_merge: true }),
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

  it("writes the exact head, reads back the merge and verifies the branch before deleting it", async () => {
    const { adapter, request, write, spawn } = fixture();
    write
      .mockResolvedValueOnce(response({ merged: true }))
      .mockResolvedValueOnce(response(null, 204));
    request
      .mockResolvedValueOnce(response(pull(true)))
      .mockResolvedValueOnce(
        response({ ref: `refs/heads/${BRANCH}`, object: { sha: HEAD, type: "commit" } }),
      );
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
      { path: "/repositories/21/git/ref/heads/work/sample" },
    ]);
    const [mergeOrder, deleteOrder] = write.mock.invocationCallOrder;
    for (const order of request.mock.invocationCallOrder) {
      expect(order).toBeGreaterThan(mergeOrder ?? Infinity);
      expect(order).toBeLessThan(deleteOrder ?? 0);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed outcome and never deletes after mismatched readback", async () => {
    const { adapter, request, write } = fixture();
    write.mockResolvedValueOnce(response({ merged: true }));
    request.mockResolvedValueOnce(response(pull(true, "cd".repeat(20))));
    await expect(adapter.mergePullRequest(COMMAND)).resolves.toMatchObject({
      outcome: "failed",
      rejectionReason: "provider-unavailable",
    });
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
