import type {
  ChatMessage,
  NormalizedResponse,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { discardedPromptTokenCount } from "@oscharko-dev/keiko-model-gateway/internal/prompt-calibration";

/**
 * Recovery of a model turn that wrote a tool call as TEXT instead of calling the tool natively
 * (live defect M-1: Gemma 4 31B ended its turn with `<shell command="npm test" />` markup and no
 * native `tool_calls`; the runtime read that as the end of the turn, the requested commit never
 * happened and the user saw raw markup as the answer). The class is common across local models
 * (`<tool_call>{...}</tool_call>`, `<function=name>`, a fenced JSON call, an XML element named after
 * the tool).
 *
 * The coding sidecar gateway owns the recovery because it alone sees the request's tool catalog and
 * both delivery paths (buffered and live). It never parses the text into a tool execution: model text
 * is hostile input. The only effect of a detection is one more model request carrying a fixed hint
 * that asks for the native tool-calling interface, and the markup answer is never handed to the
 * runtime when that request succeeds. A detection is conservative on purpose: a false negative
 * leaves today's behaviour (the response passes through), a false positive costs one extra request.
 */

/**
 * How many further model requests one runtime request may trigger. A retry bound that protects the
 * run from a model that keeps writing markup, never a bound on healthy work: when it is spent the
 * response passes through exactly as it did before the recovery existed.
 */
export const TEXTUAL_TOOL_CALL_MAX_RETRIES = 2;

/** The fixed, body-free correction the retried request carries (it never quotes the markup). */
export const TEXTUAL_TOOL_CALL_RETRY_HINT =
  "Your previous answer wrote a tool call as plain text instead of calling the tool. Do not write tool calls as text or markup: call the tool now through the native tool-calling interface, or give the final answer in plain prose.";

/** How the markup was shaped; closed vocabulary for the evidence line, never the markup itself. */
export type TextualToolCallForm =
  "named-element" | "wrapper-element" | "function-tag" | "json-call";

/** The closed outcome a turn that needed the recovery records. */
export type TextualToolCallRecoveryOutcome =
  "retried-native" | "retry-exhausted" | "retry-skipped" | "retry-interrupted";

// The detector reads at most this much of an answer: a longer one is a document, not a tool call.
const MAX_ANALYZED_CHARS = 32_768;
// The markup must be at least this share of the answer's non-whitespace characters: essentially the
// whole answer. Prose that merely shows or mentions a tag is never a tool call.
const MIN_MARKUP_SHARE = 0.85;
// A tag's opening angle bracket to its closing one; longer is not a tool-call tag.
const MAX_TAG_CHARS = 4_096;
// What a held live answer may buffer before it is released unexamined.
export const TEXTUAL_TOOL_CALL_HOLD_LIMIT_CHARS = MAX_ANALYZED_CHARS;

const WRAPPER_TAGS = [
  "tool_call",
  "tool_calls",
  "function_call",
  "function_calls",
  "tool_use",
  "tool_code",
  "invoke",
] as const;
const NAME_KEYS = ["name", "tool", "tool_name", "function", "function_name"] as const;
const ARGUMENT_KEYS = ["arguments", "parameters", "input", "args", "params"] as const;

interface Span {
  readonly start: number;
  readonly end: number;
  readonly form: TextualToolCallForm;
}

/** The advertised tools, lower-cased, each with its lower-cased parameter names. */
export type ToolIndex = ReadonlyMap<string, ReadonlySet<string>>;

/** The tools a request advertises: the only names a detection may rest on. */
export function toolIndex(
  tools: readonly {
    readonly name: string;
    readonly parameters?: Readonly<Record<string, unknown>> | undefined;
  }[],
): ToolIndex {
  const index = new Map<string, ReadonlySet<string>>();
  for (const tool of tools) {
    const properties = tool.parameters?.properties;
    const params =
      typeof properties === "object" && properties !== null ? Object.keys(properties) : [];
    if (tool.name.length > 0) {
      index.set(asciiLower(tool.name), new Set(params.map(asciiLower)));
    }
  }
  return index;
}

function isTagBoundary(char: string | undefined): boolean {
  return char === ">" || char === "/" || char === " " || char === "\n" || char === "\t";
}

// The index just past the `>` that ends the tag opened at `from`, quote-aware so an attribute value
// such as `command="a > b"` does not end it early; -1 when the tag does not close within bounds.
function tagEnd(text: string, from: number): number {
  let quote: string | undefined;
  const limit = Math.min(text.length, from + MAX_TAG_CHARS);
  for (let index = from + 1; index < limit; index += 1) {
    const char = text.charAt(index);
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return index + 1;
    }
  }
  return -1;
}

function openingTagIndexes(lower: string, tag: string): readonly number[] {
  const needle = `<${tag}`;
  const found: number[] = [];
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
    if (isTagBoundary(lower.charAt(at + needle.length))) found.push(at);
  }
  return found;
}

/**
 * Pairs a tag with its closing tag by the same kind of place (#4698 review): a tag opened inside a
 * code range closes with the last closing tag inside that same range; a tag opened outside code
 * closes with the last closing tag outside every code range, however much code lies between (a
 * real call's argument may hold backticks, a fence or indented code). A closing tag in another code
 * range belongs to that example, never to this element. A closed fence or inline span is always an
 * example; only an open-ended range (`CodeLayout.openEnded`: a fence that never closes, indented
 * code on the last lines) was opened by the argument itself, so for a tag opened outside code it
 * holds nothing.
 * Returns the closing tag's index, or -1.
 */
type CloseBound = (closing: string, from: number, at: number) => number;

