// The follow-up search state of one Chat turn, or of one message of a Coding run (#4799). A leaf
// module: the turn owners import it without loading the retrieval view and its server dependencies.

import type { KnowledgeCapsuleId, RetrievalReference } from "@oscharko-dev/keiko-contracts";
import type { CappedExcerpt } from "@oscharko-dev/keiko-local-knowledge";
import type { KnowledgeEmbeddingEpoch } from "./knowledge-embedding-epoch.js";

/** A runaway guard, not a ration: healthy follow-up search never comes near it. */
export const KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX = 24;

/** A passage a follow-up search returned, citable under its marker number for the rest of the turn. */
export interface CitablePassage {
  readonly passageId: string;
  readonly reference: RetrievalReference;
}

export interface KnowledgeRetrievalTurn {
  searches: number;
  /** Searches admitted and still running; they count against the budget until they settle. */
  inFlight: number;
  emptyStreak: number;
  /** Chat queries without fresh passages since the last successful discovery, stored as digests. */
  readonly emptyQueries: Set<string>;
  /** A Coding run's message, which can be a task of hours; false for a Chat turn. */
  readonly longTask: boolean;
  /** The window of the model that reads the passages, where the turn's owner knows it. */
  modelWindowTokens: number | undefined;
  embeddingEpoch: KnowledgeEmbeddingEpoch | undefined;
  readonly seen: Set<string>;
  /**
   * The count of references the turn's grounded prompts may number (all candidates, not only the
   * fitted ones); set once, by the first answer that renders a prompt in the turn. Undefined (a
   * Coding run, a turn without a grounded answer): passages get no marker.
   */
  citationBase: number | undefined;
  /** Only the first fitted prompt establishes these markers. Re-fitting can omit its tail. */
  promptReferences: readonly RetrievalReference[];
  readonly repeated: Map<number, CitablePassage>;
  /** Returned passages in marker order: marker `citationBase + position + 1`. */
  readonly citable: CitablePassage[];
  /**
   * The passages whose text reached the model, each with the excerpt it received. A number is
   * reserved when a result is built, so side-by-side searches never share one, but only a delivered
   * passage is cited under it, and a claim citing it is judged against that same excerpt.
   */
  readonly delivered: Map<string, CappedExcerpt>;
  /** At least one of the model's best delivered copies was shortened. */
  readonly shortened: boolean;
}

/** A follow-up passage the model received: its reference and the excerpt text it was given. */
export interface DeliveredPassage {
  readonly reference: RetrievalReference;
  readonly excerpt: string;
  readonly shortened?: true;
}

/** Follow-up searches can shorten a passage from a Pod absent from the initial prompt. */
export function shortenedKnowledgeCapsules(
  initial: readonly KnowledgeCapsuleId[],
  followUp: KnowledgeCitationReadout | undefined,
): ReadonlySet<KnowledgeCapsuleId> {
  const capsules = new Set(initial);
  const delivered = [...(followUp?.passages() ?? []), ...(followUp?.repeated?.() ?? [])];
  for (const passage of delivered) {
    if (passage?.shortened === true) capsules.add(passage.reference.capsuleId);
  }
  return capsules;
}

export function createKnowledgeRetrievalTurn(
  owner: "chat" | "run" = "chat",
): KnowledgeRetrievalTurn {
  const delivered = new Map<string, CappedExcerpt>();
  return {
    searches: 0,
    inFlight: 0,
    emptyStreak: 0,
    emptyQueries: new Set(),
    longTask: owner === "run",
    modelWindowTokens: undefined,
    embeddingEpoch: undefined,
    seen: new Set(),
    citationBase: undefined,
    promptReferences: [],
    repeated: new Map(),
    citable: [],
    delivered,
    get shortened(): boolean {
      for (const excerpt of delivered.values()) if (excerpt.shortened) return true;
      return false;
    },
  };
}

export function bindTurnEmbeddingEpoch(
  turn: KnowledgeRetrievalTurn,
  epoch: KnowledgeEmbeddingEpoch,
): KnowledgeEmbeddingEpoch {
  turn.embeddingEpoch ??= epoch;
  return turn.embeddingEpoch;
}

/**
 * The marker number a returned passage is cited with. A passage keeps its number for the whole
 * turn; a new one is numbered after every passage already returned, so markers never collide with
 * the prompt's references or with each other, also when searches of one round run side by side.
 */
export function citationNumberFor(
  turn: KnowledgeRetrievalTurn,
  passage: CitablePassage,
): number | undefined {
  const base = turn.citationBase;
  if (base === undefined) return undefined;
  // Retrieval scores can change between queries. The marker belongs to the underlying chunk.
  const prompt = turn.promptReferences.findIndex((entry) => samePassage(entry, passage.reference));
  if (prompt >= 0) {
    turn.repeated.set(prompt + 1, passage);
    return prompt + 1;
  }
  const known = turn.citable.findIndex((entry) => entry.passageId === passage.passageId);
  if (known >= 0) return base + known + 1;
  turn.citable.push(passage);
  return base + turn.citable.length;
}

