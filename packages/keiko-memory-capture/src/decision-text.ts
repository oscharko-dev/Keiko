// A coordinating phrase can stay inside a reason. Only an independently stated choice or
// a semicolon closes the decision's causal continuation.
const DECISION_JOIN_RE = /[;,]|(?<!\s)\s+(?:and|und|but|aber|doch|[-–—])(?=\s)/giu;
const LEADING_CONJUNCTION_RE = /^(?:and|und|but|aber|doch)\s+/iu;

const CHOICE_OPENERS = [
  /^i\s+(?:have\s+)?(?:decided\s+(?:on|to)|chosen)\s+/iu,
  /^i\s+(?:chose|choose|opted\s+for|went\s+with|settled\s+on)\s+/iu,
  /^ich\s+(?:(?:entscheide|entschied)\s+mich\s+für|wähle|wählte)\s+/iu,
  /^ich\s+habe\s+(?:mich\s+)?(?:entschieden|beschlossen),?\s+/iu,
  /^ich\s+(?:beschließe|beschloss),?\s+/iu,
];
const ENGLISH_ACTION_OPENER = /^i\s+(?:select(?:ed)?|pick(?:ed)?)\s+/iu;
const GERMAN_ACTION_OPENER = /^ich\s+(?:nehme|nahm)\s+/iu;
const PICKUP_OPENER = /^i\s+pick(?:ed)?\s+up\b/iu;
// Up to three words may stand before "für" ("Ich habe mich in diesem Sprint für Kork entschieden"),
// but no negation or rejection: "Ich habe mich nicht für Kork entschieden" chooses nothing.
const GERMAN_PERFECT_OPENER_RE = /^ich\s+habe\s+mich\s+((?:[\p{L}\p{N}-]+\s+){0,3}?)für\s+/iu;
const GERMAN_PERFECT_REFUSAL_RE = /\b(?:nicht|nie|kein\p{L}*|gegen)\b/iu;

function germanPerfectOpener(text: string): string | undefined {
  const match = GERMAN_PERFECT_OPENER_RE.exec(text);
  if (match === null || GERMAN_PERFECT_REFUSAL_RE.test(match[1] ?? "")) return undefined;
  return match[0];
}
const GERMAN_PERFECT_CLOSER = /\bentschieden\b/iu;

interface ChoiceOpening {
  readonly text: string;
  readonly clear: boolean;
}

function finiteChoiceOpening(text: string): ChoiceOpening | undefined {
  for (const pattern of CHOICE_OPENERS) {
    const opener = pattern.exec(text)?.[0];
    if (opener !== undefined) return { text: opener, clear: true };
  }
  if (PICKUP_OPENER.test(text)) return;
  const action = ENGLISH_ACTION_OPENER.exec(text)?.[0] ?? GERMAN_ACTION_OPENER.exec(text)?.[0];
  return action === undefined ? undefined : { text: action, clear: false };
}

function choiceOpening(text: string): ChoiceOpening | undefined {
  const finite = finiteChoiceOpening(text);
  if (finite !== undefined) return finite;
  const perfect = germanPerfectOpener(text);
  return perfect !== undefined && GERMAN_PERFECT_CLOSER.test(text.slice(perfect.length))
    ? { text: perfect, clear: true }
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
      germanPerfectOpener(following) !== undefined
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
const OPTION_QUALIFIER = /^ (?:for|für|fuer|in|at|an|am|auf|im|zum|zur) /u;
const TRAILING_GERMAN_VERB = /(?<!\s)\s+(?:entschieden|verglichen|abgewogen)$/iu;
// "and" separates two compared options more strongly than "with", which can also join the words
// of one option: "tea with milk and coffee with oat milk" compares two options, not four. "with"
// separates options only where no stronger boundary is present, and a comma before another option
// marks a list of more than two, which is no two-way comparison: "tea, coffee, and cocoa with milk"
// never compares against milk. A comma that opens an aside ("felt, which is cheap") lists nothing.
const STRONG_COMPARISON_JOIN = /(?<!\s)\s+(?:and|und|against|gegen|versus)\s+/iu;
const WEAK_COMPARISON_JOIN = /(?<!\s)\s+(?:with|mit)\s+/iu;

// A comma before the last option lists a further option ("tea, coffee and cocoa"), unless it opens
// an aside about the option before it ("cork, which is cheap, and felt").
const LISTED_OPTION = /,\s*(?!(?:which|that|who|der|die|das|welche[rsnm]?)\b)\p{L}/iu;

// The aside itself ("…, which is cheap,") says something about the option, so an option is named
// without it: "felt, which is cheap" is the option "felt". An aside ends the text or closes before
// the next join, so "cork, which is cheap, felt and wool" stays a list of three.
const ASIDE_OPENING = /^\s*(?:which|that|who|der|die|das|welche[rsnm]?)\s+\S/iu;
const ASIDE_CLOSING = /^\s*(?:and|und|with|mit|against|gegen|versus|verglichen|abgewogen)\b/iu;

function withoutAsides(text: string): string {
  const parts = text.split(",");
  let kept = parts[0] ?? "";
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    const next = parts[index + 1];
    if (!ASIDE_OPENING.test(part)) kept += `,${part}`;
    else if (next !== undefined && ASIDE_CLOSING.test(next)) {
      kept += next;
      index += 1;
    } else if (next !== undefined) kept += `,${part}`;
  }
  return kept;
}