function closeBoundOf(
  lower: string,
  ranges: readonly TextRange[],
  openEnded: readonly TextRange[],
): CloseBound {
  const holding = (index: number, among: readonly TextRange[]): TextRange | undefined =>
    among.find((range) => index >= range.start && index < range.end);
  const examples = ranges.filter((range) => !openEnded.includes(range));
  return (closing, from, at) => {
    const own = holding(at, ranges);
    if (own !== undefined) {
      const found = lower.lastIndexOf(closing, own.end - closing.length);
      return found >= from ? found : -1;
    }
    for (
      let found = lower.lastIndexOf(closing);
      found >= from;
      found = found === 0 ? -1 : lower.lastIndexOf(closing, found - 1)
    ) {
      if (holding(found, examples) === undefined) return found;
    }
    return -1;
  };
}

// A tag's span: a self-closing or unclosed opening tag, or everything up to the last closing tag in
// the same kind of place (`CloseBound`).
function elementSpan(
  text: string,
  lower: string,
  start: number,
  tag: string,
  form: TextualToolCallForm,
  bound: CloseBound,
): Span | undefined {
  const opened = tagEnd(text, start);
  if (opened === -1) return undefined;
  if (lower.slice(start, opened).endsWith("/>")) return { start, end: opened, form };
  const closing = `</${tag}>`;
  const closeAt = bound(closing, opened, start);
  return { start, end: closeAt === -1 ? opened : closeAt + closing.length, form };
}

// The attribute names of an opening tag, read outside the quoted values.
function attributeNames(opening: string): string[] {
  const bare = opening.replace(/"[^"]*"|'[^']*'/gu, '""');
  return [...bare.matchAll(/(?:^|\s)([a-z_][a-z0-9_:.-]*)\s*=/gu)].map((found) => found[1] ?? "");
}

// A named element has a tool call's shape when its opening tag carries an attribute naming one of
// the tool's parameters (any other attribute is ordinary XML, such as `<task id="x">`), or its body
// names one of the tool's parameters (or holds an element of the same name); a bare `<read>` or
// `<task>text</task>` is a word in a sentence or a prompt template, not a call.
function hasToolCallShape(
  lower: string,
  element: { readonly start: number; readonly opened: number; readonly bound: CloseBound },
  tag: string,
  params: ReadonlySet<string>,
): boolean {
  const { start, opened, bound } = element;
  const opening = lower.slice(start + tag.length + 1, opened);
  if (attributeNames(opening).some((name) => params.has(name))) return true;
  const closeAt = bound(`</${tag}>`, opened, start);
  if (closeAt === -1) return false;
  const body = lower.slice(opened, closeAt);
  // A tool with one parameter takes its argument as the element's body: `<execute>code</execute>`
  // (lab run 2026-12-12, Gemma writing a Code Mode call as text).
  // Only a bare opening tag around code-shaped text counts: an element with attributes is
  // ordinary XML, and a body without a call's parentheses is a sentence or a template.
  if (params.size === 1 && bareOpening(opening) && callShaped(body)) return true;
  return (
    body.includes(`<${tag}`) ||
    [...params].some((param) => body.includes(`<${param}`) || body.includes(`"${param}"`))
  );
}

function bareOpening(opening: string): boolean {
  return opening.replace(/\/?>$/u, "").trim().length === 0;
}

// Code that calls something: an identifier, index or call directly before the first `(`, and the
// body ends on the call (`)` or `);`). A sentence with a parenthesis ("Run it (see docs)") is prose.
function callShaped(body: string): boolean {
  const code = body.trim();
  const open = code.indexOf("(");
  if (open <= 0 || !CALLEE_END.has(code.charAt(open - 1).toLowerCase())) return false;
  return code.endsWith(")") || code.endsWith(");");
}

const CALLEE_END = new Set("abcdefghijklmnopqrstuvwxyz0123456789_$])");

function namedElementSpans(
  text: string,
  lower: string,
  tools: ToolIndex,
  bound: CloseBound,
): Span[] {
  const spans: Span[] = [];
  for (const [name, params] of tools) {
    for (const start of openingTagIndexes(lower, name)) {
      const opened = tagEnd(text, start);
      if (opened === -1) continue;
      const element = { start, opened, bound };
      if (!hasToolCallShape(lower, element, name, params)) continue;
      const span = elementSpan(text, lower, start, name, "named-element", bound);
      if (span !== undefined) spans.push(span);
    }
  }
  return spans;
}

function functionTagSpans(
  text: string,
  lower: string,
  names: ReadonlySet<string>,
  bound: CloseBound,
): Span[] {
  const spans: Span[] = [];
  for (const name of names) {
    const needle = `<function=${name}`;
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
      if (!isTagBoundary(lower.charAt(at + needle.length))) continue;
      const span = elementSpan(text, lower, at, "function", "function-tag", bound);
      if (span !== undefined) spans.push(span);
    }
  }
  return spans;
}

// A wrapper element counts only when what it wraps names an advertised tool the way a call does:
// a quoted name beside an arguments key, a `name="tool"` attribute or a `<function=tool` tag.
function wrapsKnownCall(innerLower: string, names: ReadonlySet<string>): boolean {
  const hasArguments = ARGUMENT_KEYS.some((key) => innerLower.includes(`"${key}"`));
  for (const name of names) {
    if (innerLower.includes(`name="${name}"`) || innerLower.includes(`<function=${name}`)) {
      return true;
    }
    if (hasArguments && innerLower.includes(`"${name}"`)) return true;
  }
  return false;
}

