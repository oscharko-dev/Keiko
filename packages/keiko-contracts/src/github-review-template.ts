import { readMarkdownH2Sections } from "./jira-description-sections.js";
import { MARKDOWN_SKILL_LIMITS } from "./markdown-skills.js";
import {
  MARKDOWN_TEMPLATE_LIMITS,
  MarkdownTemplateReader,
  entryOf,
  frontMatterOf,
  isMarkdownTemplateDocument,
  mentionsMarkdownTemplateMarker,
  normalizeTemplateSectionHeading as normalizeGitHubReviewHeading,
  scanTemplateFrontMatter,
  splitTemplateDocument,
  type MarkdownTemplateParseError,
  type RawTemplateEntry,
} from "./markdown-template-format.js";

export { readMarkdownH2Sections } from "./jira-description-sections.js";
export {
  describeMarkdownTemplateParseErrors as describeGitHubTemplateParseErrors,
  type MarkdownTemplateParseError as GitHubTemplateParseError,
} from "./markdown-template-format.js";

export const GITHUB_REVIEW_TEMPLATE_MARKER = "github-review-template";
export const GITHUB_REVIEW_TEMPLATE_DIRECTORY = ".github/review-templates";
export const GITHUB_REVIEW_LANGUAGES = ["en", "de"] as const;
export type GitHubReviewLanguage = (typeof GITHUB_REVIEW_LANGUAGES)[number];

export interface GitHubReviewTemplateSection {
  readonly heading: string;
  readonly guidance: string;
}

export interface GitHubReviewTemplate {
  readonly name: string;
  readonly version: number;
  readonly language: GitHubReviewLanguage;
  readonly repositories: readonly string[];
  readonly baseBranches: readonly string[];
  readonly labels: readonly string[];
  readonly sections: readonly GitHubReviewTemplateSection[];
  readonly summarySection: string;
  readonly provenance: "full" | "template" | "none";
}

export type GitHubReviewTemplateParseResult =
  | { readonly ok: true; readonly template: GitHubReviewTemplate }
  | { readonly ok: false; readonly errors: readonly MarkdownTemplateParseError[] };

