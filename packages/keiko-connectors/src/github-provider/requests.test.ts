import { describe, expect, it } from "vitest";
import { githubReadOperations, type GitHubReadOperation, type GitHubReadTool } from "./registry.js";
import { githubOperationRequest } from "./requests.js";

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
      path: "/repos/Fixture/Alpha/commits/..%2Fnext%3Fquery%23fragment%24%26/check-runs",
    });
    const compare = githubOperationRequest(operation("github.compare"), repository, {
      base: "feature/path",
      head: "source?query",
    });
    expect(compare).toMatchObject({
      kind: "rest",
      path: "/repos/Fixture/Alpha/compare/feature%2Fpath...source%3Fquery",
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