function wrapperSpans(
  text: string,
  lower: string,
  names: ReadonlySet<string>,
  bound: CloseBound,
): Span[] {
  const spans: Span[] = [];
  for (const tag of WRAPPER_TAGS) {
    const [first] = openingTagIndexes(lower, tag);
    if (first === undefined) continue;
    const span = elementSpan(text, lower, first, tag, "wrapper-element", bound);
    if (span !== undefined && wrapsKnownCall(lower.slice(span.start, span.end), names)) {
      spans.push(span);
    }
  }
  return spans;
}

function skipSpaces(text: string, from: number): number {
  let index = from;
  while (index < text.length && /\s/u.test(text.charAt(index))) index += 1;
  return index;
}

// The quoted string value that follows a JSON key at `from` (`: "value"`), or undefined.
function quotedValueAfterKey(text: string, from: number): string | undefined {
  const colon = skipSpaces(text, from);
  if (text.charAt(colon) !== ":") return undefined;
  const open = skipSpaces(text, colon + 1);
  if (text.charAt(open) !== '"') return undefined;
  const close = text.indexOf('"', open + 1);
  return close === -1 ? undefined : text.slice(open + 1, close);
}

function namesAdvertisedTool(lower: string, names: ReadonlySet<string>): boolean {
  for (const key of NAME_KEYS) {
    const needle = `"${key}"`;
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
      const value = quotedValueAfterKey(lower, at + needle.length);
      if (value !== undefined && names.has(value)) return true;
    }
  }
  return false;
}

// A JSON object (or array) that names an advertised tool beside an arguments key. Read by scanning,
// never by parsing: the text is hostile and a parse would add nothing the scan does not decide.
function looksLikeJsonCall(body: string, names: ReadonlySet<string>): boolean {
  const lower = asciiLower(body.trim());
  const bracketed =
    (lower.startsWith("{") && lower.endsWith("}")) ||
    (lower.startsWith("[") && lower.endsWith("]"));
  if (!bracketed) return false;
  return (
    ARGUMENT_KEYS.some((key) => lower.includes(`"${key}"`)) && namesAdvertisedTool(lower, names)
  );
}

interface TextRange {
  readonly start: number;
  readonly end: number;
}

interface FencedBlock extends TextRange {
  readonly marker: "`" | "~";
  readonly label: string;
  readonly body: string;
}

interface Line {
  readonly line: string;
  readonly at: number;
}

// The answer's lines with the offset each starts at.
function linesWithOffsets(text: string): readonly Line[] {
  let at = 0;
  return text.split("\n").map((line) => {
    const entry = { line, at };
    at += line.length + 1;
    return entry;
  });
}

interface FenceOpener {
  readonly start: number;
  readonly bodyStart: number;
  readonly marker: "`" | "~";
  readonly width: number;
  readonly label: string;
}

interface FenceRun {
  readonly marker: "`" | "~";
  readonly width: number;
  /** The rest of the line after the run. */
  readonly rest: string;
}

// The run of three or more backticks or tildes a line starts with, indented at most three spaces.
// Read by index, not by a regular expression, so a long line costs one pass.
function fenceRun(line: string): FenceRun | undefined {
  let index = 0;
  while (index < 3 && line.charAt(index) === " ") index += 1;
  const char = line.charAt(index);
  if (char !== "`" && char !== "~") return undefined;
  let end = index;
  while (line.charAt(end) === char) end += 1;
  const width = end - index;
  return width < 3 ? undefined : { marker: char, width, rest: line.slice(end) };
}

// A CommonMark fence opener: a fence run; a backtick fence's info string holds no backtick.
function fenceOpener({ line, at }: Line): FenceOpener | undefined {
  const run = fenceRun(line);
  if (run === undefined) return undefined;
  if (run.marker === "`" && run.rest.includes("`")) return undefined;
  const label = asciiLower(/^\S+/u.exec(run.rest.trimStart())?.[0] ?? "");
  const { marker, width } = run;
  return { start: at, bodyStart: at + line.length + 1, marker, width, label };
}

// A closing fence: a run of the opener's marker at least as long, followed only by blanks.
function closesFence(line: string, open: FenceOpener): boolean {
  const run = fenceRun(line);
  return run?.marker === open.marker && run.width >= open.width && run.rest.trim().length === 0;
}

function fenceBlock(text: string, open: FenceOpener, end: number, bodyEnd: number): FencedBlock {
  const body = text.slice(Math.min(open.bodyStart, bodyEnd), bodyEnd);
  return { start: open.start, end, marker: open.marker, label: open.label, body };
}

interface CodeLayout {
  /** Backtick and tilde fences; an unclosed fence runs to the end of the answer. */
  readonly fences: readonly FencedBlock[];
  /** Indented code blocks: lines indented four columns or more that no paragraph continues. */
  readonly indented: readonly TextRange[];
  /** Inline code spans, which may cross line breaks but never a block boundary. */
  readonly spans: readonly TextRange[];
  /**
   * The code ranges that nothing closes before the answer ends: a fence that never closes, and an
   * indented block on the last lines. Every other range is a closed example.
   */
  readonly openEnded: readonly TextRange[];
}

const INDENTED_CODE_COLUMNS = 4;

// The columns of a line's leading indentation, a tab reaching the next multiple of four.
function indentColumns(line: string): number {
  let columns = 0;
  for (const char of line) {
    if (char === " ") columns += 1;
    else if (char === "\t") columns += 4 - (columns % 4);
    else return columns;
  }
  return columns;
}

function lineEnd({ line, at }: Line): number {
  return at + line.length;
}