const REQUIRED_KEY_NAMES = ["keiko", "name", "version", "language"] as const;
const REQUIRED_KEYS: ReadonlySet<string> = new Set(REQUIRED_KEY_NAMES);
const KEYS = [
  ...REQUIRED_KEY_NAMES,
  "repositories",
  "baseBranches",
  "labels",
  "summarySection",
  "provenance",
] as const;
type TemplateKey = (typeof KEYS)[number];
const KEY_SET: ReadonlySet<string> = new Set(KEYS);
const HEADING = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .,:()/'’+&-]*$/u;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u;
const REPOSITORY = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/iu;
const HIDDEN_OR_CONTROL = /<(?:!--|\/?[a-z])|[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/iu;

export function isGitHubReviewTemplateDocument(markdown: string): boolean {
  return isMarkdownTemplateDocument(markdown, GITHUB_REVIEW_TEMPLATE_MARKER);
}

export function mentionsGitHubReviewTemplateMarker(markdown: string): boolean {
  return mentionsMarkdownTemplateMarker(markdown, GITHUB_REVIEW_TEMPLATE_MARKER);
}

export { normalizeTemplateSectionHeading as normalizeGitHubReviewHeading } from "./markdown-template-format.js";

function invalid(
  errors: MarkdownTemplateParseError[],
  key: string,
  line: number,
  code: MarkdownTemplateParseError["code"] = "invalid-value",
): void {
  errors.push({ code, key, line });
}

function readSections(
  lines: readonly string[],
  start: number,
  errors: MarkdownTemplateParseError[],
): readonly GitHubReviewTemplateSection[] {
  const unsafe = lines.findIndex((line) => HIDDEN_OR_CONTROL.test(line.replaceAll("\t", "")));
  if (unsafe >= 0) {
    invalid(errors, "sections", start + unsafe + 1, "unsafe-pattern");
    return [];
  }
  const sections = readMarkdownH2Sections(lines.join("\n"));
  if (sections.length === 0) invalid(errors, "sections", start + 1, "no-rules");
  if (sections.length > MARKDOWN_TEMPLATE_LIMITS.sections) {
    invalid(errors, "sections", start + 1, "limit-exceeded");
    return [];
  }
  const seen = new Set<string>();
  return sections.map(({ heading, text, line }) => {
    const key = normalizeGitHubReviewHeading(heading);
    if (
      !HEADING.test(heading) ||
      heading.length > MARKDOWN_TEMPLATE_LIMITS.textChars ||
      seen.has(key)
    ) {
      invalid(errors, "sections", start + line);
    }
    seen.add(key);
    return { heading, guidance: text };
  });
}

function readList(
  reader: MarkdownTemplateReader<TemplateKey>,
  entries: readonly RawTemplateEntry[],
  key: "repositories" | "baseBranches" | "labels",
  valid: (value: string) => boolean,
): readonly string[] {
  const values = reader.list(
    key,
    MARKDOWN_TEMPLATE_LIMITS.listItems,
    MARKDOWN_TEMPLATE_LIMITS.keyChars,
  );
  if (values.some((value) => !valid(value) || HIDDEN_OR_CONTROL.test(value))) {
    invalid(reader.errors, key, entryOf(entries, key)?.line ?? 1);
  }
  return values;
}

function requireValue(
  entries: readonly RawTemplateEntry[],
  key: TemplateKey,
  value: string | undefined,
  valid: (value: string) => boolean,
  errors: MarkdownTemplateParseError[],
): void {
  const entry = entryOf(entries, key);
  if (entry === undefined && REQUIRED_KEYS.has(key)) {
    invalid(errors, key, 1, "missing-key");
  } else if (value !== undefined && !valid(value)) {
    invalid(errors, key, entry?.line ?? 1);
  }
}

function readHeader(
  entries: readonly RawTemplateEntry[],
  reader: MarkdownTemplateReader<TemplateKey>,
): Pick<GitHubReviewTemplate, "name" | "version" | "language" | "provenance"> {
  const name = reader.scalar("name", MARKDOWN_TEMPLATE_LIMITS.textChars);
  const version = reader.scalar("version", 8);
  const language = reader.scalar("language", 2);
  const provenance = reader.scalar("provenance", 8);
  requireValue(entries, "name", name, (value) => NAME.test(value), reader.errors);
  requireValue(
    entries,
    "version",
    version,
    (value) => /^[1-9]\d{0,7}$/u.test(value),
    reader.errors,
  );
  requireValue(
    entries,
    "language",
    language,
    (value) => value === "en" || value === "de",
    reader.errors,
  );
  requireValue(
    entries,
    "keiko",
    reader.scalar("keiko", 64),
    (value) => value === GITHUB_REVIEW_TEMPLATE_MARKER,
    reader.errors,
  );
  requireValue(
    entries,
    "provenance",
    provenance,
    (value) => value === "full" || value === "template" || value === "none",
    reader.errors,
  );
  return {
    name: name ?? "",
    version: Number(version),
    language: language === "de" ? "de" : "en",
    provenance: provenance === "none" || provenance === "template" ? provenance : "full",
  };
}

function summaryHeading(
  sections: readonly GitHubReviewTemplateSection[],
  language: GitHubReviewLanguage,
  desired: string | undefined,
): string | undefined {
  const key = normalizeGitHubReviewHeading(
    desired ?? (language === "de" ? "Zusammenfassung" : "Summary"),
  );
  const matched = sections.find(({ heading }) => normalizeGitHubReviewHeading(heading) === key);
  return matched?.heading ?? (desired === undefined ? sections[0]?.heading : undefined);
}

function readTemplate(
  entries: readonly RawTemplateEntry[],
  sections: readonly GitHubReviewTemplateSection[],
  reader: MarkdownTemplateReader<TemplateKey>,
): GitHubReviewTemplate {
  const header = readHeader(entries, reader);
  const desired = reader.scalar("summarySection", MARKDOWN_TEMPLATE_LIMITS.textChars);
  const summarySection = summaryHeading(sections, header.language, desired);
  if (desired !== undefined && summarySection === undefined) {
    invalid(reader.errors, "summarySection", entryOf(entries, "summarySection")?.line ?? 1);
  }
  return {
    ...header,
    repositories: readList(reader, entries, "repositories", (value) => REPOSITORY.test(value)),
    baseBranches: readList(
      reader,
      entries,
      "baseBranches",
      (value) => value.trim() === value && !/\s/u.test(value),
    ),
    labels: readList(reader, entries, "labels", (value) => value.trim().length > 0),
    sections,
    summarySection: summarySection ?? "",
  };
}

/** Parses the same template for the personal skill library and a committed repository revision. */
export function parseGitHubReviewTemplate(markdown: string): GitHubReviewTemplateParseResult {
  if (new TextEncoder().encode(markdown).byteLength > MARKDOWN_SKILL_LIMITS.importBytes) {
    return { ok: false, errors: [{ code: "limit-exceeded", key: "template", line: 1 }] };
  }
  const lines = splitTemplateDocument(markdown);
  const front = frontMatterOf(lines);
  if (front.kind === "none")
    return { ok: false, errors: [{ code: "not-a-template", key: "keiko", line: 1 }] };
  if (front.kind === "open")
    return { ok: false, errors: [{ code: "front-matter-unterminated", key: "keiko", line: 1 }] };
  const scan = scanTemplateFrontMatter(front.lines, KEY_SET);
  const reader = new MarkdownTemplateReader<TemplateKey>(scan.entries);
  const sections = readSections(lines.slice(front.bodyStart), front.bodyStart, scan.errors);
  const template = readTemplate(scan.entries, sections, reader);
  const errors = [...scan.errors, ...reader.errors].slice(0, MARKDOWN_TEMPLATE_LIMITS.errors);
  return errors.length === 0 ? { ok: true, template } : { ok: false, errors };
}
