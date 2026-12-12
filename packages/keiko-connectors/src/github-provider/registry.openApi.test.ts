import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { GITHUB_BRANCH_DELETION_QUERY } from "./branchDeletion.js";
import { GITHUB_MERGE_READINESS_QUERY } from "./mergeReadiness.js";
import { githubReadOperations, GITHUB_REVIEW_THREADS_QUERY } from "./registry.js";
import { gitHubReviewWriteWire, githubOperationRequest } from "./requests.js";

interface Parameter {
  readonly name: string;
  readonly location: string;
  readonly required: boolean;
}
interface Source {
  readonly id: string;
  readonly connectorWrites?: Readonly<Record<string, unknown>>;
  readonly connectorRequests: Readonly<Record<string, readonly Parameter[]>>;
}
interface Manifest {
  readonly sources: readonly Source[];
  readonly operations: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const manifest = JSON.parse(
  readFileSync(
    new URL("../../../../docs/local-knowledge/github-api-coverage/manifest.json", import.meta.url),
    "utf8",
  ),
) as Manifest;
const repository = { id: 8, owner: "fixture", name: "sample" };
const argumentsFixture = {
  repository: "fixture/sample",
  number: 7,
  page: 2,
  query: "fixture",
  state: "open",
  path: "src/fixture.ts",
  commit: "a".repeat(40),
  base: "b".repeat(40),
  head: "c".repeat(40),
  checkName: "checks",
  releaseId: 99,
  cursor: "fixture-cursor",
  branch: "main",
  tag: "v1.0.0",
  previousTag: "v0.9.0",
  target: "main",
};

// The route each read is actually sent to, written out so that a change to any of them, or a
// repository route that is not addressed by ID, fails here.
const WIRE_PATHS: Readonly<Record<string, readonly [template: string, emitted: string]>> = {
  "github.issue": [
    "/repositories/{repository_id}/issues/{issue_number}",
    "/repositories/8/issues/7",
  ],
  "github.search-issues": ["/search/issues", "/search/issues"],
  "github.search-pulls": ["/search/issues", "/search/issues"],
  "github.search-code": ["/search/code", "/search/code"],
  "github.branches": ["/repositories/{repository_id}/branches", "/repositories/8/branches"],
  "github.commits": ["/repositories/{repository_id}/commits", "/repositories/8/commits"],
  "github.repositories": ["/user/repos", "/user/repos"],
  "github.pull-requests": ["/repositories/{repository_id}/pulls", "/repositories/8/pulls"],
  "github.review-queue": ["/search/issues", "/search/issues"],
  "github.pull-request": [
    "/repositories/{repository_id}/pulls/{pull_number}",
    "/repositories/8/pulls/7",
  ],
  "github.pull-request-diff": [
    "/repositories/{repository_id}/pulls/{pull_number}",
    "/repositories/8/pulls/7",
  ],
  "github.pull-request-commits": [
    "/repositories/{repository_id}/pulls/{pull_number}/commits",
    "/repositories/8/pulls/7/commits",
  ],
  "github.pull-request-files": [
    "/repositories/{repository_id}/pulls/{pull_number}/files",
    "/repositories/8/pulls/7/files",
  ],
  "github.content": [
    "/repositories/{repository_id}/contents/{path}",
    "/repositories/8/contents/src/fixture.ts",
  ],
  "github.compare": [
    "/repositories/{repository_id}/compare/{basehead}",
    `/repositories/8/compare/${"b".repeat(40)}...${"c".repeat(40)}`,
  ],
  "github.check-runs": [
    "/repositories/{repository_id}/commits/{ref}/check-runs",
    `/repositories/8/commits/${"a".repeat(40)}/check-runs`,
  ],
  "github.commit-status": [
    "/repositories/{repository_id}/commits/{ref}/status",
    `/repositories/8/commits/${"a".repeat(40)}/status`,
  ],
  "github.reviews": [
    "/repositories/{repository_id}/pulls/{pull_number}/reviews",
    "/repositories/8/pulls/7/reviews",
  ],
  "github.pending-review": [
    "/repositories/{repository_id}/pulls/{pull_number}/reviews",
    "/repositories/8/pulls/7/reviews",
  ],
  "github.review-comments": [
    "/repositories/{repository_id}/pulls/{pull_number}/comments",
    "/repositories/8/pulls/7/comments",
  ],
  "github.issue-comments": [
    "/repositories/{repository_id}/issues/{issue_number}/comments",
    "/repositories/8/issues/7/comments",
  ],
  "github.releases": ["/repositories/{repository_id}/releases", "/repositories/8/releases"],
  "github.release": [
    "/repositories/{repository_id}/releases/{release_id}",
    "/repositories/8/releases/99",
  ],
  // The listing of a folder at a branch, then the template file in it (two reads of this route).
  "github.pull-request-template": [
    "/repositories/{repository_id}/contents/{path}",
    "/repositories/8/contents/",
  ],
  "github.release-by-tag": [
    "/repositories/{repository_id}/releases/tags/{tag}",
    "/repositories/8/releases/tags/v1.0.0",
  ],
  "github.release-assets": [
    "/repositories/{repository_id}/releases/{release_id}/assets",
    "/repositories/8/releases/99/assets",
  ],
  "github.release-notes": [
    "/repositories/{repository_id}/releases/generate-notes",
    "/repositories/8/releases/generate-notes",
  ],
  // The first read of a multi-read operation: the pull request whose head the checks belong to.
  "github.check-failures": [
    "/repositories/{repository_id}/pulls/{pull_number}",
    "/repositories/8/pulls/7",
  ],
};

describe("GitHub registry against upstream API descriptions", () => {
  // Release notes are a body-bearing POST that stores nothing: its body is checked as a write is.
  const NOTES = "github.release-notes";
  const restOperations = githubReadOperations().filter(
    ({ tool }) => tool !== "github.review-threads" && tool !== NOTES,
  );

  it.each(restOperations)(
    "checks $tool method, path and emitted parameters for each supported deployment",
    (operation) => {
      const identity = `${operation.method} ${operation.nativePath}`;
      expect(operation.identity).toBe(identity);
      const inputKeys = Object.keys(operation.declaration.descriptor.inputSchema.properties ?? {});
      expect(Object.keys(argumentsFixture)).toEqual(expect.arrayContaining(inputKeys));
      const args = Object.fromEntries(
        Object.entries(argumentsFixture).filter(([key]) => inputKeys.includes(key)),
      );
      const request = githubOperationRequest(operation, repository, args);
      if (request?.kind !== "rest") throw new Error("Missing GitHub REST invocation");
      const placeholders = Array.from(
        operation.nativePath.matchAll(/\{([a-z_]+)\}/gu),
        (match) => match[1],
      );
      // The contract records the route that is sent, and the request emits exactly that route.
      const [wirePath, emitted] = WIRE_PATHS[operation.tool] ?? [];
      expect(operation.wirePath).toBe(wirePath);
      expect(request.path).toBe(emitted);
      // Only the repository segment differs from GitHub's documented route.
      expect(
        operation.wirePath.replace("/repositories/{repository_id}", "/repos/{owner}/{repo}"),
      ).toBe(operation.nativePath);
      for (const source of manifest.sources) {
        expect(manifest.operations[identity], source.id).toHaveProperty([source.id]);
        const parameters = source.connectorRequests[identity];
        if (parameters === undefined) throw new Error("Missing pinned GitHub REST parameters");
        const path = parameters.filter(({ location }) => location === "path");
        expect(path.map(({ name }) => name).sort()).toEqual([...placeholders].sort());
        expect(path.every(({ required }) => required)).toBe(true);
        const queries = parameters.filter(({ location }) => location === "query");
        expect(queries.map(({ name }) => name)).toEqual(
          expect.arrayContaining([...request.query.keys()]),
        );
        expect([...request.query.keys()]).toEqual(
          expect.arrayContaining(
            queries.filter(({ required }) => required).map(({ name }) => name),
          ),
        );
      }
    },
  );

  it("sends a side-effect-free notes POST whose body every description accepts", () => {
    const operation = githubReadOperations().find(({ tool }) => tool === NOTES);
    if (operation === undefined) throw new Error("Missing release notes operation");
    expect(operation.method).toBe("POST");
    expect(operation.identity).toBe("POST /repos/{owner}/{repo}/releases/generate-notes");
    const request = githubOperationRequest(operation, repository, {
      tag: "v1.0.0",
      target: "main",
      previousTag: "v0.9.0",
    });
    if (request?.kind !== "rest") throw new Error("Missing GitHub REST invocation");
    expect(request.path).toBe("/repositories/8/releases/generate-notes");
    expect(JSON.parse(request.body ?? "null")).toEqual({
      tag_name: "v1.0.0",
      target_commitish: "main",
      previous_tag_name: "v0.9.0",
    });
    for (const source of manifest.sources) {
      const record = source.connectorWrites?.[operation.identity];
      expect(record, source.id).toBeDefined();
    }
    for (const bad of [{}, { tag: "refs/heads/x" }, { tag: "v1", previousTag: "../x" }]) {
      expect(githubOperationRequest(operation, repository, bad)).toBeUndefined();
    }
  });

  it("sends the required users array when removing only teams", () => {
    const wire = gitHubReviewWriteWire({
      kind: "everyday",
      repositoryId: repository.id,
      tool: "github.remove-reviewers",
      args: { number: 7, teamReviewers: ["engineers"] },
    });
    expect(wire?.method).toBe("DELETE");
    expect(JSON.parse(wire?.body ?? "null")).toEqual({
      reviewers: [],
      team_reviewers: ["engineers"],
    });
  });

  it.each(manifest.sources)("pins exactly the registry REST read routes for $id", (source) => {
    const reads = new Set(
      githubReadOperations()
        .filter(({ method }) => method === "GET")
        .map(({ identity }) => identity),
    );
    expect(new Set(Object.keys(source.connectorRequests))).toEqual(reads);
  });

  it("pins the qualified branch-deletion Ref and pull-request document", () => {
    expect(sha256Hex(GITHUB_BRANCH_DELETION_QUERY)).toBe(
      "431881a902fa53355aa5c37919bbafb90f20501ee7b5a4cc2fffd6227ac403b2",
    );
  });

  it("pins the merge-readiness document validated on all six deployment schemas", () => {
    expect(sha256Hex(GITHUB_MERGE_READINESS_QUERY)).toBe(
      "fddb9309cc4e1577a61330522895d77e0da86c313a6774b8b933613f7a61034a",
    );
  });

  it.each([
    ["github.mark-ready", "22b40b5c9cc4a40a09a9b8c5ff76231cd95a42bbef8b23551895ac67bb6ab0a6"],
    ["github.resolve-thread", "1da2dd13915217df67aed3be5fbb5a77a52220b1ffe1ea6668ed3c4963594d33"],
    ["github.reopen-thread", "36798b70ab8cbadbd3a1f0dd4b45b8925a74ca1c7c22d7ed607f70a35a3778d8"],
  ] as const)(
    "pins the validated %s mutation as sent by the production transport",
    (tool, digest) => {
      const wire = gitHubReviewWriteWire({
        kind: "everyday",
        tool,
        repositoryId: repository.id,
        nodeId: "PR_fixture",
        args: { number: 7 },
      });
      expect(wire).toMatchObject({ method: "POST", path: "/graphql", graphql: true });
      const body = JSON.parse(wire?.body ?? "null") as { readonly query: string };
      expect(sha256Hex(body.query)).toBe(digest);
    },
  );

  it("uses the immutable GraphQL document validated against the published schema snapshots", () => {
    const operation = githubReadOperations().find(({ tool }) => tool === "github.review-threads");
    if (operation === undefined) throw new Error("Missing review thread operation");
    expect(operation.method).toBe("POST");
    expect(operation.identity).toBe(
      `${operation.nativePath} ${sha256Hex(GITHUB_REVIEW_THREADS_QUERY)}`,
    );
    expect(
      githubOperationRequest(
        operation,
        repository,
        { number: 7, cursor: "fixture-cursor" },
        "R_sample",
      ),
    ).toEqual({
      kind: "review-threads",
      variables: {
        repository: "R_sample",
        number: 7,
        first: 6,
        cursor: "fixture-cursor",
      },
    });
    expect(
      githubOperationRequest(operation, repository, { number: 7, cursor: "fixture-cursor" }),
    ).toBeUndefined();
  });
});
