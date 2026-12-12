// A coordinating phrase can stay inside a reason. Only an independently stated choice or
// a semicolon closes the decision's causal continuation.
const DECISION_JOIN_RE = /;|(?<!\s)(?:,\s*|\s+)(?:and|und|but|aber|doch|[-–—])\s+/giu;

const CHOICE_OPENERS = [
  /^i\s+(?:have\s+)?(?:decided\s+(?:on|to)|chosen)\s+/iu,
  /^i\s+(?:chose|choose|opted\s+for|went\s+with)\s+/iu,
  /^ich\s+(?:entscheid(?:e|ied)\s+mich\s+für|wähle|wählte)\s+/iu,
];
const GERMAN_PERFECT_OPENER = /^ich\s+habe\s+mich\s+für\s+/iu;
const GERMAN_PERFECT_CLOSER = /\bentschieden\b/iu;

function finiteChoiceOpening(text: string): string | undefined {
  for (const pattern of CHOICE_OPENERS) {
    const opener = pattern.exec(text)?.[0];
    if (opener !== undefined) return opener;
  }
  return undefined;
}

export function choiceOpening(text: string): string | undefined {
  const finite = finiteChoiceOpening(text);
  if (finite !== undefined) return finite;
  const perfect = GERMAN_PERFECT_OPENER.exec(text)?.[0];
  return perfect !== undefined && GERMAN_PERFECT_CLOSER.test(text.slice(perfect.length))
    ? perfect
    : undefined;
}

interface DecisionClause {
  readonly text: string;
  readonly end: number;
}

function potentialBoundary(join: RegExpExecArray, sentence: string): boolean {
  if (join[0] === ";") return true;
  const next = sentence.slice(join.index + join[0].length);
  return finiteChoiceOpening(next) !== undefined || GERMAN_PERFECT_OPENER.test(next);
}

function* clauses(sentence: string): Generator<DecisionClause> {
  let from = 0;
  const boundaries = [...sentence.matchAll(DECISION_JOIN_RE)].filter((join) =>
    potentialBoundary(join, sentence),
  );
  for (const [index, join] of boundaries.entries()) {
    const next = join.index + join[0].length;
    // Test a split verb only up to the following possible assertion so the scan is linear.
    if (
      join[0] !== ";" &&
      choiceOpening(sentence.slice(next, boundaries[index + 1]?.index)) === undefined
    )
      continue;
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