/** One pass over the answer's lines by CommonMark's block rules (see `codeLayout`). */
class CodeLayoutScan {
  private readonly fences: FencedBlock[] = [];
  private readonly indented: TextRange[] = [];
  private readonly spans: TextRange[] = [];
  private open: FenceOpener | undefined;
  private block: TextRange | undefined;
  private paragraph: Line[] = [];

  public constructor(private readonly text: string) {}

  public layout(): CodeLayout {
    for (const entry of linesWithOffsets(this.text)) this.take(entry);
    this.endIndented();
    this.endParagraph();
    const { open, text } = this;
    const openEnded: TextRange[] = this.indented.filter((range) => range.end >= text.length);
    if (open !== undefined) {
      const unclosed = fenceBlock(text, open, text.length, text.length);
      this.fences.push(unclosed);
      openEnded.push(unclosed);
    }
    return { fences: this.fences, indented: this.indented, spans: this.spans, openEnded };
  }

  private take(entry: Line): void {
    if (this.open !== undefined) {
      this.continueFence(entry, this.open);
      return;
    }
    const blank = entry.line.trim() === "";
    if (this.continuesIndented(entry, blank)) return;
    // An indented line opens code only where no paragraph continues: it cannot interrupt one.
    if (
      !blank &&
      this.paragraph.length === 0 &&
      indentColumns(entry.line) >= INDENTED_CODE_COLUMNS
    ) {
      this.block = { start: entry.at, end: lineEnd(entry) };
      return;
    }
    this.open = fenceOpener(entry);
    if (this.open !== undefined || blank) this.endParagraph();
    else this.paragraph.push(entry);
  }

  private continueFence(entry: Line, open: FenceOpener): void {
    if (!closesFence(entry.line, open)) return;
    this.fences.push(fenceBlock(this.text, open, lineEnd(entry), entry.at - 1));
    this.open = undefined;
  }

  // Blank lines and lines indented four columns or more continue an indented block; any other line
  // ends it at its last non-blank line.
  private continuesIndented(entry: Line, blank: boolean): boolean {
    const { block } = this;
    if (block === undefined) return false;
    if (blank) return true;
    if (indentColumns(entry.line) >= INDENTED_CODE_COLUMNS) {
      this.block = { start: block.start, end: lineEnd(entry) };
      return true;
    }
    this.endIndented();
    return false;
  }

  private endIndented(): void {
    if (this.block !== undefined) this.indented.push(this.block);
    this.block = undefined;
  }

  private endParagraph(): void {
    this.spans.push(...inlineCodeSpans(this.paragraph));
    this.paragraph = [];
  }
}

/**
 * The answer's code by CommonMark's block rules, from one scan (#4698 review): fences of either
 * marker, inside which nothing opens, indented code blocks, and inline code spans inside each
 * paragraph, so a line in a backtick fence never opens a tilde fence and an inline span may continue
 * on the next line of its paragraph. Markup inside them is a literal example, never a call, except a
 * tool fence that is the entire answer (`soleToolFence`). The scan reads the answer as written:
 * trimming it first would take an indented block's indentation away.
 */
function codeLayout(text: string): CodeLayout {
  return new CodeLayoutScan(text).layout();
}

