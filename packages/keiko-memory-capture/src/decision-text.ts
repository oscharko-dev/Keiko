// A coordinating phrase can stay inside a reason. Only an independently stated choice or
// a semicolon closes the decision's causal continuation.
const DECISION_JOIN_RE = /;|(?<!\s)(?:,\s*|\s+)(?:and|und|but|aber|doch|[-–—])\s+/giu;

const CHOICE_OPENERS = [
  /^i\s+(?:have\s+)?(?:decided\s+(?:on|to)|chosen)\s+/iu,
  /^i\s+(?:chose|choose|opted\s+for|went\s+with)\s+/iu,
  /^ich\s+(?:entscheid(?:e|ied)\s+mich\s+für|wähle|wählte)\s+/iu,
  /^ich\s+habe\s+mich\s+für\s+(?=[^;–—,]*\bentschieden\b)/iu,
];

export function choiceOpening(text: string): string | undefined {
  for (const pattern of CHOICE_OPENERS) {
    const opener = pattern.exec(text)?.[0];
    if (opener !== undefined) return opener;
  }
  return undefined;
}

interface DecisionClause {
  readonly text: string;
  readonly end: number;
}

function* clauses(sentence: string): Generator<DecisionClause> {
  let from = 0;
  for (const join of sentence.matchAll(DECISION_JOIN_RE)) {
    const next = join.index + join[0].length;
    if (join[0] !== ";" && choiceOpening(sentence.slice(next)) === undefined) continue;
    yield { text: sentence.slice(from, join.index), end: join.index };
    from = next;
  }
  yield { text: sentence.slice(from), end: sentence.length };
}

export function decisionClauses(sentence: string): readonly string[] {
  return Array.from(clauses(sentence), (clause) => clause.text);
}

export function decisionClauseForEvidence(sentence: string, evidence: string): string {
  const anchor = sentence.indexOf(evidence);
  for (const clause of clauses(sentence)) if (clause.end >= anchor) return clause.text;
  return sentence;
}
