import { Lexer, type Token, type Tokens } from "marked";
import {
  GITHUB_REVIEW_BODY_MAX,
  isGitHubReviewBody,
  normalizeGitHubReviewHeading,
  type GitHubReviewTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { gitHubReviewProse } from "./reviewProse.js";

export type GitHubReviewTemplateFinding =
  | { readonly kind: "missing" | "empty" | "reordered" | "unexpected"; readonly heading: string }
  | { readonly kind: "review-incomplete" };

/** The fixed grammar of the host-owned trailer that ends every published review. */
const PROVENANCE_PREFIX = "Review provenance | ";

function reviewText(review: string, provenance: string | undefined): string {
  const lines = review.replaceAll(/\r\n?/gu, "\n").trimEnd().split("\n");
  const last = lines.at(-1) ?? "";
  // An audit of published text has only that text: the trailer is recognized by its grammar.
  const trailer =
    provenance === undefined ? last.startsWith(PROVENANCE_PREFIX) : last === provenance;
  if (trailer) lines.pop();
  return lines.join("\n");
}

interface ReviewSection {
  readonly heading: string;
  hasContent: boolean;
}

function isHeading(token: Token): token is Tokens.Heading {
  return token.type === "heading";
}

function visibleText(text: string): string {
  return projectGitHubAuthoredText(text, undefined, Number.POSITIVE_INFINITY).text;
}

const PLACEHOLDERS = new Set(["", "tbd", "tba", "todo", "...", "…", "-"]);

function renderedText(token: Token): string {
  if (token.type === "html") return "";
  if (token.type === "br") return "\n";
  if ("tokens" in token && Array.isArray(token.tokens))
    return token.tokens.map(renderedText).join("");
  return "text" in token && typeof token.text === "string" ? token.text : token.raw;
}

function hasReviewContent(token: Token): boolean {
  if (token.type === "space" || token.type === "def" || token.type === "hr") return false;
  // Only an attribute-free container around projected plain text establishes visible HTML prose.
  const prose =
    token.type === "html"
      ? /^<(div|p)>([^<>&]*)<\/\1>$/iu.exec(visibleText(token.raw).trim())?.[2]
      : visibleText(renderedText(token));
  return prose?.split("\n").some((line) => !PLACEHOLDERS.has(line.trim().toLowerCase())) === true;
}

/** GitHub's block grammar determines the heading boundaries. Only the advisory sees these tokens. */
function publishedSections(tokens: readonly Token[]): readonly ReviewSection[] {
  const sections: ReviewSection[] = [];
  let open: ReviewSection | undefined;
  for (const token of tokens) {
    if (isHeading(token) && token.depth <= 2) {
      open =
        token.depth === 2 ? { heading: visibleText(token.text), hasContent: false } : undefined;
      if (open !== undefined) sections.push(open);
    } else if (open !== undefined && !open.hasContent) {
      open.hasContent = hasReviewContent(token);
    }
  }
  return sections;
}

function readPublishedSections(markdown: string): readonly ReviewSection[] | undefined {
  try {
    return publishedSections(Lexer.lex(markdown, { gfm: true }));
  } catch (error) {
    // Extremely nested Markdown can exceed the parser's stack. The check is advisory.
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

type TemplateSections = Pick<GitHubReviewTemplate, "sections">;
/** Bounds the advisory and leaves space in its result for a visible incomplete marker. */
export const GITHUB_REVIEW_FINDINGS_MAX = 50;

/**
 * Recomputes the advisory check from a review. With `provenance` only that exact trailer is removed;
 * without it, published text is audited on its own and its trailing provenance line is ignored.
 */
export function checkGitHubReviewTemplate(
  template: TemplateSections,
  review: string,
  provenance?: string,
): readonly GitHubReviewTemplateFinding[] {
  if (review.length > GITHUB_REVIEW_BODY_MAX && !isGitHubReviewBody(review))
    return [{ kind: "review-incomplete" }];
  const sections = readPublishedSections(reviewText(review, provenance));
  if (sections === undefined) return [{ kind: "review-incomplete" }];
  const expected = new Map(
    template.sections.map(({ heading }) => [normalizeGitHubReviewHeading(heading), heading]),
  );
  const found = new Map<string, boolean>();
  const extra: GitHubReviewTemplateFinding[] = [];
  for (const section of sections) {
    const key = normalizeGitHubReviewHeading(section.heading);
    if (expected.has(key) && !found.has(key)) found.set(key, section.hasContent);
    else if (extra.length < GITHUB_REVIEW_FINDINGS_MAX) {
      extra.push({ kind: "unexpected", heading: section.heading.slice(0, 120) });
    }
  }
  const findings = structureFindings(expected, found);
  if (
    findings.length + extra.length > GITHUB_REVIEW_FINDINGS_MAX ||
    extra.length === GITHUB_REVIEW_FINDINGS_MAX
  ) {
    return [...findings, ...extra]
      .slice(0, GITHUB_REVIEW_FINDINGS_MAX - 1)
      .concat({ kind: "review-incomplete" });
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
      readonly reason: "too-long";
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

interface GeneratedReviewSection {
  readonly heading: string;
  readonly markdown: string;
  readonly replaceAuthored?: true;
}

export function assembleGitHubReviewSections(
  template: TemplateSections,
  entries: readonly GitHubReviewSectionText[],
  generated?: GeneratedReviewSection,
  additional?: GeneratedReviewSection,
): GitHubReviewSections {
  const expected = new Set(
    template.sections.map(({ heading }) => normalizeGitHubReviewHeading(heading)),
  );
  const generatedSections = new Map(
    [generated, additional]
      .filter((entry) => entry !== undefined)
      .map((entry) => [normalizeGitHubReviewHeading(entry.heading), entry]),
  );
  for (const key of generatedSections.keys())
    if (!expected.has(key)) return { ok: false, reason: "generated-section-missing" };
  const parsed = readSectionEntries(expected, entries);
  if ("ok" in parsed) return parsed;
  const { content, ignored } = parsed;
  const markdown = renderReviewDocument(template, content, generatedSections);
  const missing = template.sections
    .filter(({ heading }) => {
      const key = normalizeGitHubReviewHeading(heading);
      return !content.has(key) && generatedSections.get(key)?.replaceAuthored !== true;
    })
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
  generated: ReadonlyMap<string, GeneratedReviewSection>,
): string {
  return template.sections
    .map(({ heading }) => {
      const key = normalizeGitHubReviewHeading(heading);
      const section = generated.get(key);
      const authored = section?.replaceAuthored === true ? "" : (content.get(key) ?? "");
      return ["## " + heading, section?.markdown ?? "", authored]
        .filter((part) => part.length > 0)
        .join("\n\n");
    })
    .join("\n\n");
}