// CommonMark code spans in one paragraph: a backtick run closed by the next run of exactly its
// length; a run with no such partner is literal and the scan continues after it.
function inlineCodeSpans(paragraph: readonly Line[]): readonly TextRange[] {
  const runs = paragraph.flatMap(({ line, at }) =>
    [...line.matchAll(/`+/gu)].map((run) => ({ index: at + run.index, width: run[0].length })),
  );
  const partner = new Array<number | undefined>(runs.length);
  const nextOfWidth = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const width = runs[index]?.width ?? 0;
    partner[index] = nextOfWidth.get(width);
    nextOfWidth.set(width, index);
  }
  const spans: TextRange[] = [];
  let index = 0;
  while (index < runs.length) {
    const close = partner[index];
    const opener = runs[index];
    const closer = close === undefined ? undefined : runs[close];
    if (opener === undefined || close === undefined || closer === undefined) {
      index += 1;
      continue;
    }
    spans.push({ start: opener.index, end: closer.index + closer.width });
    index = close + 1;
  }
  return spans;
}

// Fences that may hold a tool call: unlabelled or labelled as a tool or XML marker, and only when
// the fence is the entire answer. Any other fence (`json`, `ts`, …) shows a sample, never a call.
const TOOL_FENCE_LABELS: ReadonlySet<string> = new Set([
  "",
  "tool",
  "tool_call",
  "tool_code",
  "xml",
]);

function isToolFence(fence: Pick<FenceOpener, "marker" | "label">): boolean {
  return fence.marker === "`" && TOOL_FENCE_LABELS.has(fence.label);
}

// The fence that is the whole answer, blank lines around it aside.
function soleToolFence(text: string, blocks: readonly FencedBlock[]): FencedBlock | undefined {
  const [only] = blocks;
  if (blocks.length !== 1 || only === undefined || !isToolFence(only)) return undefined;
  const whole =
    text.slice(0, only.start).trim().length === 0 && text.slice(only.end).trim().length === 0;
  return whole ? only : undefined;
}

function jsonCallSpans(text: string, names: ReadonlySet<string>, layout: CodeLayout): Span[] {
  const fence = soleToolFence(text, layout.fences);
  const whole = { start: 0, end: text.length, form: "json-call" } as const;
  if (fence !== undefined) return looksLikeJsonCall(fence.body, names) ? [whole] : [];
  const code = layout.fences.length + layout.indented.length;
  return code === 0 && looksLikeJsonCall(text, names) ? [whole] : [];
}

function insideFence(span: Span, blocks: readonly TextRange[]): boolean {
  return blocks.some((block) => span.start >= block.start && span.end <= block.end);
}

// The share of the answer's non-whitespace characters that the spans cover.
function markupShare(text: string, spans: readonly Span[]): number {
  const covered = new Uint8Array(text.length);
  for (const span of spans) covered.fill(1, span.start, Math.min(span.end, text.length));
  let total = 0;
  let marked = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (/\s/u.test(text.charAt(index))) continue;
    total += 1;
    marked += covered[index] ?? 0;
  }
  return total === 0 ? 0 : marked / total;
}

// Whether a span is read as markup: outside every code range, or inside the one tool fence.
function scopeOf(
  sole: TextRange | undefined,
  code: {
    readonly fences: readonly TextRange[];
    readonly spans: readonly TextRange[];
    readonly indented: readonly TextRange[];
  },
): (span: Span) => boolean {
  return (span) =>
    (sole === undefined ? !insideFence(span, code.fences) : insideFence(span, [sole])) &&
    !insideFence(span, code.spans) &&
    !insideFence(span, code.indented);
}

// An open-ended code range that starts inside a call was opened by that call's argument: it ends
// where the call does.
function endAtOwnCall(
  ranges: readonly TextRange[],
  calls: readonly Span[],
  openEnded: readonly TextRange[],
): TextRange[] {
  return ranges.map((range) => {
    if (!openEnded.includes(range)) return range;
    const owner = calls.find((call) => range.start >= call.start && range.start < call.end);
    return owner === undefined ? range : { start: range.start, end: owner.end };
  });
}

/**
 * The form of the tool-call markup that makes up the answer, or undefined. Only a tool the request
 * advertised can make a detection: an XML element named after a tool that has a tool call's shape
 * (attributes, or a body naming one of the tool's parameters), a wrapper element around a call to
 * one, a `<function=tool>` tag, or a JSON call. The markup must be essentially the whole answer
 * (`MIN_MARKUP_SHARE`) and outside any code fence, except an unlabelled or tool/XML-labelled fence
 * that is the entire answer. Prose, an answer that shows markup as a sample, a prompt template and
 * markup naming no advertised tool never match.
 */
export function detectTextualToolCall(
  content: string,
  tools: ToolIndex,
): TextualToolCallForm | undefined {
  // Only the end is trimmed: the layout reads indentation, and the share ignores whitespace.
  const text = content.trimEnd();
  if (tools.size === 0 || text.trim().length === 0 || text.length > MAX_ANALYZED_CHARS) {
    return undefined;
  }
  const lower = asciiLower(text);
  const names: ReadonlySet<string> = new Set(tools.keys());
  const layout = codeLayout(text);
  const { fences: blocks, spans: quoted, indented } = layout;
  const { openEnded } = layout;
  const bound = closeBoundOf(lower, [...blocks, ...indented, ...quoted], openEnded);
  const sole = soleToolFence(text, blocks);
  const candidates = [
    ...namedElementSpans(text, lower, tools, bound),
    ...functionTagSpans(text, lower, names, bound),
    ...wrapperSpans(text, lower, names, bound),
  ];
  const opened = scopeOf(sole, { fences: blocks, spans: quoted, indented });
  // A range a call's own argument left open ends at that call's closing tag, so a second call or
  // the model's turn token after it is read as markup, not as code (#4698 lab audit).
  const calls = candidates.filter(opened);
  const inScope = scopeOf(sole, {
    fences: endAtOwnCall(blocks, calls, openEnded),
    spans: endAtOwnCall(quoted, calls, openEnded),
    indented: endAtOwnCall(indented, calls, openEnded),
  });
  const spans = candidates.filter(inScope);
  spans.push(...jsonCallSpans(text, names, layout));
  const [first] = spans;
  if (first === undefined) return undefined;
  // Once a call to an advertised tool is there, the well-formed attribute elements around it (a
  // model's plan or todo list written beside the call) belong to the same markup.
  const companions = [
    ...attributeElementSpans(text, lower, bound),
    ...turnTokenSpans(lower),
  ].filter(inScope);
  return markupShare(text, [...spans, ...companions]) >= MIN_MARKUP_SHARE ? first.form : undefined;
}

// Lower-cases ASCII letters only, so the result has the length of the input and every index into it
// is an index into the original (`toLowerCase` can change the length of some Unicode text).
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/gu, (letter) =>
    String.fromCodePoint((letter.codePointAt(0) ?? 0) + 32),
  );
}

const MAX_COMPANION_TAGS = 32;

// A chat template's turn token after its `<`, such as Gemma's `<tool_call|>` and `<|tool_call>`. The
// one shape the terminal detector and the live hold both read, so the two cannot drift apart.
const TURN_TOKEN_BODY = String.raw`\|[a-z_]{1,32}\|?>|[a-z_]{1,32}\|>`;

// A chat template's own turn tokens a model writes around a call it did not make: never prose, and
// only counted beside a detected call.
function turnTokenSpans(lower: string): Span[] {
  const token = new RegExp(`<(?:${TURN_TOKEN_BODY})`, "gu");
  return [...lower.matchAll(token)].map((found) => ({
    start: found.index,
    end: found.index + found[0].length,
    form: "named-element" as const,
  }));
}