function comparedOptions(comparison: string): readonly string[] {
  const text = withoutAsides(comparison);
  const strong = text.split(STRONG_COMPARISON_JOIN);
  // A comma left before the join ("felt, that, and wool") closes a list item, not an aside.
  const first = strong[0] ?? "";
  if (strong.length > 1)
    return LISTED_OPTION.test(first) || first.trimEnd().endsWith(",") ? [text] : strong;
  return LISTED_OPTION.test(text) ? [text] : text.split(WEAK_COMPARISON_JOIN);
}
const COMPARISON_OPENER = /^(?:i\s+(?:compared|weighed)|ich\s+(?:verglich|wog))\s+/iu;
const COMPARISON_PERFECT_OPENER = /^ich\s+habe\s+/iu;
const COMPARISON_PERFECT_CLOSER = /\b(?:verglichen|abgewogen)$/iu;

function optionKey(text: string): string {
  return text
    .trim()
    .replace(TRAILING_GERMAN_VERB, "")
    .replace(OPTION_ARTICLE, "")
    .normalize("NFC")
    .toLowerCase()
    .replaceAll(/\s+/gu, " ");
}

const UNAMBIGUOUS_ALTERNATIVE = /\S\s+(?:rather\s+than|instead\s+of|(?:an)?statt|gegenüber)\s+\S/iu;

// A choice not to do something ("I chose not to use Redis", "Ich beschließe nicht, …") names no
// chosen option.
const NEGATED_CHOICE = /^(?:(?:to\s+)?not|never|nicht|nie|kein\w*|es\s+nicht|das\s+nicht)\b/iu;
const GERMAN_NEGATED_INFINITIVE = /\bnicht\b[^,;]*\bzu\s+\p{L}+$/iu;

function negatedChoice(rest: string): boolean {
  return NEGATED_CHOICE.test(rest) || GERMAN_NEGATED_INFINITIVE.test(rest);
}

export function chosenOption(
  claim: string,
): { readonly key: string; readonly clear: boolean } | undefined {
  const opener = choiceOpening(claim);
  if (opener === undefined || negatedChoice(claim.slice(opener.text.length))) return;
  const key = optionKey(claim.slice(opener.text.length));
  return key === ""
    ? undefined
    : { key, clear: opener.clear || UNAMBIGUOUS_ALTERNATIVE.test(claim) };
}

// Keep the full qualifiers in each alternative. A shorter reference can resolve to one
// immediately preceding option only if its complete wording names exactly one of them.
function namesOption(chosen: string, available: string): boolean {
  return (
    available === chosen ||
    (available.startsWith(chosen) && OPTION_QUALIFIER.test(available.slice(chosen.length)))
  );
}

function namesExactlyOne(options: readonly string[], option: string): boolean {
  return options.filter((available) => namesOption(option, available)).length === 1;
}

// A qualifier after the last option can state the purpose of the whole comparison
// ("cork and felt for the walls"). A choice that repeats that exact purpose names the option
// it starts with; a different purpose or a qualifier on another option still does not match.
// Only an otherwise unqualified earlier option can share the last option's purpose.
const QUALIFIED_OPTION = / (?:for|für|fuer|in|at|an|am|auf|im|zum|zur) /u;

