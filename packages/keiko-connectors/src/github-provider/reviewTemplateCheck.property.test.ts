import { describe, expect, it } from "vitest";
import { checkProperty } from "../../../../tests/support/property-testing.js";
import { parseGitHubReviewTemplate } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { assembleGitHubReviewSections, checkGitHubReviewTemplate } from "./reviewTemplateCheck.js";

const source = [
  "---",
  "keiko: github-review-template",
  "name: Team Review",
  "version: 1",
  "language: en",
  "---",
  "## Summary",
  "Explain without jargon.",
  "## Risk",
  "List the affected areas.",
  "## Recommendation",
  "State how to proceed.",
].join("\n");

function template(): ReturnType<typeof parseGitHubReviewTemplate> & { ok: true } {
  const parsed = parseGitHubReviewTemplate(source);
  if (!parsed.ok) throw new Error("Invalid test template");
  return parsed;
}

describe("GitHub review structure", () => {
  it("keeps exact ordered headings with arbitrary section prose and input order", async () => {
    await checkProperty({
      name: "model section prose cannot add review headings or hide the template structure",
      generate: (random) =>
        random.pick([
          "## New section",
          "---",
          "<details>\n## Hidden",
          "```\n## fenced",
          "title\n===",
          "Ordinary prose",
        ]),
      property: (text) => {
        const { template: definition } = template();
        const actual = assembleGitHubReviewSections(definition, [
          { heading: "recommendation", text },
          { heading: "risk", text },
          { heading: "summary", text },
          { heading: "unlisted", text: "Unknown content is excluded." },
        ]);
        expect(actual.markdown.match(/^## .+$/gmu)).toEqual([
          "## Summary",
          "## Risk",
          "## Recommendation",
        ]);
        expect(checkGitHubReviewTemplate(definition, actual.markdown)).toEqual([]);
        expect(actual.markdown).not.toContain("Explain without jargon.");
        expect(actual.unknown).toEqual(["unlisted"]);
      },
    });
  });

  it("identifies missing, empty, reordered and unexpected headings in native review text", () => {
    const { template: definition } = template();
    const actual = checkGitHubReviewTemplate(
      definition,
      "## Recommendation\n\nUse the tests.\n\n## Summary\n\nTBD\n\n## Extra\n\nSomething else.",
    );
    expect(actual).toEqual([
      { kind: "empty", heading: "Summary" },
      { kind: "missing", heading: "Risk" },
      { kind: "reordered", heading: "Recommendation" },
      { kind: "reordered", heading: "Summary" },
      { kind: "unexpected", heading: "Extra" },
    ]);
  });
});
