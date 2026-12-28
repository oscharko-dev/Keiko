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
  for (const passage of followUp?.passages() ?? []) {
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
    longTask: owner === "run",
    modelWindowTokens: undefined,
    embeddingEpoch: undefined,
    seen: new Set(),
    citationBase: undefined,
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
  const known = turn.citable.findIndex((entry) => entry.passageId === passage.passageId);
  if (known >= 0) return base + known + 1;
  turn.citable.push(passage);
  return base + turn.citable.length;
}

/** What a grounded answer reads from its tool turn to cite follow-up search passages. */
export interface KnowledgeCitationReadout {
  /** Pins the initial grounded retrieval and native tool follow-ups to the same epoch. */
  readonly bindEmbeddingEpoch?: (epoch: KnowledgeEmbeddingEpoch) => KnowledgeEmbeddingEpoch;
  /** Numbers follow-up passages after `count` prompt references; the first call wins. */
  readonly open: (count: number) => void;
  /** The count passages are numbered after; undefined until a prompt opened the turn. */
  readonly base: () => number | undefined;
  /** Every numbered passage in marker order; undefined where its text never reached the model. */
  readonly passages: () => readonly (DeliveredPassage | undefined)[];
  /** Whether a search of the turn handed the model a shortened passage. */
  readonly shortened?: () => boolean;
}

export function knowledgeCitationReadout(turn: KnowledgeRetrievalTurn): KnowledgeCitationReadout {
  return {
    bindEmbeddingEpoch: (epoch): KnowledgeEmbeddingEpoch => bindTurnEmbeddingEpoch(turn, epoch),
    open: (count): void => {
      turn.citationBase ??= count;
    },
    base: (): number | undefined => turn.citationBase,
    shortened: (): boolean => turn.shortened,
    passages: (): readonly (DeliveredPassage | undefined)[] =>
      turn.citable.map((entry) => {
        const excerpt = turn.delivered.get(entry.passageId);
        return excerpt === undefined
          ? undefined
          : {
              reference: entry.reference,
              excerpt: excerpt.text,
              ...(excerpt.shortened ? { shortened: true as const } : {}),
            };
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
  const out: FollowUpCitation[] = [];
  citations.passages().forEach((passage, position) => {
    if (passage !== undefined) out.push({ marker: base + position + 1, ...passage });
  });
  return out;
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
