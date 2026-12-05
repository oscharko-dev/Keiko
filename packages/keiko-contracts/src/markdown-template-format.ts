/** The strict Markdown front matter shared by Jira issue and GitHub review templates. */
export const MARKDOWN_TEMPLATE_LIMITS = Object.freeze({
  keyChars: 128,
  textChars: 120,
  listItems: 50,
  // Template sections are carried as structure and guidance in a single model turn.
  sections: 50,
  errors: 20,
});

export const MARKDOWN_TEMPLATE_PARSE_ERROR_CODES = [
  "not-a-template",
  "front-matter-unterminated",
  "malformed-line",
  "unknown-key",
  "duplicate-key",
  "missing-key",
  "invalid-value",
  "limit-exceeded",
  "unsafe-pattern",
  "no-rules",
] as const;
export type MarkdownTemplateParseErrorCode = (typeof MARKDOWN_TEMPLATE_PARSE_ERROR_CODES)[number];

export interface MarkdownTemplateParseError {
  readonly code: MarkdownTemplateParseErrorCode;
  readonly key?: string;
  readonly line?: number;
}

export interface RawTemplateEntry {
  readonly key: string;
  /** Grown in place while a block list is scanned: copying it per item made a long list quadratic. */
  readonly values: string[];
  readonly list: boolean;
  /** `[a, b]` form; a block list (`key:` then `- item` lines) is open for further items. */
  readonly inline?: boolean;
  readonly line: number;
}
type FrontMatter =
  | { readonly kind: "none" }
  | { readonly kind: "open" }
  | { readonly kind: "found"; readonly lines: readonly string[]; readonly bodyStart: number };

export function splitTemplateDocument(markdown: string): readonly string[] {
  return markdown.replace(/\r\n?/gu, "\n").split("\n");
}

export function frontMatterOf(lines: readonly string[]): FrontMatter {
  if (lines[0]?.trimEnd() !== "---") return { kind: "none" };
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trimEnd() === "---") {
      return { kind: "found", lines: lines.slice(1, index), bodyStart: index + 1 };
    }
  }
  return { kind: "open" };
}

const MARKER_LINE = /^keiko\s*:\s*"?([a-z-]+)"?\s*$/u;
const MARKER_LINE_CHARS_MAX = 200;

export function isTemplateMarkerLine(line: string, marker: string): boolean {
  const text = line.trim();
  return text.length <= MARKER_LINE_CHARS_MAX && MARKER_LINE.exec(text)?.[1] === marker;
}

export function isMarkdownTemplateDocument(markdown: string, marker: string): boolean {
  const lines = splitTemplateDocument(markdown);
  const front = frontMatterOf(lines);
  if (front.kind === "none") return false;
  const header = front.kind === "found" ? front.lines : lines.slice(1);
  return header.some((line) => isTemplateMarkerLine(line, marker));
}

export interface MarkdownFence {
  readonly char: string;
  readonly length: number;
}

