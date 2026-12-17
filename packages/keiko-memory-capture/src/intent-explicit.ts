// Explicit-intent extractors for keiko-memory-capture (Epic #204 child #207).
//
// Each `tryExtract*` is a pure function that returns either a CaptureOutcome (one of: candidate,
// update, forget, supersession, rejected) or `null` for "this text is not this intent kind".
// The top-level capture function in capture.ts probes them in a fixed order — first non-null
// wins. Regex patterns are intentionally narrow: ambiguous matches return null so the next
// extractor (or the no-intent fallthrough) gets a chance.
//
// Pure: no clock, no randomness, no IO. All time and IDs come from CaptureContext.

import {
  MEMORY_FORGET_REASON_EXPLICIT_USER_REQUEST,
  type MemoryId,
  type MemoryScope,
} from "@oscharko-dev/keiko-contracts/memory";

import { MEMORY_BODY_MAX_CHARS_DEFAULT } from "./_constants.js";
import { buildForget, buildProposal, buildUpdate } from "./_envelopes.js";
import { applyPolicy } from "./policy.js";
import { inferScopeFromContext } from "./scope-inference.js";
import { memoryTextCaptureRejectionReason } from "./capture-safety.js";
import { foldWordCase, withoutTrailingNonLetters } from "./words.js";
import type {
  CaptureContext,
  CaptureMemoryResolver,
  CaptureOutcome,
  CapturePolicyOptions,
} from "./types.js";

// ─── Regex catalogue (narrow, anchored, single-quantifier) ────────────────────
// All patterns are anchored and use a single open or bounded quantifier. The phrase trailing
// the imperative is captured greedily ON A SINGLE LINE (no `s` flag) so embedded newlines
// terminate the match — this prevents a multi-line paste from being absorbed into one body.
//
// REMEMBER_PATTERNS / REMEMBER_ABOUT_PATTERNS / FORGET_PATTERNS are intentionally *prefix-only*:
// they match the imperative keyword plus its optional inner clauses ("that", "bitte", "dass",
// "about this project:", …) and the mandatory separator before the body, but capture nothing and
// place no constraint after their own final quantifier. An earlier revision chained a `\S`-anchored
// capture group directly onto these alternations (`...)\s+(\S(?:.*\S)?)\s*$`), which reintroduced
// backtracking: because the inner keyword clauses are *optional*, the engine can retreat one out
// of the prefix — as long as some leftover whitespace still lets the mandatory `\s+` separator
// match — and then reinterpret the keyword's own text as the captured body, whenever the true
// trailing content is whitespace-only. Concretely, that shape made "remember that   " capture
// body="that" and "forget about   " capture target="about" (the keyword itself), instead of
// correctly recognizing there is no body/target at all. A prefix pattern with nothing after its
// final quantifier has exactly one possible parse for a given input — greedy match of the full
// optional chain, or no match — so there is nothing left for the engine to backtrack into.
// `bodyAfterPrefix` (below) derives the body by slicing off the matched prefix and trimming,
// which is a plain linear-time string operation with no adjacent overlapping quantifiers, and
// correctly returns `null` (not this intent) when nothing but whitespace remains.
//
// The other patterns (ACTUALLY_RE, CORRECTION_LABEL_RE) keep the single-regex
// `(\S(?:.*\S)?)\s*$` capture style: their prefixes have no optional inner clause immediately
// adjacent to the mandatory separator, so they aren't subject to the same ambiguity. `\S` and
// `\s` are disjoint, so `(\S(?:.*\S)?)` has exactly one way to split the input: the body is
// forced to end on its own last non-whitespace character, with no ambiguity to backtrack over
// (O(n) instead of the O(n^2) that `(.+?)\s*$` had — SonarCloud S8786). The two-target patterns
// (UPDATE_BODY_RE, THATS_WRONG_BODY_RE) apply the analogous fix to the leading group:
// `(\S+(?:\s+\S+)*?)` tokenizes on the disjoint `\S`/`\s` boundary instead of scanning
// character-by-character with `.+?`, which removes the same overlap against the separator's
// `\s+`.
//
// Every prefix keyword used to live as one branch of a single top-level alternation (e.g.
// `remember(?:\s+that)?|merk(e)?\s+dir...|speicher...|notier...`). SonarCloud S5843 flags that
// shape once enough keyword/language variants pile into one regex literal: structural complexity
// (nesting x alternation branches) crosses the rule's threshold even though each branch alone is
// simple. The fix below splits each mega-alternation into one small regex per keyword/variant,
// tried in order via `execFirst`. This is behaviourally identical to the original alternation:
// the keywords are mutually exclusive prefixes (different first letters / distinct literal
// words), so trying them one at a time in the same order the alternation would have tried its
// branches yields the same first match. UPDATE_KEYWORD_PATTERNS/THATS_WRONG_KEYWORD_PATTERNS
// split the same way; each keyword's own trailing `\s+` prefix-match is then handed to a
// *separate* body regex (UPDATE_BODY_RE / THATS_WRONG_BODY_RE) applied to the remainder, which
// keeps the O(n) backtracking-safety documented above intact — neither half changes internally,
// only where the split between them falls.
function execFirst(patterns: readonly RegExp[], text: string): RegExpExecArray | null {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match !== null) {
      return match;
    }
  }
  return null;
}

const REMEMBER_PATTERNS: readonly RegExp[] = [
  /^\s*(?:please\s+)?remember(?:\s+that)?[:,]?\s+/iu,
  /^\s*(?:bitte\s+)?(?:merk|merke)\s+dir(?:\s+bitte)?(?:,?\s+dass)?[:,]?\s+/iu,
  // Bare "Speichere die Datei" or "Notiere die Zahlen" is a task, not a memory statement.
  /^\s*(?:bitte\s+)?speicher(?:e)?(?:\s+bitte)?(?:\s+dir)?(?:,?\s+dass|:)\s+/iu,
  /^\s*(?:bitte\s+)?notier(?:e)?(?:\s+bitte)?(?:\s+dir)?(?:,?\s+dass|:)\s+/iu,
];
// "Merke dir nicht, ..." asks for the opposite, and "Remember when ..." recalls instead of stating.
const NOT_A_FACT_START_RE =
  /^(?:nicht|nie|niemals|not|never|when|how|if|why|what|where|who|wann|wie|ob|warum|was|wo|wer)\b/iu;