function sharedPurpose(options: readonly string[], option: string): string | undefined {
  const last = options.at(-1) ?? "";
  if (options.slice(0, -1).some((earlier) => QUALIFIED_OPTION.test(earlier))) return undefined;
  for (const qualifier of option.matchAll(/ (?=\p{L})/gu)) {
    const purpose = option.slice(qualifier.index);
    if (OPTION_QUALIFIER.test(purpose) && last.endsWith(purpose) && last !== purpose) {
      return purpose;
    }
  }
  return undefined;
}

function namesOptionWithSharedPurpose(options: readonly string[], option: string): boolean {
  const purpose = sharedPurpose(options, option);
  if (purpose === undefined) return false;
  const withoutPurpose = (text: string): string =>
    text.endsWith(purpose) ? text.slice(0, -purpose.length) : text;
  return namesExactlyOne(options.map(withoutPurpose), withoutPurpose(option));
}

// A choice made for this one occasion, which the person does not mean to keep.
// "today" and "tonight" count only lowercase and not as a possessive, so "the Today view" or "today's
// report format" stay lasting decisions. A reason after the choice never makes it one-off.
const ONE_OFF_PHRASES: readonly (readonly string[])[] = [
  ...["time", "one time", "trip", "week", "month", "sprint", "morning", "afternoon"].map((rest) => [
    "this",
    ...rest.split(" "),
  ]),
  ["this", "evening"],
  ["this", "weekend"],
  ["one", "time", "only"],
  ["just", "once"],
  ["just", "this", "once"],
  ["only", "once"],
  ["for", "now"],
  ["for", "the", "moment"],
  ["for", "the", "time", "being"],
  ["temporarily"],
  ["diesmal"],
  ["dieses", "mal"],
  ["nur", "einmal"],
  ["nur", "dieses", "einmal"],
  ["dieses", "eine", "mal"],
  // A limit set off after the choice opens with its own words ("…, nur dieses eine Mal für die
  // Vorführung"), so the forms with "only" and "nur" are listed in full.
  ["only", "this", "time"],
  ["just", "this", "time"],
  ["nur", "diesmal"],
  ["nur", "dieses", "mal"],
  ["nur", "dieses", "eine", "mal"],
  ["nur", "ein", "mal"],
  ["einmalig"],
  ["ausnahmsweise"],
  ["vorerst"],
  ["vorübergehend"],
  ["für", "jetzt"],
  ["für", "den", "moment"],
  ["gerade", "eben"],
  ...["diese", "dieser", "diesen", "dieses", "diesem"].flatMap((article) =>
    ["woche", "monat", "reise", "sprint", "wochenende"].map((noun) => [article, noun]),
  ),
];

// "This time last year" dates the choice; it does not limit it.
const DATING_FOLLOWERS: ReadonlySet<string> = new Set([
  "last",
  "next",
  "ago",
  "letztes",
  "letzten",
  "nächstes",
  "nächsten",
]);

function phraseAt(words: readonly string[], phrase: readonly string[], start: number): boolean {
  const follower = words[start + phrase.length];
  return (
    phrase.every((word, offset) => words[start + offset] === word) &&
    (follower === undefined || !DATING_FOLLOWERS.has(follower))
  );
}

