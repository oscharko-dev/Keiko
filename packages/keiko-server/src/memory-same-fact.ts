import { statesSameFact } from "@oscharko-dev/keiko-memory-capture";

/**
 * Whether two memories whose vectors already lie close (#4698 lab) state one fact. It is the one
 * "same fact" rule: the save path merges a near-duplicate by it and recall's diversity counts a
 * near-duplicate as a duplicate only by it. Similarity alone never decides, and the rule fails
 * toward keeping facts: only the same words in the same order (`statesSameFact`, #4205 L4) make one
 * fact. A changed value, a negation, another label, an added word or anything uncertain is two
 * facts, so a reworded duplicate may be stored twice (visible and deletable), never a value lost.
 */
export function statesOneFact(a: string, b: string): boolean {
  return statesSameFact(a, b);
}
