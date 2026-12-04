import { markdownBlocksToJiraWiki, readsAsMarkdownOnly } from "./jira-markdown-wiki.js";
import {
  DESCRIPTION_CHARS_MAX,
  fenceCloses,
  fenceOpening,
  leadingSpaces,
  SectionReader,
  wikiMacroOpening,
  type Fence,
  type HeadingSpan,
} from "./markdown-section-reader.js";

export {
  JIRA_HEADING_LINE_CHARS_MAX,
  readJiraDescriptionSections,
  type JiraDescriptionSection,
} from "./markdown-section-reader.js";

interface DescriptionBlocks {
  readonly blocks: string[];
  paragraph: string[];
  fence: Fence;
  quoted: boolean;
  quoteParagraph: boolean;
}
function flushDescriptionBlock(state: DescriptionBlocks): void {
  if (state.paragraph.length > 0) state.blocks.push(state.paragraph.join("\n"));
  state.paragraph = [];
}
function descriptionCodeFence(line: string, syntax: "markdown" | "jira-wiki"): Fence {
  const opening = fenceOpening(line, syntax);
  if (opening !== undefined) return opening;
  const markers = [line.indexOf("{code"), line.indexOf("{noformat")].filter((index) => index >= 0);
  return markers.length === 0 ? undefined : wikiMacroOpening(line.slice(Math.min(...markers)));
}
function quotedDescriptionLine(state: DescriptionBlocks, text: string): boolean {
  const quotes = text.split("{quote}").length - 1;
  if (quotes > 0) {
    flushDescriptionBlock(state);
    if (quotes % 2 === 1) state.quoted = !state.quoted;
    return true;
  }
  if (state.quoted) return true;
  if (text.startsWith(">") || /^bq\.[ \t]/u.test(text)) {
    flushDescriptionBlock(state);
    state.quoteParagraph = true;
    return true;
  }
  return state.quoteParagraph;
}
function fencedDescriptionLine(
  state: DescriptionBlocks,
  line: string,
  syntax: "markdown" | "jira-wiki",
): boolean {
  if (state.fence !== undefined) {
    if (fenceCloses(state.fence, line, syntax)) state.fence = undefined;
    return true;
  }
  const opening = descriptionCodeFence(line, syntax);
  if (opening !== undefined || line.includes("{code") || line.includes("{noformat")) {
    flushDescriptionBlock(state);
    state.fence = opening;
    return true;
  }
  return false;
}
function indentedMarkdownContent(line: string, syntax: "markdown" | "jira-wiki"): boolean {
  return syntax === "markdown" && (line.startsWith("\t") || leadingSpaces(line) > 3);
}
function descriptionBulletContent(text: string): string | undefined {
  // Preserve the original single-line capture: Unicode line separators remain plain prose.
  if (text.includes("\u2028") || text.includes("\u2029")) return undefined;
  const prefix = /^(?:[*#]+[ \t]+|[-+][ \t]+|\d+[.)][ \t]+)/u.exec(text)?.[0];
  return prefix === undefined ? undefined : text.slice(prefix.length);
}
function descriptionContentLine(
  state: DescriptionBlocks,
  line: string,
  syntax: "markdown" | "jira-wiki",
): void {
  const text = line.trim();
  if (state.quoted) {
    quotedDescriptionLine(state, text);
    return;
  }
  if (fencedDescriptionLine(state, line, syntax)) return;
  if (text.length === 0) {
    flushDescriptionBlock(state);
    state.quoteParagraph = false;
    return;
  }
  if (quotedDescriptionLine(state, text)) return;
  if (indentedMarkdownContent(line, syntax)) {
    flushDescriptionBlock(state);
    return;
  }
  const bullet = descriptionBulletContent(text);
  if (bullet !== undefined) flushDescriptionBlock(state);
  state.paragraph.push(bullet ?? text);
}

/**
 * A description block without the trailing group of source labels Keiko writes for a model's `[n]`
 * evidence markers before review: ` (<document> · …; <document> · …)`. Every label must name one
 * of `documentNames` (alone or followed by ` · `); otherwise the block is returned unchanged, so a
 * qualifier such as ` (nur montags)` or a label of another document is never removed.
 */
export function withoutJiraSourceLabels(block: string, documentNames: readonly string[]): string {
  if (!block.endsWith(")")) return block;
  const named = (label: string): boolean =>
    documentNames.some(
      (name) => name.length > 0 && (label === name || label.startsWith(`${name} · `)),
    );
  for (let open = block.lastIndexOf(" ("); open > 0; open = block.lastIndexOf(" (", open - 1)) {
    const labels = block.slice(open + 2, -1).split("; ");
    if (labels.every((label) => named(label))) return block.slice(0, open);
  }
  return block;
}

/** Full active paragraphs/list items only; headings, quotes and code never prove source content. */
export function readJiraDescriptionBlocks(
  text: string,
  syntax: "markdown" | "jira-wiki" = "markdown",
): readonly string[] {
  const lines = text.slice(0, DESCRIPTION_CHARS_MAX).replace(/\r\n?/gu, "\n").split("\n");
  const reader = new SectionReader(syntax);
  reader.read(lines);
  const headings = new Map<number, HeadingSpan>();
  for (const heading of reader.headings)
    for (let index = heading.startLine; index < heading.endLine; index += 1)
      headings.set(index, heading);
  const state: DescriptionBlocks = {
    blocks: [],
    paragraph: [],
    fence: undefined,
    quoted: false,
    quoteParagraph: false,
  };
  for (const [index, line] of lines.entries()) {
    const heading = headings.get(index);
    if (heading !== undefined) {
      if (heading.syntax === "setext") state.paragraph = [];
      else flushDescriptionBlock(state);
    } else descriptionContentLine(state, line, syntax);
  }
  flushDescriptionBlock(state);
  return state.blocks;
}

export interface JiraDescriptionHeadingSerialization {
  readonly text: string;
  readonly convertedHeadingCount: number;
}

const MARKDOWN_DESCRIPTION_CHARS_MAX = 32768;
/**
 * Native Jira wiki strings stay unchanged. Markdown is explicit (`format: "markdown"`); a plain
 * string converts only when it uses constructs wiki markup never writes (`readsAsMarkdownOnly`).
 */
export const JIRA_DESCRIPTION_INPUT_SCHEMA = {
  description:
    'A string is native Jira wiki text: "h2. Title" is a heading, and a line starting with # or ## is a numbered list item, never a heading. A string is converted only when it uses Markdown-only syntax (**bold**, [text](url) or a code fence) and no wiki syntax. Send Markdown with # headings as {"format": "markdown", "text": "..."}; its headings, inline formatting, links, lists, tables and code blocks become Jira wiki markup.',
  oneOf: [
    { type: "string", maxLength: MARKDOWN_DESCRIPTION_CHARS_MAX },
    {
      type: "object",
      additionalProperties: false,
      required: ["format", "text"],
      properties: {
        format: { type: "string", enum: ["markdown"] },
        text: { type: "string", maxLength: MARKDOWN_DESCRIPTION_CHARS_MAX },
      },
    },
  ],
} as const;

/**
 * Exact data properties only: a model value never supplies inherited members or accessors.
 * Unexpected reflection failures propagate to the caller's diagnostic boundary.
 */
export function readJiraMarkdownDescription(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return markdownDescriptionObject(value);
}
function markdownDescriptionObject(value: object): string | undefined {
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 2 || !keys.every((key) => key === "format" || key === "text"))
    return undefined;
  return markdownDescriptionData(value);
}
function markdownDescriptionData(value: object): string | undefined {
  const format = Object.getOwnPropertyDescriptor(value, "format");
  const text = Object.getOwnPropertyDescriptor(value, "text");
  if (
    [format, text].some(
      (descriptor) =>
        descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined,
    )
  )
    return undefined;
  const formatValue: unknown = format?.value;
  const textValue: unknown = text?.value;
  return formatValue === "markdown" &&
    typeof textValue === "string" &&
    textValue.length <= MARKDOWN_DESCRIPTION_CHARS_MAX
    ? textValue
    : undefined;
}

/** The canonical text projection shared by template checks and the human approval. */
export function projectJiraDescriptionInput(
  value: unknown,
): JiraDescriptionHeadingSerialization | undefined {
  if (typeof value === "string")
    return readsAsMarkdownOnly(value)
      ? serializeJiraMarkdownDescription(value)
      : { text: value, convertedHeadingCount: 0 };
  const markdown = readJiraMarkdownDescription(value);
  return markdown === undefined ? undefined : serializeJiraMarkdownDescription(markdown);
}

/**
 * Markdown as Data Center wiki markup: headings through the shared reader, then emphasis, links,
 * lists, quotes, tables and fences (#4173 AC2). An open fence keeps the heading-only result.
 */
export function serializeJiraMarkdownDescription(
  text: string,
): JiraDescriptionHeadingSerialization {
  const headings = serializeJiraDescriptionHeadings(text);
  if (text.length > DESCRIPTION_CHARS_MAX) return headings;
  const wiki = markdownBlocksToJiraWiki(headings.text);
  return wiki === undefined ? headings : { ...headings, text: wiki };
}

function writableSetextTitle(line: string): boolean {
  const content = line.trimStart();
  const indent = line.slice(0, line.length - content.length);
  if (indent.includes("\t") || indent.length > 3 || content.startsWith(">")) return false;
  return !/^(?:[-+*]+|\d{1,9}[.)])(?:[ \t]+|$)/u.test(content) && !/^_{3,}$/u.test(content);
}

