/**
 * Reads bounded heading structure from Markdown and native Jira wiki descriptions.
 * Strict GitHub templates retain the source heading within the document bound.
 * A heading owns its subsections until the next heading at the same or shallower level.
 * Markdown fences and Jira macros use the delimiter rules of their declared syntax.
 */
import {
  markdownFenceCloses,
  markdownFenceOpening,
  type MarkdownFence,
} from "./markdown-template-format.js";

export const JIRA_HEADING_LINE_CHARS_MAX = 512;
export const JIRA_HEADING_TITLE_CHARS_MAX = 200;
export const DESCRIPTION_CHARS_MAX = 1 << 20;
const PLACEHOLDERS: ReadonlySet<string> = new Set(["tbd", "tba", "todo", "...", "…", "-"]);

export interface JiraDescriptionSection {
  /** 1 to 6, as written. */
  readonly level: number;
  /** The heading text as written, trimmed. */
  readonly title: string;
  /** The section, its subsections included, holds a line that is not blank or a placeholder. */
  readonly hasContent: boolean;
}

interface Heading {
  readonly level: number;
  readonly title: string;
  readonly syntax: "atx" | "setext" | "wiki";
}
export interface HeadingSpan extends Heading {
  readonly startLine: number;
  readonly endLine: number;
}
export type Fence = MarkdownFence | "code" | "noformat" | undefined;
type SectionSyntax = "markdown" | "jira-wiki" | "github-markdown";

export function leadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line.codePointAt(count) === 32) count += 1;
  return count;
}

/** The closing run of an ATX heading counts only after a blank (or as the whole text). */
function withoutClosingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.codePointAt(end - 1) === 35) end -= 1;
  if (end === text.length) return text;
  const before = text.charAt(end - 1);
  return end === 0 || before === " " || before === "\t" ? text.slice(0, end).trim() : text;
}

/** `# Title`, `## Title ##`: one to six hashes, then a blank, then text. */
function atxHeading(line: string, allowEmpty: boolean): Heading | undefined {
  const start = leadingSpaces(line);
  if (start > 3) return undefined;
  let level = 0;
  while (line.codePointAt(start + level) === 35) level += 1;
  const after = line.charAt(start + level);
  if (level < 1 || level > 6 || !validAtxSeparator(after, allowEmpty)) return undefined;
  const title = withoutClosingHashes(line.slice(start + level).trim());
  return title.length === 0 && !allowEmpty ? undefined : { level, title, syntax: "atx" };
}

function validAtxSeparator(after: string, allowEmpty: boolean): boolean {
  return after === " " || after === "\t" || (allowEmpty && after === "");
}

/** `h2. Title` of Jira wiki markup. */
function wikiHeading(line: string): Heading | undefined {
  const text = line.trimStart();
  const level = Number(text.charAt(1));
  const spacer = text.charAt(3);
  const shaped = text.startsWith("h") && level >= 1 && level <= 6 && text.charAt(2) === ".";
  if (!shaped || (spacer !== " " && spacer !== "\t")) return undefined;
  const title = text.slice(3).trim();
  return title.length === 0 ? undefined : { level, title, syntax: "wiki" };
}

/** The level a setext underline gives the line above it: `=` is 1, `-` is 2. */
function setextLevel(line: string, syntax: SectionSyntax): number | undefined {
  if (leadingSpaces(line) > 3) return undefined;
  const strict = syntax === "github-markdown";
  const minimum = strict ? 1 : 3;
  const delimiter = /^ {0,3}(=+|-+)[ \t]*$/u.exec(strict ? line : line.trim())?.[1];
  if (delimiter === undefined || delimiter.length < minimum) return undefined;
  return delimiter.startsWith("=") ? 1 : 2;
}

// A wiki macro that closes on its own opening line (`{code}x = 1{code}`) is one line of text, not a
// block: opening a fence for it would hide every heading after it.
export function wikiMacroOpening(text: string): "code" | "noformat" | undefined {
  const macro = ["{code", "{noformat"].find(
    (marker) =>
      text.startsWith(marker) &&
      (text.charAt(marker.length) === "}" || text.charAt(marker.length) === ":"),
  );
  if (macro === undefined) return undefined;
  const afterMarker = text.slice(text.indexOf("}") + 1);
  if (afterMarker.includes(macro)) return undefined;
  return macro === "{code" ? "code" : "noformat";
}

export function fenceOpening(line: string, syntax: SectionSyntax): Fence {
  if (syntax === "github-markdown") return markdownFenceOpening(line);
  const text = line.trimStart();
  if (syntax === "markdown" && leadingSpaces(line) <= 3) {
    const fence = markdownFenceOpening(text);
    if (fence !== undefined) return fence;
  }
  return wikiMacroOpening(text);
}

export function fenceCloses(
  fence: Exclude<Fence, undefined>,
  line: string,
  syntax: SectionSyntax,
): boolean {
  if (typeof fence === "string") return line.trimStart().startsWith(`{${fence}}`);
  return markdownFenceCloses(fence, syntax === "github-markdown" ? line : line.trim());
}

function thematicBreak(text: string): boolean {
  const marker = text.charAt(0);
  if (marker !== "-" && marker !== "_" && marker !== "*") return false;
  let count = 0;
  for (const character of text) {
    if (character === marker) count += 1;
    else if (character !== " " && character !== "\t") return false;
  }
  return count >= 3;
}

function substantive(line: string): boolean {
  const text = line.trim();
  if (text.length === 0) return false;
  return !(PLACEHOLDERS.has(text.toLowerCase()) || /^<[^<>]*>$/u.test(text));
}

