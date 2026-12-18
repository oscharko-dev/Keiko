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
  /** Searches admitted and still running; they count against the budget until they settle. */
  inFlight: number;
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
  /**
   * The passages whose result reached the model. A number is reserved when a result is built, so
   * side-by-side searches never share one, but only a delivered passage is cited under it.
   */
  readonly delivered: Set<string>;
}

export function createKnowledgeRetrievalTurn(): KnowledgeRetrievalTurn {
  return {
    searches: 0,
    inFlight: 0,
    emptyStreak: 0,
    seen: new Set(),
    citationBase: undefined,
    citable: [],
    delivered: new Set(),
  };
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
  /** Every numbered passage in marker order; undefined where its result never reached the model. */
  readonly references: () => readonly (RetrievalReference | undefined)[];
}

export function knowledgeCitationReadout(turn: KnowledgeRetrievalTurn): KnowledgeCitationReadout {
  return {
    open: (count): void => {
      turn.citationBase ??= count;
    },
    base: (): number | undefined => turn.citationBase,
    references: (): readonly (RetrievalReference | undefined)[] =>
      turn.citable.map((entry) =>
        turn.delivered.has(entry.passageId) ? entry.reference : undefined,
      ),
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
  const base = citations?.base();
  const added = citations?.references() ?? [];
  if (base === undefined || added.length === 0 || sent.length > base) return sent;
  const citable: RetrievalReference[] = [...sent];
  added.forEach((reference, position) => {
    // A number whose passage never reached the model names nothing.
    if (reference !== undefined) citable[base + position] = reference;
  });
  return citable;
}

/**
 * The markers past the prompt's own references that name a follow-up passage, each with its
 * passage, so the numeric entailment stage can judge a claim that cites one of them (a marker
 * without evidence would otherwise pass unjudged).
 */
export function followUpCitations(
  sentCount: number,
  citable: readonly (RetrievalReference | undefined)[],
): readonly { readonly marker: number; readonly reference: RetrievalReference }[] {
  const out: { readonly marker: number; readonly reference: RetrievalReference }[] = [];
  for (let index = sentCount; index < citable.length; index += 1) {
    const reference = citable[index];
    if (reference !== undefined) out.push({ marker: index + 1, reference });
  }
  return out;
}