/**
 * Data Center's wiki renderer reads `##` as a numbered list. Serialize only the headings the
 * canonical reader recognizes; all other text, including code/fences, quotes and footer, stays
 * byte-for-byte intact. Existing wiki headings already have their serialized form.
 */
export function serializeJiraDescriptionHeadings(
  text: string,
): JiraDescriptionHeadingSerialization {
  if (text.length > DESCRIPTION_CHARS_MAX) return { text, convertedHeadingCount: 0 };
  const parts = text.split(/(\r\n|\r|\n)/u);
  const lines = parts.filter((_part, index) => index % 2 === 0);
  const reader = new SectionReader();
  reader.read(lines);
  let convertedHeadingCount = 0;
  for (const heading of reader.headings) {
    const line = lines[heading.startLine] ?? "";
    if (heading.syntax === "wiki" || line.trimStart().startsWith(">")) continue;
    if (heading.syntax === "setext" && !writableSetextTitle(line)) continue;
    parts[heading.startLine * 2] = `h${String(heading.level)}. ${heading.title}`;
    if (heading.syntax === "setext") {
      parts[(heading.endLine - 1) * 2] = "";
      if ((heading.endLine - 1) * 2 + 1 < parts.length) parts[(heading.endLine - 1) * 2 + 1] = "";
    }
    convertedHeadingCount++;
  }
  return { text: parts.join(""), convertedHeadingCount };
}
