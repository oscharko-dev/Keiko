import { expect, it, vi } from "vitest";
import { previewGitHubBranchDeletion } from "./branchDeletion.js";
import { executeGitHubMutation } from "./everydayMutation.js";
import type { GitHubReadBinding, GitHubHttpReadResult } from "./provider.js";
import type { GitHubReviewSubmitPorts } from "./reviewPublication.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const repository = { id: 8, owner: "fixture", name: "test" };
const binding: GitHubReadBinding = {
  accountId: 7,
  scope: createGitHubRepositoryScope([repository], 8, 1),
  endpoints: {
    deployment: "github-com",
    restUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    webUrl: "https://github.com",
  },
};
const head = "b".repeat(40);
const args = { branch: "team/work" };
function response(body: unknown, status = 200): Promise<GitHubHttpReadResult> {
  return Promise.resolve({ kind: "response", status, body, headers: new Headers() });
}
interface Fixture extends Pick<GitHubReviewSubmitPorts, "read" | "write" | "current"> {
  connection: {
    totalCount: number;
    nodes: { id: string }[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
  repo: {
    databaseId: number;
    defaultBranchRef: { name: string };
    pullRequests: { totalCount: number };
    ref: { target: { oid: string } };
  };
  branch: { name: string; protected: boolean; commit: { sha: string } };
}
function fixture(): Fixture {
  const connection = {
    totalCount: 1,
    nodes: [{ id: "pr-one" }],
    pageInfo: { hasNextPage: false, endCursor: null },
  };
  const repo = {
    databaseId: 8,
    defaultBranchRef: { name: "main" },
    pullRequests: { totalCount: 0 },
    ref: {
      name: "team/work",
      prefix: "refs/heads/",
      target: { oid: head },
      associatedPullRequests: connection,
    },
  };
  const branch = { name: args.branch, protected: false, commit: { sha: head } };
  const read = vi.fn<GitHubReviewSubmitPorts["read"]>((query) => {
    if (query.kind === "branch-deletion") return response({ data: { node: repo } });
    if (query.kind !== "rest") throw new Error("Unexpected branch query");
    if (query.path === "/repositories/8")
      return response({ id: 8, full_name: "fixture/test", node_id: "R_8" });
    if (query.path === "/repositories/8/branches/team%2Fwork") return response(branch);
    if (query.path.startsWith("/repositories/8/git/matching-refs/")) return response([]);
    throw new Error("Unexpected branch path");
  });
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>(() => response(undefined, 204));
  return { connection, repo, branch, read, write, current: (): boolean => true };
}
it.each(["branch-default", "branch-protected", "branch-open-base"] as const)(
  "refuses %s before confirmation",
  async (reason) => {
    const f = fixture();
    if (reason === "branch-default") f.repo.defaultBranchRef.name = args.branch;
    if (reason === "branch-protected") f.branch.protected = true;
    if (reason === "branch-open-base") f.repo.pullRequests.totalCount = 1;
    expect(await previewGitHubBranchDeletion(binding, args, f.read)).toMatchObject({ reason });
    expect(f.write).not.toHaveBeenCalled();
  },
);
it("denies an out-of-Pod deletion without a request", async () => {
  const f = fixture();
  expect(
    await previewGitHubBranchDeletion(binding, { ...args, repository: "elsewhere/other" }, f.read),
  ).toEqual({ reason: "repository-outside-scope" });
  expect(f.read).not.toHaveBeenCalled();
});
it.each(["head", "pull-membership", "base", "protection", "default"] as const)(
  "checks %s again after approval",
  async (change) => {
    const f = fixture();
    const pin = await previewGitHubBranchDeletion(binding, args, f.read);
    if ("reason" in pin) throw new Error(pin.reason);
    expect(pin).toMatchObject({ headSha: head, openPullCount: 1 });
    if (change === "head") {
      f.branch.commit.sha = "c".repeat(40);
      f.repo.ref.target.oid = f.branch.commit.sha;
    }
    if (change === "pull-membership") f.connection.nodes[0] = { id: "different-pull" };
    if (change === "base") f.repo.pullRequests.totalCount = 1;
    if (change === "default") f.repo.defaultBranchRef.name = args.branch;
    if (change === "protection") f.branch.protected = true;
    expect(
      await executeGitHubMutation("github.delete-branch", args, binding, {
        ...f,
        approvedBranch: pin,
      }),
    ).toMatchObject({ outcome: "refused" });
    expect(f.write).not.toHaveBeenCalled();
  },
);
it("requires complete native observations and an approved deletion before dispatch", async () => {
  const f = fixture();
  f.connection.totalCount = 2;
  expect(await previewGitHubBranchDeletion(binding, args, f.read)).toMatchObject({
    reason: "github-response-unavailable",
  });
  f.connection.totalCount = 1;
  expect(await executeGitHubMutation("github.delete-branch", args, binding, f)).toMatchObject({
    reason: "confirmation-required",
  });
  expect(f.write).not.toHaveBeenCalled();
});

it.each(["complete", "duplicate", "cursor-loop", "count-drift", "oversize"] as const)(
  "checks complete source-PR pagination and handles %s",
  async (kind) => {
    const f = fixture();
    f.connection.totalCount = kind === "oversize" ? 100_001 : 3;
    const read: GitHubReviewSubmitPorts["read"] = (query) => {
      if (query.kind === "branch-deletion") {
        const first = query.variables.cursor === null;
        const second = query.variables.cursor === "first";
        f.connection.nodes = [{ id: first || kind === "duplicate" ? "a" : second ? "b" : "c" }];
        f.connection.pageInfo.hasNextPage = first || second;
        f.connection.pageInfo.endCursor = first || kind === "cursor-loop" ? "first" : "second";
        if (!first && kind === "count-drift") f.connection.totalCount++;
      }
      return f.read(query);
    };
    const result = await previewGitHubBranchDeletion(binding, args, read);
    if (kind === "complete") expect(result).toMatchObject({ openPullCount: 3, headSha: head });
    else
      expect(result).toMatchObject({
        reason: kind === "count-drift" ? "branch-changed" : "github-response-unavailable",
      });
    expect(f.write).not.toHaveBeenCalled();
  },
);

it("caps source-PR native pages even when every supplied cursor is new", async () => {
  const f = fixture();
  f.connection.totalCount = 100;
  let pages = 0;
  const read: GitHubReviewSubmitPorts["read"] = (query) => {
    if (query.kind === "branch-deletion") {
      pages++;
      if (pages > 10) throw new Error("Unbounded source-PR enumeration");
      f.connection.nodes = [{ id: String(pages) }];
      f.connection.pageInfo = { hasNextPage: true, endCursor: String(pages) };
    }
    return f.read(query);
  };
  expect(await previewGitHubBranchDeletion(binding, args, read)).toMatchObject({
    reason: "page-limit",
  });
  expect(pages).toBe(10);
  expect(f.write).not.toHaveBeenCalled();
});

// The REST accounting grades this route for github.delete-branch (SECONDARY_READS in
// scripts/testing/github-chat-lab/openapi-inventory.mjs): a new read changes both lists (#4617).
it("reads the branch route the REST accounting grades for it", async () => {
  const f = fixture();
  const paths: string[] = [];
  const read: GitHubReviewSubmitPorts["read"] = (request) => {
    if (request.kind === "rest") paths.push(request.path);
    return f.read(request);
  };
  await previewGitHubBranchDeletion(binding, args, read);
  expect(paths).toContain("/repositories/8/branches/team%2Fwork");
});
