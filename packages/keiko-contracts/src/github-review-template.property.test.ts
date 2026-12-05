import { describe, expect, it } from "vitest";
import {
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  scalingRatio,
} from "../../../tests/support/property-testing.js";
import { parseGitHubReviewTemplate, readMarkdownH2Sections } from "./github-review-template.js";
import { mentionsMarkdownTemplateMarker } from "./markdown-template-format.js";

const HEADER = ["---", "keiko: github-review-template", "version: 1", "name: Team Review"];

describe("GitHub review template grammar", () => {
  it.each(["~~~", "```"])("keeps a marker inside a fence after delimiter %j", (delimiter) => {
    const document = ["````markdown", delimiter, "keiko: github-review-template", "````"];
    expect(mentionsMarkdownTemplateMarker(document.join("\n"), "github-review-template")).toBe(
      false,
    );
    document.push("keiko: github-review-template");
    expect(mentionsMarkdownTemplateMarker(document.join("\n"), "github-review-template")).toBe(
      true,
    );
  });
  it("ignores indented marker examples and does not close fences at a non-ASCII blank", () => {
    expect(
      mentionsMarkdownTemplateMarker("    keiko: github-review-template", "github-review-template"),
    ).toBe(false);
    expect(
      readMarkdownH2Sections("```md\n```\u00a0\n## Hidden\n```\n## Visible").map(
        ({ heading }) => heading,
      ),
    ).toEqual(["Visible"]);
  });

  it("accepts a disclosure-only template without allowing a hidden signature", () => {
    const body = [...HEADER, "language: en", "provenance: disclosure", "---", "## Summary"];
    expect(parseGitHubReviewTemplate(body.join("\n"))).toMatchObject({
      ok: true,
      template: { provenance: "disclosure" },
    });
  });

  it("rejects raw HTML that can swallow template headings and accepts fenced examples", () => {
    const prefix = [...HEADER, "language: en", "---", "## Summary"];
    const raw = ["<div>", "## Secondary"];
    expect(parseGitHubReviewTemplate([...prefix, ...raw].join("\n"))).toEqual({
      ok: false,
      errors: [{ code: "unsafe-pattern", key: "sections", line: 8 }],
    });
    expect(
      parseGitHubReviewTemplate([...prefix, "```html", ...raw, "```", "## Visible"].join("\n")),
    ).toMatchObject({
      ok: true,
      template: { sections: [{ heading: "Summary" }, { heading: "Visible" }] },
    });
  });

  it("uses empty headings and whole setext paragraphs as section boundaries", () => {
    expect(
      readMarkdownH2Sections("## Summary\n\n#\nOutside\n\nDeployment\nRisks\n---\nInside"),
    ).toEqual([
      { heading: "Summary", text: "", line: 1, hasContent: false },
      { heading: "Deployment\nRisks", text: "Inside", line: 6, hasContent: true },
    ]);
  });

  it.each(["_ _ _", "*\t* *", "- - -"])("keeps %j out of the setext title", (divider) => {
    const body = [
      ...HEADER,
      "language: en",
      "---",
      "## Summary",
      "Details.",
      "",
      divider,
      "---",
      "",
      "Checks",
      "---",
      "Verification.",
    ].join("\n");
    expect(parseGitHubReviewTemplate(body)).toMatchObject({
      ok: true,
      template: { sections: [{ heading: "Summary" }, { heading: "Checks" }] },
    });
  });

  it.each([
    "owner/.",
    "owner/..",
    "owner/x.git",
    "owner--name/repo",
    "owner-/repo",
    "x".repeat(40) + "/repo",
  ])("refuses the invalid repository filter %s", (repo) => {
    expect(
      parseGitHubReviewTemplate(
        [...HEADER, "language: en", `repositories: [${repo}]`, "---", "## Summary"].join("\n"),
      ),
    ).toEqual({ ok: false, errors: [{ code: "invalid-value", key: "repositories", line: 6 }] });
  });

  it.each(["main*", "../main", "some/.lock", "release//main"])(
    "refuses the nonliteral branch %s",
    (branch) => {
      expect(
        parseGitHubReviewTemplate(
          [...HEADER, "language: en", `baseBranches: [${branch}]`, "---", "## Summary"].join("\n"),
        ),
      ).toEqual({ ok: false, errors: [{ code: "invalid-value", key: "baseBranches", line: 6 }] });
    },
  );

  it("keeps visible angle-bracket examples, Unicode text and tabs", () => {
    const guidance = "Use <Component> when a<b.\tTeam 👩‍💻 reviews Überga\u00ADben.";
    const result = parseGitHubReviewTemplate(
      [...HEADER, "language: de", "---", "## Zusammenfassung", guidance].join("\n"),
    );
    expect(result).toMatchObject({ ok: true, template: { sections: [{ guidance }] } });
  });

  it.each(["", "## "])("scales linearly to a 1 MiB line with prefix %j", (prefix) => {
    const size = 1 << 18;
    const scaling = measureScaling({
      size,
      maximumSize: size,
      build: (length) => prefix + "x".repeat(length - prefix.length),
      run: readMarkdownH2Sections,
    });
    expect(scaling.measurable).toBe(true);
    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });
  it("refuses an unknown schema version and a disclosure opt-out", () => {
    const body = ["language: en", "provenance: none", "---", "## Summary"].join("\n");
    const versioned = [...HEADER, body].join("\n").replace("version: 1", "version: 2");
    expect(parseGitHubReviewTemplate(versioned)).toEqual({
      ok: false,
      errors: [
        { code: "invalid-value", key: "version", line: 3 },
        { code: "invalid-value", key: "provenance", line: 6 },
      ],
    });
  });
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