function containsPhrase(words: readonly string[], phrase: readonly string[]): boolean {
  return words.some((_, start) => phraseAt(words, phrase, start));
}
const LOWERCASE_DAY_RE = /\b(?:today|tonight)\b(?!['’]s)/u;
// "heute" counts lowercase or opening the claim, so "das Heute Restaurant" names no day.
const GERMAN_DAY_RE = /(?:^[Hh]|(?<=\s)h)eute(?=$|[\s.,;:!?])/u;

// A word keeps its hyphenated parts and its possessive ending, so "this week's format" names no week.
// A non-breaking or typographic hyphen ("just‑this‑once") joins words as "-" does. An all-capital
// word that reads like a pronoun ("the IT demonstration") is a name, so it keeps its capitals and
// never counts as a subject.
function phraseWords(text: string): readonly string[] {
  const words =
    text
      .normalize("NFC")
      .replaceAll(/[\u2010\u2011]/gu, "-")
      .match(/[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu) ?? [];
  // In a text written all in capitals ("I CHOSE WOOL, IT IS CHEAP") capitals mark no name.
  const names = /\p{Ll}/u.test(text);
  return words.map((word) => {
    const lower = word.toLowerCase();
    return names && isCapitalName(word, lower) && CLAUSE_SUBJECTS.has(lower) ? word : lower;
  });
}

function isCapitalName(word: string, lower: string): boolean {
  return word.length > 1 && word !== lower && word === word.toUpperCase();
}

// What may follow a time limit: the occasion it holds for (", just this once for the demonstration
// in the main hall"). Anything else after the phrase, or a subject of its own inside the occasion,
// starts a statement of its own (", this week we confirmed the budget", ", this time I chose felt",
// ", just this once for the demo we confirmed the budget").
const LIMIT_OCCASION_OPENERS: ReadonlySet<string> = new Set([
  "for",
  "during",
  "at",
  "on",
  "für",
  "während",
  "bei",
  "beim",
  "zur",
  "zum",
]);
const CLAUSE_SUBJECTS: ReadonlySet<string> = new Set([
  "i",
  "we",
  "you",
  "he",
  "she",
  "it",
  "they",
  "ich",
  "wir",
  "du",
  "ihr",
  "er",
  "es",
  "sie",
]);
// A pronoun right after a preposition is its object ("for you", "für sie"), not a new subject.
const PRONOUN_PREPOSITIONS: ReadonlySet<string> = new Set([
  ...LIMIT_OCCASION_OPENERS,
  "with",
  "to",
  "of",
  "by",
  "mit",
  "von",
  "zu",
  "an",
  "auf",
  "in",
  "um",
]);

function opensOwnClause(words: readonly string[]): boolean {
  return words.some(
    (word, index) => CLAUSE_SUBJECTS.has(word) && !PRONOUN_PREPOSITIONS.has(words[index - 1] ?? ""),
  );
}

// What may stand before a fronted limit: a connective ("And this time, …") and the preposition of a
// limit ("For this trip, …", "Für diese Woche …"). "Prices this month, …" says something else.
const OPENING_CONNECTIVES: ReadonlySet<string> = new Set([
  "and",
  "but",
  "so",
  "und",
  "aber",
  "also",
]);
const LIMIT_PREPOSITIONS: ReadonlySet<string> = new Set(["for", "für"]);

function limitsOccasion(rest: readonly string[]): boolean {
  if (rest.length === 0) return true;
  return LIMIT_OCCASION_OPENERS.has(rest[0] ?? "") && !opensOwnClause(rest);
}

/** Whether a segment set off from a choice starts a statement of its own (", this week we agreed"). */
export function opensOwnStatement(segment: string): boolean {
  return opensOwnClause(limitWords(segment));
}

/** Whether a segment set off from a choice names only an occasion (", for the demo"). */
export function isLimitOccasion(segment: string): boolean {
  const words = limitWords(segment);
  return words.length > 0 && limitsOccasion(words);
}

const ONE_OFF_PHRASE_KEYS: ReadonlySet<string> = new Set(
  ONE_OFF_PHRASES.map((phrase) => phrase.join(" ")),
);

// A hyphenated compound ("one-time-only codes", "Nur-einmal-Feld") is one word, so a phrase inside an
// option's name is no time limit of the choice.
// A hyphenated limit ("just-this-once") reads as its words where it limits the choice: at the end or
// before its occasion. Before a noun ("one-time-only activation codes") it names the option.
function limitWords(text: string): readonly string[] {
  const words = phraseWords(text);
  return words.flatMap((word, index) => {
    const parts = word.split("-");
    const next = words[index + 1];
    const limits = next === undefined || LIMIT_OCCASION_OPENERS.has(next);
    return parts.length > 1 && limits && ONE_OFF_PHRASE_KEYS.has(parts.join(" ")) ? parts : [word];
  });
}

// Where a limit's own words start once a connective and a limit preposition before them are skipped.
function limitStart(words: readonly string[]): number {
  const start = OPENING_CONNECTIVES.has(words[0] ?? "") ? 1 : 0;
  return LIMIT_PREPOSITIONS.has(words[start] ?? "") ? start + 1 : start;
}

function limitAt(words: readonly string[], start: number, fits: (end: number) => boolean): boolean {
  return ONE_OFF_PHRASES.some(
    (phrase) => phraseAt(words, phrase, start) && fits(start + phrase.length),
  );
}

/**
 * Whether a segment set off from a choice is its time limit (", just this once for the
 * demonstration", "– ausnahmsweise", ", for this trip"): a one-time phrase, then at most the occasion
 * it holds for.
 */
export function opensWithOneOffPhrase(segment: string): boolean {
  const words = limitWords(segment);
  return [...new Set([0, limitStart(words)])].some((start) =>
    limitAt(words, start, (end) => limitsOccasion(words.slice(end))),
  );
}

/**
 * Whether words fronted before a choice are only its time limit ("This time,", "Nur dieses Mal",
 * "And this time", "For this trip"): a one-time phrase, at most a connective and a limit preposition
 * before it, and nothing after it.
 */
export function isOneOffOpening(opening: string): boolean {
  const words = limitWords(opening);
  return [...new Set([0, limitStart(words)])].some((start) =>
    limitAt(words, start, (end) => end === words.length),
  );
}

// A verb that makes a choice, wherever it stands ("Diesmal wähle ich …", "This time I chose …").
const ENGLISH_CHOICE_VERB_RE =
  /(?<![\p{L}\p{N}])(?:chose|choose|chosen|decided|opted|picked|selected|went with|settled on)(?![\p{L}\p{N}])/iu;
const GERMAN_CHOICE_VERB_RE =
  /(?<![\p{L}\p{N}])(?:wähle|wählte|gewählt|entscheide|entschied|entschieden|beschlossen|beschließe|beschloss)(?![\p{L}\p{N}])/iu;

/** Whether a clause makes a choice, whatever type a model gave the fact it carries. */
export function statesChoice(clause: string): boolean {
  return ENGLISH_CHOICE_VERB_RE.test(clause) || GERMAN_CHOICE_VERB_RE.test(clause);
}

// A choice that nearly happened chose nothing: "I almost chose cork", "Ich habe mich beinahe für
// Kork entschieden", "… für Kork fast schon entschieden". A near-miss word bends the verb right after
// it, or, before the "für" or "dafür" of a reflexive choice ("… mich fast für Kork …"), the verb of
// that choice. Elsewhere it belongs to the option ("die fast neuen Möbel"), a habit ("almost always")
// or a purpose ("…, fast für alle Räume"). A clause is a near miss only when every choice it states
// is bent, so "I almost chose cork, but in the end I chose wool" still chose wool.
const NEAR_MISS_WORDS: ReadonlySet<string> = new Set([
  "almost",
  "nearly",
  "beinahe",
  "beinah",
  "fast",
  "nahezu",
]);
// Words that may stand between the near-miss word and what it bends: an auxiliary, or a qualifier
// of the choice itself ("fast endgültig", "almost definitely").
const NEAR_MISS_FILLERS: ReadonlySet<string> = new Set([
  "have",
  "had",
  "schon",
  "already",
  "completely",
  "definitely",
  "entirely",
  "finally",
  "fully",
  "really",
  "definitiv",
  "endgültig",
  "ganz",
  "komplett",
  "sicher",
  "wirklich",
]);
const REFLEXIVE_OPTION_WORDS: ReadonlySet<string> = new Set(["für", "fuer", "dafür", "dafuer"]);
const CHOICE_PHRASES: ReadonlySet<string> = new Set(["went with", "went for", "settled on"]);
// How far "mich" may stand before the near-miss word ("mich in diesem Projekt fast für").
const REFLEXIVE_REACH = 4;

function choiceVerbAt(words: readonly string[], index: number): boolean {
  const word = words[index] ?? "";
  return statesChoice(word) || CHOICE_PHRASES.has(`${word} ${words[index + 1] ?? ""}`);
}

function afterFillers(words: readonly string[], index: number): number {
  let next = index + 1;
  while (NEAR_MISS_FILLERS.has(words[next] ?? "")) next += 1;
  return next;
}

// Where "mich" stands close before the near-miss word with no "für" between, or -1.
function reflexiveBefore(words: readonly string[], index: number): number {
  const from = Math.max(0, index - REFLEXIVE_REACH);
  const mich = words.lastIndexOf("mich", index - 1);
  if (mich < from) return -1;
  return words.slice(mich, index).some((word) => REFLEXIVE_OPTION_WORDS.has(word)) ? -1 : mich;
}

// A fronted German perfect: "Beinahe habe ich mich für Kork entschieden".
const FRONTED_AUXILIARIES: ReadonlySet<string> = new Set(["habe", "hab", "hatte", "hätte"]);
const INVERTED_SUBJECTS: ReadonlySet<string> = new Set(["ich", "wir"]);

function frontsPerfect(words: readonly string[], index: number): boolean {
  return (
    FRONTED_AUXILIARIES.has(words[index + 1] ?? "") && INVERTED_SUBJECTS.has(words[index + 2] ?? "")
  );
}

// The choice verb a near-miss word bends, if any.
function bentVerb(words: readonly string[], verbs: readonly number[], index: number): number {
  const next = afterFillers(words, index);
  if (verbs.includes(next)) return next;
  if (frontsPerfect(words, index)) return verbs.find((verb) => verb > index) ?? -1;
  const mich = reflexiveBefore(words, index);
  if (mich < 0 || !REFLEXIVE_OPTION_WORDS.has(words[next] ?? "")) return -1;
  // "Ich entschied mich beinahe für Kork" bends the verb just before "mich", "Ich habe mich fast
  // für Kork entschieden" the one after "für". A verb between "mich" and the near-miss word
  // ("mich entschieden, fast für alle Räume") is a choice already made.
  if (verbs.some((verb) => verb > mich && verb < index)) return -1;
  if (verbs.includes(mich - 1)) return mich - 1;
  return verbs.find((verb) => verb > next) ?? -1;
}

/** Whether a clause says its choice nearly happened, so it chose nothing. */
export function isNearMissChoice(clause: string): boolean {
  const words = clause.toLowerCase().split(/[^\p{L}\p{N}-]+/u);
  const verbs = words.flatMap((_word, index) => (choiceVerbAt(words, index) ? [index] : []));
  const bent = new Set(
    words.flatMap((word, index) =>
      NEAR_MISS_WORDS.has(word) ? [bentVerb(words, verbs, index)] : [],
    ),
  );
  return verbs.length > 0 && verbs.every((verb) => bent.has(verb));
}

/** Whether a choice holds only for this one occasion ("this time", "nur heute"). */
export function isOneOffChoice(claim: string): boolean {
  const words = limitWords(claim);
  return (
    ONE_OFF_PHRASES.some((phrase) => containsPhrase(words, phrase)) ||
    LOWERCASE_DAY_RE.test(claim) ||
    GERMAN_DAY_RE.test(claim)
  );
}

function comparisonOptions(comparison: string): readonly string[] | undefined {
  const perfect = COMPARISON_PERFECT_CLOSER.test(comparison);
  const opening = (perfect ? COMPARISON_PERFECT_OPENER : COMPARISON_OPENER).exec(comparison)?.[0];
  if (opening === undefined) return undefined;
  return comparedOptions(comparison.slice(opening.length)).map(optionKey);
}

/** The options a claim weighs against each other, or undefined for a claim that compares nothing. */
export function comparisonOptionsOf(claim: string): readonly string[] | undefined {
  return comparisonOptions(claim);
}

/** A comparison stated in the turn: where it stands and the options it weighs. */
export interface StatedComparison {
  readonly at: number;
  readonly options: readonly string[];
}

/**
 * Whether a choice could mean more than one option of a comparison stated before it ("the course"
 * of two courses), however many other choices stand between them. A comparison after the choice is
 * about something chosen later.
 */
export function choiceAmbiguousAfter(
  comparisons: readonly StatedComparison[],
  at: number,
  option: string,
): boolean {
  return comparisons.some(
    (comparison) =>
      comparison.at < at &&
      comparison.options.filter((available) => namesOption(option, available)).length > 1,
  );
}

export function comparisonIncludesOption(comparison: string, option: string): boolean {
  const options = comparisonOptions(comparison);
  if (options === undefined) return false;
  const [first, second] = options;
  return (
    options.length === 2 &&
    first !== "" &&
    second !== "" &&
    first !== second &&
    (namesExactlyOne(options, option) || namesOptionWithSharedPurpose(options, option))
  );
}
