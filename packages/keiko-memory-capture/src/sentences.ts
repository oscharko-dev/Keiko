// Where the person's sentences end, read from marks, digits and letter case alone: no word and no
// date name of any language decides it (#4205 L3). Learning splits a message once with these rules,
// and admission reads the sentence around a quote with the same ones.

// Stops that need a space after them ("." "!" "?" "…") and full-width stops that end a sentence as
// they stand ("。" "！" "？").
const SPACED_STOPS = new Set([".", "!", "?", "…"]);
const FULL_WIDTH_STOPS = new Set(["。", "！", "？"]);
const LOWER_CASE_OR_DIGIT_RE = /[\p{Ll}\p{N}]/u;
const DIGIT_RE = /\p{N}/u;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const SPACE_RE = /\s/u;

/**
 * Whether the full stop at this position follows a number of one or two digits, as a day or an ordinal
 * does ("14. März", "1. Mai"), and also a version or an age ("PostgreSQL 16.", "I am 25."). Marks
 * alone cannot tell which: such a stop ends a sentence, and only a quote the model took across it
 * may read it as a day.
 */
export function followsShortNumber(text: string, at: number): boolean {
  if (text.charAt(at) !== ".") return false;
  let start = at;
  while (start > 0 && DIGIT_RE.test(text.charAt(start - 1))) start -= 1;
  const digits = at - start;
  return digits >= 1 && digits <= 2 && !WORD_CHAR_RE.test(text.charAt(start - 1));
}

/**
 * Whether the sentence ends at this position: a line break always ends one; a full-width stop ends
 * one; a stop ends one when the text ends there, or when a space follows and the next word starts
 * neither in lower case nor with a digit ("z.B. bei Zahlen", "Feb. 14", "31.12.2027" go on).
 */
export function endsSentenceAt(text: string, at: number): boolean {
  const char = text.charAt(at);
  if (char === "\n" || FULL_WIDTH_STOPS.has(char)) return true;
  if (!SPACED_STOPS.has(char)) return false;
  if (at + 1 >= text.length) return true;
  if (!SPACE_RE.test(text.charAt(at + 1))) return false;
  return !LOWER_CASE_OR_DIGIT_RE.test(firstAfterSpace(text, at + 1));
}

// The first character after the run of spaces at `from`; empty at the end of the text. Each stop
// reads only the spaces after it, so splitting a message stays linear in its length.
function firstAfterSpace(text: string, from: number): string {
  let at = from;
  while (at < text.length && SPACE_RE.test(text.charAt(at))) at += 1;
  return text.charAt(at);
}

/** The person's sentences, verbatim and trimmed, in order; blank lines hold none. */
export function sentencesOf(text: string): readonly string[] {
  const sentences: string[] = [];
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    if (!endsSentenceAt(text, at)) continue;
    sentences.push(text.slice(start, text.charAt(at) === "\n" ? at : at + 1).trim());
    start = at + 1;
  }
  sentences.push(text.slice(start).trim());
  return sentences.filter((sentence) => sentence.length > 0);
}

export interface SentenceSpan {
  readonly from: number;
  readonly to: number;
}

/** The sentence around [start, end): from the sentence end before start to the one at or after end. */
export function sentenceAround(text: string, start: number, end: number): SentenceSpan {
  let from = start;
  while (from > 0 && !endsSentenceAt(text, from - 1)) from -= 1;
  let to = end;
  if (!(end > start && endsSentenceAt(text, end - 1))) {
    while (to < text.length && !endsSentenceAt(text, to)) to += 1;
    to = Math.min(text.length, to + 1);
  }
  return { from, to };
}

/**
 * Whether [start, end) runs over a sentence end: a quote over two sentences is two facts or none.
 * A full stop after a short number inside it reads as a day ("bis zum 14. März"), since the model
 * took the quote across it; outside a quote it ends the sentence, so widening never joins two
 * statements ("PostgreSQL 16. Ich trinke Tee").
 */
export function spansSentences(text: string, start: number, end: number): boolean {
  for (let at = start; at < end - 1; at += 1) {
    if (endsSentenceAt(text, at) && !followsShortNumber(text, at)) return true;
  }
  return false;
}

/**
 * The person's sentence that holds the quote where it first stands, verbatim and trimmed, with its
 * place in the NFC text. Read outward from the quote, so a day's stop the quote holds ("bis zum 14.
 * März") stays inside it, the same sentence admission reads (#4205 L3). Undefined when the message
 * does not hold the quote or the quote runs over two sentences.
 */
export function sentenceHolding(
  userText: string,
  quote: string,
): (SentenceSpan & { readonly text: string }) | undefined {
  const text = userText.normalize("NFC");
  const words = quote.normalize("NFC").trim();
  const at = words.length === 0 ? -1 : text.indexOf(words);
  if (at === -1 || spansSentences(text, at, at + words.length)) return undefined;
  const span = sentenceAround(text, at, at + words.length);
  return { ...span, text: text.slice(span.from, span.to).trim() };
}