export function markdownFenceOpening(line: string): MarkdownFence | undefined {
  const text = line.replace(/^ {0,3}/u, "");
  const marker = /^(`{3,}|~{3,})/u.exec(text)?.[0];
  if (marker === undefined) return undefined;
  const char = marker.charAt(0);
  if (char === "\x60" && text.includes(char, marker.length)) return undefined;
  return { char, length: marker.length };
}

export function markdownFenceCloses(fence: MarkdownFence, line: string): boolean {
  const candidate = line.replace(/^ {0,3}/u, "");
  let end = candidate.length;
  while (end > 0 && (candidate.charAt(end - 1) === " " || candidate.charAt(end - 1) === "\t"))
    end -= 1;
  const text = candidate.slice(0, end);
  if (text.length < fence.length) return false;
  for (const char of text) if (char !== fence.char) return false;
  return true;
}

export function mentionsMarkdownTemplateMarker(markdown: string, marker: string): boolean {
  let fence: MarkdownFence | undefined;
  for (const line of splitTemplateDocument(markdown)) {
    if (fence !== undefined) {
      if (markdownFenceCloses(fence, line)) fence = undefined;
      continue;
    }
    fence = markdownFenceOpening(line);
    if (fence === undefined && !/^ {0,3}\t|^ {4}/u.test(line) && isTemplateMarkerLine(line, marker))
      return true;
  }
  return false;
}

const QUOTED = /^"(?:[^"\\\p{Cc}]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"$/u;

function unquote(raw: string): string | undefined {
  const value = raw.trim();
  if (!value.startsWith('"')) return value.includes('"') ? undefined : value;
  // Only a well-formed JSON string literal reaches the decoder, so it cannot throw.
  return QUOTED.test(value) ? (JSON.parse(value) as string) : undefined;
}

const INLINE_ITEM = /(?:"(?:[^"\\]|\\.)*"|[^,"])+/gu;

function inlineItems(raw: string): readonly string[] | undefined {
  const inner = raw.trim().slice(1, -1);
  if (inner.trim().length === 0) return [];
  const items = inner.match(INLINE_ITEM) ?? [];
  // Rejoining must reproduce the text: an empty item or an unbalanced quote does not.
  if (items.join(",") !== inner) return undefined;
  const values = items.map((item) => unquote(item));
  return values.every((value): value is string => value !== undefined && value.length > 0)
    ? values
    : undefined;
}

interface Scan {
  readonly entries: RawTemplateEntry[];
  readonly errors: MarkdownTemplateParseError[];
}

function entryFor(key: string, raw: string, line: number): RawTemplateEntry | undefined {
  if (raw.startsWith("[")) {
    const items = raw.endsWith("]") ? inlineItems(raw) : undefined;
    return items === undefined
      ? undefined
      : { key, values: [...items], list: true, inline: true, line };
  }
  if (raw.length === 0) return { key, values: [], list: true, line };
  const value = unquote(raw);
  return value === undefined || value.length === 0
    ? undefined
    : { key, values: [value], list: false, line };
}

interface KeyedLine {
  readonly key: string;
  readonly value: string;
}
const KEY_NAME = /^[A-Za-z][A-Za-z0-9]*$/u;

/** `key: value`, with the value separated by a blank; no backtracking expression. */
export function keyedLine(text: string): KeyedLine | undefined {
  const colon = text.indexOf(":");
  if (colon < 0) return undefined;
  const key = text.slice(0, colon).trimEnd();
  const rest = text.slice(colon + 1);
  if (!KEY_NAME.test(key) || (rest.length > 0 && !/^\s/u.test(rest))) return undefined;
  return { key, value: rest.trim() };
}

function addKeyedLine(scan: Scan, keys: ReadonlySet<string>, text: string, line: number): void {
  const match = keyedLine(text);
  if (match === undefined) {
    scan.errors.push({ code: "malformed-line", line });
    return;
  }
  const { key } = match;
  if (!keys.has(key)) {
    scan.errors.push({ code: "unknown-key", key, line });
  } else if (scan.entries.some((entry) => entry.key === key)) {
    scan.errors.push({ code: "duplicate-key", key, line });
  } else {
    const entry = entryFor(key, match.value, line);
    if (entry === undefined) scan.errors.push({ code: "invalid-value", key, line });
    else scan.entries.push(entry);
  }
}

function addBlockItem(scan: Scan, text: string, line: number): void {
  const last = scan.entries.at(-1);
  const value = unquote(text.slice(1));
  if (
    last === undefined ||
    !last.list ||
    last.inline === true ||
    value === undefined ||
    value.length === 0
  ) {
    scan.errors.push({ code: "malformed-line", line });
    return;
  }
  last.values.push(value);
}

export function isBlockItem(text: string): boolean {
  return text.startsWith("-") && (text.length === 1 || /\s/u.test(text.charAt(1)));
}

export function scanTemplateFrontMatter(lines: readonly string[], keys: ReadonlySet<string>): Scan {
  const scan: Scan = { entries: [], errors: [] };
  lines.forEach((source, offset) => {
    const text = source.trim();
    if (text.length === 0 || text.startsWith("#")) return;
    if (isBlockItem(text)) {
      addBlockItem(scan, text, offset + 2);
    } else {
      addKeyedLine(scan, keys, text, offset + 2);
    }
  });
  return scan;
}

export function entryOf(
  entries: readonly RawTemplateEntry[],
  key: string,
): RawTemplateEntry | undefined {
  return entries.find((entry) => entry.key === key);
}

export function boundedTemplateText(value: string, max: number): boolean {
  return value.length <= max && !/\p{Cc}/u.test(value);
}

export class MarkdownTemplateReader<Key extends string> {
  public readonly errors: MarkdownTemplateParseError[] = [];
  public constructor(protected readonly entries: readonly RawTemplateEntry[]) {}

  public scalar(key: Key, max: number): string | undefined {
    const entry = entryOf(this.entries, key);
    if (entry === undefined) return undefined;
    const value = entry.values[0];
    if (entry.list || value === undefined || !boundedTemplateText(value, max)) {
      this.errors.push({ code: "invalid-value", key, line: entry.line });
      return undefined;
    }
    return value;
  }

  public integer(key: Key, min: number, max: number): number | undefined {
    const entry = entryOf(this.entries, key);
    if (entry === undefined) return undefined;
    const value = entry.values[0];
    if (entry.list || value === undefined || !/^\d{1,4}$/u.test(value)) {
      this.errors.push({ code: "invalid-value", key, line: entry.line });
      return undefined;
    }
    const parsed = Number(value);
    if (parsed < min || parsed > max) {
      this.errors.push({ code: "invalid-value", key, line: entry.line });
      return undefined;
    }
    return parsed;
  }

  public list(key: Key, max: number, itemChars: number, positional = false): readonly string[] {
    const entry = entryOf(this.entries, key);
    if (entry === undefined) return [];
    if (!entry.list) {
      this.errors.push({ code: "invalid-value", key, line: entry.line });
      return [];
    }
    if (entry.values.length > max) {
      this.errors.push({ code: "limit-exceeded", key, line: entry.line });
      return [];
    }
    if (!entry.values.every((value) => boundedTemplateText(value, itemChars))) {
      this.errors.push({ code: "invalid-value", key, line: entry.line });
      return [];
    }
    // Positional lists keep repeated values because their positions carry meaning.
    return positional ? [...entry.values] : [...new Set(entry.values)];
  }
}

/** Body-free description of a parse failure: closed codes, key names and line numbers only. */
export function describeMarkdownTemplateParseErrors(
  errors: readonly MarkdownTemplateParseError[],
): string {
  return errors
    .map((error) => {
      const key = error.key === undefined ? "" : ` (${error.key})`;
      const line = error.line === undefined ? "" : ` at line ${String(error.line)}`;
      return `${error.code}${key}${line}`;
    })
    .join("; ");
}

/** Removes a trailing run of colons and blanks without a backtracking expression. */
export function withoutTrailingColons(text: string): string {
  let end = text.length;
  while (end > 0 && (text.charAt(end - 1) === ":" || /\s/u.test(text.charAt(end - 1)))) end -= 1;
  return text.slice(0, end);
}

/** Normalised key shared by the template body and the description the checker reads. */
export function normalizeTemplateSectionHeading(heading: string): string {
  const text = heading.replaceAll(/\\([\\*_+^~{}[\]!|#?.>-])/gu, "$1");
  return withoutTrailingColons(text.replace(/[*_`]/gu, ""))
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}
