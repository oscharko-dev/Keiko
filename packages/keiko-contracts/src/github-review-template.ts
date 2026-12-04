import { readMarkdownH2Sections } from "./markdown-section-reader.js";
import { isGitHubOwnerAndRepo } from "./github-issue-reference.js";
import {
  MARKDOWN_TEMPLATE_LIMITS,
  MarkdownTemplateReader,
  entryOf,
  frontMatterOf,
  isMarkdownTemplateDocument,
  markdownFenceCloses,
  markdownFenceOpening,
  mentionsMarkdownTemplateMarker,
  normalizeTemplateSectionHeading as normalizeGitHubReviewHeading,
  scanTemplateFrontMatter,
  splitTemplateDocument,
  type MarkdownFence,
  type MarkdownTemplateParseError,
  type RawTemplateEntry,
} from "./markdown-template-format.js";

export {
  DESCRIPTION_CHARS_MAX as GITHUB_REVIEW_CHECK_CHARS_MAX,
  readMarkdownH2Sections,
} from "./markdown-section-reader.js";
export {
  describeMarkdownTemplateParseErrors as describeGitHubTemplateParseErrors,
  type MarkdownTemplateParseError as GitHubTemplateParseError,
} from "./markdown-template-format.js";

export const GITHUB_REVIEW_TEMPLATE_MARKER = "github-review-template";
export const GITHUB_REVIEW_TEMPLATE_DIRECTORY = ".github/review-templates";
const GITHUB_REVIEW_TEMPLATE_VERSION = 1;
const GITHUB_REVIEW_TEMPLATE_BYTES_MAX = 24_000;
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
  readonly provenance: "full" | "disclosure";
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
const HIDDEN_OR_CONTROL =
  /<!--|<\/?(?:details|pre|script|style|textarea)(?=[\s/>])|[\p{Cc}\p{Cs}\u034F\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u206F\u2800\u3164\uFEFF\uFFA0\u{E0000}-\u{E007F}]/iu;
const RAW_HTML_TAG = /^<\/?[a-z][a-z\d-]*(?=[ \t]|\/?>|$)/iu;
const RAW_HTML_DECLARATION = /^(?:<\?|<![a-z]|<!\[CDATA\[)/iu;

/** GitHub repository filters compare case-insensitively. Branch filters are literal Git refs. */
function templateRepository(value: string): boolean {
  const [owner = ""] = value.split("/");
  return (
    isGitHubOwnerAndRepo(value) && !owner.includes("--") && !value.toLowerCase().endsWith(".git")
  );
}

function templateBranch(value: string): boolean {
  return (
    value !== "@" &&
    !/[~^:?*[\\\s]|\.\.|@\{/u.test(value) &&
    !value.endsWith(".") &&
    value
      .split("/")
      .every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

/** A configured directory is a literal path inside the already approved repository. */
export function isGitHubReviewTemplateDirectory(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    value.split("/").every((part) => part !== "." && part !== ".." && /^[a-z\d_.-]+$/iu.test(part))
  );
}

export function isGitHubReviewTemplateDocument(markdown: string): boolean {
  return isMarkdownTemplateDocument(markdown, GITHUB_REVIEW_TEMPLATE_MARKER);
}

export function mentionsGitHubReviewTemplateMarker(markdown: string): boolean {
  return mentionsMarkdownTemplateMarker(markdown, GITHUB_REVIEW_TEMPLATE_MARKER);
}

export { normalizeGitHubReviewHeading };

function invalid(
  errors: MarkdownTemplateParseError[],
  key: string,
  line: number,
  code: MarkdownTemplateParseError["code"] = "invalid-value",
): void {
  errors.push({ code, key, line });
}

function unsafeSectionLine(lines: readonly string[]): number | undefined {
  let fence: MarkdownFence | undefined;
  // Tabs are ordinary indentation in Markdown guidance.
  for (const [index, line] of lines.entries()) {
    if (HIDDEN_OR_CONTROL.test(line.replaceAll("\t", ""))) return index;
    if (fence !== undefined) {
      if (markdownFenceCloses(fence, line)) fence = undefined;
    } else {
      // Templates declare their sections in Markdown. A raw block can swallow a later heading.
      const markup = line.replace(/^ {0,3}/u, "");
      if (RAW_HTML_TAG.test(markup) || RAW_HTML_DECLARATION.test(markup)) return index;
      fence = markdownFenceOpening(line);
    }
  }
  return undefined;
}

function readSections(
  lines: readonly string[],
  start: number,
  errors: MarkdownTemplateParseError[],
): readonly GitHubReviewTemplateSection[] {
  const unsafe = unsafeSectionLine(lines);
  if (unsafe !== undefined) {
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
  const provenance = reader.scalar("provenance", "disclosure".length);
  requireValue(entries, "name", name, (value) => NAME.test(value), reader.errors);
  requireValue(
    entries,
    "version",
    version,
    (value) => value === String(GITHUB_REVIEW_TEMPLATE_VERSION),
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
    (value) => value === "full" || value === "disclosure",
    reader.errors,
  );
  return {
    name: name ?? "",
    version: Number(version),
    language: language === "de" ? "de" : "en",
    provenance: provenance === "disclosure" ? provenance : "full",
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
    repositories: readList(reader, entries, "repositories", templateRepository),
    baseBranches: readList(reader, entries, "baseBranches", templateBranch),
    labels: readList(reader, entries, "labels", (value) => value.trim().length > 0),
    sections,
    summarySection: summarySection ?? "",
  };
}

/** Parses the same template for the personal skill library and a committed repository revision. */
export function parseGitHubReviewTemplate(markdown: string): GitHubReviewTemplateParseResult {
  if (new TextEncoder().encode(markdown).byteLength > GITHUB_REVIEW_TEMPLATE_BYTES_MAX) {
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
