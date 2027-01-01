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
// new only when no earlier request of the turn showed it. New passages are ordered against the words
// that found them, and a full window drops the weakest earlier passage (#4842). The last request never offers a search, and a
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
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";

export const FOLLOW_UP_SEARCH_QUERY_MAX_CHARS = 200;

/**
 * The offer while `remaining` searches are left; the model's words go to retrieval unchanged.
 * `cited` says whether the prompt carries passages at all: an answer from governed context alone has
 * none to look through first.
 */
export function followUpSearchInstruction(remaining: number, cited = true): string {
  const left = remaining === 1 ? "1 search is left" : `${String(remaining)} searches are left`;
  return [
    cited
      ? `If the citations above do not contain the answer, you may ask for another search of the attached documents instead of answering (${left}).`
      : `The search with the question itself found no passage in the attached documents. If the answer may still be in them, you may ask for another search instead of answering (${left}).`,
    "To do that, reply with exactly one line `SEARCH: <search words>` and nothing else.",
    "Choose your own search words: a synonym, a narrower term, or one part of the question.",
    "Otherwise answer now.",
  ].join(" ");
}

/** The last request after an offer: the model must answer from what it has. */
export const FOLLOW_UP_SEARCH_SPENT_INSTRUCTION =
  "No further search is possible. Answer now from the citations above; do not reply with a SEARCH line.";

/** The same where no search of the turn found a passage, so there are no citations to answer from. */
export const FOLLOW_UP_SEARCH_SPENT_UNCITED_INSTRUCTION =
  "No further search is possible, and no passage of the attached documents was found. Answer now without them; do not reply with a SEARCH line.";

const EMPHASIS = new Set(["*", "_", "`"]);
const WRAPPING_QUOTES = new Set(['"', "'", "`", "„", "“", "”", "«", "»"]);

const SEARCH_SHAPED = /^search\s*:[*_]*/iu;
// Every ECMAScript line terminator: a request is one line, so a reply holding one is no request.
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/u;

