import {
  GITHUB_REVIEW_CHECK_CHARS_MAX,
  normalizeGitHubReviewHeading,
  readMarkdownH2Sections,
  type GitHubReviewTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { gitHubReviewProse } from "./reviewProse.js";

export type GitHubReviewTemplateFinding =
  | { readonly kind: "missing" | "empty" | "reordered" | "unexpected"; readonly heading: string }
  | { readonly kind: "review-incomplete" };

function reviewText(review: string, provenance: string | undefined): string {
  const visible = projectGitHubAuthoredText(review, undefined, Number.POSITIVE_INFINITY).text;
  const lines = visible.replaceAll(/\r\n?/gu, "\n").trimEnd().split("\n");
  if (provenance !== undefined && lines.at(-1) === provenance) lines.pop();
  return lines.join("\n");
}

type TemplateSections = Pick<GitHubReviewTemplate, "sections">;
const MAX_FINDINGS = 50;
export const GITHUB_REVIEW_BODY_MAX = 65_536;
const GITHUB_REVIEW_SECTIONS_MAX = 50;

/** Recomputes the advisory check from the review and the exact optional host-owned trailer. */
export function checkGitHubReviewTemplate(
  template: TemplateSections,
  review: string,
  provenance?: string,
): readonly GitHubReviewTemplateFinding[] {
  if (review.length > GITHUB_REVIEW_CHECK_CHARS_MAX) return [{ kind: "review-incomplete" }];
  const expected = new Map(
    template.sections.map(({ heading }) => [normalizeGitHubReviewHeading(heading), heading]),
  );
  const found = new Map<string, boolean>();
  const extra: GitHubReviewTemplateFinding[] = [];
  for (const section of readMarkdownH2Sections(reviewText(review, provenance))) {
    const key = normalizeGitHubReviewHeading(section.heading);
    if (expected.has(key) && !found.has(key)) found.set(key, section.hasContent);
    else if (extra.length < MAX_FINDINGS) {
      extra.push({ kind: "unexpected", heading: section.heading.slice(0, 120) });
    }
  }
  const findings = structureFindings(expected, found);
  if (findings.length + extra.length > MAX_FINDINGS || extra.length === MAX_FINDINGS) {
    return [...findings, ...extra].slice(0, MAX_FINDINGS - 1).concat({ kind: "review-incomplete" });
  }
  return [...findings, ...extra];
}

function structureFindings(
  expected: ReadonlyMap<string, string>,
  found: ReadonlyMap<string, boolean>,
): GitHubReviewTemplateFinding[] {
  const findings: GitHubReviewTemplateFinding[] = [];
  for (const [key, heading] of expected) {
    const present = found.get(key);
    if (present === undefined) findings.push({ kind: "missing", heading });
    else if (!present) findings.push({ kind: "empty", heading });
  }
  const present = [...expected.keys()].filter((key) => found.has(key));
  for (const [index, key] of [...found.keys()].entries()) {
    const heading = expected.get(key);
    if (key !== present[index] && heading !== undefined)
      findings.push({ kind: "reordered", heading });
  }
  return findings;
}

export interface GitHubReviewSectionText {
  readonly heading: string;
  readonly text: string;
}

export type GitHubReviewSections =
  | {
      readonly ok: true;
      readonly markdown: string;
      readonly missing: readonly string[];
      readonly ignored: { readonly notInTemplate: number; readonly duplicate: number };
      readonly findings: readonly GitHubReviewTemplateFinding[];
    }
  | {
      readonly ok: false;
      readonly reason: "too-long" | "too-many-sections";
      readonly count: number;
      readonly maximum: number;
    }
  | { readonly ok: false; readonly reason: "generated-section-missing" };

type AssemblyFailure = Extract<GitHubReviewSections, { ok: false; count: number }>;

function overLimit(text: string): AssemblyFailure | undefined {
  if (text.length <= GITHUB_REVIEW_BODY_MAX) return undefined;
  const count = Array.from(text).length;
  return count <= GITHUB_REVIEW_BODY_MAX
    ? undefined
    : { ok: false, reason: "too-long", count, maximum: GITHUB_REVIEW_BODY_MAX };
}

export function assembleGitHubReviewSections(
  template: TemplateSections,
  entries: readonly GitHubReviewSectionText[],
  generated?: { readonly heading: string; readonly markdown: string },
): GitHubReviewSections {
  if (entries.length > GITHUB_REVIEW_SECTIONS_MAX) {
    return {
      ok: false,
      reason: "too-many-sections",
      count: entries.length,
      maximum: GITHUB_REVIEW_SECTIONS_MAX,
    };
  }
  const expected = new Set(
    template.sections.map(({ heading }) => normalizeGitHubReviewHeading(heading)),
  );
  const generatedKey =
    generated === undefined ? undefined : normalizeGitHubReviewHeading(generated.heading);
  if (generatedKey !== undefined && !expected.has(generatedKey))
    return { ok: false, reason: "generated-section-missing" };
  const parsed = readSectionEntries(expected, entries);
  if ("ok" in parsed) return parsed;
  const { content, ignored } = parsed;
  const markdown = renderReviewDocument(template, content, generatedKey, generated?.markdown ?? "");
  const missing = template.sections
    .filter(({ heading }) => !content.has(normalizeGitHubReviewHeading(heading)))
    .map(({ heading }) => heading);
  return (
    overLimit(markdown) ?? {
      ok: true,
      markdown,
      missing,
      ignored,
      findings: checkGitHubReviewTemplate(template, markdown),
    }
  );
}

function readSectionEntries(
  expected: ReadonlySet<string>,
  entries: readonly GitHubReviewSectionText[],
):
  | AssemblyFailure
  | {
      readonly content: ReadonlyMap<string, string>;
      readonly ignored: { readonly notInTemplate: number; readonly duplicate: number };
    } {
  const content = new Map<string, string>();
  const ignored = { notInTemplate: 0, duplicate: 0 };
  for (const entry of entries) {
    const key = normalizeGitHubReviewHeading(entry.heading);
    if (!expected.has(key)) ignored.notInTemplate += 1;
    else if (content.has(key)) ignored.duplicate += 1;
    else {
      const oversized = overLimit(entry.text);
      if (oversized !== undefined) return oversized;
      content.set(key, gitHubReviewProse(entry.text));
    }
  }
  return { content, ignored };
}

function renderReviewDocument(
  template: TemplateSections,
  content: ReadonlyMap<string, string>,
  generatedKey: string | undefined,
  generated: string,
): string {
  return template.sections
    .map(({ heading }) => {
      const key = normalizeGitHubReviewHeading(heading);
      return [`## ${heading}`, generatedKey === key ? generated : "", content.get(key) ?? ""]
        .filter((part) => part.length > 0)
        .join("\n\n");
    })
    .join("\n\n");
}
