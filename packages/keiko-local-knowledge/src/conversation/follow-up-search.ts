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
// Stop rule: a search that repeats an earlier one, finds no new passage or fails ends the searching,
// and the model is told to answer from what it has. The last request never offers a search, and a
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

const SEARCH_LINE = /^search\s*:\s*(.+)$/iu;
const EMPHASIS = /^[*_`]+|[*_`]+$/gu;
const WRAPPING_QUOTES = /^["'`„“”«»]+|["'`„“”«»]+$/gu;

/** The search words of a reply that is exactly one `SEARCH:` line, or undefined. */
export function parseFollowUpSearchRequest(text: string): string | undefined {
  const line = text.trim().replace(EMPHASIS, "").trim();
  if (line.includes("\n")) return undefined;
  const words = SEARCH_LINE.exec(line.replace(/^(search\s*:)[*_]+/iu, "$1"))?.[1]
    ?.replace(WRAPPING_QUOTES, "")
    .trim();
  if (words === undefined || words.length < 2) return undefined;
  return words.length > FOLLOW_UP_SEARCH_QUERY_MAX_CHARS ? undefined : words;
}

export interface FollowUpSearchPorts {
  readonly maxSearches: number;
  readonly generate: (input: AnswerGeneratorInput) => Promise<string>;
  readonly search: (text: string) => Promise<RetrievalResult>;
  readonly aborted: () => boolean;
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

/** New passages first, at most half of the window, then the earlier ones in their order. */
export function mergeFollowUpReferences(
  previous: readonly RetrievalReference[],
  found: readonly RetrievalReference[],
): { readonly references: readonly RetrievalReference[]; readonly added: number } {
  const known = new Set(previous.map(referenceKey));
  const window = Math.max(previous.length, DEFAULT_RETRIEVAL_TOP_K);
  const fresh = found
    .filter((reference) => !known.has(referenceKey(reference)))
    .slice(0, Math.ceil(window / 2));
  return { references: [...fresh, ...previous].slice(0, window), added: fresh.length };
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
  if (parseFollowUpSearchRequest(text) === undefined) {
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

type SearchStep = FollowUpProgress | "stopped-no-new-evidence" | "search-failed";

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

/** One more search, or why the searching ends: a repeat, nothing new, or a failed search. */
async function searchedFurther(
  ports: FollowUpSearchPorts,
  progress: FollowUpProgress,
  words: string,
): Promise<SearchStep> {
  const key = normalizedQuery(words);
  if (progress.asked.has(key)) return "stopped-no-new-evidence";
  const found = await searchOutcome(ports, words);
  if (found === "search-failed") return found;
  const merged = mergeFollowUpReferences(progress.input.references, found.references);
  if (merged.added === 0) return "stopped-no-new-evidence";
  return {
    input: withReferences(progress.input, merged.references),
    asked: new Set([...progress.asked, key]),
    searchCount: progress.searchCount + 1,
    addedReferenceCount: progress.addedReferenceCount + merged.added,
  };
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
    const words = ports.aborted() ? undefined : parseFollowUpSearchRequest(text);
    if (words === undefined) return settled(progress, text, answeredOutcome(progress));
    const next = await searchedFurther(ports, progress, words);
    if (typeof next === "string") return answerWithoutSearch(ports, progress, next);
    progress = next;
  }
  return answerWithoutSearch(ports, progress, answeredOutcome(progress));
}
