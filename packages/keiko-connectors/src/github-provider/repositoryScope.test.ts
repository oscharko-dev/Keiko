import { describe, expect, it } from "vitest";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import {
  createGitHubRepositoryScope,
  githubRepositorySlug,
  parseGitHubPullLink,
  resolveGitHubRepository,
} from "./repositoryScope.js";
import { boundedGitHubText, projectGitHubAuthoredText } from "./authoredText.js";

const alpha = { id: 11, owner: "Fixture", name: "Alpha" };
const beta = { id: 12, owner: "Fixture", name: "Beta" };

describe("repository authority", () => {
  it("uses the bound default and resolves only an authorized repository", () => {
    const scope = createGitHubRepositoryScope([alpha, beta], beta.id, 4);
    expect(scope.generation).toBe(4);
    expect(resolveGitHubRepository(scope, undefined)).toEqual(beta);
    expect(resolveGitHubRepository(scope, "fixture/alpha")).toEqual(alpha);
    expect(resolveGitHubRepository(scope, "fixture/other")).toBeUndefined();
    expect(resolveGitHubRepository(scope, "https://github.com/fixture/alpha")).toBeUndefined();
  });

  it("rejects ambiguous members and stale defaults", () => {
    expect(() => createGitHubRepositoryScope([alpha, { ...alpha, id: 81 }], alpha.id, 1)).toThrow();
    expect(() => createGitHubRepositoryScope([alpha], beta.id, 1)).toThrow();
    expect(githubRepositorySlug("fixture/..")).toBeUndefined();
    expect(githubRepositorySlug("fixture/alpha/extra")).toBeUndefined();
  });

  it("uses a bound Enterprise Server origin and context path to parse a pull request", () => {
    const endpoints = githubConnectionEndpoints("https://forge.example.test:8443/github");
    if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
    expect(
      parseGitHubPullLink(
        "https://forge.example.test:8443/github/Fixture/Alpha/pull/42#discussion",
        endpoints,
      ),
    ).toEqual({ repository: "fixture/alpha", number: 42 });
    expect(
      parseGitHubPullLink("https://forge.example.test:8443/other/Fixture/Alpha/pull/42", endpoints),
    ).toBeUndefined();
    expect(
      parseGitHubPullLink(
        "https://other.example.test:8443/github/Fixture/Alpha/pull/42",
        endpoints,
      ),
    ).toBeUndefined();
  });
});

it("removes and counts hidden authored content while preserving a bounded UTF-8 prefix", () => {
  expect(projectGitHubAuthoredText("visible<!-- hidden -->\u200B\u202E end", "OWNER", 100)).toEqual(
    {
      text: "visible end",
      authorAssociation: "OWNER",
      hiddenContentCount: 3,
      trimmed: false,
    },
  );
  expect(boundedGitHubText("he🙂llo", 5)).toEqual({ text: "he", trimmed: true });
  expect(projectGitHubAuthoredText("é🙂", "arbitrary remote field", 2)).toEqual({
    text: "é",
    authorAssociation: "UNKNOWN",
    hiddenContentCount: 0,
    trimmed: true,
  });
});
