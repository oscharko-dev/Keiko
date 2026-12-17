// Whether a fact the model proposes is admitted. The model understands the person's message and
// decides what is worth remembering; code checks only structure (#4205 decision 33, step L2):
//   - the evidence is the person's own words, verbatim and of bounded length (evidence.ts);
//   - the stored words are the person's whole clause around the quote, found by marks alone, so a
//     cut quote ("Ich mag Tabellen" out of "Ich mag Tabellen nicht") never stores words that say
//     something else inside that clause; a quote over two sentences is dropped;
//   - neither the evidence nor the statement holds a personal identifier (the secret floor);
//   - the stored fact is the person's own words, so no paraphrase replaces what they said.
// No word of any language decides admission: past tense, "we", relatives, questions, requests,
// hypotheticals, irony, uncertainty and whose fact it is are the model's judgement.

import { statedDateDots, statedDateEnd } from "./intent-explicit.js";
import { looksLikePersonalIdentifier } from "./secret-patterns.js";
import { EVIDENCE_MAX_CHARS, verbatimEvidenceDropReason } from "./evidence.js";

// The closed vocabulary of drop reasons. It stays complete so the Activity Log, the learning
// journal and older reports keep one vocabulary; since #4205 L2 admission itself emits only the
// evidence reasons, "not-clause-boundary" and "personal-identifier", and the learner may still drop
// for "not-entailed" or "past-statement".
export const FACT_DROP_REASONS = [
  "no-evidence",
  "evidence-not-verbatim",
  "evidence-too-long",
  "not-clause-boundary",
  "question",
  "request",
  "past-statement",
  "quoted",
  "hypothetical",
  "ironic",
  "negated-context",
  "uncertain",
  "not-self",
  "we-statement",
  "no-first-person",
  "third-party",
  "not-entailed",
  "polarity-changed",
  "personal-identifier",
] as const;

export type FactDropReason = (typeof FACT_DROP_REASONS)[number];

export const FACT_SUBJECTS = ["self", "team", "other", "unclear"] as const;

export type FactSubject = (typeof FACT_SUBJECTS)[number];

export interface ProposedFact {
  readonly body: string;
  readonly evidence: string;
  readonly about: string;
  // What is true now when the person told of something they did or reached ("I live in Hamburg" for
  // "I moved to Hamburg"), as the model states it. Null when it named no such change (#4792).
  readonly state?: string | null;
}

export type FactAdmission =
  | {
      readonly admitted: true;
      // The person's sentence or sentences the evidence stands in, verbatim.
      readonly sentence: string;
      // The person's verbatim words the fact rests on.
      readonly evidence: string;
      // The person's own words for the fact: what is stored.
      readonly claim: string;
      // "team" is the person's team or project as a whole; its fact belongs to the project. Every
      // other fact the person tells, about themself or about someone in their life, is theirs.
      readonly subject: "self" | "team";
      readonly confidence: number;
    }
  | { readonly admitted: false; readonly reason: FactDropReason };

// One fixed confidence for an admitted fact: the value a fact the person stated in the first person
// received before #4205 L2, so retrieval's staleness threshold treats learned facts as before.
export const ADMITTED_FACT_CONFIDENCE = 0.85;

const STOP_RE = /[.!?…]/u;
const LOWER_CASE_RE = /\p{Ll}/u;

// A line break ends a sentence. A stop ends one when the text ends or a space follows that does not
// go on in lower case ("z.B. bei Zahlen" goes on), and never inside a stated date ("31.12.2027",
// "14. März") or a number ("3.5"). Marks and letter case only; no word of any language.
function endsSentenceAt(text: string, at: number, dateDots: ReadonlySet<number>): boolean {
  const char = text.charAt(at);
  if (char === "\n") return true;
  if (!STOP_RE.test(char) || dateDots.has(at)) return false;
  const rest = text.slice(at + 1, at + 3);
  if (rest.length === 0) return true;
  if (!/^\s/u.test(rest)) return false;
  return !LOWER_CASE_RE.test(rest.trimStart().charAt(0));
}

// The sentence around [start, end): from the stop before start to the stop at or after end.
function sentenceAround(text: string, start: number, end: number): { from: number; to: number } {
  const dateDots = statedDateDots(text);
  let from = start;
  while (from > 0 && !endsSentenceAt(text, from - 1, dateDots)) from -= 1;
  let to = end;
  if (!(end > start && endsSentenceAt(text, end - 1, dateDots))) {
    while (to < text.length && !endsSentenceAt(text, to, dateDots)) to += 1;
    to = Math.min(text.length, to + 1);
  }
  return { from, to };
}

// Marks that end a clause: punctuation that separates clauses, brackets and quotation marks. A
// hyphen or an apostrophe sits inside a word and ends nothing.
const CLAUSE_MARKS = new Set([
  ",",
  ";",
  ":",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  '"',
  "„",
  "“",
  "”",
  "«",
  "»",
  "–",
  "—",
]);

function endsClauseAt(text: string, at: number, dateDots: ReadonlySet<number>): boolean {
  return CLAUSE_MARKS.has(text.charAt(at)) || endsSentenceAt(text, at, dateDots);
}

