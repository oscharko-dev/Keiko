// How a new fact relates to one the person already stated. The model reads the facts it was shown
// and labels the relation; code checks only structure (#4205 step L4): the label names a fact the
// model was shown, a fact the learner may not replace is never replaced, and the same words in the
// same order are the same fact. No word of any language decides a relation (#4205 decision 33).

import {
  normalizeMemoryText,
  type MemoryScopeKind,
  type MemoryType,
} from "@oscharko-dev/keiko-contracts/memory";

export const FACT_RELATION_LABELS = ["new", "same", "update", "contradiction"] as const;

export type FactRelationLabel = (typeof FACT_RELATION_LABELS)[number];

// Why a learned fact replaced another. The closed vocabulary stays complete for the Activity Log and
// older reports; since #4205 L4 learning emits only "labelled-change" (the model's checked "update" or
// "contradiction") and "details-added" (a reason for a learned decision, #4697).
export const FACT_CHANGE_BASES = [
  "reversed",
  "number-changed",
  "polarity-changed",
  "slot-changed",
  "stated-change",
  "completed-change",
  "validity-changed",
  "details-added",
  "labelled-change",
] as const;

export type FactChangeBasis = (typeof FACT_CHANGE_BASES)[number];

export interface KnownFact {
  readonly id: string;
  readonly body: string;
  // The person's words the fact rests on, when Keiko learned it: its body is the model's statement
  // (#4205 build step 1), so what the person named is checked against both.
  readonly evidence?: string;
  // A fact a learned one may confirm and never replace: what the person stated clearly, and anything
  // outside their private scope.
  readonly fixed?: boolean;
  // Where the fact lives. A team's fact is compared only with its project's facts, so it never
  // confirms or replaces what the person keeps privately.
  readonly scopeKind?: MemoryScopeKind;
  // When the fact stops holding. Absent means it holds without a stated end.
  readonly validUntil?: number;
  // What kind of fact it is and, for a decision, its stored reason, so a reason the person gives
  // later finds the decision it explains (#4697).
  readonly type?: MemoryType;
  readonly reason?: string;
  // The decision Keiko learned last in this conversation, which a reason without the option's words
  // may explain (#4697).
  readonly latestInConversation?: boolean;
  // Whether Keiko learned it from this conversation; only such a decision gains a later reason, so
  // forgetting the conversation's messages always finds it (#4697).
  readonly inConversation?: boolean;
}

export type FactRelationDecision =
  | { readonly kind: "new" }
  | { readonly kind: "confirm"; readonly factId: string }
  | { readonly kind: "supersede"; readonly factId: string; readonly basis: FactChangeBasis };

export interface FactRelationInput {
  // The model's statement the fact is stored as.
  readonly body: string;
  // The person's words it rests on.
  readonly evidence?: string;
  readonly label: FactRelationLabel;
  // The known fact the model named, when it named one it was shown.
  readonly related?: KnownFact;
  // Every known fact the new one may meet.
  readonly known: readonly KnownFact[];
}

// The words of a text in order, after the contracts' normalisation (case, accents, "ß"): letters,
// digits and marks only, so punctuation and spacing never tell two statements apart.
function wordSequence(text: string): readonly string[] {
  return normalizeMemoryText(text)
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter((word) => word.length > 0);
}

/**
 * Whether two texts state one fact: the same words in the same order, whatever their case, accents,
 * punctuation or spacing. A changed value, a negation or an added word is another fact, so a reworded
 * repeat may be kept twice (visible and deletable) but a value is never lost.
 */
export function statesSameFact(a: string, b: string): boolean {
  const first = wordSequence(a);
  const second = wordSequence(b);
  return (
    first.length > 0 &&
    first.length === second.length &&
    first.every((word, index) => word === second[index])
  );
}

// The same statement, or the same words of the person's: a fact Keiko stored before its body was
// the model's statement holds the person's words as its body (#4205 build step 1).
function repeats(body: string, evidence: string | undefined, fact: KnownFact): boolean {
  if (statesSameFact(body, fact.body)) return true;
  // A fact stored before the model's statement became the body holds the person's words as its body.
  // Two statements resting on one clause are not compared by their evidence: one clause can carry
  // several facts ("I use Vim and Postgres"), and each stays its own.
  return evidence !== undefined && statesSameFact(evidence, fact.body);
}

function relationOf(input: FactRelationInput): FactRelationDecision {
  const { body, evidence, label, related, known } = input;
  // Words already stated, in the same order, are that fact again whatever the label.
  const repeated = known.find((fact) => repeats(body, evidence, fact));
  if (repeated !== undefined) return { kind: "confirm", factId: repeated.id };
  // "same" over other words is never trusted: a confirmation would lose the newer value, so it is
  // stored beside the known fact (fail toward keeping what the person said).
  if (related === undefined || label === "new" || label === "same") return { kind: "new" };
  return { kind: "supersede", factId: related.id, basis: "labelled-change" };
}

// A fact the learner may confirm and never replace stays; the new one is stored beside it.
function keepingFixedFacts(
  decision: FactRelationDecision,
  known: readonly KnownFact[],
): FactRelationDecision {
  if (decision.kind !== "supersede") return decision;
  const fixed = known.some((fact) => fact.id === decision.factId && fact.fixed === true);
  return fixed ? { kind: "new" } : decision;
}

export function decideFactRelation(input: FactRelationInput): FactRelationDecision {
  return keepingFixedFacts(relationOf(input), input.known);
}

function charBigrams(text: string): ReadonlySet<string> {
  const joined = wordSequence(text).join(" ");
  const bigrams = new Set<string>();
  for (let index = 0; index < joined.length - 1; index += 1) {
    bigrams.add(joined.slice(index, index + 2));
  }
  return bigrams;
}

function bigramSimilarity(a: string, b: string): number {
  const bigramsA = charBigrams(a);
  const bigramsB = charBigrams(b);
  if (bigramsA.size === 0 || bigramsB.size === 0) return 0;
  const shared = [...bigramsA].filter((bigram) => bigramsB.has(bigram)).length;
  return shared / (bigramsA.size + bigramsB.size - shared);
}

// The known facts worth showing the model for one message: those that read most like it. A
// dissimilar fact stays eligible while there is room, since a change may share no letters with it.
export function mostSimilarFacts(
  userText: string,
  known: readonly KnownFact[],
  limit: number,
): readonly KnownFact[] {
  if (wordSequence(userText).length === 0) return [];
  return known
    .map((fact) => ({ fact, similarity: bigramSimilarity(userText, fact.body) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit)
    .map(({ fact }) => fact);
}
