// A sentence with a count has a sibling for exactly one. A leaf module, so a caller takes no catalog
// into its bundle.
import type { LocalKnowledgeMessageKey } from "./local-knowledge-i18n";

type CountedKey = {
  [Key in LocalKnowledgeMessageKey]: `${Key}.one` extends LocalKnowledgeMessageKey ? Key : never;
}[LocalKnowledgeMessageKey];

export function oneOr(count: number, key: CountedKey): LocalKnowledgeMessageKey {
  return count === 1 ? `${key}.one` : key;
}