// Parse the imperative before interpreting the scope qualifier. Ordinary mentions of a project in
// a stated fact keep the caller's default. The qualifier ends at its recognized clause separator.
const REMEMBER_ABOUT_PATTERNS: readonly RegExp[] = [
  /^\s*(?:please\s+)?remember\s+about\s+/iu,
  /^\s*(?:bitte\s+)?merke?\s+dir(?:\s+bitte)?\s+(?:zu|über|ueber)\s+/iu,
];
// "Speichere über Nacht …" is an ordinary file task. Only a complete scope qualifier makes
// this form a memory instruction; "Speichere, dass …" and "Speichere: …" have their own prefix.
const SAVE_ABOUT_PREFIX = /^\s*(?:bitte\s+)?speichere?\s+(?:zu|über|ueber)\s+/iu;
const ABOUT_SCOPE_PATTERNS = [
  /^this\s+(project|workspace)(?:[:,\s]+|$)/iu,
  /^dies(?:em|es|en)\s+(projekt|arbeitsbereich|workspace)\s*(?::|,\s*dass\b)\s*/iu,
];
const FOR_SCOPE_PATTERNS = [
  /^for\s+this\s+(project|workspace)\s*:\s*/iu,
  /^(?:für|fuer)\s+dies(?:em|es|en)\s+(projekt|arbeitsbereich|workspace)\s*(?::|,\s*dass\b)\s*/iu,
];
const PROJECT_NOUNS = new Set(["project", "projekt"]);
const FORGET_PATTERNS: readonly RegExp[] = [
  /^\s*forget(?!\s+not\b)(?:\s+about)?(?:\s+that(?=\s+\S))?\s+/iu,
  /^\s*vergiss(?:\s+bitte)?,?\s+dass\s+(?:alles\s+)?(?:über|ueber|zu|an)\s+/iu,
  /^\s*vergiss(?:\s+bitte)?,?\s+dass\s+/iu,
  /^\s*vergiss(?:\s+bitte)?\s+(?:alles\s+)?(?:über|ueber|zu|an)\s+/iu,
  /^\s*vergiss(?:\s+bitte)?\s+/iu,
  // Bare "Lösche die Datei" is a task. It must never reach a memory.
  /^\s*lösche(?:\s+bitte)?\s+die\s+erinnerung\s+(?:an|zu|über|ueber)\s+/iu,
];
// A leading negation may follow a pronoun or modal particle: "Vergiss es bitte nicht".
const VERGISS_NEGATION_PREFIX_RE =
  /^\s*vergiss\s+(?:(?:es|das|bitte|ja|doch|bloß|bloss|noch|lieber|einfach|nur)\s+)*/iu;
