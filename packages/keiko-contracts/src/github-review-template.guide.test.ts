import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseGitHubReviewTemplate } from "./github-review-template.js";

const DOCS = new URL("../../../docs/", import.meta.url);
const EXAMPLE = readFileSync(new URL("examples/review-templates/team-review.md", DOCS), "utf8");
const GUIDE = readFileSync(new URL("review-templates.md", DOCS), "utf8");

describe("the documented review template example", () => {
  it("parses with the real parser into the sections the guide promises", () => {
    const parsed = parseGitHubReviewTemplate(EXAMPLE);
    expect(parsed).toMatchObject({
      ok: true,
      template: {
        name: "Team Review",
        version: 1,
        language: "en",
        repositories: ["example-org/example-repo"],
        baseBranches: ["main"],
        summarySection: "Summary",
        provenance: "full",
      },
    });
    if (!parsed.ok) return;
    expect(parsed.template.sections.map(({ heading }) => heading)).toEqual([
      "Summary",
      "Risks",
      "Tests",
      "Questions for the author",
    ]);
  });

  it("is the exact text the guide shows", () => {
    const shown = /```markdown\n(---\nkeiko: github-review-template[\s\S]*?)\n```/u.exec(GUIDE);
    expect(shown?.[1]?.trim()).toBe(EXAMPLE.trim());
  });

  it("is rejected when a required setting is removed, so the check is not vacuous", () => {
    const broken = EXAMPLE.replace("name: Team Review\n", "");
    expect(parseGitHubReviewTemplate(broken)).toMatchObject({
      ok: false,
      errors: [{ code: "missing-key", key: "name" }],
    });
  });
});
