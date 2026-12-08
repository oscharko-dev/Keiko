import { describe, expect, it } from "vitest";
import { isGitHubMutationConfirmation } from "./github-connectors.js";
import {
  assessPullRequestBodyAgainstTemplate,
  isGitHubPullTemplateAdvisory,
} from "./github-pull-request-template.js";

const TEMPLATE = "## Summary\n\nWhy?\n\n## Tests\n\n```md\n## Not a heading\n```\n";

describe("assessPullRequestBodyAgainstTemplate", () => {
  it.each([
    ["all headings, any order and case", "## tests\n\n## SUMMARY", { state: "kept" }],
    ["trailing colons and markup", "## **Summary**:\n## `Tests`", { state: "kept" }],
    ["one missing", "## Summary", { state: "headings-missing", missingCount: 1 }],
    ["none present", "plain text", { state: "headings-missing", missingCount: 2 }],
    [
      "a heading only inside a fence",
      "## Summary\n```\n## Tests\n```",
      { state: "headings-missing", missingCount: 1 },
    ],
  ] as const)("%s", (_case, body, expected) => {
    expect(assessPullRequestBodyAgainstTemplate(TEMPLATE, body)).toEqual(expected);
  });

  it("finds nothing to keep in an empty template or one without headings", () => {
    expect(assessPullRequestBodyAgainstTemplate("", "## A")).toEqual({ state: "none" });
    expect(assessPullRequestBodyAgainstTemplate("Describe it.", undefined)).toEqual({
      state: "none",
    });
  });

  it("counts a repeated template heading once", () => {
    expect(assessPullRequestBodyAgainstTemplate("## A\n## A\n## B", "## A")).toEqual({
      state: "headings-missing",
      missingCount: 1,
    });
  });
});

describe("the advisory on a confirmation", () => {
  it.each([
    [{ state: "kept" }, true],
    [{ state: "none" }, true],
    [{ state: "unavailable" }, true],
    [{ state: "headings-missing", missingCount: 2 }, true],
    [{ state: "headings-missing", missingCount: 0 }, false],
    [{ state: "headings-missing" }, false],
    [{ state: "kept", missingCount: 1 }, false],
    [{ state: "other" }, false],
    ["kept", false],
  ] as const)("validates %j as %s", (value, valid) => {
    expect(isGitHubPullTemplateAdvisory(value)).toBe(valid);
  });

  const base = { repository: "o/r", repositoryId: 1 };
  it("is accepted only on a pull request creation", () => {
    const pullTemplate = { state: "kept" };
    expect(
      isGitHubMutationConfirmation({
        ...base,
        operation: "github.create-pull-request",
        pullTemplate,
      }),
    ).toBe(true);
    expect(isGitHubMutationConfirmation({ ...base, operation: "github.create-pull-request" })).toBe(
      true,
    );
    expect(
      isGitHubMutationConfirmation({ ...base, operation: "github.create-issue", pullTemplate }),
    ).toBe(false);
    expect(
      isGitHubMutationConfirmation({
        ...base,
        operation: "github.create-pull-request",
        pullTemplate: { state: "bad" },
      }),
    ).toBe(false);
  });
});
