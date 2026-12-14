import { statesChangedFact } from "@oscharko-dev/keiko-memory-capture";

/**
 * Whether two memory bodies state one fact, for two memories whose vectors already lie close
 * (#4698 lab). It is the one "same fact" rule: the save path merges a near-duplicate by it and
 * recall's diversity counts a near-duplicate as a duplicate only by it. Similarity alone never
 * decides: a changed value ("starts at 02:20" against "starts at 02:50") or a reversed preference
 * is another fact however close the two vectors lie.
 */
export function statesOneFact(a: string, b: string): boolean {
  return !statesChangedFact(a, b);
}
