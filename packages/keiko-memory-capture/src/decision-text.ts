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

// After "für" a "nicht" may qualify the chosen noun instead: "für nicht brennbare Möbel", "für nicht
// besonders gut isolierte Möbel". As in the clause scan, an attribute with its ending must stand
// right before the noun.
const GERMAN_PURPOSE_END = /\bfür\s+$/iu;
const GERMAN_CLOSING_VERBS: ReadonlySet<string> = new Set([
  "entschieden",
  "gewählt",
  "beschlossen",
]);

// The noun-phrase evidence after such a "nicht", read from the safe side: the phrase ends in a
// capitalized noun and the word right before it is an inflected attribute that is not an adverb
// ("die nicht brennbaren Möbel", "nicht besonders gut isolierte Möbel"). A lowercase last word
// cannot be told from an adverb ("nicht vollkommen endgültig", "nicht wieder endgültig"), so the
// negation then denies the choice: a lost decision costs less than a wrong one.
const ATTRIBUTE_ENDING = /(?:e|en|er|es|em)$/u;
const ENDING_ADVERBS: ReadonlySet<string> = new Set(
  "wieder immer später früher eher lieber mehr weiter ferner gerne gerade aber oder außer daher bisher vorher nachher seither sehr ganz".split(
    " ",
  ),
);

// The words between the negation and the noun must all belong to the attribute: lowercase, no
// preposition (a phrase of its own: "nicht bis zum vereinbarten Termin"), at most a few of them.
const GERMAN_PREPOSITIONS: ReadonlySet<string> = new Set(
  "ab an am auf aus bei beim bis durch für fuer gegen hinter im in mit nach neben ohne seit trotz über um unter vom von vor während wegen zu zum zur zwischen".split(
    " ",
  ),
);
const ATTRIBUTE_REACH = 4;

interface AttributeWord {
  readonly word: string;
  readonly capitalized: boolean;
}

function attributesNoun(between: readonly AttributeWord[], nounCapitalized: boolean): boolean {
  const attribute = (between.at(-1)?.word ?? "").toLowerCase();
  return (
    nounCapitalized &&
    between.length > 0 &&
    between.length <= ATTRIBUTE_REACH &&
    between.every(
      ({ word, capitalized }) => !capitalized && !GERMAN_PREPOSITIONS.has(word.toLowerCase()),
    ) &&
    ATTRIBUTE_ENDING.test(attribute) &&
    !ENDING_ADVERBS.has(attribute)
  );
}

function negatedAttribute(rest: string): boolean {
  const all = rest.trim().split(/\s+/u);
  const words = GERMAN_CLOSING_VERBS.has((all.at(-1) ?? "").toLowerCase()) ? all.slice(0, -1) : all;
  return (
    words[0]?.toLowerCase() === "nicht" &&
    words.length > 2 &&
    attributesNoun(
      words.slice(1, -1).map((word) => ({ word, capitalized: /^\p{Lu}/u.test(word) })),
      /^\p{Lu}/u.test(words.at(-1) ?? ""),
    )
  );
}

function negatedChoice(opener: string, rest: string): boolean {
  if (GERMAN_PURPOSE_END.test(opener) && negatedAttribute(rest)) return false;
  return NEGATED_CHOICE.test(rest) || GERMAN_NEGATED_INFINITIVE.test(rest);
}

