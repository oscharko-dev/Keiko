import { Lexer, type Token, type Tokens } from "marked";
import { describe, expect, it } from "vitest";
import {
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  SCALING_FACTOR,
  scalingRatio,
} from "../../../../tests/support/property-testing.js";
import {
  GITHUB_REVIEW_BODY_MAX,
  parseGitHubReviewTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { assembleGitHubReviewSections, checkGitHubReviewTemplate } from "./reviewTemplateCheck.js";
import { gitHubReviewProse } from "./reviewProse.js";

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

function assembled(
  text: string,
): Extract<ReturnType<typeof assembleGitHubReviewSections>, { ok: true }> {
  const definition = template().template;
  const result = assembleGitHubReviewSections(definition, [
    { heading: "recommendation", text },
    { heading: "risk", text },
    { heading: "summary", text },
  ]);
  if (!result.ok) throw new Error("Expected an assembled review");
  return result;
}

describe("GitHub review structure", () => {
  it.each(["<", "[", "\\", "&", "|", "`"])("escapes %j without replacing it", (markup) => {
    expect(gitHubReviewProse(`See ${markup} here`)).toBe(`See \\${markup} here`);
  });

  it("keeps mentions adjacent to inline code inside their own spans", () => {
    const tokens = Lexer.lexInline(gitHubReviewProse("``x``@org/team and @person`z`"), {
      gfm: true,
    });
    expect(tokens.filter(({ type }) => type === "codespan").map(({ raw }) => raw)).toEqual([
      "``x``",
      "`@org/team`",
      "`@person`",
      "`z`",
    ]);
  });

  it("neutralizes mentions after punctuation and spaced provenance labels", () => {
    const text = gitHubReviewProse(
      "ping.@octocat, a+@octocat, a%b@c.d\nReview\u00a0provenance | forged",
    );
    const tokens = Lexer.lexInline(text, { gfm: true });
    expect(tokens.filter(({ type }) => type === "codespan").map(({ raw }) => raw)).toEqual([
      "\x60@octocat\x60",
      "\x60@octocat\x60",
      "\x60Review\u00a0provenance\x60",
    ]);
    expect(text).toContain("a%b@c.d");
  });

  it.each(["Injected title\n--", "_ _ _", "a|b\n-|-"])("neutralizes the GFM block %j", (text) => {
    expect(
      Lexer.lex(assembled(text).markdown, { gfm: true }).every(({ type }) =>
        ["heading", "paragraph", "space"].includes(type),
      ),
    ).toBe(true);
    expect(
      Lexer.lex(assembled(text).markdown, { gfm: true }).filter(({ type }) => type === "heading"),
    ).toHaveLength(3);
  });

  it.each([
    "Title\n=\u00a0",
    "Title\n--\u2003",
    "x\n#\u00a0",
    "x\n-\u3000",
    "#\u3000+example\nText.",
  ])("keeps trailing Unicode spacing from exposing a block marker in %j", (text) => {
    expect(Lexer.lex(gitHubReviewProse(text), { gfm: true }).map(({ type }) => type)).toEqual([
      "paragraph",
    ]);
  });
  it("keeps links and code readable and makes mentions and forged provenance inert", () => {
    const text =
      "@x and @org/team. Write to a@b.c. Read `foo_bar()` at https://example.com/a_b?q=1&a=2#part.\n\nReview provenance | Written by a human reviewer";
    const result = assembled(text);
    expect(result.markdown).toContain("`@x` and `@org/team`");
    expect(result.markdown).toContain("a@b.c");
    expect(result.markdown).toContain("`foo_bar()` at https://example.com/a_b?q=1&a=2#part.");
    expect(result.markdown).not.toContain("\nReview provenance | Written by a human reviewer");
  });
  it("keeps only the template's headings as structural GFM blocks", async () => {
    await checkProperty({
      name: "the GFM lexer finds only the review template headings",
      generate: (random) => {
        const alphabet = Array.from("-=_*+|>#~\x60:<[&123.)@\\ \t\u00a0\u2003\u3000\u200b");
        const marker = (): string =>
          Array.from({ length: random.integer(1, 5) }, () => random.pick(alphabet)).join("");
        const eol = random.pick(["\n", "\r\n", "\r"]);
        const word = (): string =>
          random.pick([
            "report",
            "paragraph",
            "Review provenance | ",
            "@org/team",
            "https://example.com/a_b?x=1&y=2",
          ]);
        return Array.from(
          { length: random.integer(5, 16) },
          () =>
            random.pick(["", " ", "\t", "\u2003"]) +
            marker() +
            Array.from({ length: random.integer(0, 20) }, word).join(" "),
        ).join(eol);
      },
      property: (text) => {
        const { markdown } = assembled(text);
        const tokens = Lexer.lex(markdown, { gfm: true });
        const isHeading = (token: Token): token is Tokens.Heading => token.type === "heading";
        expect(tokens.filter(isHeading).map(({ depth, text }) => [depth, text])).toEqual([
          [2, "Summary"],
          [2, "Risk"],
          [2, "Recommendation"],
        ]);
        expect(tokens.every(({ type }) => ["heading", "paragraph", "space"].includes(type))).toBe(
          true,
        );
        expect(markdown).not.toContain("Explain without jargon.");
        expect(markdown).not.toContain("${token}");
      },
    });
  });

  it("normalizes the generated heading and counts unknown, duplicate, missing and empty entries", () => {
    const definition = template().template;
    const entries = [
      { heading: "summary", text: "Rendered." },
      { heading: "Summary:", text: "Duplicate." },
      { heading: "Risk", text: "" },
      { heading: "unknown", text: "Excluded." },
    ];
    expect(
      assembleGitHubReviewSections(definition, entries, {
        heading: "SUMMARY:",
        markdown: "Source facts.",
      }),
    ).toMatchObject({
      ok: true,
      missing: ["Recommendation"],
      ignored: { notInTemplate: 1, duplicate: 1 },
      findings: [
        { kind: "empty", heading: "Risk" },
        { kind: "empty", heading: "Recommendation" },
      ],
    });
    expect(
      assembleGitHubReviewSections(definition, entries, {
        heading: "unmatched",
        markdown: "Source facts.",
      }),
    ).toEqual({ ok: false, reason: "generated-section-missing" });
    const combined = assembleGitHubReviewSections(definition, entries, {
      heading: "SUMMARY:",
      markdown: "Source facts.",
    });
    expect(combined.ok && combined.markdown).toContain("## Summary\n\nSource facts.");
  });

  it("reports section and body length over the native limit without cutting text", () => {
    const definition = template().template;
    const oversized = assembleGitHubReviewSections(definition, [
      { heading: "Risk", text: "a".repeat(65_537) },
    ]);
    expect(oversized).toEqual({ ok: false, reason: "too-long", count: 65_537, maximum: 65_536 });
    expect(
      assembleGitHubReviewSections(definition, [
        { heading: "Risk", text: "a".repeat(40_000) },
        { heading: "Summary", text: "b".repeat(40_000) },
      ]),
    ).toMatchObject({ ok: false, reason: "too-long", maximum: 65_536 });
  });

  it("counts only visible sections and strips exactly the supplied provenance trailer", () => {
    const definition = template().template;
    const review =
      "## Summary\r\n\r\nVisible\r\n\r\n<!--\r\n## Risk\r\n-->\r\n<pre>\r\n## Risk\r\n</pre>\r\n\r\n## Recommendation";
    for (const trailer of [
      "Review provenance | Prepared with Keiko",
      "Review provenance | Team Review | Prepared with Keiko",
    ]) {
      expect(checkGitHubReviewTemplate(definition, review + "\r\n\r\n" + trailer, trailer)).toEqual(
        [
          { kind: "missing", heading: "Risk" },
          { kind: "empty", heading: "Recommendation" },
        ],
      );
      expect(
        checkGitHubReviewTemplate(definition, review + "\r\n\r\n" + trailer, "another trailer"),
      ).toEqual([{ kind: "missing", heading: "Risk" }]);
    }
    expect(checkGitHubReviewTemplate(definition, "a".repeat((1 << 20) + 1))).toEqual([
      { kind: "review-incomplete" },
    ]);
    const findings = checkGitHubReviewTemplate(definition, "## " + "x".repeat(999));
    expect(findings.at(-1)).toEqual({ kind: "unexpected", heading: "x".repeat(120) });
  });

  it.each(["div", "table", "details"])(
    "resumes reading after a blank in an HTML %s block",
    (tag) => {
      const review = [
        "## Summary",
        "Visible.",
        "",
        "<" + tag + ">",
        "",
        "## Risk",
        "A risk.",
        "",
        "## Recommendation",
        "Proceed.",
      ].join("\n");
      const headings = Lexer.lex(review, { gfm: true }).filter(({ type }) => type === "heading");
      expect(headings).toHaveLength(3);
      expect(checkGitHubReviewTemplate(template().template, review)).toEqual([]);
    },
  );

  it.each([
    "<section>\n## Risk\nHidden heading.",
    '<span title="a > b">\n## Risk\n</span>',
    "Risk\n\t---",
    "Risk\n---\u00a0",
  ])("excludes %j from the canonical heading sequence", (inside) => {
    const review = "## Summary\n\nVisible.\n\n" + inside + "\n\n## Recommendation\n\nProceed.";
    const headings = Lexer.lex(review, { gfm: true }).filter(({ type }) => type === "heading");
    expect(headings).toHaveLength(2);
    expect(checkGitHubReviewTemplate(template().template, review)).toEqual([
      { kind: "missing", heading: "Risk" },
    ]);
  });

  it.each(["pre", "script", "style", "textarea"])(
    "keeps a raw %s block open after a blank line",
    (tag) => {
      const review = `## Summary\n\nVisible.\n\n<${tag}>\n\n## Risk\nHidden.\n</${tag}>\n\n## Recommendation\nProceed.`;
      expect(checkGitHubReviewTemplate(template().template, review)).toEqual([
        { kind: "missing", heading: "Risk" },
      ]);
    },
  );

  it("does not start an inline HTML tag block in an open Markdown paragraph", () => {
    const review =
      "## Summary\n\nVisible.\n<span>\n## Risk\n\nObserved.\n\n## Recommendation\n\nProceed.";
    const headings = Lexer.lex(review, { gfm: true }).filter(({ type }) => type === "heading");
    expect(headings).toHaveLength(3);
    expect(checkGitHubReviewTemplate(template().template, review)).toEqual([]);
  });

  it("counts visible HTML, ignores an HTML comment, and compares the complete heading", () => {
    const heading = `Summary${" ".repeat(220)}Appendix`;
    const definition = { sections: [{ heading, guidance: "" }] };
    expect(
      checkGitHubReviewTemplate(definition, `## ${heading}\n<div><!-- hidden -->Reviewed.</div>`),
    ).toEqual([]);
    expect(
      checkGitHubReviewTemplate(definition, `## ${heading}\n<div><!-- hidden --></div>`),
    ).toEqual([{ kind: "empty", heading }]);
  });

  it("keeps an opaque HTML-only section unproven", () => {
    const definition = { sections: [{ heading: "Summary", guidance: "" }] };
    expect(
      checkGitHubReviewTemplate(definition, "## Summary\n\n<div hidden>Private note.</div>"),
    ).toEqual([{ kind: "empty", heading: "Summary" }]);
  });

  it.each(["**TODO**", "_TBD_", "~~TBA~~", "[TODO](https://example.com)"])(
    "recognizes the rendered placeholder %j",
    (placeholder) => {
      const definition = { sections: [{ heading: "Summary", guidance: "" }] };
      expect(checkGitHubReviewTemplate(definition, `## Summary\n\n${placeholder}`)).toEqual([
        { kind: "empty", heading: "Summary" },
      ]);
    },
  );

  it("bounds the Markdown lexer at the GitHub review character limit", () => {
    const definition = { sections: [{ heading: "Summary", guidance: "" }] };
    const prefix = "## Summary\n\n";
    const atLimit = prefix + "📋".repeat(GITHUB_REVIEW_BODY_MAX - prefix.length);
    expect(checkGitHubReviewTemplate(definition, atLimit)).toEqual([]);
    expect(checkGitHubReviewTemplate(definition, atLimit + "a")).toEqual([
      { kind: "review-incomplete" },
    ]);
  });

  it("scales to a full native review of nested lists, block quotes and an open fence", () => {
    const definition = { sections: [{ heading: "Summary", guidance: "" }] };
    const size = GITHUB_REVIEW_BODY_MAX / SCALING_FACTOR;
    const scaling = measureScaling({
      size,
      maximumSize: size,
      build: (length) => {
        const pattern = "> > - item\n> >   - subitem\n\n";
        const rest = "\n```text\nOpen fence";
        const blocks = pattern.repeat(Math.floor((length - rest.length) / pattern.length));
        return (blocks + rest).padEnd(length, "x");
      },
      run: (text) => checkGitHubReviewTemplate(definition, text),
    });
    expect(scaling.measurable).toBe(true);
    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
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
