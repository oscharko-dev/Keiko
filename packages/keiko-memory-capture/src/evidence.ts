// The person's own words behind a model's quote, and whether those words are the person's own
// statement or material they copied (quotation marks, code, a quoted line). Structure only:
// characters, punctuation and Unicode classes, no word of any language (#4205 decision 33). Moved
// out of fact-admission.ts and fact-admission-guards.ts (#4205 step L0) so the deletion steps can
// remove the admission chain while learning keeps its verbatim-evidence check.

import { REDACTION_PLACEHOLDER } from "@oscharko-dev/keiko-security";

import { looksLikePersonalIdentifier } from "./secret-patterns.js";

export const EVIDENCE_MAX_CHARS = 400;
const QUOTE_OPENERS = new Set(["„", "«", "‚"]);
const QUOTE_CLOSERS = new Set(["”", "»"]);
const QUOTE_TOGGLES = new Set(['"', "“"]);
const QUOTED_LINE_RE = /^[ \t]*(?:>|&gt;)/u;
const FENCE_RE = /^[ \t]{0,3}(?:`{3,}|~{3,})/u;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const SINGLE_QUOTES = new Set(["'", "‘", "’"]);

// Whether a position lies inside a Markdown fenced block (closed, or open to the end of the text)
// or an inline code span of its line.
export function isInsideCode(text: string, position: number): boolean {
  let offset = 0;
  let fenced = false;
  for (const line of text.split("\n")) {
    const lineEnd = offset + line.length;
    const opensOrCloses = FENCE_RE.test(line);
    if (position <= lineEnd) {
      if (fenced || opensOrCloses) return true;
      return isInsideInlineCode(line, position - offset);
    }
    if (opensOrCloses) fenced = !fenced;
    offset = lineEnd + 1;
  }
  return false;
}

// The end of the backtick run that starts at `from`.
function runEnd(line: string, from: number): number {
  let end = from;
  while (line.charAt(end) === "`") end += 1;
  return end;
}

// Where a backtick run of exactly `length` starts at or after `from`, or -1.
function closingRun(line: string, from: number, length: number): number {
  for (let at = line.indexOf("`", from); at !== -1; at = line.indexOf("`", runEnd(line, at))) {
    if (runEnd(line, at) - at === length) return at;
  }
  return -1;
}

// An inline code span opens and closes with backtick runs of the same length. One linear scan.
function isInsideInlineCode(line: string, at: number): boolean {
  for (let open = line.indexOf("`"); open !== -1 && open < at;) {
    const length = runEnd(line, open) - open;
    const close = closingRun(line, open + length, length);
    if (close === -1) return false;
    if (at < close + length) return at > open;
    open = line.indexOf("`", close + length);
  }
  return false;
}

function closesAt(text: string, at: number): boolean {
  if (!SINGLE_QUOTES.has(text.charAt(at))) return false;
  const before = text.charAt(at - 1);
  const afterIsWord = LETTER_OR_DIGIT_RE.test(text.charAt(at + 1));
  if (afterIsWord) return false;
  return LETTER_OR_DIGIT_RE.test(before) || (before !== "" && !/\s/u.test(before));
}

// Whether a quote opened here closes later on the same line. An elision ("die '90er", "'cause")
// opens nothing, so it cannot hide the rest of the turn.
function closesLaterOnLine(text: string, at: number): boolean {
  for (let next = at + 2; next < text.length && text.charAt(next) !== "\n"; next += 1) {
    if (closesAt(text, next)) return true;
  }
  return false;
}

// An apostrophe sits inside a word ("don't", "Anna's"); a quote opens after a non-letter before a
// letter when it closes later on its line, and closes after a non-space before a non-letter.
export function singleQuoteRole(text: string, at: number): "open" | "close" | null {
  if (!SINGLE_QUOTES.has(text.charAt(at))) return null;
  const beforeIsWord = LETTER_OR_DIGIT_RE.test(text.charAt(at - 1));
  const afterIsWord = LETTER_OR_DIGIT_RE.test(text.charAt(at + 1));
  if (!beforeIsWord && afterIsWord) return closesLaterOnLine(text, at) ? "open" : null;
  return closesAt(text, at) ? "close" : null;
}

export function isQuote(char: string): boolean {
  return QUOTE_OPENERS.has(char) || QUOTE_CLOSERS.has(char) || QUOTE_TOGGLES.has(char);
}

export function isInsideQuotes(text: string, end: number): boolean {
  let open = false;
  for (let at = 0; at < end; at += 1) {
    const char = text.charAt(at);
    const single = singleQuoteRole(text, at);
    if (QUOTE_OPENERS.has(char) || single === "open") open = true;
    else if (QUOTE_CLOSERS.has(char) || single === "close") open = false;
    else if (QUOTE_TOGGLES.has(char)) open = !open;
  }
  return open;
}

/**
 * Whether words at this position stand inside quotation marks, a code block or a quoted ("> ")
 * line: the marks of material the person copied, read from punctuation alone, no word list
 * (#4697).
 */
export function isMarkedAsQuoted(text: string, start: number): boolean {
  return isInsideQuotes(text, start) || isInsideCode(text, start) || isOnQuotedLine(text, start);
}

/** Whether a position stands on a line the person marked as quoted ("> "). */
export function isOnQuotedLine(text: string, start: number): boolean {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  return QUOTED_LINE_RE.test(text.slice(lineStart));
}