/** What a grounded answer reads from its tool turn to cite follow-up search passages. */
export interface KnowledgeCitationReadout {
  /** Pins the initial grounded retrieval and native tool follow-ups to the same epoch. */
  readonly bindEmbeddingEpoch?: (epoch: KnowledgeEmbeddingEpoch) => KnowledgeEmbeddingEpoch;
  /** Reuse the fitted prompt's markers. Reserve all `count` slots for later fits and repairs. */
  readonly open: (count: number, sent?: readonly RetrievalReference[]) => void;
  /** The count passages are numbered after; undefined until a prompt opened the turn. */
  readonly base: () => number | undefined;
  /** Every numbered passage in marker order; undefined where its text never reached the model. */
  readonly passages: () => readonly (DeliveredPassage | undefined)[];
  /** Tool copies under a marker already used by the first prompt. */
  readonly repeated?: () => readonly FollowUpCitation[];
  /** Whether a search of the turn handed the model a shortened passage. */
  readonly shortened?: () => boolean;
}

function deliveredPassage(
  turn: KnowledgeRetrievalTurn,
  entry: CitablePassage,
): DeliveredPassage | undefined {
  const excerpt = turn.delivered.get(entry.passageId);
  if (excerpt === undefined) return undefined;
  return {
    reference: entry.reference,
    excerpt: excerpt.text,
    ...(excerpt.shortened ? { shortened: true } : {}),
  };
}

export function knowledgeCitationReadout(turn: KnowledgeRetrievalTurn): KnowledgeCitationReadout {
  return {
    bindEmbeddingEpoch: (epoch): KnowledgeEmbeddingEpoch => bindTurnEmbeddingEpoch(turn, epoch),
    open: (count, sent = []): void => {
      if (turn.citationBase !== undefined) return;
      turn.citationBase = count;
      turn.promptReferences = sent.slice(0, count);
    },
    base: (): number | undefined => turn.citationBase,
    shortened: (): boolean => turn.shortened,
    passages: () => turn.citable.map((entry) => deliveredPassage(turn, entry)),
    repeated: () =>
      [...turn.repeated].flatMap(([marker, entry]) => {
        const passage = deliveredPassage(turn, entry);
        return passage === undefined ? [] : [{ marker, ...passage }];
      }),
  };
}

/**
 * The references an answer's markers resolve against: the prompt's own references under their
 * numbers, then every follow-up passage under the number it was given. Numbers between the two name
 * nothing, as does the number of a passage the model never received. A prompt that numbered past the passages' base keeps its own references only: which of
 * the two a marker there names is ambiguous, so no passage attaches (fail closed).
 */
export function citableReferencesFor(
  sent: readonly RetrievalReference[],
  citations: KnowledgeCitationReadout | undefined,
): readonly RetrievalReference[] {
  const added = attachedPassages(sent.length, citations);
  if (added.length === 0) return sent;
  const citable: RetrievalReference[] = [...sent];
  for (const { marker, reference } of added) citable[marker - 1] = reference;
  return citable;
}

// The follow-up passages that attach under their marker: none without an opened turn, or when a
// prompt numbered past the passages' base (which of the two a marker names is ambiguous); a number
// whose passage never reached the model names nothing.
function attachedPassages(
  sentCount: number,
  citations: KnowledgeCitationReadout | undefined,
): readonly FollowUpCitation[] {
  const base = citations?.base();
  if (citations === undefined || base === undefined || sentCount > base) return [];
  // A shorter repair can drop a prompt position whose text a tool delivered again.
  const out = (citations.repeated?.() ?? []).filter((entry) => entry.marker > sentCount);
  citations.passages().forEach((passage, position) => {
    if (passage !== undefined) out.push({ marker: base + position + 1, ...passage });
  });
  return out.sort((left, right) => left.marker - right.marker);
}

/** A follow-up passage under the marker the model saw, with the excerpt it received. */
export interface FollowUpCitation extends DeliveredPassage {
  readonly marker: number;
}

/**
 * The markers past the prompt's own references that name a follow-up passage, each with its
 * passage and the excerpt the model received, so the numeric entailment stage judges a claim that
 * cites one of them against the same text the answer was written from (a marker without evidence
 * would otherwise pass unjudged).
 */
export function followUpCitations(
  sentCount: number,
  citations: KnowledgeCitationReadout | undefined,
): readonly FollowUpCitation[] {
  return attachedPassages(sentCount, citations);
}

// The first text stands, unless it was cut and a later result delivered more of it.
export function moreCompleteExcerpt(
  delivered: CappedExcerpt | undefined,
  next: CappedExcerpt,
): boolean {
  if (delivered === undefined) return true;
  return (
    delivered.shortened &&
    next.text.startsWith(delivered.text.slice(0, -1)) &&
    (next.text.length > delivered.text.length ||
      (!next.shortened && next.text.length === delivered.text.length))
  );
}

function samePassage(left: RetrievalReference, right: RetrievalReference): boolean {
  return left.capsuleId === right.capsuleId && left.chunkId === right.chunkId;
}

/** The judge and lexical checks share one delivered excerpt per marker, including reused numbers. */
export function deliveredCitationEvidence<T extends CappedExcerpt & { readonly marker: number }>(
  prompt: readonly T[],
  references: readonly RetrievalReference[],
  citations: KnowledgeCitationReadout | undefined,
  render: (passage: FollowUpCitation) => T,
): readonly T[] {
  const base = citations?.base();
  if (base === undefined || references.length > base) return prompt;
  const best = new Map(prompt.map((entry) => [entry.marker, entry] as const));
  for (const passage of attachedPassages(0, citations)) {
    const { marker, reference } = passage;
    const current = references[marker - 1];
    if (
      marker <= references.length &&
      (current === undefined || !samePassage(current, reference))
    ) {
      continue;
    }
    const next = render(passage);
    if (moreCompleteExcerpt(best.get(marker), next)) best.set(marker, next);
  }
  return [...best.values()].sort((left, right) => left.marker - right.marker);
}
