// A coordinating phrase can stay inside a reason. Only an independently stated choice or
// a semicolon closes the decision's causal continuation.
const DECISION_JOIN_RE = /[;,]|(?<!\s)\s+(?:and|und|but|aber|doch|[-–—])(?=\s)/giu;
const LEADING_CONJUNCTION_RE = /^(?:and|und|but|aber|doch)\s+/iu;

const CHOICE_OPENERS = [
  /^i\s+(?:have\s+)?(?:decided\s+(?:on|to)|chosen)\s+/iu,
  /^i\s+(?:chose|choose|opted\s+for|went\s+with)\s+/iu,
  /^i\s+(?:select(?:ed)?|pick(?:ed)?|settled\s+on)\s+/iu,
  /^ich\s+(?:(?:entscheide|entschied)\s+mich\s+für|wähle|wählte|nehme|nahm)\s+/iu,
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

interface DecisionBoundary {
  readonly start: number;
  readonly next: number;
  readonly unconditional: boolean;
}

function boundariesOf(sentence: string): readonly DecisionBoundary[] {
  const boundaries: DecisionBoundary[] = [];
  for (const join of sentence.matchAll(DECISION_JOIN_RE)) {
    const tail = sentence.slice(join.index + join[0].length);
    const following = tail.trimStart().replace(LEADING_CONJUNCTION_RE, "");
    const next = sentence.length - following.length;
    if (boundaries.at(-1)?.next === next) continue;
    const unconditional = join[0] === ";";
    if (
      unconditional ||
      finiteChoiceOpening(following) !== undefined ||
      GERMAN_PERFECT_OPENER.test(following)
    ) {
      boundaries.push({ start: join.index, next, unconditional });
    }
  }
  return boundaries;
}

function* clauses(sentence: string): Generator<DecisionClause> {
  let from = 0;
  const boundaries = boundariesOf(sentence);
  for (const [index, { start, next, unconditional }] of boundaries.entries()) {
    // Test a split verb only up to the following possible assertion so the scan is linear.
    if (
      !unconditional &&
      choiceOpening(sentence.slice(next, boundaries[index + 1]?.start)) === undefined
    )
      continue;
    yield { text: sentence.slice(from, start), end: start };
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

const OPTION_ARTICLE = /^(?:an?|the|ein(?:e|en|em|er|es)?|d(?:er|ie|as|en|em))\s+/iu;
const OPTION_QUALIFIER = /(?<!\s)\s+(?:for|für|fuer|in|at|an|am|auf|im|zum|zur)\s+/iu;
const TRAILING_GERMAN_VERB = /(?<!\s)\s+(?:entschieden|verglichen|abgewogen)$/iu;
const COMPARISON_JOIN = /(?<!\s)\s+(?:and|und|with|mit|against|gegen|versus)\s+/iu;
const COMPARISON_OPENER = /^(?:i\s+(?:compared|weighed)|ich\s+(?:verglich|wog))\s+/iu;
const COMPARISON_PERFECT_OPENER = /^ich\s+habe\s+/iu;
const COMPARISON_PERFECT_CLOSER = /\b(?:verglichen|abgewogen)$/iu;

function optionKey(text: string): string {
  const option = text.split(OPTION_QUALIFIER, 1)[0] ?? "";
  return option
    .trim()
    .replace(TRAILING_GERMAN_VERB, "")
    .replace(OPTION_ARTICLE, "")
    .normalize("NFC")
    .toLowerCase()
    .split(/\s+/u)
    .join(" ");
}

export function chosenOption(claim: string): string | undefined {
  const opener = choiceOpening(claim);
  if (opener === undefined) return;
  return optionKey(claim.slice(opener.length)) || undefined;
}

export function comparisonIncludesOption(comparison: string, option: string): boolean {
  const perfect = COMPARISON_PERFECT_CLOSER.test(comparison);
  const opening = (perfect ? COMPARISON_PERFECT_OPENER : COMPARISON_OPENER).exec(comparison)?.[0];
  if (opening === undefined) return false;
  const options = comparison.slice(opening.length).split(COMPARISON_JOIN).map(optionKey);
  const [first, second] = options;
  return (
    options.length === 2 &&
    first !== "" &&
    second !== "" &&
    first !== second &&
    options.includes(option)
  );
}
