// Prompt-only follow-up search for a Knowledge Pod answer (#4799).
//
// A model with verified tool calling searches again through the `knowledge.documents` retrieve
// view. A model without it would otherwise get exactly one shot at the retrieved excerpts. This
// module gives it the same second chance through plain text: while searches remain, the prompt
// says it may reply with one line `SEARCH: <words>` instead of answering. Keiko then runs the
// same scoped hybrid retrieval with those words, puts the new passages in front of the earlier
// ones and asks again. Only the structure of that one line is read; its words are the model's own
// and go to retrieval unchanged.
//
// Stop rule: a search that repeats an earlier one, finds no new passage, fails or carries unusable
// words ends the searching, and the model is told to answer from what it has. A passage counts as
// new only when no earlier request of the turn showed it. The last request never offers a search, and a
// reply that still asks for one is never shown as an answer.

import type { RetrievalReference } from "@oscharko-dev/keiko-contracts";
import { connectedSearchNoEvidenceAnswer } from "@oscharko-dev/keiko-contracts/runtime/no-evidence-answer";

import { assembleGroundedContext } from "../retrieval/context-pack-assembler.js";
import { DEFAULT_RETRIEVAL_TOP_K, type RetrievalResult } from "../retrieval/types.js";
import type {
  AnswerGeneratorInput,
  FollowUpSearchOutcome,
  FollowUpSearchSummary,
} from "./types.js";

export const FOLLOW_UP_SEARCH_QUERY_MAX_CHARS = 200;

/** The offer while `remaining` searches are left; the model's words go to retrieval unchanged. */
export function followUpSearchInstruction(remaining: number): string {
  const left = remaining === 1 ? "1 search is left" : `${String(remaining)} searches are left`;
  return [
    `If the citations above do not contain the answer, you may ask for another search of the attached documents instead of answering (${left}).`,
    "To do that, reply with exactly one line `SEARCH: <search words>` and nothing else.",
    "Choose your own search words: a synonym, a narrower term, or one part of the question.",
    "Otherwise answer now.",
  ].join(" ");
}

/** The last request after an offer: the model must answer from what it has. */
export const FOLLOW_UP_SEARCH_SPENT_INSTRUCTION =
  "No further search is possible. Answer now from the citations above; do not reply with a SEARCH line.";

const EMPHASIS = new Set(["*", "_", "`"]);
const WRAPPING_QUOTES = new Set(['"', "'", "`", "„", "“", "”", "«", "»"]);

const SEARCH_SHAPED = /^search\s*:/iu;
// Every ECMAScript line terminator: a request is one line, so a reply holding one is no request.
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/u;

// Strips runs of `marks` from both ends in one pass over the text. A model reply is hostile input,
// so this never backtracks: an end-anchored regex over a long run of marks takes quadratic time.
function trimMarks(text: string, marks: ReadonlySet<string>): string {
  const chars = Array.from(text);
  let start = 0;
  let end = chars.length;
  while (start < end && marks.has(chars[start] ?? "")) start += 1;
  while (end > start && marks.has(chars[end - 1] ?? "")) end -= 1;
  return chars.slice(start, end).join("");
}

function searchLine(text: string): string {
  return trimMarks(text.trim(), EMPHASIS).trim();
}

/** A reply that is one line asking for a search, whatever its words: it is never an answer. */
export function isFollowUpSearchShaped(text: string): boolean {
  const line = searchLine(text);
  return !LINE_TERMINATOR.test(line) && SEARCH_SHAPED.test(line);
}

/** The search words of a reply that is exactly one `SEARCH:` line, or undefined. */
export function parseFollowUpSearchRequest(text: string): string | undefined {
  const line = searchLine(text);
  if (LINE_TERMINATOR.test(line)) return undefined;
  const unmarked = line.replace(/^(search\s*:)[*_]+/iu, "$1");
  const prefix = SEARCH_SHAPED.exec(unmarked)?.[0];
  if (prefix === undefined) return undefined;
  // The words after the prefix, sliced rather than captured: a capture after `\s*` would let the
  // regex engine split a long whitespace run every way before it fails.
  const words = trimMarks(unmarked.slice(prefix.length).trimStart(), WRAPPING_QUOTES).trim();
  if (words.length < 2) return undefined;
  return words.length > FOLLOW_UP_SEARCH_QUERY_MAX_CHARS ? undefined : words;
}

