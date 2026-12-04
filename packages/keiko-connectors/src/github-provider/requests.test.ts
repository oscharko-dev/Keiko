import { describe, expect, it } from "vitest";
import { githubReadOperations, type GitHubReadOperation, type GitHubReadTool } from "./registry.js";
import { githubOperationRequest, githubPullVerificationRequest } from "./requests.js";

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
