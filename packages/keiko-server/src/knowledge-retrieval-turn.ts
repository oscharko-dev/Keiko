// The follow-up search state of one Chat turn or one Coding run (#4799). A leaf module: the turn
// owners import it without loading the retrieval view and its server dependencies.

import type { RetrievalReference } from "@oscharko-dev/keiko-contracts";

/** A runaway guard, not a ration: healthy follow-up search never comes near it. */
export const KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX = 24;

/** A passage a follow-up search returned, citable under its marker number for the rest of the turn. */
export interface CitablePassage {
  readonly passageId: string;
  readonly reference: RetrievalReference;
}

export interface KnowledgeRetrievalTurn {
  searches: number;
  emptyStreak: number;
  readonly seen: Set<string>;
  /**
   * The count of references the turn's grounded prompts may number (all candidates, not only the
   * fitted ones); set once, by the first answer that renders a prompt in the turn. Undefined (a
   * Coding run, a turn without a grounded answer): passages get no marker.
   */
  citationBase: number | undefined;
  /** Returned passages in marker order: marker `citationBase + position + 1`. */
  readonly citable: CitablePassage[];
}

export function createKnowledgeRetrievalTurn(): KnowledgeRetrievalTurn {
  return { searches: 0, emptyStreak: 0, seen: new Set(), citationBase: undefined, citable: [] };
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
  /** Numbers follow-up passages after `count` prompt references; the first call wins. */
  readonly open: (count: number) => void;
  /** The count passages are numbered after; undefined until a prompt opened the turn. */
  readonly base: () => number | undefined;
  /** Every passage returned so far, in marker order. */
  readonly references: () => readonly RetrievalReference[];
}

export function knowledgeCitationReadout(turn: KnowledgeRetrievalTurn): KnowledgeCitationReadout {
  return {
    open: (count): void => {
      turn.citationBase ??= count;
    },
    base: (): number | undefined => turn.citationBase,
    references: (): readonly RetrievalReference[] => turn.citable.map((entry) => entry.reference),
  };
}

/**
 * The references an answer's markers resolve against: the prompt's own references under their
 * numbers, then every follow-up passage under the number it was given. Numbers between the two name
 * nothing. A prompt that numbered past the passages' base keeps its own references only: which of
 * the two a marker there names is ambiguous, so no passage attaches (fail closed).
 */
export function citableReferencesFor(
  sent: readonly RetrievalReference[],
  citations: KnowledgeCitationReadout | undefined,
): readonly RetrievalReference[] {
  const base = citations?.base();
  const added = citations?.references() ?? [];
  if (base === undefined || added.length === 0 || sent.length > base) return sent;
  const citable: RetrievalReference[] = [...sent];
  added.forEach((reference, position) => {
    citable[base + position] = reference;
  });
  return citable;
}