function withoutOuterSpace(text: string, from: number, to: number): { from: number; to: number } {
  let start = from;
  let end = to;
  while (start < end && /\s/u.test(text.charAt(start))) start += 1;
  while (end > start && /\s/u.test(text.charAt(end - 1))) end -= 1;
  return { from: start, to: end };
}

// The whole clause the model's quote stands in, by marks alone: from the mark before it to the mark
// after it. A quote the model cut ("Ich mag Tabellen" out of "Ich mag Tabellen nicht", "use Vim"
// out of "I never use Vim", "I don" out of "I don't use Vim") is widened to the person's whole
// clause, so the stored words never say something else than the person did inside that clause.
function clauseAround(text: string, start: number, end: number): { from: number; to: number } {
  const dateDots = statedDateDots(text);
  let from = start;
  while (from > 0 && !endsClauseAt(text, from - 1, dateDots)) from -= 1;
  let to = end;
  if (end === start || !endsClauseAt(text, end - 1, dateDots)) {
    while (to < text.length && !endsClauseAt(text, to, dateDots)) to += 1;
  }
  return withoutOuterSpace(text, from, to);
}

// The clause the quote stands in, while it stays within the evidence bound; a longer clause would
// drop a fact the person stated in a long run of words, so the model's verbatim quote stands alone.
function boundedClause(
  text: string,
  start: number,
  end: number,
): { readonly from: number; readonly to: number } {
  const clause = clauseAround(text, start, end);
  if (clause.to - clause.from > EVIDENCE_MAX_CHARS) return { from: start, to: end };
  return endsInStatedDate(text, clause, start, end) ? withoutOuterSpace(text, start, end) : clause;
}

// "Ich arbeite bei Acme" out of "Ich arbeite bei Acme bis Dezember 2027" is the fact and its stated
// end, which validity carries; the fact's words stay the quote, so a repeat with an end date is the
// same fact. The date reading is the one exception of intent-explicit.ts until #4205 step 2 has the
// model state dates; a clause the quote does not open is widened as any other.
function endsInStatedDate(
  text: string,
  clause: { readonly from: number; readonly to: number },
  start: number,
  end: number,
): boolean {
  if (text.slice(clause.from, start).trim().length > 0 || end >= clause.to) return false;
  return statedDateEnd(text.slice(end, clause.to), 0) !== null;
}

// A quote over two sentences is two facts or none; the model quotes one clause per fact.
function spansSentences(text: string, start: number, end: number): boolean {
  const dateDots = statedDateDots(text);
  for (let at = start; at < end - 1; at += 1) {
    if (endsSentenceAt(text, at, dateDots)) return true;
  }
  return false;
}

// A span may end at a comma or dash; the stored fact does not: "Ich mag Tabellen," → "Ich mag Tabellen".
const TRAILING_MARKS = new Set([",", ";", ":", "-", "–", "—"]);

function withoutTrailingMarks(claim: string): string {
  let end = claim.length;
  while (
    end > 0 &&
    (TRAILING_MARKS.has(claim.charAt(end - 1)) || /\s/u.test(claim.charAt(end - 1)))
  ) {
    end -= 1;
  }
  return claim.slice(0, end);
}

// Words taken from inside a sentence open the stored fact: "…, ich bin Oliver" → "Ich bin Oliver".
function sentenceCase(claim: string): string {
  const first = claim.charAt(0);
  return first === first.toLowerCase() && first !== first.toUpperCase()
    ? first.toUpperCase() + claim.slice(1)
    : claim;
}

function dropped(reason: FactDropReason): FactAdmission {
  return { admitted: false, reason };
}

export function admitProposedFact(fact: ProposedFact, spokenText: string): FactAdmission {
  // A decomposed character must read like the composed one to every check below.
  const userText = spokenText.normalize("NFC");
  const quote = fact.evidence.normalize("NFC").trim();
  const quoteReason = verbatimEvidenceDropReason(quote, userText);
  if (quoteReason !== null) return dropped(quoteReason);
  const start = userText.indexOf(quote);
  if (spansSentences(userText, start, start + quote.length)) return dropped("not-clause-boundary");
  const clause = boundedClause(userText, start, start + quote.length);
  const evidence = userText.slice(clause.from, clause.to);
  if (looksLikePersonalIdentifier(evidence) || looksLikePersonalIdentifier(fact.body)) {
    return dropped("personal-identifier");
  }
  const sentence = sentenceAround(userText, clause.from, clause.to);
  // Words that open their sentence keep their case ("iPhone …"); words from inside it open the fact.
  const opensSentence = userText.slice(sentence.from, clause.from).trim().length === 0;
  return {
    admitted: true,
    sentence: userText.slice(sentence.from, sentence.to).trim(),
    evidence,
    claim: opensSentence
      ? withoutTrailingMarks(evidence)
      : sentenceCase(withoutTrailingMarks(evidence)),
    subject: fact.about.trim().toLowerCase() === "team" ? "team" : "self",
    confidence: ADMITTED_FACT_CONFIDENCE,
  };
}
