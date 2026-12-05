/**
 * safe-markdown.ts — hand-rolled, line-based Markdown → AST parser.
 *
 * Design constraints (Issue #150):
 * - ZERO third-party dependencies.
 * - No dangerouslySetInnerHTML anywhere; the caller renders via JSX text nodes.
 * - NO regex used to detect HTML tags — CodeQL js/bad-tag-filter HIGH fires on
 *   any /<script/i style pattern. All tag/attribute scanning uses indexOf().
 * - Link href scheme: only http:// and https:// are allowed. Everything else
 *   (javascript:, data:, vbscript:, file:, etc.) falls through to plain text.
 */

import { scanMathSpan } from "./safe-markdown-math";

// SM-1: bound on recursive descent (blockquote → block parse, nested lists,
// nested inline emphasis). Past this depth the remaining content is emitted as a
// plain text/paragraph node instead of recursing, so an adversarial assistant
// response (e.g. 100 nested blockquotes) cannot blow the call stack and crash the
// whole chat view. 16 is well beyond any legible human-authored nesting.
const MAX_MARKDOWN_DEPTH = 16;
const MAX_ITALIC_LOOKAHEAD = 4096;

type SafeMarkdownAlignment = "left" | "right" | "center";

export interface SafeMarkdownNode {
  readonly kind:
    | "paragraph"
    | "heading"
    | "ul"
    | "ol"
    | "li"
    | "code-block"
    | "inline-code"
    | "link"
    | "text"
    | "blockquote"
    | "table"
    | "thead"
    | "tbody"
    | "tr"
    | "th"
    | "td"
    | "strong"
    | "em"
    | "hr"
    | "math";
  readonly children?: readonly SafeMarkdownNode[];
  readonly text?: string;
  readonly level?: 1 | 2 | 3 | 4 | 5 | 6;
  readonly language?: string;
  readonly start?: number;
  readonly href?: string;
  readonly align?: SafeMarkdownAlignment;
  /** `table` only: actual table escapes consumed, for body-free settled layout evidence. */
  readonly escapedPipeCount?: number;
  /** `math` only: true for display math (`$$…$$`, `\[…\]`), false for inline math. */
  readonly display?: boolean;
  /** `math` only: the verbatim source including its delimiters, for the plain-text fallback. */
  readonly raw?: string;
  /**
   * `code-block` only: true when the source ended before the closing fence arrived. A streamed
   * answer shows exactly this state until its fence closes; a closed fence never carries the flag.
   */
  readonly unterminated?: boolean;
}

/** Parser switches. Everything is off by default so existing callers keep their exact output. */
export interface SafeMarkdownParseOptions {
  /**
   * Claim `$…$`, `$$…$$`, `\(…\)` and `\[…\]` spans as `math` nodes before emphasis and links see
   * them, so `$a_b * c_d$` is not split into italics. Only complete spans are claimed: a delimiter
   * whose partner has not arrived stays prose, which is what a streamed answer shows meanwhile.
   */
  readonly math?: boolean;
}

// ---------------------------------------------------------------------------
// Security: indexOf-based dangerous-content detection.
// Deliberately NOT using regex (CodeQL js/bad-tag-filter HIGH).
// ---------------------------------------------------------------------------

/** Dangerous HTML tag prefixes — checked via .includes(), not regex. */
const DANGEROUS_TAGS = [
  "<script",
  "</script",
  "<iframe",
  "</iframe",
  "<object",
  "</object",
  "<embed",
  "</embed",
  "<style",
  "</style",
  "<svg",
  "</svg",
  "<form",
  "</form",
  "<meta",
  "<link",
  "<base",
] as const;

/** Whitespace-like chars that may precede an on* attribute. */
const ON_ATTR_PREFIXES = [" ", "\n", "\t", "'", '"'] as const;

/**
 * From `start`, skips a run of lowercase-ASCII identifier chars and returns true if the
 * next character (immediately after the run) is "=".
 */
function isAssignmentAfterIdentifier(lower: string, start: number): boolean {
  let j = start;
  while (j < lower.length) {
    const code = lower.codePointAt(j) ?? 0;
    if (code < 97 || code > 122) break;
    j++;
  }
  return j < lower.length && lower[j] === "=";
}