// Every well-formed attribute-bearing element (`<name attr="…"/>`), with the wrapper that holds
// elements of the same name (`<name> <name a="x"/> </name>`), whatever its name is.
function attributeElementSpans(text: string, lower: string, bound: CloseBound): Span[] {
  const spans: Span[] = [];
  const names = new Set<string>();
  const tag = /<([a-z][a-z0-9_-]{0,63})(?=[\s/>])/gu;
  for (let found = tag.exec(lower); found !== null; found = tag.exec(lower)) {
    const name = found[1] ?? "";
    const end = tagEnd(text, found.index);
    if (end === -1 || !lower.slice(found.index + name.length + 1, end).includes("=")) continue;
    if (names.size >= MAX_COMPANION_TAGS && !names.has(name)) continue;
    names.add(name);
    spans.push({ start: found.index, end, form: "named-element" });
  }
  for (const name of names) {
    const wrapper = sameNameWrapper(lower, name, bound);
    if (wrapper !== undefined) spans.push(wrapper);
  }
  return spans;
}

// The element of this name that wraps the others, closed in the same kind of place.
function sameNameWrapper(lower: string, name: string, bound: CloseBound): Span | undefined {
  const [first] = openingTagIndexes(lower, name);
  if (first === undefined) return undefined;
  const closing = `</${name}>`;
  const closeAt = bound(closing, first, first);
  return closeAt > first
    ? { start: first, end: closeAt + closing.length, form: "named-element" }
    : undefined;
}

/**
 * Whether a finished response is a turn that wrote its tool call as text: it ended normally (`stop`)
 * with no native tool call and its text is essentially markup naming an advertised tool.
 */
export function textualToolCallForm(
  response: Pick<NormalizedResponse, "content" | "finishReason" | "toolCalls">,
  tools: ToolIndex,
): TextualToolCallForm | undefined {
  if (response.finishReason !== "stop" || response.toolCalls.length > 0) return undefined;
  return detectTextualToolCall(response.content, tools);
}

/**
 * The request of the retry: the original with the one fixed correction appended to the content of its
 * LAST message, never the markup. Every earlier message keeps its bytes, so the provider's prompt
 * prefix cache still serves the retry (a hint in the leading system message would change the first
 * bytes and lose it), and no message is added or reordered, so the role sequence a chat template
 * sees is unchanged: a late system message, or a second consecutive user message, is what Gemma
 * templates behind LiteLLM may reject or reorder. Only a last message that cannot carry text (an
 * assistant prefill, a system message or a message with content parts) gets a short user message.
 */
export function withTextualToolCallHint<T extends { readonly messages: readonly ChatMessage[] }>(
  request: T,
): T {
  const last = request.messages.at(-1);
  const carriesText =
    last !== undefined &&
    (last.role === "user" || last.role === "tool") &&
    last.contentParts === undefined;
  const messages: readonly ChatMessage[] = carriesText
    ? [
        ...request.messages.slice(0, -1),
        { ...last, content: `${last.content}\n\n${TEXTUAL_TOOL_CALL_RETRY_HINT}` },
      ]
    : [...request.messages, { role: "user", content: TEXTUAL_TOOL_CALL_RETRY_HINT }];
  return { ...request, messages };
}

/** What a turn's retries discarded, folded into the answer's own discarded-attempt usage. */
export interface DiscardedAttempts {
  attemptCount: number;
  promptTokens: number;
  completionTokens: number;
  unknownPromptCount?: number;
}

export function addDiscardedUsage(
  tally: DiscardedAttempts,
  usage: NormalizedResponse["discardedAttemptUsage"],
): void {
  if (usage === undefined) return;
  tally.attemptCount += usage.attemptCount;
  tally.promptTokens += usage.promptTokens;
  tally.completionTokens += usage.completionTokens;
  if (usage.unknownPromptCount !== undefined)
    tally.unknownPromptCount = (tally.unknownPromptCount ?? 0) + usage.unknownPromptCount;
}

export function foldDiscardedAttempt(
  tally: DiscardedAttempts,
  response: Pick<NormalizedResponse, "usage" | "discardedAttemptUsage">,
): void {
  const promptTokens = discardedPromptTokenCount(response.usage);
  tally.attemptCount += 1;
  tally.promptTokens += promptTokens ?? 0;
  tally.completionTokens += response.usage.completionTokens;
  if (promptTokens === undefined) tally.unknownPromptCount = (tally.unknownPromptCount ?? 0) + 1;
  // The shared gateway can also discard attempts while repairing this answer.
  addDiscardedUsage(tally, response.discardedAttemptUsage);
}

/** The answer with the usage of the attempts the recovery discarded counted beside its own. */
export function withDiscardedAttempts(
  response: NormalizedResponse,
  tally: DiscardedAttempts,
): NormalizedResponse {
  if (tally.attemptCount === 0) return response;
  const usage = { ...tally };
  addDiscardedUsage(usage, response.discardedAttemptUsage);
  return { ...response, discardedAttemptUsage: usage };
}

// The first line of an answer is held up to this long, unforwarded, to see whether a tool call follows it.
const PREFACE_LINE_MAX_CHARS = 160;
// What the window may buffer while it waits for the next line to begin (blank lines, indentation, an
// unfinished tag name) before it is released as prose.
const PREFACE_WINDOW_MAX_CHARS = PREFACE_LINE_MAX_CHARS + 64;
// How much of a code fence's or a JSON block's content is read for a tool call's keys.
const CONTENT_LOOKAHEAD_MAX_CHARS = 160;
const TOOL_CALL_KEY = /"(?:name|tool|tool_name|function|function_name|arguments|parameters)"\s*:/u;

interface LeadingSample {
  readonly opener: FenceOpener;
  prefix: string;
  partialLine: string;
}

