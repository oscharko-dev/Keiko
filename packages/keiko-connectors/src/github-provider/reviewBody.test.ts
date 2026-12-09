import { expect, it } from "vitest";
import {
  parseGitHubReviewTemplate,
  readMarkdownH2Sections,
  GITHUB_REVIEW_INLINE_MAX,
  isGitHubReviewConfirmation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { checkGitHubReviewTemplate } from "./reviewTemplateCheck.js";
import { gitHubReviewContentDigest, gitHubReviewReplyBody, reviewDraftBody } from "./reviewBody.js";
import type { GitHubReviewFacts } from "./reviewFacts.js";

const REPOSITORY = { id: 8, owner: "team", name: "product" };
const HEAD = "a".repeat(40);
const REVISION = "b".repeat(40);
const HREF = "https://github.com/team/product/pull/2/files#diff-synthetic";
const FACTS: GitHubReviewFacts = {
  url: "https://github.com/team/product/pull/2",
  head: HEAD,
  fileCount: 1,
  additions: 2,
  deletions: 1,
  areas: [{ name: "src", files: 1 }],
  checkCounts: { passed: 1, failed: 0, pending: 0, skipped: 0, unknown: 0 },
  threads: { open: 0, resolved: 0 },
  decisions: {
    approved: 0,
    changesRequested: 0,
    approvedEarlier: 0,
    changesRequestedEarlier: 0,
    outsideApproved: 0,
    outsideChangesRequested: 0,
  },
  evidence: [{ id: "file-synthetic", label: "src/main.ts", href: HREF }],
  gaps: {},
};
const OPTIONS = { facts: FACTS, head: HEAD, language: "en" } as const;
const INPUT = { sections: [], risks: [], comments: [] } as const;

it("stages and confirms sixty inline comments, with a specific refusal for the protective cap", () => {
  const comments = Array.from({ length: GITHUB_REVIEW_INLINE_MAX + 1 }, (_, index) => ({
    path: "src/main.ts",
    line: index + 1,
    side: "RIGHT" as const,
    body: "Synthetic comment",
  }));
  const input = { ...INPUT, summary: "Review the affected file." };
  const draft = reviewDraftBody({
    ...OPTIONS,
    input: { ...input, comments: comments.slice(0, 60) },
  });
  if ("reason" in draft) throw new Error("Could not stage the review");
  expect(draft.comments).toEqual(comments.slice(0, 60));
  expect(
    isGitHubReviewConfirmation({
      repository: "team/product",
      repositoryId: 8,
      number: 2,
      head: HEAD,
      event: "COMMENT",
      body: draft.body,
      digest: "a".repeat(64),
      comments: draft.comments,
    }),
  ).toBe(true);
  expect(reviewDraftBody({ ...OPTIONS, input: { ...input, comments } })).toEqual({
    reason: "keiko-limit",
  });
});

it("stages and confirms a review above the former 512-comment limit", () => {
  const comments = Array.from({ length: 513 }, (_, index) => ({
    path: "src/main.ts",
    line: index + 1,
    side: "RIGHT" as const,
    body: "Synthetic comment",
  }));
  const draft = reviewDraftBody({
    ...OPTIONS,
    input: { ...INPUT, summary: "Review the affected file.", comments },
  });
  if ("reason" in draft) throw new Error(`Refused: ${draft.reason}`);
  expect(draft.comments).toHaveLength(513);
});

function template(
  provenance?: "disclosure",
): NonNullable<Parameters<typeof reviewDraftBody>[0]["template"]> {
  const parsed = parseGitHubReviewTemplate(
    [
      "---",
      "keiko: github-review-template",
      "name: Change Review",
      "version: 1",
      "language: en",
      "summarySection: Summary",
      ...(provenance === undefined ? [] : ["provenance: disclosure"]),
      "---",
      "## Summary",
      "Review the change.",
      "## Risks",
      "Describe verified risks.",
    ].join("\n"),
  );
  if (!parsed.ok) throw new Error("Missing synthetic template");
  return {
    template: parsed.template,
    source: { kind: "repository", repository: REPOSITORY, commit: REVISION, path: "review.md" },
  };
}

it("keeps verified risk links, records omitted inputs and recomputes the exact published checklist", () => {
  const selected = template();
  const result = reviewDraftBody({
    ...OPTIONS,
    template: selected,
    input: {
      ...INPUT,
      summary: "Review these changes.",
      details: "Unplaced freeform details.",
      sections: [
        { heading: "Risks", text: "" },
        { heading: "Risks", text: "Duplicate" },
        { heading: "Unrecognized", text: "Unplaced section" },
      ],
      risks: [
        { text: "Linked risk.", evidence: ["file-synthetic"] },
        { text: "Unsupported risk.", evidence: ["missing-id", "https://example.invalid/"] },
        { text: "The path src/other.ts is unverified.", evidence: ["file-synthetic"] },
      ],
    },
  });
  if ("reason" in result) throw new Error(result.reason);
  expect(result.body).toContain(`Linked risk. ([src/main.ts](${HREF}))`);
  const sections = readMarkdownH2Sections(result.body);
  expect(sections.find(({ heading }) => heading === "Summary")?.text).not.toContain("Linked risk.");
  expect(sections.find(({ heading }) => heading === "Risks")?.text).toContain("Linked risk.");
  expect(result.body).toContain("- Changed files:");
  expect(result.body).toContain("\n- Checks are green");
  expect(result.body).not.toContain("Unsupported risk.");
  expect(result.body).not.toContain("src/other.ts");
  expect(result.body).not.toContain("Unplaced");
  expect(result).toMatchObject({
    omittedRisks: 2,
    omitted: {
      untemplatedSections: 0,
      templatedDetails: 1,
      unknownSections: 1,
      duplicateSections: 1,
    },
  });
  expect(readMarkdownH2Sections(result.body).map(({ heading }) => heading)).toEqual([
    "Summary",
    "Risks",
  ]);
  expect(result.provenance).toContain(
    `Template Change Review v1 | Template revision ${REVISION} | Head ${HEAD}`,
  );
  expect(result.provenance.endsWith("Prepared with Keiko")).toBe(true);
  expect(checkGitHubReviewTemplate(selected.template, result.body, result.provenance)).toEqual(
    result.findings,
  );
});

it("withholds a risk that names a changed file by its basename without linking that file", () => {
  const facts: GitHubReviewFacts = {
    ...FACTS,
    evidence: [
      ...FACTS.evidence,
      { id: "run-1", label: "Build", href: "https://github.com/team/product/pull/2/checks" },
    ],
  };
  const result = reviewDraftBody({
    ...OPTIONS,
    facts,
    input: {
      ...INPUT,
      summary: "Synthetic change.",
      risks: [
        { text: "main.ts breaks the build.", evidence: ["run-1"] },
        { text: "The change in main.ts is untested.", evidence: ["file-synthetic"] },
        { text: "The Build check fails.", evidence: ["run-1"] },
      ],
    },
  });
  if ("reason" in result) throw new Error(result.reason);
  expect(result.omittedRisks).toBe(1);
  expect(result.body).not.toContain("main.ts breaks the build.");
  expect(result.body).toContain(`The change in main.ts is untested. ([src/main.ts](${HREF}))`);
  expect(result.body).toContain("The Build check fails.");
});

it("recomputes the recorded check from the published text alone", () => {
  const selected = template();
  const result = reviewDraftBody({
    ...OPTIONS,
    template: selected,
    input: { ...INPUT, summary: "Synthetic change." },
  });
  if ("reason" in result) throw new Error(result.reason);
  expect(result.findings).toEqual([{ kind: "empty", heading: "Risks" }]);
  expect(result.provenance).toContain("| Check advisory 1 |");
  expect(result.body.endsWith(result.provenance)).toBe(true);
  // An audit has only the text GitHub returns, with CRLF line ends and no trailer argument.
  const published = result.body.replaceAll("\n", "\r\n");
  expect(checkGitHubReviewTemplate(selected.template, published)).toEqual(result.findings);
  const conforming = reviewDraftBody({
    ...OPTIONS,
    template: selected,
    input: {
      ...INPUT,
      summary: "Synthetic change.",
      sections: [{ heading: "Risks", text: "None found." }],
    },
  });
  if ("reason" in conforming) throw new Error(conforming.reason);
  expect(conforming.provenance).toContain("| Check conforms |");
  expect(checkGitHubReviewTemplate(selected.template, conforming.body)).toEqual([]);
});

it.each(["Move C:\\new\\node_modules", "Path `C:\\new\\node_modules`", "Line one\nLine two"])(
  "keeps literal paths and real newlines in %j",
  (summary) => {
    const result = reviewDraftBody({
      ...OPTIONS,
      input: { ...INPUT, summary, sections: [{ heading: "Extra", text: "Unplaced" }] },
    });
    expect(result).toMatchObject({ omitted: { untemplatedSections: 1 } });
  },
);

it("refuses a document supplied only with escaped breaks and preserves the fixed disclosure", () => {
  expect(
    reviewDraftBody({
      ...OPTIONS,
      input: { ...INPUT, summary: "Line one\\nLine two\\nLine three" },
    }),
  ).toEqual({ reason: "escaped-line-breaks" });
  const result = reviewDraftBody({
    ...OPTIONS,
    template: template("disclosure"),
    input: { ...INPUT, summary: "Synthetic change." },
  });
  expect(result).toMatchObject({
    provenance: `Review provenance | Head ${HEAD} | Prepared with Keiko`,
  });
  expect(gitHubReviewReplyBody("Clear response.")).toBe("Clear response.\n\nPrepared with Keiko");
  expect(
    reviewDraftBody({
      ...OPTIONS,
      input: { ...INPUT, summary: "x".repeat(65_537) },
    }),
  ).toEqual({ reason: "too-long" });
});

it("commits to the start of a multi-line comment in the content digest", () => {
  const single = { path: "a.ts", line: 9, side: "RIGHT", body: "Remark." } as const;
  const ranged = { ...single, startLine: 4, startSide: "RIGHT" } as const;
  const moved = { ...single, startLine: 5, startSide: "RIGHT" } as const;
  const otherSide = { ...single, startLine: 4, startSide: "LEFT" } as const;
  const digests = [single, ranged, moved, otherSide].map((comment) =>
    gitHubReviewContentDigest("Body.", [comment]),
  );
  expect(new Set(digests).size).toBe(4);
  expect(gitHubReviewContentDigest("Body.", [single])).toBe(
    gitHubReviewContentDigest("Body.", [{ ...single }]),
  );
});
