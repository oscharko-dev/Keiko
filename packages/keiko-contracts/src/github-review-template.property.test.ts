import { describe, expect, it } from "vitest";
import { checkProperty } from "../../../tests/support/property-testing.js";
import { parseGitHubReviewTemplate } from "./github-review-template.js";

const HEADER = ["---", "keiko: github-review-template", "version: 1", "name: Team Review"];

describe("GitHub review template grammar", () => {
  it("preserves the order and guidance of Markdown H2 sections across line endings", async () => {
    await checkProperty({
      name: "review template holds the source section order across line endings",
      generate: (random) => ({
        sections: Array.from(
          { length: random.integer(2, 8) },
          (_, index) => `Section ${String(index)} ${String(random.integer(10, 99))}`,
        ),
        newline: random.pick(["\n", "\r\n", "\r"]),
      }),
      property: ({ sections, newline }) => {
        const content = sections.flatMap((heading) => [
          `## ${heading}`,
          "Explain the change.",
          "```text",
          "## A code example",
          "```",
          "h2. Jira wiki text",
        ]);
        const document = [...HEADER, "language: de", "---", ...content].join(newline);
        const result = parseGitHubReviewTemplate(document);
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error("Expected a valid template");
        expect(result.template.language).toBe("de");
        expect(result.template.sections.map(({ heading }) => heading)).toEqual(sections);
        expect(result.template.sections[0]?.guidance).toContain("Explain the change.");
      },
    });
  });

  it("reports closed codes and source lines for malformed or unsafe entries", () => {
    const withBody = (fields: string[], body: string[]): string =>
      [...HEADER, "language: en", ...fields, "---", ...body].join("\n");
    expect(parseGitHubReviewTemplate(withBody(["publish: true"], ["## Summary"]))).toEqual({
      ok: false,
      errors: [{ code: "unknown-key", key: "publish", line: 6 }],
    });
    expect(parseGitHubReviewTemplate(withBody([], ["## Summary", "<!-- hidden -->"]))).toEqual({
      ok: false,
      errors: [{ code: "unsafe-pattern", key: "sections", line: 8 }],
    });
    expect(parseGitHubReviewTemplate(withBody([], ["## Summary", "## SUMMARY"]))).toEqual({
      ok: false,
      errors: [{ code: "invalid-value", key: "sections", line: 8 }],
    });
  });
});
