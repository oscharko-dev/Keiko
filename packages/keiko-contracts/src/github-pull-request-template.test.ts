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

  it("treats an empty template as none, but a template of only comments as one without sections", () => {
    expect(assessPullRequestBodyAgainstTemplate("", "## A")).toEqual({ state: "none" });
    expect(assessPullRequestBodyAgainstTemplate(" \n", "## A")).toEqual({ state: "none" });
    expect(assessPullRequestBodyAgainstTemplate("<!-- only a note -->\n", "## A")).toEqual({
      state: "no-sections",
    });
    expect(assessPullRequestBodyAgainstTemplate("---\nname: default\n---\n", "## A")).toEqual({
      state: "no-sections",
    });
  });

  it.each([
    ["text without headings", "Describe it."],
    ["only third-level headings", "### Summary\n### Tests\n"],
    ["only a checklist", "- [ ] Tests added\n- [ ] Docs updated\n"],
    ["only a commented section", "Intro\n<!--\n## Optional\n-->\n"],
  ])("gives a template with %s its own state", (_case, template) => {
    expect(assessPullRequestBodyAgainstTemplate(template, "## Summary")).toEqual({
      state: "no-sections",
    });
  });

  it("ignores a heading inside an HTML comment of the template", () => {
    const template = "## Summary\n<!--\n## Optional\n-->\n## Tests\n";
    expect(assessPullRequestBodyAgainstTemplate(template, "## Summary\n## Tests")).toEqual({
      state: "kept",
    });
  });

  it("does not count a heading that only a comment of the body holds", () => {
    expect(
      assessPullRequestBodyAgainstTemplate(
        "## Summary\n## Tests",
        "<!--\n## Summary\n## Tests\n-->",
      ),
    ).toEqual({ state: "headings-missing", missingCount: 2 });
    expect(
      assessPullRequestBodyAgainstTemplate("## Summary\n## Tests", "## Summary\n<!-- ## Tests"),
    ).toEqual({ state: "headings-missing", missingCount: 1 });
  });

  it("skips YAML front matter of the template only", () => {
    const template = "---\nname: default\nabout: x\n---\n## Summary\n";
    expect(assessPullRequestBodyAgainstTemplate(template, "## Summary")).toEqual({ state: "kept" });
  });

  it("keeps every heading of a body that opens with a rule and has a second one", () => {
    expect(
      assessPullRequestBodyAgainstTemplate("## Summary", "---\n## Summary\n---\ntext"),
    ).toEqual({ state: "kept" });
  });

  it("does not let an opening comment marker in code strip the rest of the body", () => {
    expect(
      assessPullRequestBodyAgainstTemplate(
        "## Summary\n## Tests",
        "## Summary\nUse `<!--` here\n## Tests",
      ),
    ).toEqual({ state: "kept" });
    expect(
      assessPullRequestBodyAgainstTemplate(
        "## Summary\n## Tests",
        "## Summary\n```\n<!--\n```\n## Tests",
      ),
    ).toEqual({ state: "kept" });
  });

  it("does not let a comment marker in code of the template hide a dropped heading", () => {
    expect(
      assessPullRequestBodyAgainstTemplate(
        "## Summary\nWrite `<!--` to hide\n## Tests",
        "## Summary",
      ),
    ).toEqual({ state: "headings-missing", missingCount: 1 });
  });

  it("removes a terminated comment that follows a code span and keeps an unterminated one", () => {
    expect(
      assessPullRequestBodyAgainstTemplate("## A\n## B", "## A<!-- `x` ## C -->\n## B"),
    ).toEqual({ state: "kept" });
    expect(assessPullRequestBodyAgainstTemplate("## A\n## B", "## A\n<!-- note\n## B")).toEqual({
      state: "kept",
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
    [{ state: "no-sections" }, true],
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