/** Index just past the closing line, scanning each partial line only when it completes. */
function closeSampleAt(sample: LeadingSample, token: string): number | undefined {
  let start = 0;
  for (let end = token.indexOf("\n"); end !== -1; end = token.indexOf("\n", start)) {
    const line = sample.partialLine + token.slice(start, end);
    sample.partialLine = "";
    start = end + 1;
    if (closesFence(line, sample.opener)) return start;
  }
  sample.partialLine += token.slice(start);
  return undefined;
}

/**
 * Holds back a live answer that may turn out to be a tool call written as text. A detected call must
 * be essentially the whole answer (`MIN_MARKUP_SHARE`), and a turn whose prose already reached the
 * runtime is never retried (`retry-skipped`, it fails instead), so an answer is held while nothing but whitespace has
 * been forwarded. It is held from its first non-whitespace text when that is a tool fence, a `{`
 * or `[`, or a `<` naming an advertised tool, a wrapper tag or `function=`. A leading sample streams
 * through its closing line. What follows stays held so a textual call after it can still be
 * corrected. Local models also write a
 * short preface first ("Ok." and then the call), so any other first line of at most
 * `PREFACE_LINE_MAX_CHARS` characters is held unforwarded too: when markup begins at the next line
 * start the whole attempt is held and a retry can discard it; otherwise the window is released at
 * once as prose, and from then on everything streams. The rest of a held attempt is held until it
 * finishes. A hold that grows past its bound is released unexamined. A hold that is switched off
 * passes everything through.
 */
export class LiveTextHold {
  private held = "";
  // The start of an answer whose first characters do not yet decide: a `<` whose tag name is still
  // arriving, or the opening line of a possible code fence.
  private carry = "";
  // The first line of an answer and what follows it, unforwarded, while the window decides.
  private preface = "";
  private sample: LeadingSample | undefined;
  private holding = false;
  private released = false;
  // Whether text other than whitespace was forwarded: from then on nothing is held.
  private prose = false;
  private readonly names: readonly string[];

  constructor(
    private enabled: boolean,
    tools: ToolIndex,
  ) {
    this.names = [...tools.keys(), ...WRAPPER_TAGS];
  }

  /** The text to forward now for one provider delta. */
  push(token: string): string {
    if (!this.enabled || this.released || this.prose) return token;
    if (this.holding) return this.hold(token);
    if (this.sample !== undefined) return this.streamSample(this.sample, token);
    if (this.preface !== "") return this.decidePreface(this.preface + token);
    return this.classifyLeadingDelta(token);
  }

  private classifyLeadingDelta(token: string): string {
    const text = this.carry + token;
    this.carry = "";
    const start = text.search(/\S/u);
    if (start === -1) return text;
    const verdict = classifyAnswerStart(text.slice(start), this.names);
    if (verdict === "markup") {
      this.holding = true;
      return text.slice(0, start) + this.hold(text.slice(start));
    }
    if (verdict === "pending") {
      this.carry = text.slice(start);
      return text.slice(0, start);
    }
    if (verdict === "sample") return this.beginSample(text, start);
    return this.decidePreface(text);
  }

  // The first line is held; what comes at the next line start decides between a retried call and prose.
  private decidePreface(text: string): string {
    const from = text.search(/\S/u);
    const newline = text.indexOf("\n", from);
    if (newline === -1 || newline - from > PREFACE_LINE_MAX_CHARS) {
      return text.length - from > PREFACE_LINE_MAX_CHARS
        ? this.settleAsProse(text)
        : this.wait(text);
    }
    const next = text.slice(newline + 1).search(/\S/u);
    if (next === -1) return this.waitWithinWindow(text, PREFACE_WINDOW_MAX_CHARS);
    const opening = newline + 1 + next;
    const verdict = lineStartVerdict(text.slice(opening), this.names);
    if (verdict === "markup") {
      this.preface = "";
      this.holding = true;
      return this.hold(text);
    }
    if (verdict === "sample") return this.beginSample(text, opening);
    return verdict === "pending"
      ? this.waitWithinWindow(text, PREFACE_WINDOW_MAX_CHARS + CONTENT_LOOKAHEAD_MAX_CHARS + 64)
      : this.settleAsProse(text);
  }

  private wait(text: string): string {
    this.preface = text;
    return "";
  }

  private waitWithinWindow(text: string, cap: number): string {
    return text.length > cap ? this.settleAsProse(text) : this.wait(text);
  }

  private settleAsProse(text: string): string {
    this.preface = "";
    this.prose = true;
    return text;
  }

  private beginSample(text: string, start: number): string {
    const end = text.indexOf("\n", start);
    const opener = fenceOpener({ line: text.slice(start, end), at: start });
    if (opener === undefined) return this.settleAsProse(text);
    const prefix = text.slice(0, opener.bodyStart);
    const sample: LeadingSample = { opener, prefix, partialLine: "" };
    this.preface = "";
    this.sample = sample;
    return prefix + this.streamSample(sample, text.slice(opener.bodyStart));
  }

  private streamSample(sample: LeadingSample, token: string): string {
    if (sample.prefix.length + token.length > TEXTUAL_TOOL_CALL_HOLD_LIMIT_CHARS) {
      this.sample = undefined;
      return this.settleAsProse(token);
    }
    const close = closeSampleAt(sample, token);
    const visible = token.slice(0, close);
    sample.prefix += visible;
    if (close === undefined) return visible;
    this.holding = true;
    return visible + this.hold(token.slice(close));
  }

  private hold(token: string): string {
    this.held += token;
    if (this.held.length + (this.sample?.prefix.length ?? 0) <= TEXTUAL_TOOL_CALL_HOLD_LIMIT_CHARS)
      return "";
    return this.release();
  }

