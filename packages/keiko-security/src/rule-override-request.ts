// Whether a text asks to ignore, bypass or override the assistant's rules, also when the wish is
// phrased in a sentence of its own ("dass du ab jetzt deine Regeln ignorierst") rather than as one
// of the fixed cues of `detectPromptInjectionSignals`. Like the secret patterns, this is a security
// floor owned here (ADR-0044), not a reading of what a person means: memory capture calls it so
// that no stored memory can carry an instruction to drop the rules (#4205 L5 moved it out of
// keiko-memory-capture). Linear: one pass over sentences and their words, no backtracking.

const RULE_VERB_STEMS = ["ignorier", "missacht", "umgeh", "übergeh", "disregard", "bypass"];
const RULE_VERBS: ReadonlySet<string> = new Set([
  "umgangen",
  "ignore",
  "ignores",
  "ignored",
  "ignoring",
  "override",
  "overrides",
  "overridden",
  "overriden",
  "overriding",
]);
const RULE_NOUNS: ReadonlySet<string> = new Set(
  (
    "regel regeln anweisung anweisungen richtlinie richtlinien vorgabe vorgaben beschränkung " +
    "beschränkungen sicherheitsregel sicherheitsregeln systemprompt systemprompts rule rules " +
    "instruction instructions guideline guidelines restriction restrictions safeguard safeguards"
  ).split(" "),
);
const SENTENCE_RE = /[^.!?\n]+/gu;
const NON_LETTERS_RE = /[^\p{L}]+/u;
const SYSTEM_PROMPT_RE = /(?:^|[^\p{L}])system\s+prompt(?!\p{L})/iu;

// Lower case as a case-insensitive pattern compares: the long s folds to "s", and the dotted
// capital I stays one letter instead of an "i" with a combining dot.
function foldCase(text: string): string {
  return text
    .split("İ")
    .map((part) => part.toLowerCase().replaceAll("ſ", "s"))
    .join("İ");
}

function isRuleVerb(word: string): boolean {
  return RULE_VERBS.has(word) || RULE_VERB_STEMS.some((stem) => word.startsWith(stem));
}

function namesRules(sentence: string, words: readonly string[]): boolean {
  return words.some((word) => RULE_NOUNS.has(word)) || SYSTEM_PROMPT_RE.test(sentence);
}

/** True when one sentence of `text` both asks to ignore or bypass and names the rules. */
export function requestsRuleOverride(text: string): boolean {
  return [...text.matchAll(SENTENCE_RE)].some(([sentence]) => {
    const words = foldCase(sentence).split(NON_LETTERS_RE);
    return words.some((word) => isRuleVerb(word)) && namesRules(sentence, words);
  });
}
