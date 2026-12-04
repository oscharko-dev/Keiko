import {
  normalizeGitHubReviewHeading,
  readMarkdownH2Sections,
  type GitHubReviewTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { projectGitHubAuthoredText } from "./authoredText.js";

export interface GitHubReviewTemplateFinding {
  readonly kind: "missing" | "empty" | "reordered" | "unexpected";
  readonly heading: string;
}

/** Fixed grammar for the visible provenance line at the end of a published review. */
export const GITHUB_REVIEW_PROVENANCE_PREFIX = "Review provenance | ";

function reviewText(review: string): string {
  const lines = review.replaceAll(/\r\n?/gu, "\n").trimEnd().split("\n");
  if (lines.at(-1)?.startsWith(GITHUB_REVIEW_PROVENANCE_PREFIX) === true) lines.pop();
  return lines.join("\n");
}

type TemplateSections = Pick<GitHubReviewTemplate, "sections">;

/** Recomputes the advisory check from the review, including a review read back from GitHub. */
export function checkGitHubReviewTemplate(
  template: TemplateSections,
  review: string,
): readonly GitHubReviewTemplateFinding[] {
  const expected = new Map(
    template.sections.map(({ heading }) => [normalizeGitHubReviewHeading(heading), heading]),
  );
  const found = new Map<string, { heading: string; hasContent: boolean }>();
  const extra: GitHubReviewTemplateFinding[] = [];
  for (const section of readMarkdownH2Sections(reviewText(review))) {
    const key = normalizeGitHubReviewHeading(section.heading);
    if (expected.has(key) && !found.has(key)) found.set(key, section);
    else extra.push({ kind: "unexpected", heading: section.heading });
  }
  const findings: GitHubReviewTemplateFinding[] = [];
  for (const [key, heading] of expected) {
    const section = found.get(key);
    if (section === undefined) findings.push({ kind: "missing", heading });
    else if (!section.hasContent) findings.push({ kind: "empty", heading });
  }
  const expectedPresent = [...expected.keys()].filter((key) => found.has(key));
  for (const [index, [key, section]] of [...found].entries()) {
    if (key !== expectedPresent[index])
      findings.push({ kind: "reordered", heading: section.heading });
  }
  return [...findings, ...extra];
}

export interface GitHubReviewSectionText {
  readonly heading: string;
  readonly text: string;
}

/** Model prose is inserted as visible text. The composer supplies Markdown structure and links. */
export function gitHubReviewProse(prose: string): string {
  const visible = projectGitHubAuthoredText(prose, undefined, Number.POSITIVE_INFINITY).text;
  return visible
    .replaceAll(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) =>
      line
        .trimStart()
        .replaceAll(/[\\`*_[\]<>!&#~=]/gu, String.raw`\$&`)
        .replace(/^(-{3,})\s*$/u, String.raw`\$1`),
    )
    .join("\n")
    .trim();
}

/** A trusted host can add its generated facts or provenance without expanding the tool schema. */
export interface GitHubReviewSections {
  readonly markdown: string;
  readonly unknown: readonly string[];
}

export function assembleGitHubReviewSections(
  template: TemplateSections,
  entries: readonly GitHubReviewSectionText[],
  generated?: { readonly heading: string; readonly markdown: string },
): GitHubReviewSections {
  const expected = new Set(
    template.sections.map(({ heading }) => normalizeGitHubReviewHeading(heading)),
  );
  const content = new Map<string, string>();
  const unknown: string[] = [];
  for (const entry of entries) {
    const key = normalizeGitHubReviewHeading(entry.heading);
    if (!expected.has(key) || content.has(key)) unknown.push(entry.heading);
    else content.set(key, gitHubReviewProse(entry.text));
  }
  const markdown = template.sections.map(({ heading }) => {
    const text = content.get(normalizeGitHubReviewHeading(heading)) ?? "";
    const facts = generated?.heading === heading ? generated.markdown : "";
    return [`## ${heading}`, facts, text].filter((part) => part.length > 0).join("\n\n");
  });
  return { markdown: markdown.join("\n\n"), unknown };
}
