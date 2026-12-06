// Vocabulary for the local consolidation planner's bilingual conflict detector.
// The planner checks whole normalized tokens. English grammatical particles and
// contractions, English negative quantifiers and German particles have disjoint tiers.

export type MemoryNegationTier = "english-particle" | "english-quantifier" | "german-particle";

export const MEMORY_NEGATION_TIERS: readonly MemoryNegationTier[] = [
  "english-particle",
  "english-quantifier",
  "german-particle",
] as const;

export const MEMORY_NEGATION_VOCABULARY: Readonly<Record<MemoryNegationTier, readonly string[]>> = {
  "english-particle": [
    "aint",
    "arent",
    "cannot",
    "cant",
    "couldnt",
    "didnt",
    "doesnt",
    "dont",
    "hadnt",
    "hasnt",
    "havent",
    "isnt",
    "mustnt",
    "neednt",
    "not",
    "shouldnt",
    "wasnt",
    "werent",
    "wont",
    "wouldnt",
  ],
  "english-quantifier": ["never", "no", "none", "without"],
  "german-particle": [
    "kein",
    "keine",
    "keinem",
    "keinen",
    "keiner",
    "keines",
    "nicht",
    "nie",
    "niemals",
    "ohne",
  ],
} as const;

// Builds the lookup set for the requested tiers. Duplicate tiers collapse; an empty tier list
// yields an empty set (a caller that asks about nothing matches nothing) rather than silently
// falling back to the full vocabulary, which would be a fail-open on a detection boundary.
export function memoryNegationTokens(tiers: readonly MemoryNegationTier[]): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const tier of tiers) {
    for (const token of MEMORY_NEGATION_VOCABULARY[tier]) {
      tokens.add(token);
    }
  }
  return tokens;
}

// Whole-token membership test over an already-normalized token stream. Pure, allocation-free, and
// order-independent: it stops at the first negation token.
export function hasMemoryNegationToken(
  tokens: Iterable<string>,
  vocabulary: ReadonlySet<string>,
): boolean {
  for (const token of tokens) {
    if (vocabulary.has(token)) return true;
  }
  return false;
}
