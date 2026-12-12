import { describe, expect, it } from "vitest";
import { isBoundedExternalJsonSchema } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
} from "../../../../tests/support/property-testing.js";
import { githubReadOperations } from "./registry.js";
import { resolveGitHubRepository, type GitHubRepositoryScope } from "./repositoryScope.js";

// The expression the read schemas carried before the repository check moved to its resolution.
const FORMER_SCHEMA_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9._-]+$/u;
const SCOPE: GitHubRepositoryScope = {
  generation: 1,
  repositories: [
    { id: 1, owner: "a", name: "b" },
    { id: 2, owner: "Org_1", name: "repo.name" },
    { id: 3, owner: "x-y", name: "z_-." },
  ],
  defaultRepositoryId: 1,
};
const ALPHABET = ["a", "b", "A", "B", "O", "r", "1", ".", "_", "-", "/", " ", "\n", ":", "ä", "%"];

describe("GitHub read schemas for external MCP clients", () => {
  it("keeps the pull request read, the standalone server's listed tool, within the external bound", () => {
    const read = githubReadOperations().find(({ tool }) => tool === "github.pull-request");
    expect(read).toBeDefined();
    expect(isBoundedExternalJsonSchema(read?.declaration.descriptor.inputSchema)).toBe(true);
  });

  it("resolves only repositories the former schema pattern accepted, and only in scope", async () => {
    const name = "a read repository resolves only to a scope entry the former pattern accepted";
    let resolved = 0;
    await checkProperty({
      name,
      generate: (random) =>
        random.integer(0, 3) === 0
          ? random.pick(["a/b", "A/B", "org_1/REPO.NAME", "x-y/z_-."])
          : Array.from({ length: random.integer(0, 9) }, () => random.pick(ALPHABET)).join(""),
      property: (value) => {
        const repository = resolveGitHubRepository(SCOPE, value);
        if (repository === undefined) return;
        resolved++;
        expect(FORMER_SCHEMA_PATTERN.test(value)).toBe(true);
        expect(`${repository.owner}/${repository.name}`.toLowerCase()).toBe(value.toLowerCase());
      },
    });
    // A one-seed replay is decided by the property's own assertions, not by this quota.
    assertFrequencyFloor({
      what: "a repository that resolves",
      count: resolved,
      runs: propertySettings({ name }).runs,
      share: 0.1,
      validatedRuns: 200,
    });
  });

  it("refuses malformed and out-of-scope repositories at resolution", () => {
    for (const value of ["ab", "/b", "a/", "a.b/c", "_a/b", "a/b/c", "a b/c", "a/b\n", "c/d"])
      expect(resolveGitHubRepository(SCOPE, value)).toBeUndefined();
    expect(resolveGitHubRepository(SCOPE, "ORG_1/Repo.Name")?.id).toBe(2);
  });
});