export function chosenOption(
  claim: string,
): { readonly key: string; readonly clear: boolean } | undefined {
  const opener = choiceOpening(claim);
  if (opener === undefined || negatedChoice(opener.text, claim.slice(opener.text.length))) return;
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

// A word that narrows a limit to it alone: ", but only for this week", "– nur für diesen Monat".
const LIMIT_RESTRICTORS: ReadonlySet<string> = new Set(["only", "just", "solely", "nur", "bloß"]);

// Where a limit's own words start once a connective, a restricting word and a limit preposition
// before them are skipped.
function limitStart(words: readonly string[]): number {
  let start = OPENING_CONNECTIVES.has(words[0] ?? "") ? 1 : 0;
  if (LIMIT_RESTRICTORS.has(words[start] ?? "")) start += 1;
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

// A choice that nearly happened chose nothing: "I almost chose cork", "Ich habe beinahe Kork
// gewählt", "Ich habe mich fast schon fest für Kork entschieden". A near-miss word reaches over the
// rest of its clause to the choice verb, whatever qualifies the choice or names the option on the
// way ("almost firmly chose", "fast schon fest für Kork"); before the "für" or "dafür" of a
// reflexive choice ("… mich fast für Kork …") it bends the verb of that choice. It never reaches
// past a clause break, a conjunction or a subject. Inside a noun phrase, after an article or a
// preposition with nothing but lowercase words between, it describes an option ("die fast neuen
// Möbel", "für fast neue Möbel", "an almost new desk"); before a quantity or frequency it says how
// often or how much ("almost always", "fast schon immer", "fast für alle Räume"). A clause is a near
// miss only when every choice it states is bent, so "I almost chose cork, but in the end I chose
// wool" still chose wool. Every scan below is one pass over the clause.
const NEAR_MISS_WORDS: ReadonlySet<string> = new Set([
  "almost",
  "nearly",
  "beinahe",
  "beinah",
  "fast",
  "nahezu",
]);
const REFLEXIVE_OPTION_WORDS: ReadonlySet<string> = new Set(["für", "fuer", "dafür", "dafuer"]);
const CHOICE_PHRASES: ReadonlySet<string> = new Set(["went with", "went for", "settled on"]);
// How far "mich" may stand before the near-miss word ("mich in diesem Projekt fast für").
const REFLEXIVE_REACH = 4;

function closedClass(...lines: readonly string[]): ReadonlySet<string> {
  return new Set(lines.join(" ").split(" "));
}

// Closed word classes only, so no open list of qualifiers decides what a near-miss word reaches.
const CLAUSE_JOINS = closedClass(
  "and or but then when while because so that und oder aber sondern dann als wenn weil dass denn ob",
);
const SUBJECTS = closedClass("i we you he she they it ich wir du ihr er sie es man");
const NOUN_PHRASE_OPENERS = closedClass(
  "a an the this these those my our your his her their its",
  "der die das den dem des ein eine einen einem einer eines mein meine meinen meinem unser unsere",
  "dies diese diesen diesem dieser dieses",
  "for with of in at on für fuer mit von im an am auf zum zur",
);
const QUANTITIES = closedClass(
  "all always any each ever every everything everywhere never none nothing only twice",
  "alle allen aller alles immer jede jedem jeden jeder jedes jedesmal nie niemals nichts nur stets",
  "überall",
);

interface ClauseWord {
  readonly word: string;
  readonly breaksClause: boolean;
  readonly capitalized: boolean;
  readonly inAside?: boolean;
}

function clauseWordsOf(clause: string): readonly ClauseWord[] {
  const words = Array.from(clause.matchAll(/[\p{L}\p{N}'’-]+|[,;:–—]/gu), ([token]) => {
    const word = token.toLowerCase().replaceAll("’", "'");
    return {
      word,
      breaksClause: !/\p{L}|\p{N}/u.test(token) || CLAUSE_JOINS.has(word),
      capitalized: token !== word,
    };
  });
  return withAsidesJoined(words);
}

// The words of an aside, unless the aside is nothing but a near-miss word ("I, almost, chose
// cork"), which still qualifies the choice around it.
function markAside(
  words: readonly ClauseWord[],
  open: number,
  close: number,
  inAside: Set<number>,
): void {
  if (close === open + 2 && NEAR_MISS_WORDS.has(words[open + 1]?.word ?? "")) return;
  for (let inner = open + 1; inner < close; inner += 1) inAside.add(inner);
}

// A paired comma aside that names no choice of its own leaves the clause whole: "Fast habe ich,
// nach langem Nachdenken, Kork gewählt", "I almost, honestly, chose cork". A near-miss word inside
// the aside belongs to it ("mich, fast ohne zu zögern, für Kork"). One pass over the commas.
function withAsidesJoined(words: readonly ClauseWord[]): readonly ClauseWord[] {
  const joined = new Set<number>();
  const inAside = new Set<number>();
  let open = -1;
  for (const [index, { word, breaksClause }] of words.entries()) {
    if (word === ",") {
      if (open >= 0 && index > open + 1 && index + 1 < words.length) {
        joined.add(open).add(index);
        markAside(words, open, index, inAside);
      }
      open = index;
    } else if (breaksClause || statesChoice(word)) {
      open = -1;
    }
  }
  return words.map((word, index) => ({
    ...word,
    breaksClause: word.breaksClause && !joined.has(index),
    inAside: inAside.has(index),
  }));
}

function choiceVerbAt(words: readonly ClauseWord[], index: number): boolean {
  const word = words[index]?.word ?? "";
  return statesChoice(word) || CHOICE_PHRASES.has(`${word} ${words[index + 1]?.word ?? ""}`);
}

// For each position, the next position at or after it where a kind of word stands, or the
// clause's length: one pass from the end.
function nextWhere(words: readonly ClauseWord[], test: (index: number) => boolean): number[] {
  const next = new Array<number>(words.length + 1).fill(words.length);
  for (let index = words.length - 1; index >= 0; index -= 1) {
    next[index] = test(index) ? index : (next[index + 1] ?? words.length);
  }
  return next;
}

// For each position, whether it stands inside a noun phrase: after an article or a preposition with
// only lowercase words between. One pass from the start.
function insideNounPhrase(words: readonly ClauseWord[], verbs: ReadonlySet<number>): boolean[] {
  const inside: boolean[] = [];
  let open = false;
  for (const [index, { word, breaksClause, capitalized }] of words.entries()) {
    inside.push(open);
    if (NOUN_PHRASE_OPENERS.has(word)) open = true;
    else if (breaksClause || capitalized || SUBJECTS.has(word) || verbs.has(index)) open = false;
  }
  return inside;
}

interface ClauseScan {
  readonly words: readonly ClauseWord[];
  readonly verbs: ReadonlySet<number>;
  readonly nextVerb: readonly number[];
  readonly nextBreak: readonly number[];
  readonly nextStop: readonly number[];
  readonly nextQuantity: readonly number[];
  readonly nextNounStart: readonly number[];
  readonly nextOption: readonly number[];
  readonly inNounPhrase: readonly boolean[];
}

function scanClause(clause: string): ClauseScan {
  const words = clauseWordsOf(clause);
  const verbs = new Set(
    words.flatMap((_word, index) => (choiceVerbAt(words, index) ? [index] : [])),
  );
  const at = (index: number): ClauseWord | undefined => words[index];
  return {
    words,
    verbs,
    nextVerb: nextWhere(words, (index) => verbs.has(index)),
    nextBreak: nextWhere(words, (index) => at(index)?.breaksClause === true),
    nextStop: nextWhere(
      words,
      (index) => at(index)?.breaksClause === true || SUBJECTS.has(at(index)?.word ?? ""),
    ),
    nextQuantity: nextWhere(words, (index) => QUANTITIES.has(at(index)?.word ?? "")),
    nextNounStart: nextWhere(
      words,
      (index) => NOUN_PHRASE_OPENERS.has(at(index)?.word ?? "") || at(index)?.capitalized === true,
    ),
    nextOption: nextWhere(words, (index) => REFLEXIVE_OPTION_WORDS.has(at(index)?.word ?? "")),
    inNounPhrase: insideNounPhrase(words, verbs),
  };
}

function nextAfter(next: readonly number[], index: number): number {
  return next[index + 1] ?? Number.MAX_SAFE_INTEGER;
}

// Where a quantity or frequency stands after the near-miss word and before any option it names
// ("fast schon immer für Tee", "Fast habe ich immer Kork gewählt"), or past the clause's end. A
// quantity inside the option ("Fast habe ich Kork für alle Räume gewählt") says nothing of how near
// the choice was.
function quantityAfter(scan: ClauseScan, index: number): number {
  const quantity = nextAfter(scan.nextQuantity, index);
  return quantity < nextAfter(scan.nextNounStart, index) ? quantity : Number.MAX_SAFE_INTEGER;
}

// Where "mich" stands close before the near-miss word with no "für" or break between, or -1.
function reflexiveBefore(words: readonly ClauseWord[], index: number): number {
  for (let at = index - 1; at >= Math.max(0, index - REFLEXIVE_REACH); at -= 1) {
    const word = words[at];
    if (word === undefined || word.breaksClause || REFLEXIVE_OPTION_WORDS.has(word.word)) return -1;
    if (word.word === "mich") return at;
  }
  return -1;
}

// A fronted German perfect: "Beinahe habe ich mich für Kork entschieden".
const FRONTED_AUXILIARIES: ReadonlySet<string> = new Set(["habe", "hab", "hatte", "hätte"]);
const INVERTED_SUBJECTS: ReadonlySet<string> = new Set(["ich", "wir"]);

function frontsPerfect(words: readonly ClauseWord[], index: number): boolean {
  return (
    FRONTED_AUXILIARIES.has(words[index + 1]?.word ?? "") &&
    INVERTED_SUBJECTS.has(words[index + 2]?.word ?? "")
  );
}

// The verb of a reflexive choice whose "für" the near-miss word stands before: "Ich entschied mich
// beinahe für Kork" bends the verb just before "mich", "Ich habe mich fast für Kork entschieden"
// the one after "für" within the clause. A verb between "mich" and the near-miss word ("mich
// entschieden, fast für alle Räume") is a choice already made.
function reflexiveVerb(scan: ClauseScan, mich: number, index: number, option: number): number {
  if (nextAfter(scan.nextVerb, mich) < index) return -1;
  if (scan.verbs.has(mich - 1)) return mich - 1;
  const verb = nextAfter(scan.nextVerb, option);
  return nextAfter(scan.nextBreak, option) < verb || verb >= scan.words.length ? -1 : verb;
}

// The "für" of a reflexive choice the near-miss word stands before, with no break, choice verb or
// quantity between, or -1.
function reflexiveOption(scan: ClauseScan, index: number): number {
  const option = nextAfter(scan.nextOption, index);
  const blocked = Math.min(
    nextAfter(scan.nextBreak, index),
    nextAfter(scan.nextVerb, index),
    quantityAfter(scan, index),
  );
  return option < blocked && option < scan.words.length ? option : -1;
}

// The choice verb the near-miss word reaches over the rest of its clause, or -1.
function verbInClause(scan: ClauseScan, index: number): number {
  const verb = nextAfter(scan.nextVerb, index);
  const stop = Math.min(nextAfter(scan.nextStop, index), quantityAfter(scan, index));
  return verb < stop && verb < scan.words.length ? verb : -1;
}

// A fronted perfect bends the verb at its clause's end: "Beinahe habe ich mich für Kork
// entschieden"; not past a break or a frequency ("Fast habe ich immer Kork gewählt").
function frontedVerb(scan: ClauseScan, index: number): number {
  const verb = nextAfter(scan.nextVerb, index);
  const stop = Math.min(nextAfter(scan.nextBreak, index), quantityAfter(scan, index));
  return verb < stop && verb < scan.words.length ? verb : -1;
}

// Right after the near-miss word, a preposition and a quantity are the option's scope: "fast für
// alle Räume", "almost for every room".
function scopesOption(words: readonly ClauseWord[], index: number): boolean {
  return (
    NOUN_PHRASE_OPENERS.has(words[index + 1]?.word ?? "") &&
    QUANTITIES.has(words[index + 2]?.word ?? "")
  );
}

// The choice verb a near-miss word bends, if any.
function bentVerb(scan: ClauseScan, index: number): number {
  if (scopesOption(scan.words, index) || scan.words[index]?.inAside === true) return -1;
  if (frontsPerfect(scan.words, index)) return frontedVerb(scan, index);
  if (scan.inNounPhrase[index] === true) return -1;
  const mich = reflexiveBefore(scan.words, index);
  const option = mich < 0 ? -1 : reflexiveOption(scan, index);
  return option < 0 ? verbInClause(scan, index) : reflexiveVerb(scan, mich, index, option);
}

/** Whether a clause says its choice nearly happened, so it chose nothing. */
export function isNearMissChoice(clause: string): boolean {
  const scan = scanClause(clause);
  const bent = new Set(
    scan.words.flatMap(({ word }, index) =>
      NEAR_MISS_WORDS.has(word) ? [bentVerb(scan, index)] : [],
    ),
  );
  return scan.verbs.size > 0 && [...scan.verbs].every((verb) => bent.has(verb));
}

// Options one choice verb joins: "cork for the walls and oak for the floor", "Kork oder Filz". A
// comma lists a further option only where that item names its own purpose ("cork for the walls,
// oak for the floor"), so a closing word ("I chose oak, finally") or an aside ("cork, which is
// cheap") adds none.
const JOINED_OPTIONS = /\s(?:and|und|or|oder)\s/iu;

function optionsListed(key: string): number {
  return withoutAsides(key)
    .split(JOINED_OPTIONS)
    .reduce((sum, item) => {
      const [, ...listed] = item.split(",");
      return sum + 1 + listed.filter((part) => QUALIFIED_OPTION.test(` ${part.trim()} `)).length;
    }, 0);
}

/**
 * How many choices a clause states: one for each choice verb, or one for each option a single verb
 * joins ("I chose cork for the walls and oak for the floor" states two). A choice that nearly
 * happened states none.
 */
export function choicesIn(clause: string): number {
  if (isNearMissChoice(clause)) return 0;
  const verbs = scanClause(clause).verbs.size;
  const option = chosenOption(clause);
  return Math.max(verbs, option === undefined ? 0 : optionsListed(option.key));
}

// The words that deny a choice: "I did not choose", "I never chose", "Ich habe mich nicht für …
// entschieden", "Ich habe Kork nie gewählt", "keinen Kork gewählt".
const ENGLISH_NEGATORS: ReadonlySet<string> = new Set(["not", "never", "no"]);
const GERMAN_NEGATORS: ReadonlySet<string> = new Set(["nicht", "nie", "niemals"]);

function deniesAt(word: string): "english" | "german" | null {
  if (ENGLISH_NEGATORS.has(word) || word.endsWith("n't")) return "english";
  if (GERMAN_NEGATORS.has(word) || word.startsWith("kein")) return "german";
  return null;
}

// Whether a negation denies the choice its clause states. From the safe side, a negation before the
// choice verb in its stretch of the clause denies it, across adverbs and asides ("did not really
// choose", "have not, as yet, chosen", "never explicitly chose"), unless the choice is the "to"
// infinitive of another verb that the negation belongs to ("I never hesitated to choose cork").
// After the verb, the negation is what was chosen ("chose not to use Redis"). German denies a choice
// anywhere in the verb's stretch ("mich nicht für Kork entschieden", "wähle Kork nicht"), unless the
// negation opens the "zu" infinitive that is the choice ("beschlossen, Redis nicht zu nutzen") or
// qualifies the chosen noun ("für die nicht besonders gut isolierten Möbel"). Another stretch
// ("Kork, nicht Filz") denies only its own option.
const GERMAN_ATTRIBUTE_OPENERS: ReadonlySet<string> = new Set(
  "der die das den dem des ein eine einen einem einer für fuer mit ohne auf an in zu".split(" "),
);
// A German attribute before its noun carries an ending: "brennbaren", "isolierte", "neuer".

// "für die nicht brennbaren Möbel": after an article or preposition, the negation is followed, up to
// the choice verb or the stretch's end, by an attribute with its ending and then the noun.
function qualifiesNoun(scan: ClauseScan, at: number): boolean {
  if (!GERMAN_ATTRIBUTE_OPENERS.has(scan.words[at - 1]?.word ?? "")) return false;
  const end = Math.min(
    nextAfter(scan.nextVerb, at),
    nextAfter(scan.nextBreak, at),
    scan.words.length,
  );
  if (end - at - 2 > ATTRIBUTE_REACH) return false;
  return attributesNoun(
    scan.words.slice(at + 1, end - 1),
    scan.words[end - 1]?.capitalized === true,
  );
}

function germanDeniesAt(scan: ClauseScan, at: number): boolean {
  const words = scan.words;
  return (
    deniesAt(words[at]?.word ?? "") === "german" &&
    words[at + 1]?.word !== "zu" &&
    words[at + 2]?.word !== "zu" &&
    !qualifiesNoun(scan, at)
  );
}

// Whether a stretch names an option: a "für" or a noun after the clause's first word.
function namesOptionAt(words: readonly ClauseWord[], at: number): boolean {
  return (
    REFLEXIVE_OPTION_WORDS.has(words[at]?.word ?? "") || (at > 0 && words[at]?.capitalized === true)
  );
}

interface DenialScan {
  // Per word: whether an English negation stands before it in its stretch.
  readonly englishBefore: readonly boolean[];
  // Per word: whether a German negation denies its stretch.
  readonly germanDenied: readonly boolean[];
  // Per word: whether an earlier, undenied stretch names an option. A German verb at the clause's
  // end also chooses that option: "mich für Kork, nicht für Filz entschieden", "nicht für Kork,
  // sondern für Filz entschieden".
  readonly affirmedBefore: readonly boolean[];
}

interface Stretch {
  start: number;
  german: boolean;
  english: boolean;
  option: boolean;
}

// One pass over the clause, stretch by stretch.
function denialScan(scan: ClauseScan): DenialScan {
  const words = scan.words;
  const englishBefore: boolean[] = [];
  const germanDenied: boolean[] = [];
  const affirmedBefore: boolean[] = [];
  let affirmed = false;
  let stretch: Stretch = { start: 0, german: false, english: false, option: false };
  const close = (end: number): void => {
    germanDenied.fill(stretch.german, stretch.start, end);
    if (stretch.option && !stretch.german && !stretch.english) affirmed = true;
  };
  for (let at = 0; at < words.length; at += 1) {
    englishBefore.push(stretch.english);
    affirmedBefore.push(affirmed);
    germanDenied.push(false);
    stretch.german ||= germanDeniesAt(scan, at);
    stretch.english ||= deniesAt(words[at]?.word ?? "") === "english";
    stretch.option ||= namesOptionAt(words, at);
    if (words[at]?.breaksClause === true) {
      close(at + 1);
      stretch = { start: at + 1, german: false, english: false, option: false };
    }
  }
  close(words.length);
  return { englishBefore, germanDenied, affirmedBefore };
}

// A negated verb whose "to" infinitive is the choice still says the choice was made only when its
// negation asserts it: "I never hesitated to choose cork". "never managed to", "never got to" or
// "did not want to" choose made no choice.
const CHOICE_ASSERTING_NEGATIONS: ReadonlySet<string> = new Set([
  "hesitate",
  "hesitated",
  "hesitates",
]);

function governedChoice(words: readonly ClauseWord[], verb: number): boolean {
  return (
    words[verb - 1]?.word === "to" && CHOICE_ASSERTING_NEGATIONS.has(words[verb - 2]?.word ?? "")
  );
}

function deniesVerb(words: readonly ClauseWord[], denial: DenialScan, verb: number): boolean {
  if (denial.englishBefore[verb] === true && !governedChoice(words, verb)) return true;
  return denial.germanDenied[verb] === true && denial.affirmedBefore[verb] !== true;
}

// After an English negation a choice verb stands in its base form: "I didn't pick", "did not opt".
const ENGLISH_BASE_CHOICES: ReadonlySet<string> = new Set(["pick", "select", "opt", "decide"]);

function deniedVerbs(words: readonly ClauseWord[], verbs: ReadonlySet<number>): readonly number[] {
  const base = words.flatMap(({ word }, index) =>
    ENGLISH_BASE_CHOICES.has(word) && deniesAt(words[index - 1]?.word ?? "") === "english"
      ? [index]
      : [],
  );
  return [...verbs, ...base];
}

/** Whether every choice a clause states is denied, so it chose nothing. */
export function isDeniedChoice(clause: string): boolean {
  const scan = scanClause(clause);
  const verbs = deniedVerbs(scan.words, scan.verbs);
  const denial = denialScan(scan);
  return verbs.length > 0 && verbs.every((verb) => deniesVerb(scan.words, denial, verb));
}

/**
 * How many options a decision's own words name, with or without a choice verb: "cork for the walls
 * and felt for the floor" names two.
 */
export function optionsIn(text: string): number {
  return Math.max(choicesIn(text), optionsListed(text));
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
