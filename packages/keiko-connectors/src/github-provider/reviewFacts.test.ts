import { describe, expect, it, vi } from "vitest";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import { readGitHubReviewFacts, renderGitHubReviewFacts } from "./reviewFacts.js";
import type { GitHubReadBinding, GitHubHttpReadResult } from "./provider.js";
import type { GitHubReviewRead } from "./reviewPull.js";

const repository = { id: 8, owner: "team", name: "product" };
const head = "a".repeat(40);
const base = "b".repeat(40);
const pull = {
  repository,
  number: 2,
  snapshot: { head, base },
  authorId: 7,
  state: "open",
  merged: false,
  files: 2,
  additions: 17,
  deletions: 8,
  branch: "main",
  labels: [],
} as const;
const binding: GitHubReadBinding = {
  scope: createGitHubRepositoryScope([repository], repository.id, 1),
  accountId: 15,
  endpoints: {
    webUrl: "https://github.com",
    restUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    deployment: "github-com",
  },
};

const upstreamPull = {
  number: 2,
  head: { sha: head },
  base: { sha: base, ref: "main" },
  user: { id: 7 },
  state: "open",
  merged: false,
  changed_files: 2,
  additions: 17,
  deletions: 8,
};

function reply(body: unknown, more = false): Promise<GitHubHttpReadResult> {
  return Promise.resolve({ kind: "response", status: 200, headers: new Headers(), body, more });
}

function upstream(readback = upstreamPull): GitHubReviewRead {
  return (operation) => {
    if (operation.kind === "review-threads")
      return reply({
        data: {
          node: {
            databaseId: 8,
            pullRequest: {
              reviewThreads: {
                nodes: [{ isResolved: true }, { isResolved: false }],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        },
      });
    if (operation.path.endsWith("/files"))
      return operation.query.get("page") === "1"
        ? reply([{ filename: "client/one.ts" }], true)
        : reply([{ filename: "README.md" }]);
    if (operation.path.endsWith("/check-runs"))
      return reply({
        check_runs: [
          { id: 8, name: "Widget tests", status: "completed", conclusion: "failure" },
          { id: 9, name: "Browser tests", status: "queued", conclusion: null },
        ],
      });
    if (operation.path.endsWith("/status"))
      return reply({ statuses: [{ id: 10, context: "build", state: "success" }] });
    if (operation.path.endsWith("/reviews"))
      return reply([
        { commit_id: head, user: { id: 15 }, state: "CHANGES_REQUESTED" },
        { commit_id: head, user: { id: 15 }, state: "APPROVED" },
        { commit_id: base, user: { id: 16 }, state: "CHANGES_REQUESTED" },
      ]);
    if (operation.path.endsWith("/pulls/2")) return reply(readback);
    return reply({ id: 8, full_name: "team/product", node_id: "NODE_team_product" });
  };
}

describe("GitHub review facts", () => {
  it("joins every GitHub fact source and renders the same result from the same head", async () => {
    const request = vi.fn(upstream());
    const facts = await readGitHubReviewFacts(request, binding, pull);
    expect(facts).toMatchObject({
      fileCount: 2,
      additions: 17,
      deletions: 8,
      areas: [
        { name: "client", files: 1 },
        { name: "", files: 1 },
      ],
      checkCounts: { passed: 1, failed: 1, pending: 1, skipped: 0, unknown: 0 },
      threads: { open: 1, resolved: 1 },
      decisions: { approved: 1, changesRequested: 0 },
    });
    expect(facts).toEqual(await readGitHubReviewFacts(upstream(), binding, pull));
    if ("reason" in facts) throw new Error("Fact block unavailable");
    expect(renderGitHubReviewFacts(facts, "en")).toContain("Checks are failing");
    expect(renderGitHubReviewFacts(facts, "de")).toContain("Prüfungen sind fehlgeschlagen");
  });

  it("refuses facts if the pull request head moved while reading", async () => {
    const reader = upstream({ ...upstreamPull, head: { sha: "e".repeat(40) } });
    await expect(readGitHubReviewFacts(reader, binding, pull)).resolves.toEqual({
      reason: "pull-request-changed",
    });
  });
});