// The model's answer reaches the learner through the strict projection, which masks an identifier
// such as an IBAN (under KEIKO_CONTENT_REDACTION=on the model's input is masked too). The quote then
// holds the placeholder where the person wrote the identifier and is not verbatim, though what the
// person said was an identifier Keiko never keeps (#4206). The quote's other parts are found in
// order in the person's words; a masked span between them that is an identifier names the real
// reason. A span stays inside its own sentence and is short, so a quote the model made up cannot
// borrow an identifier from elsewhere in the message. No pattern is built from the quote.
//
// The projection reads a JSON answer by its values and masks a value holding an identifier whole,
// so the quote can also be the bare placeholder. Nothing of it can be located then; the identifier
// in the person's own message is the reason the value was masked. This only names the reason of a
// quote that is dropped anyway; it never admits one.
const MASKED_SPAN_MAX_CHARS = 64;
const MASK_SENTENCE_END_RE = /[.!?](?=\s|$)/u;
const MASK_SENTENCE_ENDS_RE = /[.!?](?=\s|$)/gu;

function sentenceHead(text: string, to: number): string {
  const head = text.slice(0, to);
  let from = 0;
  for (const end of head.matchAll(MASK_SENTENCE_ENDS_RE)) from = end.index + 1;
  return head.slice(from).trimStart();
}

function sentenceTail(text: string, from: number): string {
  const tail = text.slice(from);
  const end = MASK_SENTENCE_END_RE.exec(tail);
  return end === null ? tail : tail.slice(0, end.index);
}

function middleSpans(parts: readonly string[], text: string, end: number): string[] | null {
  const spans: string[] = [];
  let cursor = end;
  for (const [index, part] of parts.entries()) {
    if (part.length === 0) {
      if (index !== parts.length - 1) return null;
      spans.push(sentenceTail(text, cursor));
      continue;
    }
    const start = text.indexOf(part, cursor + 1);
    if (start === -1) return null;
    spans.push(text.slice(cursor, start));
    cursor = start + part.length;
  }
  return spans;
}

function maskedSpans(evidence: string, text: string): readonly string[] {
  const [first = "", second = "", ...rest] = evidence.split(REDACTION_PLACEHOLDER);
  const anchor = first.length > 0 ? first : second;
  const at = text.indexOf(anchor);
  if (anchor.length === 0 || at === -1) return [];
  const head = first.length > 0 ? [] : [sentenceHead(text, at)];
  const tail = first.length > 0 ? [second, ...rest] : rest;
  const spans = middleSpans(tail, text, at + anchor.length);
  if (spans === null) return [];
  const all = [...head, ...spans];
  const bounded = all.every(
    (span) =>
      span.trim().length > 0 &&
      span.length <= MASKED_SPAN_MAX_CHARS &&
      !MASK_SENTENCE_END_RE.test(span),
  );
  return bounded ? all : [];
}

function quotesMaskedIdentifier(evidence: string, text: string): boolean {
  if (!evidence.includes(REDACTION_PLACEHOLDER)) return false;
  if (evidence === REDACTION_PLACEHOLDER) return looksLikePersonalIdentifier(text);
  return maskedSpans(evidence, text).some((span) => looksLikePersonalIdentifier(span));
}

// Where the model's quote stands in the person's words (#4697, #4787). Quotes are compared after NFC
// and whitespace normalisation, so a model that writes one space where the person typed two still
// quotes them. A model may also end its quote with a full stop where the person went on: that one
// stop may be missing from the person's words, and nothing else may differ. The span returned is
// always the person's own, and where it ends is still judged by admission.
const MAX_SPAN_WORDS = 200;

function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

function afterWhitespace(text: string, at: number): number {
  let next = at;
  while (next < text.length && /\s/u.test(text.charAt(next))) next += 1;
  return next;
}

// Where the words, one after the other from this place on, end in the text.
function endOfWords(text: string, start: number, words: readonly string[]): number | undefined {
  let at = start;
  for (const [index, word] of words.entries()) {
    const next = index === 0 ? at : afterWhitespace(text, at);
    if ((index > 0 && next === at) || !text.startsWith(word, next)) return undefined;
    at = next + word.length;
  }
  return at;
}

function placeOf(text: string, quoted: string): readonly [number, number] | undefined {
  const exact = text.indexOf(quoted);
  if (exact !== -1) return [exact, exact + quoted.length];
  const words = quoted.split(/\s+/u);
  const first = words[0] ?? "";
  if (words.length > MAX_SPAN_WORDS) return undefined;
  for (let at = text.indexOf(first); at !== -1; at = text.indexOf(first, at + 1)) {
    const end = endOfWords(text, at, words);
    if (end !== undefined) return [at, end];
  }
  return undefined;
}

/** The person's own words a model quote stands for; a quote they did not say comes back unchanged. */
export function originalSpan(userText: string, evidence: string): string {
  const text = userText.normalize("NFC");
  const quoted = evidence.normalize("NFC").trim();
  if (!hasWords(quoted)) return evidence;
  const place =
    placeOf(text, quoted) ??
    (quoted.endsWith(".") ? placeOf(text, quoted.slice(0, -1)) : undefined);
  return place === undefined ? evidence : text.slice(...place);
}

export type EvidenceDropReason =
  "no-evidence" | "evidence-too-long" | "evidence-not-verbatim" | "personal-identifier";

/** Whether the model's quote is the person's own words, verbatim and of bounded length. */
export function verbatimEvidenceDropReason(
  evidence: string,
  text: string,
): EvidenceDropReason | null {
  if (!hasWords(evidence)) return "no-evidence";
  if (evidence.length > EVIDENCE_MAX_CHARS) return "evidence-too-long";
  if (!text.includes(evidence)) {
    return quotesMaskedIdentifier(evidence, text) ? "personal-identifier" : "evidence-not-verbatim";
  }
  return null;
}