/** Returns true if `lower` has an "on<identifier>=" attribute starting right after index i. */
function isEventHandlerAt(lower: string, i: number): boolean {
  if (lower[i + 1] !== "o" || lower[i + 2] !== "n") return false;
  return isAssignmentAfterIdentifier(lower, i + 3);
}

/** Returns true if the lowercase string contains a dangerous on*= attribute. */
function containsEventHandler(lower: string): boolean {
  let i = 0;
  while (i < lower.length - 4) {
    const c = lower[i];
    if (
      ON_ATTR_PREFIXES.includes(c as (typeof ON_ATTR_PREFIXES)[number]) &&
      isEventHandlerAt(lower, i)
    ) {
      return true;
    }
    i++;
  }
  return false;
}

/**
 * Normalizes a string before danger scanning:
 * - lowercases
 * - strips NUL bytes (defence against `<\x00script>` obfuscation)
 * - collapses any ASCII whitespace immediately after `<` so `< script` → `<script`
 * Uses indexOf-based loops — no regex — to stay consistent with the rest of this file.
 */
function normalizeForDangerScan(source: string): string {
  const lower = source.toLowerCase();
  const noNul = lower.replaceAll("\x00", "");
  let out = "";
  for (let i = 0; i < noNul.length; i++) {
    const ch = noNul[i] ?? "";
    if (ch === "<") {
      out += "<";
      while (
        i + 1 < noNul.length &&
        (noNul[i + 1] === " " ||
          noNul[i + 1] === "\t" ||
          noNul[i + 1] === "\n" ||
          noNul[i + 1] === "\r")
      ) {
        i++;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

/** Returns true if the string contains a dangerous HTML construct. */
export function containsDangerousHtml(s: string): boolean {
  const normalized = normalizeForDangerScan(s);
  for (const tag of DANGEROUS_TAGS) {
    if (normalized.includes(tag)) return true;
  }
  return containsEventHandler(normalized);
}

/** Validates that a link href is safe (only http / https). */
function isSafeHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return trimmed.startsWith("http://") || trimmed.startsWith("https://");
}

// ---------------------------------------------------------------------------
// Inline parser: turns a string into inline nodes
// ---------------------------------------------------------------------------

/** Flush accumulated plain text into the nodes array. */
function flushText(nodes: SafeMarkdownNode[], raw: string, textStart: number, end: number): void {
  if (end > textStart) {
    nodes.push({ kind: "text", text: raw.slice(textStart, end) });
  }
}

/** Try to parse a backtick inline-code span starting at pos. Returns new pos or -1. */
function tryInlineCode(
  nodes: SafeMarkdownNode[],
  raw: string,
  pos: number,
  textStart: number,
  spans: ReadonlyMap<number, CodeSpanEnd>,
  includeSourceOffset = false,
): number {
  if (raw[pos] !== "`") return -1;
  const close = spans.get(pos);
  if (close === undefined) return -1;
  flushText(nodes, raw, textStart, pos);
  const text = raw.slice(pos + close.length, close.start).replaceAll(/\r\n?|\n/gu, " ");
  const padded = text.startsWith(" ") && text.endsWith(" ") && /[^ ]/u.test(text);
  nodes.push({
    kind: "inline-code",
    text: padded ? text.slice(1, -1) : text,
    ...(includeSourceOffset ? { start: pos } : {}),
  });
  return close.start + close.length;
}

interface CodeSpanEnd {
  readonly start: number;
  readonly length: number;
}

/** Index the next complete delimiter run of each length in one pass. */
function indexCodeSpanEnds(raw: string): ReadonlyMap<number, CodeSpanEnd> {
  const ends = new Map<number, CodeSpanEnd>();
  const last = new Map<number, number>();
  for (const match of raw.matchAll(/`+/gu)) {
    const length = match[0].length;
    const previous = last.get(length);
    if (previous !== undefined) ends.set(previous, { start: match.index, length });
    last.set(length, match.index);
  }
  return ends;
}

/**
 * Try to claim a math span (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) starting at pos. Returns new pos or -1.
 * A backslash-escaped dollar is the way to write a literal one in math mode, so it is consumed here
 * as a plain `$`; only the renderer decides what the TeX inside a span means.
 */
function tryMath(nodes: SafeMarkdownNode[], raw: string, pos: number, textStart: number): number {
  if (raw[pos] === "\\" && raw[pos + 1] === "$") {
    flushText(nodes, raw, textStart, pos);
    nodes.push({ kind: "text", text: "$" });
    return pos + 2;
  }
  const found = scanMathSpan(raw, pos);
  if (found === null) return -1;
  flushText(nodes, raw, textStart, pos);
  nodes.push({ kind: "math", text: found.text, raw: found.raw, display: found.display });
  return found.end;
}

/** Try to parse **bold** or __bold__ starting at pos. Returns new pos or -1. */
function tryBold(
  nodes: SafeMarkdownNode[],
  raw: string,
  pos: number,
  textStart: number,
  depth: number,
  math: boolean,
): number {
  const ch = raw[pos];
  const next = raw[pos + 1];
  if (pos + 1 >= raw.length) return -1;
  if (!((ch === "*" && next === "*") || (ch === "_" && next === "_"))) return -1;
  const marker = ch + next; // "**" or "__"
  const closeIdx = raw.indexOf(marker, pos + 2);
  if (closeIdx === -1) return -1;
  flushText(nodes, raw, textStart, pos);
  const inner = raw.slice(pos + 2, closeIdx);
  nodes.push({ kind: "strong", children: parseInline(inner, depth + 1, math) });
  return closeIdx + 2;
}

function isWordChar(value: string | undefined): boolean {
  if (value === undefined || value.length === 0) return false;
  const code = value.codePointAt(0) ?? 0;
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** Find the closing index of a single italic marker (ch). Returns -1 if not found. */
function findItalicClose(raw: string, ch: string, from: number): number {
  const end = Math.min(raw.length, from + MAX_ITALIC_LOOKAHEAD);
  for (let k = from; k < end; k++) {
    if (raw[k] === ch && raw[k - 1] !== ch && (k + 1 >= raw.length || raw[k + 1] !== ch)) {
      return k;
    }
  }
  return -1;
}

/** Try to parse *italic* or _italic_ (single marker) starting at pos. Returns new pos or -1. */
function tryItalic(
  nodes: SafeMarkdownNode[],
  raw: string,
  pos: number,
  textStart: number,
  depth: number,
  math: boolean,
): number {
  const ch = raw[pos];
  if (ch !== "*" && ch !== "_") return -1;
  if (ch === "_" && isWordChar(raw[pos - 1]) && isWordChar(raw[pos + 1])) return -1;
  if (raw[pos + 1] === ch) return -1; // double-marker handled by tryBold
  if (pos > 0 && raw[pos - 1] === ch) return -1;
  const closeIdx = findItalicClose(raw, ch, pos + 1);
  if (closeIdx === -1) return -1;
  if (ch === "_" && isWordChar(raw[closeIdx - 1]) && isWordChar(raw[closeIdx + 1])) return -1;
  flushText(nodes, raw, textStart, pos);
  nodes.push({
    kind: "em",
    children: parseInline(raw.slice(pos + 1, closeIdx), depth + 1, math),
  });
  return closeIdx + 1;
}

interface InlineDelimiterIndex {
  readonly bracketCloses: readonly number[];
  readonly parenCloses: readonly number[];
  readonly codeSpans: ReadonlyMap<number, CodeSpanEnd>;
  bracketCursor: number;
  parenCursor: number;
}

function buildInlineDelimiterIndex(raw: string): InlineDelimiterIndex {
  const bracketCloses: number[] = [];
  const parenCloses: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "]") bracketCloses.push(i);
    if (raw[i] === ")") parenCloses.push(i);
  }
  return {
    bracketCloses,
    parenCloses,
    codeSpans: indexCodeSpanEnds(raw),
    bracketCursor: 0,
    parenCursor: 0,
  };
}

function nextDelimiter(
  positions: readonly number[],
  cursor: number,
  minimum: number,
): { readonly position: number; readonly cursor: number } {
  let nextCursor = cursor;
  while ((positions[nextCursor] ?? -1) < minimum && nextCursor < positions.length) nextCursor++;
  return { position: positions[nextCursor] ?? -1, cursor: nextCursor };
}

function linkCodeSpans(text: string): readonly SafeMarkdownNode[] | undefined {
  const spans = indexCodeSpanEnds(text);
  if (spans.size === 0) return undefined;
  const nodes: SafeMarkdownNode[] = [];
  let start = 0;
  let pos = 0;
  while (pos < text.length) {
    const end = tryInlineCode(nodes, text, pos, start, spans, true);
    if (end !== -1) start = end;
    pos = end === -1 ? pos + 1 : end;
  }
  flushText(nodes, text, start, text.length);
  return nodes;
}

/** Try to parse [text](href) link starting at pos. Returns new pos or -1. */
function tryLink(
  nodes: SafeMarkdownNode[],
  raw: string,
  pos: number,
  textStart: number,
  delimiters: InlineDelimiterIndex,
): number {
  if (raw[pos] !== "[") return -1;
  const bracket = nextDelimiter(delimiters.bracketCloses, delimiters.bracketCursor, pos + 1);
  delimiters.bracketCursor = bracket.cursor;
  const bracketClose = bracket.position;
  if (bracketClose === -1 || raw[bracketClose + 1] !== "(") return -1;
  const paren = nextDelimiter(delimiters.parenCloses, delimiters.parenCursor, bracketClose + 2);
  delimiters.parenCursor = paren.cursor;
  const parenClose = paren.position;
  if (parenClose === -1) return -1;
  const linkText = raw.slice(pos + 1, bracketClose);
  const href = raw.slice(bracketClose + 2, parenClose);
  flushText(nodes, raw, textStart, pos);
  if (isSafeHref(href) && !containsDangerousHtml(linkText) && !containsDangerousHtml(href)) {
    const children = linkCodeSpans(linkText);
    nodes.push({
      kind: "link",
      text: linkText,
      href,
      ...(children === undefined ? {} : { children }),
    });
  } else {
    nodes.push({ kind: "text", text: `[${linkText}](${href})` });
  }
  return parenClose + 1;
}

const URL_BREAK_CHARS = new Set([" ", "\t", "\n", "<", ">", '"']);
const URL_TRAIL_CHARS = new Set([".", ",", ")", "]", "!", "?"]);

/** Find the end index of a URL starting at pos (exclusive). */
function findUrlEnd(raw: string, pos: number): number {
  let end = pos;
  while (end < raw.length && !URL_BREAK_CHARS.has(raw[end] ?? "")) {
    end++;
  }
  while (end > pos && URL_TRAIL_CHARS.has(raw[end - 1] ?? "")) {
    end--;
  }
  return end;
}

/** Try to auto-link a bare https:// or http:// URL starting at pos. Returns new pos or -1. */
function tryAutoLink(
  nodes: SafeMarkdownNode[],
  raw: string,
  pos: number,
  textStart: number,
): number {
  if (raw[pos] !== "h") return -1;
  const isHttps = raw.slice(pos, pos + 8) === "https://";
  const isHttp = raw.slice(pos, pos + 7) === "http://";
  if (!isHttps && !isHttp) return -1;
  const end = findUrlEnd(raw, pos);
  const minLen = isHttps ? 8 : 7;
  if (end - pos <= minLen) return -1;
  const url = raw.slice(pos, end);
  flushText(nodes, raw, textStart, pos);
  nodes.push({ kind: "link", text: url, href: url });
  return end;
}

/**
 * The inline construct that opens at `pos`, as the position just after it, or -1 when none does.
 * The scan is left to right and a claimed span is skipped whole, so a math span such as
 * `$a_b * c_d$` is taken at its opening `$` before the `_` and `*` inside it are ever looked at;
 * that is why it can no longer be split into italics.
 */
function tryInlineAt(
  nodes: SafeMarkdownNode[],
  raw: string,
  pos: number,
  textStart: number,
  depth: number,
  math: boolean,
  delimiters: InlineDelimiterIndex,
): number {
  const code = tryInlineCode(nodes, raw, pos, textStart, delimiters.codeSpans);
  if (code !== -1) return code;
  const mathEnd = math ? tryMath(nodes, raw, pos, textStart) : -1;
  if (mathEnd !== -1) return mathEnd;
  const bold = tryBold(nodes, raw, pos, textStart, depth, math);
  if (bold !== -1) return bold;
  const italic = tryItalic(nodes, raw, pos, textStart, depth, math);
  if (italic !== -1) return italic;
  const link = tryLink(nodes, raw, pos, textStart, delimiters);
  if (link !== -1) return link;
  return tryAutoLink(nodes, raw, pos, textStart);
}

function parseInline(raw: string, depth = 0, math = false): readonly SafeMarkdownNode[] {
  // SM-1: past the cap, stop recursing into nested emphasis and emit the rest as
  // a single plain-text node so deeply nested *_*_… cannot blow the stack.
  if (depth >= MAX_MARKDOWN_DEPTH) {
    return raw.length > 0 ? [{ kind: "text", text: raw }] : [];
  }
  const nodes: SafeMarkdownNode[] = [];
  const delimiters = buildInlineDelimiterIndex(raw);
  let pos = 0;
  let textStart = 0;

  while (pos < raw.length) {
    const newPos = tryInlineAt(nodes, raw, pos, textStart, depth, math, delimiters);
    if (newPos === -1) {
      pos++;
    } else {
      textStart = newPos;
      pos = newPos;
    }
  }

  flushText(nodes, raw, textStart, raw.length);
  return nodes;
}

// ---------------------------------------------------------------------------
// Table parsing helpers
// ---------------------------------------------------------------------------

function parseAlignment(cell: string): SafeMarkdownAlignment | undefined {
  const t = cell.trim();
  const startsColon = t.startsWith(":");
  const endsColon = t.endsWith(":");
  if (startsColon && endsColon) return "center";
  if (endsColon) return "right";
  if (startsColon) return "left";
  return undefined;
}

function splitTableRow(line: string): { cells: string[]; escapedPipeCount: number } {
  const row = line.trim();
  const cells: string[] = [];
  let start = 0;
  let escaped = false;
  let escapedPipeCount = 0;
  for (let index = 0; index < row.length; index++) {
    const character = row[index];
    if (character === "|") {
      if (escaped) escapedPipeCount++;
      else {
        cells.push(row.slice(start, index));
        start = index + 1;
      }
    }
    escaped = character === "\\" && !escaped;
  }
  cells.push(row.slice(start));
  if (row.startsWith("|")) cells.shift();
  if (cells.length > 1 && start === row.length) cells.pop();
  // GFM example 200: this escape belongs to the table, even inside inline code. Keep every
  // other backslash intact; source offsets are still owned by the original Markdown text.
  return { cells: cells.map((cell) => cell.replaceAll(String.raw`\|`, "|")), escapedPipeCount };
}

function isSeparatorRow(cells: string[]): boolean {
  if (cells.length === 0) return false;
  for (const cell of cells) {
    const t = cell.trim().replace(/^:/, "").replace(/:$/, "");
    if (!/^-+$/.test(t)) return false;
  }
  return true;
}

function makeThNode(
  cell: string,
  align: SafeMarkdownAlignment | undefined,
  math: boolean,
): SafeMarkdownNode {
  const base: SafeMarkdownNode = { kind: "th", children: parseInline(cell.trim(), 0, math) };
  return align !== undefined ? { ...base, align } : base;
}

function makeTdNode(
  cell: string,
  align: SafeMarkdownAlignment | undefined,
  math: boolean,
): SafeMarkdownNode {
  const base: SafeMarkdownNode = { kind: "td", children: parseInline(cell.trim(), 0, math) };
  return align !== undefined ? { ...base, align } : base;
}

function parseTable(
  headerLine: string,
  separatorLine: string,
  bodyLines: string[],
  math: boolean,
): SafeMarkdownNode {
  const header = splitTableRow(headerLine);
  const body = bodyLines.map(splitTableRow);
  const sepCells = splitTableRow(separatorLine).cells;
  const alignments = sepCells.map(parseAlignment);

  const thNodes = header.cells.map((cell, ci) => makeThNode(cell, alignments[ci], math));
  const theadNode: SafeMarkdownNode = {
    kind: "thead",
    children: [{ kind: "tr", children: thNodes }],
  };

  const trNodes = body.map(({ cells }) => {
    const tdNodes = cells.map((cell, ci) => makeTdNode(cell, alignments[ci], math));
    return { kind: "tr" as const, children: tdNodes };
  });

  const escapedPipeCount = body.reduce(
    (count, row) => count + row.escapedPipeCount,
    header.escapedPipeCount,
  );
  return {
    kind: "table",
    children: [theadNode, { kind: "tbody", children: trNodes }],
    ...(escapedPipeCount > 0 ? { escapedPipeCount } : {}),
  };
}

// ---------------------------------------------------------------------------
// List parsing
// ---------------------------------------------------------------------------

interface ListItemRaw {
  text: string;
  indent: number;
  start?: number;
}

function isUnorderedBullet(line: string): ({ match: true } & ListItemRaw) | { match: false } {
  const m = /^( *)([*+\-]) (.*)$/.exec(line); // eslint-disable-line no-useless-escape
  if (!m) return { match: false };
  return { match: true, indent: m[1]?.length ?? 0, text: m[3] ?? "" };
}

function isOrderedBullet(
  line: string,
): { match: true; indent: number; text: string; start: number } | { match: false } {
  const m = /^( *)(\d{1,9})\. (.*)$/.exec(line);
  if (!m) return { match: false };
  return { match: true, indent: m[1]?.length ?? 0, text: m[3] ?? "", start: Number(m[2]) };
}

function listStartAttributes(
  items: readonly ListItemRaw[],
  ordered: boolean,
): { readonly start?: number } {
  return ordered ? { start: items[0]?.start ?? 1 } : {};
}

function buildListNodes(
  items: ListItemRaw[],
  ordered: boolean,
  depth: number,
  math: boolean,
): SafeMarkdownNode {
  const listKind = ordered ? ("ol" as const) : ("ul" as const);
  const children: SafeMarkdownNode[] = [];
  let i = 0;

  while (i < items.length) {
    const item = items[i];
    if (item === undefined) {
      i++;
      continue;
    }
    const myIndent = item.indent;

    const nestedItems: ListItemRaw[] = [];
    i++;
    while (i < items.length) {
      const next = items[i];
      if (next === undefined || next.indent <= myIndent) break;
      nestedItems.push(next);
      i++;
    }

    const liChildren: SafeMarkdownNode[] = [...parseInline(item.text, 0, math)];
    // SM-1: only descend into a nested list while under the depth cap; otherwise
    // flatten the nested items into this item's text so we stop recursing.
    if (nestedItems.length > 0 && depth < MAX_MARKDOWN_DEPTH) {
      liChildren.push(buildListNodes(nestedItems, ordered, depth + 1, math));
    } else if (nestedItems.length > 0) {
      liChildren.push({ kind: "text", text: nestedItems.map((n) => n.text).join("\n") });
    }
    children.push({ kind: "li", children: liChildren });
  }

  return { kind: listKind, children, ...listStartAttributes(items, ordered) };
}

// ---------------------------------------------------------------------------
// Block-level parser helpers
// ---------------------------------------------------------------------------

function isTableRow(line: string): boolean {
  return line.includes("|");
}

function isHrLine(line: string): boolean {
  const t = line.trim();
  return /^(-{3,}|\*{3,}|_{3,})$/.test(t);
}

interface ParseContext {
  lines: string[];
  i: number;
  // SM-1: recursive descent depth (incremented when a blockquote re-enters the
  // block parser). Bounds stack growth on adversarial nested input.
  depth: number;
  // Whether inline parsing claims math spans (see SafeMarkdownParseOptions).
  math: boolean;
}

function consumeCodeBlock(
  ctx: ParseContext,
  fence: string,
  lang: string | undefined,
): SafeMarkdownNode {
  const codeLines: string[] = [];
  let closed = false;
  ctx.i++;
  while (ctx.i < ctx.lines.length) {
    const codeLine = ctx.lines[ctx.i] ?? "";
    const closeFence = /^(`{3,}|~{3,})\s*$/.exec(codeLine.trim());
    if (closeFence !== null) {
      const closer = closeFence[1] ?? "";
      if (closer.startsWith(fence[0] ?? "") && closer.length >= fence.length) {
        ctx.i++;
        closed = true;
        break;
      }
    }
    codeLines.push(codeLine);
    ctx.i++;
  }
  const codeText = codeLines.join("\n");
  const base: SafeMarkdownNode = closed
    ? { kind: "code-block", text: codeText }
    : { kind: "code-block", text: codeText, unterminated: true };
  return lang !== undefined ? { ...base, language: lang } : base;
}

function consumeBlockquote(ctx: ParseContext): SafeMarkdownNode {
  const quoteLines: string[] = [];
  while (ctx.i < ctx.lines.length) {
    const ql = ctx.lines[ctx.i] ?? "";
    if (ql.trimStart().startsWith("> ") || ql.trim() === ">") {
      quoteLines.push(ql.replace(/^( *)> ?/, ""));
      ctx.i++;
    } else {
      break;
    }
  }
  const inner = quoteLines.join("\n");
  // SM-1: past the cap, stop re-entering the block parser — emit the quoted body
  // as a plain paragraph so deeply nested blockquotes cannot blow the stack.
  if (ctx.depth >= MAX_MARKDOWN_DEPTH) {
    return {
      kind: "blockquote",
      children: [{ kind: "paragraph", children: [{ kind: "text", text: inner }] }],
    };
  }
  const innerNodes = parseBlocks(inner, ctx.depth + 1, ctx.math);
  return { kind: "blockquote", children: [...innerNodes] };
}

function consumeTable(ctx: ParseContext, headerLine: string): SafeMarkdownNode {
  // ctx.i points at the header line when called — advance past it to reach the separator.
  ctx.i++;
  const separatorLine = ctx.lines[ctx.i] ?? "";
  const bodyLines: string[] = [];
  ctx.i++; // advance past separator to body rows
  while (ctx.i < ctx.lines.length) {
    const tl = ctx.lines[ctx.i] ?? "";
    if (tl.trim() === "" || !isTableRow(tl.trim())) break;
    bodyLines.push(tl);
    ctx.i++;
  }
  return parseTable(headerLine, separatorLine, bodyLines, ctx.math);
}

function consumeList(ctx: ParseContext, ordered: boolean): SafeMarkdownNode {
  const items: ListItemRaw[] = [];
  const checker = ordered ? isOrderedBullet : isUnorderedBullet;
  while (ctx.i < ctx.lines.length) {
    const ll = ctx.lines[ctx.i] ?? "";
    const c = checker(ll);
    if (c.match) {
      items.push({
        text: c.text,
        indent: c.indent,
        ...(c.start !== undefined ? { start: c.start } : {}),
      });
      ctx.i++;
    } else if (ll.trim() === "") {
      break;
    } else {
      break;
    }
  }
  return buildListNodes(items, ordered, ctx.depth, ctx.math);
}

function isBlockStarter(line: string): boolean {
  const t = line.trim();
  if (t === "") return true;
  if (/^#{1,6} /.test(t)) return true;
  if (line.trimStart().startsWith("> ")) return true;
  if (/^(`{3,}|~{3,})/.test(t)) return true;
  if (isUnorderedBullet(line).match) return true;
  if (isOrderedBullet(line).match) return true;
  return isHrLine(line);
}

function consumeParagraph(ctx: ParseContext): SafeMarkdownNode | null {
  const paraLines: string[] = [];
  while (ctx.i < ctx.lines.length) {
    const pl = ctx.lines[ctx.i] ?? "";
    if (isBlockStarter(pl)) break;
    paraLines.push(pl);
    ctx.i++;
  }
  if (paraLines.length === 0) return null;
  return { kind: "paragraph", children: parseInline(paraLines.join("\n"), 0, ctx.math) };
}

// ---------------------------------------------------------------------------
// Block dispatcher — returns true if a node was pushed and ctx advanced
// ---------------------------------------------------------------------------

function tryConsumeCodeFence(ctx: ParseContext, line: string, nodes: SafeMarkdownNode[]): boolean {
  const fenceMatch = /^(`{3,}|~{3,})(\S*)/.exec(line.trim());
  if (fenceMatch === null) return false;
  const fence = fenceMatch[1] ?? "```";
  const rawLang = fenceMatch[2];
  const lang = rawLang !== undefined && rawLang.length > 0 ? rawLang : undefined;
  nodes.push(consumeCodeBlock(ctx, fence, lang));
  return true;
}

function tryConsumeHeading(ctx: ParseContext, line: string, nodes: SafeMarkdownNode[]): boolean {
  const headingMatch = /^(#{1,6}) (.+)$/.exec(line.trim());
  if (headingMatch === null) return false;
  const hashes = headingMatch[1] ?? "";
  const level = Math.min(hashes.length, 6) as 1 | 2 | 3 | 4 | 5 | 6;
  const text = headingMatch[2] ?? "";
  nodes.push({ kind: "heading", level, children: parseInline(text, 0, ctx.math) });
  ctx.i++;
  return true;
}

function tryConsumeTable(ctx: ParseContext, line: string, nodes: SafeMarkdownNode[]): boolean {
  if (!isTableRow(line.trim())) return false;
  const nextLine = ctx.lines[ctx.i + 1] ?? "";
  if (!isSeparatorRow(splitTableRow(nextLine).cells)) return false;
  nodes.push(consumeTable(ctx, line));
  return true;
}

function isBlockquoteLine(line: string): boolean {
  return line.trimStart().startsWith("> ") || line.trim() === ">";
}

function tryConsumeList(ctx: ParseContext, line: string, nodes: SafeMarkdownNode[]): boolean {
  if (isUnorderedBullet(line).match) {
    nodes.push(consumeList(ctx, false));
    return true;
  }
  if (isOrderedBullet(line).match) {
    nodes.push(consumeList(ctx, true));
    return true;
  }
  return false;
}

/** Dispatch one block element from ctx. */
function dispatchBlock(ctx: ParseContext, nodes: SafeMarkdownNode[]): void {
  const line = ctx.lines[ctx.i] ?? "";
  if (line.trim() === "") {
    ctx.i++;
    return;
  }
  if (tryConsumeCodeFence(ctx, line, nodes)) return;
  if (tryConsumeHeading(ctx, line, nodes)) return;
  if (isHrLine(line)) {
    nodes.push({ kind: "hr" });
    ctx.i++;
    return;
  }
  if (isBlockquoteLine(line)) {
    nodes.push(consumeBlockquote(ctx));
    return;
  }
  if (tryConsumeTable(ctx, line, nodes)) return;
  if (tryConsumeList(ctx, line, nodes)) return;
  const para = consumeParagraph(ctx);
  if (para !== null) nodes.push(para);
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

// SM-1: depth-aware block parser. `parseSafeMarkdown` is the public depth-0 entry;
// `consumeBlockquote` re-enters here with an incremented depth.
function parseBlocks(source: string, depth: number, math: boolean): readonly SafeMarkdownNode[] {
  const nodes: SafeMarkdownNode[] = [];
  const ctx: ParseContext = { lines: source.split("\n"), i: 0, depth, math };
  while (ctx.i < ctx.lines.length) {
    dispatchBlock(ctx, nodes);
  }
  return nodes;
}

export function parseSafeMarkdown(
  source: string,
  options: SafeMarkdownParseOptions = {},
): readonly SafeMarkdownNode[] {
  return parseBlocks(source, 0, options.math === true);
}

/** User prose stays literal; only fenced code enters the existing safe code renderer. */
export function parseSafeUserInput(source: string): readonly SafeMarkdownNode[] {
  const nodes: SafeMarkdownNode[] = [];
  const ctx: ParseContext = { lines: source.split("\n"), i: 0, depth: 0, math: false };
  let prose: string[] = [];
  const flush = (): void => {
    if (prose.length > 0)
      nodes.push({ kind: "paragraph", children: [{ kind: "text", text: prose.join("\n") }] });
    prose = [];
  };
  while (ctx.i < ctx.lines.length) {
    const line = ctx.lines[ctx.i] ?? "";
    if (/^(`{3,}|~{3,})(\S*)/u.test(line.trim())) {
      flush();
      tryConsumeCodeFence(ctx, line, nodes);
    } else {
      prose.push(line);
      ctx.i++;
    }
  }
  flush();
  return nodes;
}