// Strips runs of `marks` from both ends in one pass over the text. A model reply is hostile input,
// so this never backtracks: an end-anchored regex over a long run of marks takes quadratic time.
function trimMarks(text: string, marks: ReadonlySet<string>): string {
  // All supported marks occupy one UTF-16 code unit.
  let start = 0;
  let end = text.length;
  while (start < end && marks.has(text.charAt(start))) start += 1;
  while (end > start && marks.has(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

function searchLine(text: string): string {
  // Accept one Markdown wrapper. A second line still belongs to the answer.
  const unwrapped = text.trim().replace(/^(?:>|[-+*][ \t])[ \t]*/u, "");
  return trimMarks(unwrapped, EMPHASIS).trim();
}

/** A reply that is one line asking for a search, whatever its words: it is never an answer. */
export function isFollowUpSearchShaped(text: string): boolean {
  return requestedSuffix(text) !== undefined;
}

function requestedSuffix(text: string): string | undefined {
  const line = searchLine(text);
  if (LINE_TERMINATOR.test(line)) return undefined;
  const prefix = SEARCH_SHAPED.exec(line);
  return prefix === null ? undefined : line.slice(prefix[0].length);
}

/** The search words of a reply that is exactly one `SEARCH:` line, or undefined. */
export function parseFollowUpSearchRequest(text: string): string | undefined {
  const line = requestedSuffix(text);
  return line === undefined ? undefined : searchWords(line);
}

function searchWords(suffix: string): string | undefined {
  // The words after the prefix, sliced rather than captured: a capture after `\s*` would let the
  // regex engine split a long whitespace run every way before it fails.
  const words = trimMarks(suffix.trimStart(), WRAPPING_QUOTES).trim();
  if (words.length < 2) return undefined;
  return words.length > FOLLOW_UP_SEARCH_QUERY_MAX_CHARS ? undefined : words;
}

export interface FollowUpSearchPorts {
  readonly onSearch?: ((active: boolean) => void) | undefined;
  readonly maxSearches: number;
  readonly generate: (input: AnswerGeneratorInput) => Promise<string>;
  readonly search: (text: string) => Promise<RetrievalResult>;
  /**
   * Orders new passages by how well they answer the search words that found them, best first, as the
   * question's own passages were ordered. Absent means the search's own order stands.
   */
  readonly rerank?: (
    text: string,
    references: readonly RetrievalReference[],
  ) => Promise<readonly RetrievalReference[]>;
  /** The most passages one request carries; at least as many as the first request had. */
  readonly windowSize?: number;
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
  /** Each carried passage's place in the search that brought it in; see `PassagePlace`. */
  readonly places: ReadonlyMap<string, PassagePlace>;
  readonly searchCount: number;
  readonly addedReferenceCount: number;
}

function normalizedQuery(text: string): string {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  // Only the repeat key ignores order. Retrieval receives the original phrase.
  return normalized.split(" ").sort(compareStrings).join(" ");
}

function referenceKey(reference: RetrievalReference): string {
  return `${reference.capsuleId}\u0000${reference.chunkId}`;
}

/**
 * Where a passage stood in the search that found it. Scores of two searches, or of a reranker given
 * two different texts, measure different things, so only the place within its own search says how
 * strong a passage is next to one another search found.
 */
interface PassagePlace {
  readonly rank: number;
  readonly round: number;
}

function placesOf(
  references: readonly RetrievalReference[],
  round: number,
): ReadonlyMap<string, PassagePlace> {
  return new Map(
    references.map((reference, index) => [referenceKey(reference), { rank: index + 1, round }]),
  );
}

// The strongest `count` earlier passages in the order they were shown: a full window drops the
// passage with the lowest place, and of two equal places the one a later search found.
function strongest(
  earlier: readonly RetrievalReference[],
  places: ReadonlyMap<string, PassagePlace>,
  count: number,
): readonly RetrievalReference[] {
  if (earlier.length <= count) return earlier;
  const place = (reference: RetrievalReference): PassagePlace =>
    places.get(referenceKey(reference)) ?? { rank: Number.MAX_SAFE_INTEGER, round: 0 };
  const kept = new Set(
    [...earlier]
      .sort((a, b) => place(a).rank - place(b).rank || place(a).round - place(b).round)
      .slice(0, count),
  );
  return earlier.filter((reference) => kept.has(reference));
}

export interface FollowUpWindow {
  /** The most passages one request carries. */
  readonly size: number;
  readonly places: ReadonlyMap<string, PassagePlace>;
}

/**
 * New passages first, at most half of the window, then the earlier ones in their order. A full
 * window drops the weakest earlier passages, not the last ones shown.
 */
export function mergeFollowUpReferences(
  previous: readonly RetrievalReference[],
  fresh: readonly RetrievalReference[],
  given?: FollowUpWindow,
): { readonly references: readonly RetrievalReference[]; readonly added: number } {
  const window = given ?? {
    size: Math.max(previous.length, DEFAULT_RETRIEVAL_TOP_K),
    places: placesOf(previous, 0),
  };
  const added = fresh.slice(0, Math.ceil(window.size / 2));
  const addedKeys = new Set(added.map(referenceKey));
  const earlier = previous.filter((reference) => !addedKeys.has(referenceKey(reference)));
  const kept = strongest(earlier, window.places, window.size - added.length);
  return { references: [...added, ...kept], added: added.length };
}

/**
 * The found passages the model has not been sent yet, each once: one the prompt fitting left out
 * comes forward once, never twice.
 */
function unseenPassages(
  found: readonly RetrievalReference[],
  shown: ReadonlySet<string>,
): readonly RetrievalReference[] {
  const seen = new Set(shown);
  return found.filter((reference) => {
    const key = referenceKey(reference);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
    followUpSearchInstruction:
      progress.input.references.length === 0
        ? FOLLOW_UP_SEARCH_SPENT_UNCITED_INSTRUCTION
        : FOLLOW_UP_SEARCH_SPENT_INSTRUCTION,
  });
  return settled(progress, text, outcome);
}

interface SearchStop {
  readonly stopped: Exclude<FollowUpSearchOutcome, "not-used" | "answered-after-search">;
  readonly progress: FollowUpProgress;
}

type SearchStep = FollowUpProgress | SearchStop;

// The passages the search words bring in that the model has not been sent, best first. An optional
// extra search must not cost the answer: a failed one ends the searching and the model answers from
// the passages it already has. The outcome records it; a cancellation still ends the turn.
async function searchOutcome(
  ports: FollowUpSearchPorts,
  words: string,
  shown: ReadonlySet<string>,
): Promise<readonly RetrievalReference[] | "search-failed"> {
  try {
    ports.onSearch?.(true);
    const { references } = await ports.search(words);
    const unseen = unseenPassages(references, shown);
    if (ports.rerank === undefined || unseen.length === 0) return unseen;
    return await ports.rerank(words, unseen);
  } catch (error) {
    if (ports.aborted()) throw error;
    return "search-failed";
  } finally {
    ports.onSearch?.(false);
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
  const fresh = await searchOutcome(ports, words, progress.shown);
  const dispatched = { ...progress, searchCount: progress.searchCount + 1 };
  if (fresh === "search-failed") return { stopped: fresh, progress: dispatched };
  if (fresh.length === 0) return { stopped: "stopped-no-new-evidence", progress: dispatched };
  const previous = progress.input.references;
  const merged = mergeFollowUpReferences(previous, fresh, {
    size: Math.max(previous.length, ports.windowSize ?? DEFAULT_RETRIEVAL_TOP_K),
    places: progress.places,
  });
  return {
    input: withReferences(progress.input, merged.references),
    asked: new Set([...progress.asked, key]),
    shown: progress.shown,
    places: new Map([...progress.places, ...placesOf(fresh, dispatched.searchCount)]),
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
  if (ports.aborted()) return undefined;
  const line = requestedSuffix(text);
  if (line === undefined) return undefined;
  const words = searchWords(line);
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
    places: placesOf(initial.references, 0),
    searchCount: 0,
    addedReferenceCount: 0,
  };
  while (progress.searchCount < ports.maxSearches) {
    const text = await ports.generate({
      ...progress.input,
      followUpSearchInstruction: followUpSearchInstruction(
        ports.maxSearches - progress.searchCount,
        progress.input.references.length > 0,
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