const GERMAN_NEGATION = String.raw`nicht|nie|niemals|auf\s+(?:gar\s+)?keinen\s+fall`;
const NEGATED_START_RE = new RegExp(String.raw`^(?:${GERMAN_NEGATION})\b`, "iu");
const VERGISS_RE = /^\s*vergiss\b/iu;
const VERGISS_DASS_RE = /^\s*vergiss(?:\s+bitte)?,?\s+dass\b/iu;
const NEGATED_END_RE = new RegExp(String.raw`(?:^|\s)(?:${GERMAN_NEGATION}|nicht\s+mehr)$`, "iu");
// A separate sentence can take back the whole instruction before any target is resolved.
const FORGET_WITHDRAWALS = [
  /[.!?…]\s+(?:oder|doch|nein,?)\s+(?:(?:besser|lieber|doch)\s+)?nicht(?=[.!?…]|$)/iu,
  /[.!?…]\s+(?:actually|on second thought|no),?\s+(?:don['’]t|do not)(?=[.!?…]|$)/iu,
  /[.!?…]\s+(?:actually|on second thought|no),?\s+(?:don['’]t|do not)\s+forget(?:\s+(?:it|that))?(?=[.!?…]|$)/iu,
];
// "Vergiss es" and "Forget it" mean "never mind", so they name nothing to forget.
const NEVER_MIND_TARGETS: ReadonlySet<string> = new Set(["es", "it"]);

function forgetPrefixMatch(text: string): RegExpExecArray | null {
  const germanPrefix = VERGISS_NEGATION_PREFIX_RE.exec(text);
  if (germanPrefix !== null && NEGATED_START_RE.test(text.slice(germanPrefix[0].length))) {
    return null;
  }
  return execFirst(FORGET_PATTERNS, text);
}

// A whole statement that takes back what was just said, without naming it.
const FORGET_REFERENCE_STATEMENTS: readonly (readonly [RegExp, string])[] = [
  [/^\s*das\s+stimmt\s+nicht\s+mehr[.!]?\s*$/iu, "das"],
  [/^\s*that(?:'s|\s+is)\s+no\s+longer\s+(?:true|correct|right)[.!]?\s*$/iu, "that"],
  [/^\s*that(?:'s|\s+is)\s+not\s+(?:true|correct|right)\s+anymore[.!]?\s*$/iu, "that"],
];
const FORGET_REFERENCE_WORDS: ReadonlySet<string> = new Set([
  "das",
  "dies",
  "dieses",
  "that",
  "this",
]);
const FORGET_TARGET_END_MARKS = new Set([" ", "\t", ".", "!", "?", "…"]);
const FORGET_TARGET_POLITE_TAILS: readonly string[] = [" bitte", " please"];
const POLITE_FORGET_OPENING = /^[ \t]*(?:bitte[ \t]+(?=vergiss\b)|please[ \t]+(?=forget\b))/iu;

// Plain string walks: a regex anchored at the end would rescan a long run of spaces per position.
function trimForgetTarget(target: string): string {
  let end = target.length;
  while (end > 0 && FORGET_TARGET_END_MARKS.has(target.charAt(end - 1))) end -= 1;
  const trimmed = target.slice(0, end);
  const lower = trimmed.toLowerCase();
  const tail = FORGET_TARGET_POLITE_TAILS.find((polite) => lower.endsWith(polite));
  return tail === undefined ? trimmed : trimmed.slice(0, -tail.length).trimEnd();
}

// Whether a forget target names nothing itself and refers to what the conversation just said.
export function isMemoryForgetReference(target: string): boolean {
  return FORGET_REFERENCE_WORDS.has(target.trim().toLowerCase());
}

// "Vergiss den alten API-Pfad, nimm den neuen" asks for work, not to forget a memory: a named thing
// whose sentence goes on with a task verb ("nimm", "use") is an instruction for the task at hand.
// Any other continuation ("und meine Telefonnummer", ", danke", ", ich bin umgezogen") still names
// what to forget.
const NAMING_WORDS = new Set(
  "den die das der dem des ein eine einen einem einer eines the a an".split(" "),
);
const WORD_RE = /\p{L}+/gu;

// How the target names its thing: "the formatting" is part of the conversation, "my phone number"
// is the person's own fact.
type NamedThing = "article" | "possessive" | null;
const POSSESSIVE_WORDS = new Set(["my", "your", "our"]);
const POSSESSIVE_STEMS = ["mein", "dein", "unser"];
// Every form of a possessive, so that "die Meinung" still names something.
const POSSESSIVE_FORMS = new Set([
  ...POSSESSIVE_WORDS,
  ...POSSESSIVE_STEMS.flatMap((stem) =>
    ["", "e", "en", "em", "er", "es"].map((ending) => `${stem}${ending}`),
  ),
]);

// "that" names what was just said only when the sentence goes on right after it; "Forget that I use
// Python, just answer" names the person's own fact.
function referenceNamedOf(target: string): NamedThing {
  const word = REFERENCE_THEN_CONTINUATION_RE.exec(withoutLeadingFillers(target))?.[1];
  return word !== undefined && isMemoryForgetReference(word) ? "article" : null;
}

function namedThingOf(target: string): NamedThing {
  const first = firstNamingWord(target);
  if (first === undefined) return null;
  if (isPossessiveWord(first)) return "possessive";
  return NAMING_WORDS.has(first) ? "article" : null;
}

// The word that names the thing, after any softening word: "einfach meine Telefonnummer" names the
// person's own fact. Reading stops at the first other word.
function firstNamingWord(target: string): string | undefined {
  for (const [word] of target.matchAll(WORD_RE)) {
    const folded = foldWordCase(word);
    if (!FILLER_WORDS.has(folded)) return folded;
  }
  return undefined;
}
// A clause goes on after a comma or semicolon (also in their full-width forms), a dash, or a joining
// word. A hyphen joins a clause only between spaces; inside a word ("e-mail") it does not. A colon
// introduces what is forgotten ("Forget the address: Take Street 5"), never a request after it.
const CONTINUATION_SEPARATORS = String.raw`[,;，；–—]|\s-\s|\s(?:und|and|dann|then)(?!\p{L})`;
const CONTINUATION_RE = new RegExp(CONTINUATION_SEPARATORS, "gu");
const FORGET_NEGATION_BOUNDARIES = new RegExp(
  String.raw`${CONTINUATION_SEPARATORS}|[:：]|[.!?…](?=\s)`,
  "u",
);

// A trailing German negation still governs the imperative before a follow-up. A direct "dass"
// clause names the fact itself, where a negation belongs to that fact.
function negatesForgetTarget(text: string, target: string): boolean {
  return (
    VERGISS_RE.test(text) &&
    !VERGISS_DASS_RE.test(text) &&
    target
      .split(FORGET_NEGATION_BOUNDARIES)
      .some((part) => NEGATED_END_RE.test(trimForgetTarget(part.trim())))
  );
}
// "Forget that, tell me the rest": a word that refers to what was just said, directly followed by
// the clause that goes on.
const REFERENCE_THEN_CONTINUATION_RE = new RegExp(
  String.raw`^(\p{L}+)\s*(?:${CONTINUATION_SEPARATORS})`,
  "u",
);
const CONJUNCTIONS = new Set(["und", "and", "dann", "then"]);
const TASK_VERBS = new Set(
  (
    "nimm nehmt nutze nutz benutze benutz verwende verwend schreib schreibe mach mache ersetze " +
    "ersetz ändere änder probier probiere wechsle wechsel use take write make replace change try " +
    "switch pick nehmen schau schaue arbeite"
  ).split(" "),
);
// Asking for the answer itself: "Forget the formatting, just give me the answer" may drop a manner
// of answering or a stored fact ("Forget the address I gave you, show me what else you have"). Such
// a forget acts only on a memory it names; nothing stored makes it an ordinary request, never a
// question about which memory was meant. After the person's own fact ("Forget my phone number and
// tell me when it is gone") the forget stands as said: it is looked up by that fact's name, and one
// nothing matches is asked about.
const ANSWER_VERBS = new Set(
  (
    "gib gebt sag sage zeig zeige antworte antwort fasse erklär erkläre liste nenn nenne schick " +
    "schicke give tell say show answer summarize summarise explain list send"
  ).split(" "),
);
// Words that soften the next clause without changing what it asks for.
const FILLER_WORDS = new Set(
  "just only simply please now nur einfach bitte jetzt mal doch".split(" "),
);

// A word is read at most this far, because reading the rest of a long glued run after every comma
// in it is quadratic. A longer word counts as neither a conjunction nor a task verb; only a verb
// with dozens of marks glued after it ("nimm,,,,…") would have been one.
const WORD_READ_MAX = 64;
const WORD_AFTER_RE = new RegExp(String.raw`\s*(\S{1,${String(WORD_READ_MAX)}})(\S?)`, "uy");
// Stands for a word longer than WORD_READ_MAX: neither a conjunction nor a task verb.
const LONG_WORD = "\u0000";

// The first four words from `from`, each read only up to WORD_READ_MAX.
function wordsAfter(target: string, from: number): readonly string[] {
  const words: string[] = [];
  WORD_AFTER_RE.lastIndex = from;
  while (words.length < 4) {
    const match = WORD_AFTER_RE.exec(target);
    if (match === null) break;
    if (match[2] !== "") return [...words, LONG_WORD];
    words.push(match[1] ?? "");
  }
  return words;
}

// How the sentence goes on after the named thing: with work for the task, with a request for the
// answer, or with neither.
type ContinuationKind = "task" | "answer";
interface Continuation {
  readonly kind: ContinuationKind;
  // Where the clause that goes on starts, so a request for the answer can be cut off the name.
  readonly at: number;
  readonly named: NamedThing;
}

function continuationOf(target: string): Continuation | null {
  const named = namedThingOf(target) ?? referenceNamedOf(target);
  if (named === null) return null;
  let found: Continuation | null = null;
  for (const match of target.matchAll(CONTINUATION_RE)) {
    const words = wordsAfter(target, match.index + match[0].length);
    const at = words.findIndex((word) => !isLeadingWord(word));
    const kind = continuationVerb(words[at] ?? "", words[at + 1] ?? "");
    if (kind === "task") return { kind, at: match.index, named };
    if (kind !== null) found ??= { kind, at: match.index, named };
  }
  return found;
}

function isLeadingWord(word: string): boolean {
  const folded = withoutTrailingNonLetters(foldWordCase(word));
  return CONJUNCTIONS.has(folded) || FILLER_WORDS.has(folded);
}

// "look" asks for work only as "look at": "look, I moved" corrects the thing to forget.
function continuationVerb(word: string, next: string): ContinuationKind | null {
  const verb = withoutTrailingNonLetters(foldWordCase(word));
  if (TASK_VERBS.has(verb) || (verb === "look" && next.toLowerCase() === "at")) return "task";
  return ANSWER_VERBS.has(verb) ? "answer" : null;
}

// What a forget names, what it is looked up by, and whether it acts only on a memory it matches. A
// forget that goes on by asking for the answer is looked up by its name alone: "the address" or "my
// phone number", not "the address, then tell me what you have", whose every word a memory would
// have to hold. Only a thing named with an article acts only on a memory it matches; the person's
// own fact ("Forget my phone number and tell me when it is gone") is still asked about.
interface ForgetRequest {
  readonly target: string;
  readonly lookup: string;
  readonly onlyIfStored: boolean;
}

// Read the retraction separately from the requested follow-up ("tell me when it is gone").
// A negated different task or a reminder about a different object leaves the first request intact.
const RETRACTION_CLAUSES = /[.!?…;–—]|,(?=\s*(?:nein|actually|on second thought)\b)/iu;
const ENGLISH_RETRACTION =
  /^(?:actually|on second thought|no),?\s+(?:please\s+)?(?:don['’]t|do not)\s+forget\s+/iu;
const GERMAN_RETRACTION = /^(?:nein|doch|halt|stopp),?\s+(?:bitte\s+)?vergiss\s+/iu;
const RETRACTED_PRONOUN = new Set(["it", "that", "this", "ihn", "sie", "es", "das"]);

function withdrawnObject(clause: string): string | undefined {
  const english = ENGLISH_RETRACTION.exec(clause);
  if (english !== null) return clause.slice(english[0].length).trim();
  const german = GERMAN_RETRACTION.exec(clause);
  if (german === null) return undefined;
  const object = clause.slice(german[0].length);
  const negation = /\snicht$/iu.exec(object);
  return negation === null
    ? undefined
    : object
        .slice(0, negation.index)
        .trimEnd()
        .replace(/\sbitte$/iu, "")
        .trim();
}

function withdrawsNamedForget(body: string, sentence: string): boolean {
  const clauses = body.split(RETRACTION_CLAUSES);
  return clauses.slice(1).some((clause) => {
    const object = withdrawnObject(clause.trim().toLowerCase());
    if (object === undefined) return false;
    return (
      RETRACTED_PRONOUN.has(object) ||
      object === trimForgetTarget(sentence.slice(0, continuationOf(sentence)?.at)).toLowerCase()
    );
  });
}

// The thing a "Vergiss …" / "Forget …" sentence names, before reading how it goes on.
function statedForgetTarget(text: string): string | null {
  const prefixMatch = forgetPrefixMatch(text);
  if (prefixMatch === null) return null;
  const body = bodyAfterPrefix(prefixMatch, text);
  if (body === null || FORGET_WITHDRAWALS.some((pattern) => pattern.test(body))) return null;
  const sentence = firstSentence(body);
  if (withdrawsNamedForget(body, sentence)) return null;
  if (sentence.endsWith("?")) return null;
  const target = trimForgetTarget(sentence);
  return target === "" || NEVER_MIND_TARGETS.has(target.toLowerCase()) ? null : target;
}

function forgetRequestOf(text: string): ForgetRequest | null {
  for (const [pattern, target] of FORGET_REFERENCE_STATEMENTS) {
    if (pattern.test(text)) return { target, lookup: target, onlyIfStored: false };
  }
  // Run every guard, including negation and task continuations, on the same imperative.
  const imperative = text.replace(POLITE_FORGET_OPENING, "");
  const target = statedForgetTarget(imperative);
  if (target === null) return null;
  const continuation = continuationOf(target);
  if (negatesForgetTarget(imperative, target.slice(0, continuation?.at))) return null;
  if (continuation === null) return statedForget(target, target);
  if (continuation.kind === "task") return null;
  return answeredForget(target, continuation);
}

// A forget that stands as said: one nothing matches is asked about. "Vergiss einfach das" refers to
// what was just said, like "Vergiss das".
function statedForget(target: string, name: string): ForgetRequest {
  const lookup = withoutLeadingFillers(name);
  if (isMemoryForgetReference(lookup)) return { target: lookup, lookup, onlyIfStored: false };
  return { target, lookup, onlyIfStored: false };
}

// A forget that goes on by asking for the answer.
function answeredForget(target: string, continuation: Continuation): ForgetRequest | null {
  const named = withoutLeadingFillers(trimForgetTarget(target.slice(0, continuation.at)));
  // "Vergiss das, sag mir Bescheid" takes back what was just said, like "Vergiss das".
  if (isMemoryForgetReference(named)) return { target: named, lookup: named, onlyIfStored: false };
  const names = namesAnything(named);
  // "Forget my, tell me" names no fact of its own; the sentence is looked up as said.
  if (continuation.named === "possessive") return statedForget(target, names ? named : target);
  return names ? { target, lookup: named, onlyIfStored: true } : null;
}

// "einfach meine Telefonnummer" is looked up as "meine Telefonnummer": a softening word is no part
// of what a memory holds.
// Read in place, so that a long run of softening words costs one pass.
const LEADING_WORD_RE = /(\p{L}+)\s+/uy;
function withoutLeadingFillers(name: string): string {
  let at = 0;
  for (;;) {
    LEADING_WORD_RE.lastIndex = at;
    const match = LEADING_WORD_RE.exec(name);
    if (match === null || !FILLER_WORDS.has(foldWordCase(match[1] ?? ""))) return name.slice(at);
    at = LEADING_WORD_RE.lastIndex;
  }
}

// "Forget the, tell me" and "Forget my own, tell me" name nothing: articles, possessives, "own" and
// softening words alone match no memory.
const OWN_WORDS = new Set("own eigen eigene eigenen eigenem eigener eigenes".split(" "));
function namesAnything(named: string): boolean {
  for (const [word] of named.matchAll(WORD_RE)) {
    if (!namesNothing(foldWordCase(word))) return true;
  }
  return false;
}

function namesNothing(folded: string): boolean {
  return (
    NAMING_WORDS.has(folded) ||
    FILLER_WORDS.has(folded) ||
    POSSESSIVE_FORMS.has(folded) ||
    OWN_WORDS.has(folded)
  );
}

function isPossessiveWord(folded: string): boolean {
  return POSSESSIVE_WORDS.has(folded) || POSSESSIVE_STEMS.some((stem) => folded.startsWith(stem));
}

// A forget that acts only on a memory it names. When nothing matched, the caller records that the
// turn forgot nothing, without asking which memory was meant.
export function forgetsOnlyIfStored(text: string): boolean {
  return forgetRequestOf(text)?.onlyIfStored === true;
}

function forgetTargetOf(text: string): string | null {
  return forgetRequestOf(text)?.target ?? null;
}

// Any of the four ECMAScript line-terminator code points. `.` (used by the single-regex-capture
// patterns above) never matches these without the `s`/dotAll flag, so a trimmed body/target
// containing one means the real content spans more than one line — treated as "not this intent",
// mirroring the multi-line-paste guard those patterns get from `.` alone.
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

// Derives the body/target for the prefix-only patterns above: slice off the matched prefix, trim
// surrounding whitespace, and reject (null) an empty or genuinely multi-line remainder. Plain
// linear-time string ops — no regex, no backtracking.
function bodyAfterPrefix(prefixMatch: RegExpExecArray, text: string): string | null {
  const rest = text.slice(prefixMatch[0].length);
  const trimmed = rest.trim();
  if (trimmed === "" || LINE_TERMINATOR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}
// An explicit statement stores what was stated, not the request that follows it in one message.
const SENTENCE_MARKS_RE = /[.!?…]+/gu;
const STARTS_UPPERCASE_RE = /^\p{Lu}/u;
const ENDS_IN_NUMBER_RE = /\p{N}$/u;
const SINGLE_LETTER_RE = /^\p{L}$/u;
const SHORT_FORM_PART_CHARS = 2;
const ABBREVIATIONS = new Set("bzw ca dr etc evtl ggf inkl nr prof sog usw vgl vs zzgl".split(" "));
// Lower casing never shortens a word, so a longer one is no abbreviation.
const LONGEST_ABBREVIATION = Math.max(...[...ABBREVIATIONS].map((word) => word.length));

// Only a period can belong to its word. "z. B.", "e.g." and "bzw." are abbreviations, and a number
// stays with what follows, because "am 3. Mai" reads the same as "Ich bin 42." and cutting a date
// loses the fact. A longer word with a period inside is a name such as "Node.js".
function periodBelongsToWord(line: string, word: WordBeforePeriod): boolean {
  const { start, end } = word;
  // The number test reads only the last character, a surrogate pair included.
  if (ENDS_IN_NUMBER_RE.test(line.slice(Math.max(start, end - 2), end))) return true;
  const text = (): string => line.slice(start, end);
  if (end - start <= LONGEST_ABBREVIATION && ABBREVIATIONS.has(text().toLowerCase())) return true;
  return word.hasPeriod ? word.longestPart <= SHORT_FORM_PART_CHARS : SINGLE_LETTER_RE.test(text());
}

// The word before a period: where it starts, whether a period stands inside it, and its longest
// part between periods. "z.B" has the parts "z" and "B".
interface WordBeforePeriod {
  readonly start: number;
  readonly end: number;
  readonly hasPeriod: boolean;
  readonly longestPart: number;
}

// Reads each word once, however many periods it holds, for periods asked about in order. Reading
// "x.x.x.…" again from its start at every period is quadratic.
function wordsBeforePeriods(line: string): (index: number) => WordBeforePeriod {
  let nextSpace = line.indexOf(" ");
  let start = 0;
  let scanned = 0;
  let partStart = 0;
  let longest = 0;
  return (index) => {
    while (nextSpace !== -1 && nextSpace < index) {
      start = nextSpace + 1;
      nextSpace = line.indexOf(" ", start);
    }
    if (scanned < start) [scanned, partStart, longest] = [start, start, 0];
    for (; scanned < index; scanned += 1) {
      if (line[scanned] !== ".") continue;
      longest = Math.max(longest, scanned - partStart);
      partStart = scanned + 1;
    }
    const hasPeriod = partStart > start;
    return { start, end: index, hasPeriod, longestPart: Math.max(longest, index - partStart) };
  };
}

function nextSentenceStartsAt(line: string, index: number): boolean {
  const rest = line.slice(index);
  const next = rest.trimStart();
  return next === "" || (next.length < rest.length && STARTS_UPPERCASE_RE.test(next));
}

function firstSentence(line: string): string {
  const wordBefore = wordsBeforePeriods(line);
  for (const match of line.matchAll(SENTENCE_MARKS_RE)) {
    const end = match.index + match[0].length;
    const abbreviated = match[0] === "." && periodBelongsToWord(line, wordBefore(match.index));
    if (!abbreviated && nextSentenceStartsAt(line, end)) return line.slice(0, end);
  }
  return line;
}

function statedFactAfterPrefix(remainder: string): string | null {
  const firstLine = remainder.trim().split(LINE_TERMINATOR_RE, 1)[0];
  const body = firstLine === undefined ? "" : firstSentence(firstLine.trim());
  if (body === "" || body.endsWith("?") || NOT_A_FACT_START_RE.test(body)) return null;
  return body;
}

const UPDATE_KEYWORD_PATTERNS: readonly RegExp[] = [
  /^\s*update\s+(?:memory|the\s+memory)\s+about\s+/iu,
  /^\s*aktualisiere(?:\s+bitte)?\s+(?:die\s+)?(?:erinnerung|speicher(?:eintrag)?)\s+(?:zu|zum|zur|über|ueber)\s+/iu,
];
const UPDATE_BODY_RE = /^(\S+(?:\s+\S+)*?)\s+(?:to\s+be|with|auf|mit|zu|:)\s+(\S(?:.*\S)?)\s*$/iu;
const ACTUALLY_RE = /^\s*(?:actually|eigentlich),?\s+(\S(?:.*\S)?)\s*$/iu;
const CORRECTION_LABEL_RE = /^\s*(?:correction|korrektur):\s*(\S(?:.*\S)?)\s*$/iu;
const THATS_WRONG_KEYWORD_PATTERNS: readonly RegExp[] = [
  /^\s*that(?:'s|\s+is)\s+wrong[,.]?\s+/iu,
  /^\s*das\s+stimmt\s+nicht[,.]?\s+/iu,
  /^\s*falsch[,.]?\s+/iu,
];
// Split from one 6-branch-verb regex into two 3-branch ones (typescript:S5843 — the combined form
// was still over the complexity threshold even after the earlier keyword-prefix split). The
// original's lazy subject group `(?:\s+\S+)*?` always expands to the FIRST position (leftmost)
// where any of the 6 verb alternatives matches, regardless of language — trying one pattern before
// the other (Gitar review finding) is NOT behavior-identical for mixed EN/DE text, since the
// tried-first pattern can match a later verb of its own language while ignoring an earlier verb of
// the other. execThatsWrongBody below runs both independently and keeps whichever has the shorter
// (earlier-ending) subject capture, replicating the original's leftmost-wins selection exactly.
const THATS_WRONG_BODY_EN_RE = /^(\S+(?:\s+\S+)*?)\s+(is|are|should\s+be)\s+(\S(?:.*\S)?)\s*$/iu;
const THATS_WRONG_BODY_DE_RE =
  /^(\S+(?:\s+\S+)*?)\s+(ist|sind|sollte\s+sein)\s+(\S(?:.*\S)?)\s*$/iu;

function execThatsWrongBody(text: string): RegExpExecArray | null {
  const en = THATS_WRONG_BODY_EN_RE.exec(text);
  const de = THATS_WRONG_BODY_DE_RE.exec(text);
  if (en === null) return de;
  if (de === null) return en;
  return (en[1]?.length ?? 0) <= (de[1]?.length ?? 0) ? en : de;
}
// Helper: secret scan + reject the body if it fires. Length enforcement happens in capture.ts
// preflight before the explicit extractors run.
function rejectIfUnsafe(body: string, policy: CapturePolicyOptions): CaptureOutcome | null {
  const reason = memoryTextCaptureRejectionReason(body, policy);
  if (reason !== null) {
    return { kind: "rejected", reason };
  }
  return null;
}

// Helper: scope inference + null-rejection wrapper. Returns a discriminated union so the
// happy-path `scope` is non-nullable at the call site (no non-null-assertions needed).
type ScopeResolution =
  | { readonly ok: true; readonly scope: MemoryScope }
  | { readonly ok: false; readonly outcome: CaptureOutcome };

function scopeOrReject(context: CaptureContext, policy: CapturePolicyOptions): ScopeResolution {
  const scope = inferScopeFromContext(context, {
    ...(policy.scopeKind !== undefined && { scopeKind: policy.scopeKind }),
    ...(policy.allowGlobalScope !== undefined && { allowGlobalScope: policy.allowGlobalScope }),
  });
  if (scope === null) {
    return { ok: false, outcome: { kind: "rejected", reason: "scope-not-resolvable" } };
  }
  return { ok: true, scope };
}

// Helper: pick the first resolver-match by id with a defined-narrowed type. Returns the typed
// id or null when the array is empty or its first slot is somehow undefined (defensive narrow
// for noUncheckedIndexedAccess; the resolver contract is `readonly MemoryId[]`, not sparse).
function firstResolvedId(matches: readonly MemoryId[]): MemoryId | null {
  const head = matches[0];
  return head ?? null;
}

// Helper: run the caller-supplied resolver for forget/update, branching on cardinality and
// returning a typed `Resolution`. The discriminator collapses the four downstream cases
// (no resolver / no matches / ambiguous / unique) so the caller stays under the complexity cap.
type ResolverOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unique"; readonly memoryId: MemoryId };

function resolveTarget(
  resolver: CaptureMemoryResolver | undefined,
  target: string,
  scope: MemoryScope,
): ResolverOutcome {
  if (resolver === undefined) {
    return { kind: "none" };
  }
  const matches = resolver(target, scope);
  if (matches.length === 0) {
    return { kind: "none" };
  }
  if (matches.length > 1) {
    return { kind: "ambiguous" };
  }
  const head = firstResolvedId(matches);
  return head === null ? { kind: "none" } : { kind: "unique", memoryId: head };
}

// Explicit scope hint captured from "about this <project|workspace>:" text. Alias exists so
// the surrounding helpers and the extractor's own signature share one type name instead of
// re-stating the string union in every position.
type ExplicitScopeKind = "project" | "workspace";

// Fail-closed conflict check: when the caller has already supplied an authority-constraint
// scopeKind AND the "about this <noun>:" fragment names a DIFFERENT scope, reject the capture.
// This closes the trust-boundary hole where user-controlled text could widen a project-scoped
// policy to workspace scope by writing "about this workspace" (PR-review follow-up on KEIKO-0336).
function rejectOnScopeConflict(
  policy: CapturePolicyOptions,
  explicitScopeKind: ExplicitScopeKind | undefined,
  _context: CaptureContext,
): CaptureOutcome | null {
  if (policy.scopeKind === undefined || explicitScopeKind === undefined) return null;
  if (policy.scopeKind === explicitScopeKind) return null;
  return { kind: "rejected", reason: "scope-not-resolvable" };
}

function mergePolicyScopeKind(
  policy: CapturePolicyOptions,
  explicitScopeKind: NonNullable<CapturePolicyOptions["scopeKind"]> | undefined,
): CapturePolicyOptions {
  if (explicitScopeKind === undefined) return policy;
  if (policy.scopeKind !== undefined) return policy;
  return { ...policy, scopeKind: explicitScopeKind };
}

// A statement that names no scope falls back to the caller's choice for remember statements.
function rememberScopePolicy(
  policy: CapturePolicyOptions,
  explicitScopeKind: NonNullable<CapturePolicyOptions["scopeKind"]> | undefined,
): CapturePolicyOptions {
  return mergePolicyScopeKind(policy, explicitScopeKind ?? policy.rememberScopeKind);
}

function readRememberInstruction(text: string): {
  readonly remainder: string;
  readonly scopeKind?: ExplicitScopeKind;
} | null {
  const scopedSave = SAVE_ABOUT_PREFIX.exec(text);
  const about = scopedSave ?? execFirst(REMEMBER_ABOUT_PATTERNS, text);
  const command = about ?? execFirst(REMEMBER_PATTERNS, text);
  if (command === null) return null;
  const remainder = text.slice(command[0].length);
  const scope = execFirst(about === null ? FOR_SCOPE_PATTERNS : ABOUT_SCOPE_PATTERNS, remainder);
  const noun = scope?.[1];
  if (scope === null || noun === undefined) return scopedSave === null ? { remainder } : null;
  return {
    scopeKind: PROJECT_NOUNS.has(noun.toLowerCase()) ? "project" : "workspace",
    remainder: remainder.slice(scope[0].length),
  };
}

// After German "dass", the person's present-tense "bevorzuge" can close the clause.
function explicitPreferenceEnd(body: string, nowMs: number): number | "expired" | null {
  const preference =
    startsWithStatedPreference(body) || (/^ich\s/iu.test(body) && /\bbevorzuge[.!]?$/iu.test(body));
  const namedPreference =
    /^(?:my preferred [\p{L} -]+ (?:is|are)|mein(?:e|en|er|es)? bevorzugt\p{L}* [\p{L} -]+ (?:ist|sind))\b/iu.test(
      body,
    );
  if (!preference && !namedPreference) return null;
  const end = statedDateEnd(body, nowMs);
  return end !== null && end <= nowMs ? "expired" : end;
}

// ─── tryExtractRemember ──────────────────────────────────────────────────────
// "remember about this project: X" → project scope hint. "remember about this workspace: X" →
// workspace scope hint. "remember that X" / "remember X" → implicit scope from context. Emits a
// preference-type proposal — explicit user instructions are the canonical preference source per
// #205 source-kind taxonomy.
export function tryExtractRemember(
  text: string,
  context: CaptureContext,
  policy: CapturePolicyOptions = {},
): CaptureOutcome | null {
  const instruction = readRememberInstruction(text);
  if (instruction === null) return null;
  const body = statedFactAfterPrefix(instruction.remainder);
  if (body === null) {
    return null;
  }
  const rejection = rejectIfUnsafe(body, policy);
  if (rejection !== null) {
    return rejection;
  }
  // The named scope must still agree with any authority constraint supplied by the caller.
  const explicitScopeKind = instruction.scopeKind;
  const conflictOutcome = rejectOnScopeConflict(policy, explicitScopeKind, context);
  if (conflictOutcome !== null) return conflictOutcome;
  const scopeResolution = scopeOrReject(context, rememberScopePolicy(policy, explicitScopeKind));
  if (!scopeResolution.ok) {
    return scopeResolution.outcome;
  }
  const decision = applyPolicy(body, {
    ...(policy.defaultSensitivity !== undefined && {
      defaultSensitivity: policy.defaultSensitivity,
    }),
  });
  const validUntil = explicitPreferenceEnd(body, context.nowMs);
  if (validUntil === "expired") return { kind: "rejected", reason: "expired-preference" };
  const proposal = buildProposal(
    {
      context,
      scope: scopeResolution.scope,
      body,
      type: "preference",
      sensitivity: decision.sensitivity,
      sourceKind: "explicit-user-instruction",
      ...(validUntil === null ? {} : { validUntil }),
    },
    1.0,
  );
  return { kind: "candidate", proposal, requiresApproval: decision.requiresApproval };
}

// What "Vergiss das" can leave a tombstone for: a fact said in a sentence. A question states nothing,
// and a pasted document is not what "das" means. Its tombstone would suppress later facts near it.
export function isForgettableStatement(text: string): boolean {
  return (
    text.length <= MEMORY_BODY_MAX_CHARS_DEFAULT &&
    !text.trimEnd().endsWith("?") &&
    forgetTargetOf(text) === null
  );
}

// A message the explicit path owns. The learner must not read it as well: it would store the
// statement itself, "Vergiss, dass ..." included.
export function isExplicitMemoryStatement(text: string): boolean {
  return explicitStatementKind(text) !== null;
}

// A clear request to remember a stated fact: the instruction prefix and a fact the extractor would
// accept. "Remember when we fixed the build?" or "Merke dir nicht, dass ..." asks nothing to be kept.
export function isRememberRequest(text: string): boolean {
  const instruction = readRememberInstruction(text);
  return instruction !== null && statedFactAfterPrefix(instruction.remainder) !== null;
}

export function explicitStatementKind(text: string): "forget" | "remember" | null {
  if (forgetTargetOf(text) !== null) return "forget";
  return readRememberInstruction(text) === null ? null : "remember";
}

// A forget whose name matched no memory. "Forget the formatting, just give me the answer" is then an
// ordinary request. Any other clear request to forget is never ignored: a bare "Vergiss das" falls
// back to the last statement, and a named fact nothing matches is asked about, or the fact would
// stay unnoticed.
function unmatchedForget(request: ForgetRequest): CaptureOutcome | null {
  if (request.onlyIfStored) return null;
  return {
    kind: "rejected",
    reason: isMemoryForgetReference(request.target)
      ? "forget-reference-unresolved"
      : "ambiguous-forget",
  };
}

// ─── tryExtractForget ────────────────────────────────────────────────────────
export function tryExtractForget(
  text: string,
  context: CaptureContext,
  policy: CapturePolicyOptions = {},
): CaptureOutcome | null {
  const request = forgetRequestOf(text);
  if (request === null) {
    return null;
  }
  const scopeResolution = scopeOrReject(context, policy);
  if (!scopeResolution.ok) {
    return scopeResolution.outcome;
  }
  const resolver = policy.forgetResolver ?? policy.resolver;
  if (resolver === undefined) return null;
  const resolved = resolveTarget(resolver, request.lookup, scopeResolution.scope);
  if (resolved.kind === "none") return unmatchedForget(request);
  if (resolved.kind === "ambiguous") {
    return { kind: "rejected", reason: "ambiguous-forget" };
  }
  const operation = buildForget({
    context,
    memoryId: resolved.memoryId,
    reason: MEMORY_FORGET_REASON_EXPLICIT_USER_REQUEST,
  });
  return { kind: "forget", operation, requiresConfirmation: false };
}

// ─── tryExtractUpdate ────────────────────────────────────────────────────────
export function tryExtractUpdate(
  text: string,
  context: CaptureContext,
  policy: CapturePolicyOptions = {},
): CaptureOutcome | null {
  const prefixMatch = execFirst(UPDATE_KEYWORD_PATTERNS, text);
  if (prefixMatch === null) {
    return null;
  }
  const match = UPDATE_BODY_RE.exec(text.slice(prefixMatch[0].length));
  if (match === null) {
    return null;
  }
  const target = match[1];
  const newValue = match[2];
  if (target === undefined || newValue === undefined) {
    return null;
  }
  const rejection = rejectIfUnsafe(newValue, policy);
  if (rejection !== null) {
    return rejection;
  }
  const scopeResolution = scopeOrReject(context, policy);
  if (!scopeResolution.ok) {
    return scopeResolution.outcome;
  }
  const resolved = resolveTarget(policy.resolver, target, scopeResolution.scope);
  if (resolved.kind === "none") {
    return null;
  }
  if (resolved.kind === "ambiguous") {
    return { kind: "rejected", reason: "ambiguous-update" };
  }
  const operation = buildUpdate({
    context,
    memoryId: resolved.memoryId,
    bodyPatch: newValue,
  });
  return { kind: "update", operation };
}

// ─── tryExtractCorrection ─────────────────────────────────────────────────────
// Emits a correction-type proposal. We do NOT emit a MemorySupersession envelope here:
// supersession requires knowing the OLD memory id, which requires a resolver lookup analogous
// to update/forget. A correction proposal is the lowest-friction default — the acceptance
// layer (#212) can elevate it to a supersession when it knows the prior fact.
function extractCorrectionBody(text: string): string | null {
  const actuallyMatch = ACTUALLY_RE.exec(text);
  if (actuallyMatch?.[1] !== undefined) {
    return actuallyMatch[1];
  }
  const labelMatch = CORRECTION_LABEL_RE.exec(text);
  if (labelMatch?.[1] !== undefined) {
    return labelMatch[1];
  }
  const wrongPrefixMatch = execFirst(THATS_WRONG_KEYWORD_PATTERNS, text);
  if (wrongPrefixMatch !== null) {
    const wrongMatch = execThatsWrongBody(text.slice(wrongPrefixMatch[0].length));
    if (
      wrongMatch?.[1] !== undefined &&
      wrongMatch[2] !== undefined &&
      wrongMatch[3] !== undefined
    ) {
      return `${wrongMatch[1]} ${wrongMatch[2]} ${wrongMatch[3]}`;
    }
  }
  return null;
}

export function tryExtractCorrection(
  text: string,
  context: CaptureContext,
  policy: CapturePolicyOptions = {},
): CaptureOutcome | null {
  const body = extractCorrectionBody(text);
  if (body === null) {
    return null;
  }
  const rejection = rejectIfUnsafe(body, policy);
  if (rejection !== null) {
    return rejection;
  }
  const scopeResolution = scopeOrReject(context, policy);
  if (!scopeResolution.ok) {
    return scopeResolution.outcome;
  }
  const decision = applyPolicy(body, {
    ...(policy.defaultSensitivity !== undefined && {
      defaultSensitivity: policy.defaultSensitivity,
    }),
  });
  const proposal = buildProposal(
    {
      context,
      scope: scopeResolution.scope,
      body,
      type: "correction",
      sensitivity: decision.sensitivity,
      sourceKind: "accepted-correction",
    },
    1.0,
  );
  return { kind: "candidate", proposal, requiresApproval: decision.requiresApproval };
}

// ---------------------------------------------------------------------------------------------
// Stated preference and stated end. German and English word rules that "remember" still needs
// until build step 7 of #4205 detects the intent and its dates through the model. They moved here
// from fact-text.ts and stated-validity.ts (step L0), so this file is the one time-boxed exception
// to decision 33 and the deletion steps can remove the other files whole. Learning (salience.ts,
// fact-admission.ts) still reads them from here until steps L2 and L3 remove those uses.
// ---------------------------------------------------------------------------------------------

const STATED_PREFERENCE_RE =
  /^(?:ich\s+bevorzuge|i\s+prefer|i\s+would\s+prefer|i['’]d\s+prefer)\s/iu;

export function startsWithStatedPreference(sentence: string): boolean {
  return STATED_PREFERENCE_RE.test(sentence);
}

const MONTHS: Readonly<Record<string, number>> = {
  januar: 0,
  january: 0,
  jan: 0,
  februar: 1,
  february: 1,
  feb: 1,
  märz: 2,
  maerz: 2,
  mrz: 2,
  mär: 2,
  march: 2,
  mar: 2,
  april: 3,
  apr: 3,
  mai: 4,
  may: 4,
  juni: 5,
  june: 5,
  jun: 5,
  juli: 6,
  july: 6,
  jul: 6,
  august: 7,
  aug: 7,
  september: 8,
  sep: 8,
  sept: 8,
  oktober: 9,
  october: 9,
  okt: 9,
  oct: 9,
  november: 10,
  nov: 10,
  dezember: 11,
  december: 11,
  dez: 11,
  dec: 11,
};

const UNTIL_PHRASES = [
  String.raw`bis(?:\s+(?:ende|zum\s+ende))?`,
  String.raw`until(?:\s+the\s+end\s+of)?`,
  "till",
  "through",
];
const NAMED_MONTH = Object.keys(MONTHS).join("|");
// A dot after a shortened month stays inside the date only when an explicit year follows it.
const MONTH_ABBREVIATION = "jan|feb|mär|mrz|mar|apr|jun|jul|aug|sept?|okt|oct|nov|dez|dec";
const MONTH_WITH_OPTIONAL_DOT = String.raw`(?:(?:${MONTH_ABBREVIATION})\.(?=[ \t]+\d{4}\b)|(?:${NAMED_MONTH})(?!\p{L}))`;
const MONTH_END = String.raw`(?<!\p{L})(?:${UNTIL_PHRASES.join("|")})[ \t]+(${MONTH_WITH_OPTIONAL_DOT})(?:[ \t]+(\d{4})\b)?`;
const END_OF_MONTH_RE = new RegExp(MONTH_END, "iu");
const GERMAN_DATE_RE = /(?:^|[^\p{L}])bis(?:\s+zum)?\s+(\d{1,2})\.(\d{1,2})\.(\d{4})?(?!\d)/iu;
const ISO_DATE_RE = /(?:^|[^\p{L}])(?:bis|until|till|through)\s+(\d{4})-(\d{2})-(\d{2})(?!\d)/iu;
const GERMAN_NAMED_DAY = String.raw`\bbis(?:[ \t]+zum)?[ \t]+(\d{1,2})\.[ \t]+(${MONTH_WITH_OPTIONAL_DOT})(?:[ \t]+(\d{4})\b)?`;
const GERMAN_NAMED_DAY_RE = new RegExp(GERMAN_NAMED_DAY, "iu");
// In English the day follows the abbreviated month. Its dot is internal only when the day follows.
const ENGLISH_DAY_MONTH = String.raw`(?:${MONTH_ABBREVIATION})\.|(?:${NAMED_MONTH})`;
const ENGLISH_NAMED_DAY = String.raw`\b(?:until|till|through)[ \t]+(${ENGLISH_DAY_MONTH})[ \t]+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?[ \t]+(\d{4})\b)?`;
const ENGLISH_NAMED_DAY_RE = new RegExp(ENGLISH_NAMED_DAY, "iu");
const STATED_NAMED_DATES_RE = new RegExp(
  `${GERMAN_NAMED_DAY}|${ENGLISH_NAMED_DAY}|${MONTH_END}`,
  "giu",
);

// A stated day ends at midnight where the person lives. Keiko runs on their own machine, so its local
// time zone is theirs; a UTC day would end hours early west of UTC and run into the next day east.
function endOfDay(year: number, month: number, day: number): number | null {
  const end = new Date(year, month, day, 23, 59, 59, 999);
  return end.getMonth() === month && end.getDate() === day ? end.getTime() : null;
}

function endOfMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0, 23, 59, 59, 999).getTime();
}

function monthEnd(sentence: string, nowMs: number): number | null {
  const match = END_OF_MONTH_RE.exec(sentence);
  const month = namedMonthIndex(match?.[1]);
  if (month === undefined) return null;
  if (match?.[2] !== undefined) return endOfMonth(Number(match[2]), month);
  const thisYear = new Date(nowMs).getFullYear();
  const end = endOfMonth(thisYear, month);
  return end > nowMs ? end : endOfMonth(thisYear + 1, month);
}

// The longest gap between two leap days is eight years around a non-leap century.
function calendarDayEnd(
  day: number,
  month: number,
  year: string | undefined,
  nowMs: number,
): number | null {
  if (year !== undefined) return endOfDay(Number(year), month, day);
  const firstYear = new Date(nowMs).getFullYear();
  for (let candidateYear = firstYear; candidateYear <= firstYear + 8; candidateYear++) {
    const end = endOfDay(candidateYear, month, day);
    if (end !== null && end > nowMs) return end;
  }
  return null;
}

// Sentence splitting and admission share the punctuation that belongs to a stated calendar date.
export function statedDateDots(text: string): ReadonlySet<number> {
  const dots = new Set<number>();
  for (const match of text.matchAll(STATED_NAMED_DATES_RE)) {
    for (const dot of match[0].matchAll(/\./gu)) dots.add(match.index + dot.index);
  }
  return dots;
}

function namedMonthIndex(word: string | undefined): number | undefined {
  const key = word?.replace(/\.$/u, "").toLocaleLowerCase("und") ?? "";
  return Object.hasOwn(MONTHS, key) ? MONTHS[key] : undefined;
}

export function statedDateEnd(sentence: string, nowMs: number): number | null {
  const iso = ISO_DATE_RE.exec(sentence);
  if (iso !== null) return endOfDay(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  const numeric = GERMAN_DATE_RE.exec(sentence);
  if (numeric !== null)
    return calendarDayEnd(Number(numeric[1]), Number(numeric[2]) - 1, numeric[3], nowMs);
  const german = GERMAN_NAMED_DAY_RE.exec(sentence);
  const named = german ?? ENGLISH_NAMED_DAY_RE.exec(sentence);
  if (named === null) return monthEnd(sentence, nowMs);
  const month = namedMonthIndex(named[german === null ? 1 : 2]);
  const day = Number(named[german === null ? 2 : 1]);
  return month === undefined ? null : calendarDayEnd(day, month, named[3], nowMs);
}

// The end a sentence states for its fact, as epoch ms, or null when it states none in the future.
export function statedValidUntil(sentence: string, nowMs: number): number | null {
  const end = statedDateEnd(sentence, nowMs);
  return end !== null && end > nowMs ? end : null;
}