export interface FollowUpSearchPorts {
  readonly maxSearches: number;
  readonly generate: (input: AnswerGeneratorInput) => Promise<string>;
  readonly search: (text: string) => Promise<RetrievalResult>;
  readonly aborted: () => boolean;
  /**
   * The references the last `generate` call actually put into the prompt. A generator that fits
   * its prompt to the model's window may send fewer than it was given; absent means all of them.
   */
  readonly promptReferences?: () => readonly RetrievalReference[];
}

export interface FollowUpSearchSettlement {
  /** The input of the request whose reply is the answer; it never carries the instruction. */
  readonly answerInput: AnswerGeneratorInput;
  readonly text: string;
  readonly summary: FollowUpSearchSummary;
}

interface FollowUpProgress {
  readonly input: AnswerGeneratorInput;
  readonly asked: ReadonlySet<string>;
  /**
   * Every passage a request of this turn actually sent to the model, so a passage pushed out of the
   * window stays old, while one the window fitting left out can still come forward as new.
   */
  readonly shown: ReadonlySet<string>;
  readonly searchCount: number;
  readonly addedReferenceCount: number;
}

function normalizedQuery(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function referenceKey(reference: RetrievalReference): string {
  return `${reference.capsuleId}\u0000${reference.chunkId}`;
}

/**
 * New passages first, at most half of the window, then the earlier ones in their order. A passage
 * is new only when the model has not been sent it yet (`shown`, by default every earlier passage):
 * one the prompt fitting left out comes forward once, never twice.
 */
export function mergeFollowUpReferences(
  previous: readonly RetrievalReference[],
  found: readonly RetrievalReference[],
  shown: ReadonlySet<string> = new Set(previous.map(referenceKey)),
): { readonly references: readonly RetrievalReference[]; readonly added: number } {
  const window = Math.max(previous.length, DEFAULT_RETRIEVAL_TOP_K);
  const unique = new Map(found.map((reference) => [referenceKey(reference), reference]));
  const fresh = [...unique.values()]
    .filter((reference) => !shown.has(referenceKey(reference)))
    .slice(0, Math.ceil(window / 2));
  const freshKeys = new Set(fresh.map(referenceKey));
  const earlier = previous.filter((reference) => !freshKeys.has(referenceKey(reference)));
  return { references: [...fresh, ...earlier].slice(0, window), added: fresh.length };
}

function withSent(ports: FollowUpSearchPorts, progress: FollowUpProgress): FollowUpProgress {
  const sent = ports.promptReferences?.() ?? progress.input.references;
  return { ...progress, shown: new Set([...progress.shown, ...sent.map(referenceKey)]) };
}

function withReferences(
  input: AnswerGeneratorInput,
  references: readonly RetrievalReference[],
): AnswerGeneratorInput {
  return { ...input, references, pack: assembleGroundedContext(references) };
}

function summaryOf(
  progress: FollowUpProgress,
  outcome: FollowUpSearchOutcome,
): FollowUpSearchSummary {
  return {
    searchCount: progress.searchCount,
    addedReferenceCount: progress.addedReferenceCount,
    outcome,
  };
}

function answeredOutcome(progress: FollowUpProgress): FollowUpSearchOutcome {
  return progress.searchCount === 0 ? "not-used" : "answered-after-search";
}

// The one exit of every settlement. A reply that is still a search request is never an answer: it
// becomes Keiko's own "not found in the documents" notice in the question's language.
function settled(
  progress: FollowUpProgress,
  text: string,
  outcome: FollowUpSearchOutcome,
): FollowUpSearchSettlement {
  const answerInput = progress.input;
  if (!isFollowUpSearchShaped(text)) {
    return { answerInput, text, summary: summaryOf(progress, outcome) };
  }
  const question = answerInput.query.answerQuestion ?? answerInput.query.text;
  return {
    answerInput,
    text: connectedSearchNoEvidenceAnswer(question),
    summary: summaryOf(progress, "unanswered"),
  };
}

async function answerWithoutSearch(
  ports: FollowUpSearchPorts,
  progress: FollowUpProgress,
  outcome: FollowUpSearchOutcome,
): Promise<FollowUpSearchSettlement> {
  const text = await ports.generate({
    ...progress.input,
    followUpSearchInstruction: FOLLOW_UP_SEARCH_SPENT_INSTRUCTION,
  });
  return settled(progress, text, outcome);
}

interface SearchStop {
  readonly stopped: Exclude<FollowUpSearchOutcome, "not-used" | "answered-after-search">;
  readonly progress: FollowUpProgress;
}

type SearchStep = FollowUpProgress | SearchStop;

// An optional extra search must not cost the answer: a failed one ends the searching and the model
// answers from the passages it already has. The outcome records it; a cancellation still ends the
// turn.
async function searchOutcome(
  ports: FollowUpSearchPorts,
  words: string,
): Promise<RetrievalResult | "search-failed"> {
  try {
    return await ports.search(words);
  } catch (error) {
    if (ports.aborted()) throw error;
    return "search-failed";
  }
}

/**
 * One more search, or why the searching ends: a repeat, nothing new, or a failed search. A search
 * that was dispatched counts, whatever it found; a repeat is never dispatched and does not.
 */
async function searchedFurther(
  ports: FollowUpSearchPorts,
  progress: FollowUpProgress,
  words: string,
): Promise<SearchStep> {
  const key = normalizedQuery(words);
  if (progress.asked.has(key)) return { stopped: "stopped-no-new-evidence", progress };
  const found = await searchOutcome(ports, words);
  const dispatched = { ...progress, searchCount: progress.searchCount + 1 };
  if (found === "search-failed") return { stopped: found, progress: dispatched };
  const previous = progress.input.references;
  const merged = mergeFollowUpReferences(previous, found.references, progress.shown);
  if (merged.added === 0) return { stopped: "stopped-no-new-evidence", progress: dispatched };
  return {
    input: withReferences(progress.input, merged.references),
    asked: new Set([...progress.asked, key]),
    shown: progress.shown,
    searchCount: dispatched.searchCount,
    addedReferenceCount: progress.addedReferenceCount + merged.added,
  };
}

/** The next step for a reply: an answer, a search, or a search request whose words are unusable. */
async function nextStep(
  ports: FollowUpSearchPorts,
  progress: FollowUpProgress,
  text: string,
): Promise<SearchStep | undefined> {
  if (ports.aborted() || !isFollowUpSearchShaped(text)) return undefined;
  const words = parseFollowUpSearchRequest(text);
  if (words === undefined) return { stopped: "search-rejected", progress };
  return searchedFurther(ports, progress, words);
}

/**
 * Answer, letting the model ask for up to `maxSearches` further searches first. The returned input
 * is the one the answer was generated from, so citations resolve against the passages it saw.
 */
export async function answerWithFollowUpSearch(
  ports: FollowUpSearchPorts,
  initial: AnswerGeneratorInput,
): Promise<FollowUpSearchSettlement> {
  if (ports.maxSearches <= 0) {
    return {
      answerInput: initial,
      text: await ports.generate(initial),
      summary: { searchCount: 0, addedReferenceCount: 0, outcome: "not-used" },
    };
  }
  let progress: FollowUpProgress = {
    input: initial,
    asked: new Set([normalizedQuery(initial.query.text)]),
    shown: new Set<string>(),
    searchCount: 0,
    addedReferenceCount: 0,
  };
  while (progress.searchCount < ports.maxSearches) {
    const text = await ports.generate({
      ...progress.input,
      followUpSearchInstruction: followUpSearchInstruction(
        ports.maxSearches - progress.searchCount,
      ),
    });
    progress = withSent(ports, progress);
    const next = await nextStep(ports, progress, text);
    if (next === undefined) return settled(progress, text, answeredOutcome(progress));
    if ("stopped" in next) return answerWithoutSearch(ports, next.progress, next.stopped);
    progress = next;
  }
  return answerWithoutSearch(ports, progress, answeredOutcome(progress));
}