  get isHolding(): boolean {
    return this.holding;
  }

  /** The only already-sent prefix that a corrective attempt can safely preserve. */
  get completedSamplePrefix(): string | undefined {
    return this.holding ? this.sample?.prefix : undefined;
  }

  /** Stops holding and returns what was held; every later delta passes through. */
  release(): string {
    const text = this.preface + this.carry + this.held;
    this.held = "";
    this.carry = "";
    this.preface = "";
    this.sample = undefined;
    this.holding = false;
    this.released = true;
    return text;
  }

  /** Drops what was held and starts over for the next attempt; `enabled` says whether it holds. */
  restart(enabled: boolean): void {
    this.held = "";
    this.carry = "";
    this.preface = "";
    this.sample = undefined;
    this.holding = false;
    this.released = false;
    this.prose = false;
    this.enabled = enabled;
  }
}

type AnswerStart = "markup" | "sample" | "text" | "pending";

// What follows a code fence's opening line, or undefined while that line is not finished.
function afterFenceLine(text: string): string | undefined {
  const lineEnd = text.indexOf("\n");
  return lineEnd === -1 ? undefined : text.slice(lineEnd + 1);
}

// What a markup start at a line start after a preface says once its first content is visible. A tag
// decides at once. A code fence, `{` or `[` is a tool call only when its first content is a tag that
// names a tool or a JSON object carrying a tool-call key within the lookahead bound; an ordinary
// code block ("Here is the code:" then a fence) is prose and streams.
function lineStartVerdict(text: string, names: readonly string[]): AnswerStart {
  const start = classifyAnswerStart(text, names);
  if (start !== "markup" || text.startsWith("<")) return start;
  const content = text.startsWith("```") ? afterFenceLine(text) : text;
  if (content === undefined) return "pending";
  const at = content.search(/\S/u);
  if (at === -1) return "pending";
  const visible = content.slice(at);
  return visible.startsWith("<") ? classifyAnswerStart(visible, names) : jsonBlockVerdict(visible);
}

// A JSON block is a tool call when a tool-call key shows within the lookahead; any other first
// content is prose; a block that is still short may yet show the key.
function jsonBlockVerdict(visible: string): AnswerStart {
  if (!visible.startsWith("{") && !visible.startsWith("[")) return "text";
  if (TOOL_CALL_KEY.test(visible.slice(0, CONTENT_LOOKAHEAD_MAX_CHARS))) return "markup";
  return visible.length >= CONTENT_LOOKAHEAD_MAX_CHARS ? "text" : "pending";
}

const TAG_NAME_AT_START = /^\/?([a-z0-9_.:-]*)/u;
const MAX_TAG_LOOKAHEAD_CHARS = 96;
// A turn token right after the `<` (`TURN_TOKEN_BODY`), and a prefix of one that is still arriving.
const TURN_TOKEN_AT_START = new RegExp(`^(?:${TURN_TOKEN_BODY})`, "u");
const TURN_TOKEN_PREFIX = /^(?:\|[a-z_]{0,32}\|?|[a-z_]{1,32}\|)$/u;

// A `<` starts tool-call markup only when the name after it can be (a prefix of) an advertised tool
// or wrapper tag, is `function=`, or is a chat template's turn token: a model that writes the token
// and its call on one line must be held like the call, or its markup streams as prose and the call
// can no longer be retried (#4698 review). A name still arriving is undecided.
function classifyTagStart(afterAngle: string, names: readonly string[]): AnswerStart {
  const rest = afterAngle.slice(0, MAX_TAG_LOOKAHEAD_CHARS).toLowerCase();
  if (TURN_TOKEN_AT_START.test(rest)) return "markup";
  if (TURN_TOKEN_PREFIX.test(rest)) return "pending";
  const match = TAG_NAME_AT_START.exec(rest);
  const candidate = match?.[1] ?? "";
  const next = rest.charAt(match?.[0].length ?? 0);
  const plausible = names.some((name) => name.startsWith(candidate));
  if (next === "") return plausible ? "pending" : "text";
  return endsTagName(candidate, next, plausible) ? "markup" : "text";
}

// A tag name that is complete: `function=`, or the name of (a prefix of) a tool or wrapper tag
// followed by whitespace, `>` or `/`.
function endsTagName(candidate: string, next: string, plausible: boolean): boolean {
  if (candidate === "function" && next === "=") return true;
  return plausible && candidate !== "" && /[\s>/]/u.test(next);
}

function classifyFenceStart(text: string): AnswerStart {
  const end = text.indexOf("\n");
  // An incomplete opening line past the lookahead uses the existing bounded markup hold.
  if (end === -1) return text.length > PREFACE_WINDOW_MAX_CHARS ? "markup" : "pending";
  const opener = fenceOpener({ line: text.slice(0, end), at: 0 });
  if (opener === undefined) return "text";
  return isToolFence(opener) ? "markup" : "sample";
}

// What the first non-whitespace text of an answer says: a tool fence, `{`, `[` or a tool-named
// tag begins markup; a sample fence streams when its opening line is complete.
function classifyAnswerStart(text: string, names: readonly string[]): AnswerStart {
  const first = text.charAt(0);
  if (first === "<") return classifyTagStart(text.slice(1), names);
  if (first === "{" || first === "[") return "markup";
  if (first !== "`" && first !== "~") return "text";
  if (text.startsWith(first.repeat(3))) return classifyFenceStart(text);
  return text === first || text === first.repeat(2) ? "pending" : "text";
}
