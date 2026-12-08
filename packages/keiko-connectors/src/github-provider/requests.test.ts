import { describe, expect, it } from "vitest";
import { githubReadOperations, type GitHubReadOperation, type GitHubReadTool } from "./registry.js";
import {
  gitHubReviewWriteWire,
  githubOperationRequest,
  githubPullVerificationRequest,
  type GitHubReviewWriteRequest,
} from "./requests.js";

const repository = { id: 11, owner: "Fixture", name: "Alpha" };

function operation(tool: GitHubReadTool): GitHubReadOperation {
  const entry = githubReadOperations().find((candidate) => candidate.tool === tool);
  if (entry === undefined) throw new TypeError("Missing GitHub operation");
  return entry;
}

describe("GitHub REST route parameters", () => {
  it("keeps hostile branch names in the original path segment", () => {
    const request = githubOperationRequest(operation("github.check-runs"), repository, {
      commit: "../next?query#fragment$&",
    });
    expect(request).toMatchObject({
      kind: "rest",
      path: "/repositories/11/commits/..%2Fnext%3Fquery%23fragment%24%26/check-runs",
    });
    const compare = githubOperationRequest(operation("github.compare"), repository, {
      base: "feature/path",
      head: "source?query",
    });
    expect(compare).toMatchObject({
      kind: "rest",
      path: "/repositories/11/compare/feature%2Fpath...source%3Fquery",
    });
  });

  it.each([".", "..", "\\next", "line\nbreak", "\uD800"])(
    "refuses path-normalizing or invalid refs %j",
    (commit) => {
      expect(
        githubOperationRequest(operation("github.check-runs"), repository, { commit }),
      ).toBeUndefined();
    },
  );
});

describe("GitHub slug-addressed reads", () => {
  it("addresses the item verification read by repository ID and pull number", () => {
    const request = githubPullVerificationRequest(repository, 42);
    expect(request).toEqual({
      kind: "rest",
      path: "/repositories/11/pulls/42",
      query: new URLSearchParams(),
      accept: "json",
    });
  });

  it("builds review-thread variables from the node ID and never from the slug", () => {
    const request = githubOperationRequest(
      operation("github.review-threads"),
      repository,
      { number: 3 },
      "R_node",
    );
    expect(request).toEqual({
      kind: "review-threads",
      variables: { repository: "R_node", number: 3, first: 6, cursor: null },
    });
  });
});

describe("GitHub merge and draft writes", () => {
  const head = "ab".repeat(20);
  const merge = { kind: "merge-pull", repositoryId: 21, number: 23, head } as const;

  // The merge writes exactly the approved head: GitHub refuses the merge when the pull moved since.
  it.each([
    ["squash", { sha: head, merge_method: "squash" }],
    ["merge", { sha: head, merge_method: "merge" }],
    ["rebase", { sha: head, merge_method: "rebase" }],
    ["provider-default", { sha: head }],
  ] as const)("pins the approved head in a %s merge", (strategy, body) => {
    expect(gitHubReviewWriteWire({ ...merge, strategy })).toEqual({
      method: "PUT",
      path: "/repositories/21/pulls/23/merge",
      body: JSON.stringify(body),
    });
  });

  it.each([
    ["an abbreviated head", { head: "ab".repeat(6) }],
    ["an uppercase head", { head: "AB".repeat(20) }],
    ["an unknown strategy", { strategy: "fast-forward" }],
    ["no pull number", { number: 0 }],
    ["a fractional repository", { repositoryId: 1.5 }],
  ])("builds no merge for %s", (_, change) => {
    const request = {
      ...merge,
      strategy: "squash",
      ...change,
    } as unknown as GitHubReviewWriteRequest;
    expect(gitHubReviewWriteWire(request)).toBeUndefined();
  });

  it("sends a multi-line comment with GitHub's start fields and keeps a single line unchanged", () => {
    const wire = gitHubReviewWriteWire({
      kind: "create-review",
      repositoryId: 21,
      number: 23,
      head: "a".repeat(40),
      body: "Review.",
      event: "COMMENT",
      comments: [
        { path: "a.ts", line: 9, side: "RIGHT", body: "Single." },
        { path: "b.ts", line: 9, side: "RIGHT", body: "Range.", startLine: 4, startSide: "LEFT" },
      ],
    });
    const sent = JSON.parse(wire?.body ?? "null") as { comments: unknown };
    expect(sent.comments).toEqual([
      { path: "a.ts", line: 9, side: "RIGHT", body: "Single." },
      {
        path: "b.ts",
        line: 9,
        side: "RIGHT",
        body: "Range.",
        start_line: 4,
        start_side: "LEFT",
      },
    ]);
  });

  it("converts only the named pull request to a draft", () => {
    const wire = gitHubReviewWriteWire({
      kind: "delivery-convert-draft",
      repositoryId: 21,
      nodeId: "PR_kwDOAbc123",
    });
    expect(wire).toMatchObject({ method: "POST", path: "/graphql", graphql: true });
    const body: unknown = JSON.parse(wire?.body ?? "null");
    expect(body).toEqual({
      query: expect.stringContaining(
        "convertPullRequestToDraft(input: { pullRequestId: $id })",
      ) as unknown,
      variables: { id: "PR_kwDOAbc123" },
    });
    expect(
      gitHubReviewWriteWire({ kind: "delivery-convert-draft", repositoryId: 21, nodeId: "x y" }),
    ).toBeUndefined();
  });
});
