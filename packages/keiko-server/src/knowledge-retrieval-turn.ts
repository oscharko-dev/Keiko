// The follow-up search state of one Chat turn or one Coding run (#4799). A leaf module: the turn
// owners import it without loading the retrieval view and its server dependencies.

/** A runaway guard, not a ration: healthy follow-up search never comes near it. */
export const KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX = 24;

export interface KnowledgeRetrievalTurn {
  searches: number;
  emptyStreak: number;
  readonly seen: Set<string>;
}

export function createKnowledgeRetrievalTurn(): KnowledgeRetrievalTurn {
  return { searches: 0, emptyStreak: 0, seen: new Set() };
}