export class SectionReader {
  public readonly sections: { level: number; title: string; hasContent: boolean }[] = [];
  public readonly headings: HeadingSpan[] = [];
  private readonly open: number[] = [];
  private fence: Fence = undefined;
  private lineIndex = 0;
  /** GitHub templates recognize a whole setext title before applying heading validation. */
  private pending: { readonly startLine: number; readonly lines: string[] } | undefined;

  public constructor(private readonly syntax: SectionSyntax = "markdown") {}

  public read(lines: readonly string[]): void {
    for (const [index, line] of lines.entries()) {
      this.lineIndex = index;
      this.line(line);
    }
    this.flush();
  }

  private line(line: string): void {
    if (this.fence !== undefined) {
      const closes = fenceCloses(this.fence, line, this.syntax);
      if (closes) this.fence = undefined;
      if (!closes || this.syntax !== "github-markdown") this.content(line);
      return;
    }
    if (this.finishSetext(line)) return;
    if (this.syntax !== "github-markdown") this.flush();
    this.classify(line);
  }

  private finishSetext(line: string): boolean {
    if (this.syntax === "jira-wiki" || this.pending === undefined) return false;
    const level = setextLevel(line, this.syntax);
    if (level === undefined) return false;
    const { lines, startLine } = this.pending;
    this.pending = undefined;
    this.heading({ level, title: lines.join("\n").trim(), syntax: "setext" }, startLine);
    return true;
  }

  private classify(line: string): void {
    const fits = this.syntax === "github-markdown" || line.length <= JIRA_HEADING_LINE_CHARS_MAX;
    if (fits) {
      const heading = sectionHeading(line, this.syntax);
      if (heading !== undefined) {
        this.flush();
        this.heading(heading);
        return;
      }
    }
    const opening = fenceOpening(line, this.syntax);
    if (opening !== undefined) {
      this.flush();
      this.fence = opening;
      if (this.syntax !== "github-markdown") this.content(line);
      return;
    }
    if (fits && this.canHoldParagraph(line)) {
      this.pending ??= { startLine: this.lineIndex, lines: [] };
      this.pending.lines.push(line);
    } else {
      this.flush();
      this.content(line);
    }
  }

  private canHoldParagraph(line: string): boolean {
    if (this.syntax === "jira-wiki" || leadingSpaces(line) > 3) return false;
    if (this.syntax !== "github-markdown") return substantive(line);
    const text = line.trimStart();
    if (text.length === 0 || text.startsWith(">")) return false;
    const startsList = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/u.test(text);
    return !startsList && !thematicBreak(text);
  }

  private flush(): void {
    const paragraph = this.pending;
    this.pending = undefined;
    if (paragraph !== undefined) for (const line of paragraph.lines) this.content(line);
  }

  private content(line: string): void {
    if (!substantive(line)) return;
    for (const index of this.open) {
      const section = this.sections[index];
      if (section !== undefined) section.hasContent = true;
    }
  }

  private heading(heading: Heading, startLine = this.lineIndex): void {
    if (this.syntax !== "github-markdown" && heading.title.length > JIRA_HEADING_TITLE_CHARS_MAX) {
      this.content(heading.title);
      return;
    }
    const { title } = heading;
    this.headings.push({ ...heading, title, startLine, endLine: this.lineIndex + 1 });
    // The heading line is text of every section it sits inside, and ends the ones it is not in.
    for (const index of this.open) {
      const section = this.sections[index];
      if (section !== undefined && section.level < heading.level) section.hasContent = true;
    }
    while (this.open.length > 0 && this.levelOf(this.open.at(-1)) >= heading.level) this.open.pop();
    this.open.push(this.sections.length);
    this.sections.push({ level: heading.level, title, hasContent: false });
  }

  private levelOf(index: number | undefined): number {
    return index === undefined ? 0 : (this.sections[index]?.level ?? 0);
  }
}

function sectionHeading(line: string, syntax: SectionSyntax): Heading | undefined {
  if (syntax === "jira-wiki") return wikiHeading(line);
  return (
    atxHeading(line, syntax === "github-markdown") ??
    (syntax === "markdown" ? wikiHeading(line) : undefined)
  );
}

export interface MarkdownH2Section {
  readonly heading: string;
  readonly text: string;
  readonly line: number;
  readonly hasContent: boolean;
}

/** Strict template H2 sections and original guidance, with one-based source lines. */
export function readMarkdownH2Sections(markdown: string): readonly MarkdownH2Section[] {
  const lines = markdown.slice(0, DESCRIPTION_CHARS_MAX).replace(/\r\n?/gu, "\n").split("\n");
  const reader = new SectionReader("github-markdown");
  reader.read(lines);
  const boundaries = reader.headings.flatMap((heading, index) =>
    heading.level <= 2 ? [{ heading, index }] : [],
  );
  return boundaries.flatMap(({ heading, index }, offset) =>
    heading.level !== 2
      ? []
      : [
          {
            heading: heading.title,
            text: lines
              .slice(heading.endLine, boundaries[offset + 1]?.heading.startLine)
              .join("\n")
              .trim(),
            line: heading.startLine + 1,
            hasContent: reader.sections[index]?.hasContent === true,
          },
        ],
  );
}

/**
 * Headings and section content in the declared syntax. Template bodies and explicit Markdown use
 * the default reader; submitted or stored native Data Center descriptions require jira-wiki.
 */
export function readJiraDescriptionSections(
  text: string,
  syntax: "markdown" | "jira-wiki" = "markdown",
): readonly JiraDescriptionSection[] {
  const reader = new SectionReader(syntax);
  reader.read(text.slice(0, DESCRIPTION_CHARS_MAX).replace(/\r\n?/gu, "\n").split("\n"));
  return reader.sections;
}
