// Deterministic admission guards that read the person's own words and nothing else (ADR-0146 D4c):
// foreign-source markup (code, single quotes), first-person task requests and a first-person
// wrapper around another person's proposition. Each errs towards learning too little.

import { isClausePunctuation } from "./fact-text.js";

const FENCE_RE = /^[ \t]{0,3}(?:`{3,}|~{3,})/u;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const SINGLE_QUOTES = new Set(["'", "‘", "’"]);

// Whether a position lies inside a Markdown fenced block (closed, or open to the end of the text)
// or an inline code span of its line.
export function isInsideCode(text: string, position: number): boolean {
  let offset = 0;
  let fenced = false;
  for (const line of text.split("\n")) {
    const lineEnd = offset + line.length;
    const opensOrCloses = FENCE_RE.test(line);
    if (position <= lineEnd) {
      if (fenced || opensOrCloses) return true;
      return isInsideInlineCode(line, position - offset);
    }
    if (opensOrCloses) fenced = !fenced;
    offset = lineEnd + 1;
  }
  return false;
}

// The end of the backtick run that starts at `from`.
function runEnd(line: string, from: number): number {
  let end = from;
  while (line.charAt(end) === "`") end += 1;
  return end;
}

// Where a backtick run of exactly `length` starts at or after `from`, or -1.
function closingRun(line: string, from: number, length: number): number {
  for (let at = line.indexOf("`", from); at !== -1; at = line.indexOf("`", runEnd(line, at))) {
    if (runEnd(line, at) - at === length) return at;
  }
  return -1;
}

// An inline code span opens and closes with backtick runs of the same length. One linear scan.
function isInsideInlineCode(line: string, at: number): boolean {
  for (let open = line.indexOf("`"); open !== -1 && open < at;) {
    const length = runEnd(line, open) - open;
    const close = closingRun(line, open + length, length);
    if (close === -1) return false;
    if (at < close + length) return at > open;
    open = line.indexOf("`", close + length);
  }
  return false;
}

function closesAt(text: string, at: number): boolean {
  if (!SINGLE_QUOTES.has(text.charAt(at))) return false;
  const before = text.charAt(at - 1);
  const afterIsWord = LETTER_OR_DIGIT_RE.test(text.charAt(at + 1));
  if (afterIsWord) return false;
  return LETTER_OR_DIGIT_RE.test(before) || (before !== "" && !/\s/u.test(before));
}

// Whether a quote opened here closes later on the same line. An elision ("die '90er", "'cause")
// opens nothing, so it cannot hide the rest of the turn.
function closesLaterOnLine(text: string, at: number): boolean {
  for (let next = at + 2; next < text.length && text.charAt(next) !== "\n"; next += 1) {
    if (closesAt(text, next)) return true;
  }
  return false;
}

// An apostrophe sits inside a word ("don't", "Anna's"); a quote opens after a non-letter before a
// letter when it closes later on its line, and closes after a non-space before a non-letter.
export function singleQuoteRole(text: string, at: number): "open" | "close" | null {
  if (!SINGLE_QUOTES.has(text.charAt(at))) return null;
  const beforeIsWord = LETTER_OR_DIGIT_RE.test(text.charAt(at - 1));
  const afterIsWord = LETTER_OR_DIGIT_RE.test(text.charAt(at + 1));
  if (!beforeIsWord && afterIsWord) return closesLaterOnLine(text, at) ? "open" : null;
  return closesAt(text, at) ? "close" : null;
}

const WANT_VERBS = String.raw`(?:i\s+(?:want|need|would\s+like)|i['’]d\s+like|ich\s+(?:möchte|moechte|will|brauche|benötige|wünsche|wuensche|bräuchte|hätte\s+gern(?:e)?))`;
const TASK_NOUNS =
  "summary|overview|list|table|example|explanation|translation|draft|answer|reply|email|e-mail|letter|script|function|snippet|outline|report|zusammenfassung|übersicht|uebersicht|liste|tabelle|beispiel|erklärung|erklaerung|übersetzung|uebersetzung|entwurf|antwort|mail|brief|skript|funktion|gliederung|bericht";
const REQUEST_RES: readonly RegExp[] = [
  // "I want you to use Python", "Ich möchte, dass du Python nutzt": addressed at the model.
  new RegExp(String.raw`(?:^|[^\p{L}])${WANT_VERBS}\s+(?:you|u)\s+to(?![\p{L}\p{N}])`, "iu"),
  new RegExp(
    String.raw`(?:^|[^\p{L}])${WANT_VERBS}\s*,?\s+dass\s+(?:du|ihr|sie)(?![\p{L}\p{N}])`,
    "iu",
  ),
  // "I need a summary", "Ich hätte gern eine kurze Übersicht": a piece of work for this task. A
  // thing the person needs in their life ("Ich brauche eine Brille", "I want a dog") stays a fact.
  new RegExp(
    String.raw`(?:^|[^\p{L}])${WANT_VERBS}\s+(?:an?|the|ein|eine|einen|einem|einer|die|den|das)\s+(?:\p{L}+\s+)?(?:${TASK_NOUNS})(?![\p{L}\p{N}])`,
    "iu",
  ),
  new RegExp(
    String.raw`(?:^|[^\p{L}])${WANT_VERBS}\s+(?:some\s+|etwas\s+)?(?:help|hilfe|unterstützung|support|tipps?|tips?)(?![\p{L}\p{N}])`,
    "iu",
  ),
];

export function isFirstPersonTaskRequest(evidence: string): boolean {
  return REQUEST_RES.some((pattern) => pattern.test(evidence));
}

interface RuleAnnouncementForm {
  readonly opening: readonly string[];
  readonly qualifier: string;
  readonly noun: string;
  readonly prepositions: ReadonlySet<string>;
  readonly possessives: ReadonlySet<string>;
  readonly modifier: RegExp;
}

const GERMAN_TOPIC_PREPOSITIONS = new Set(["für", "fuer", "zu"]);
const RULE_ANNOUNCEMENT_FORMS: readonly RuleAnnouncementForm[] = [
  {
    opening: ["ich", "habe", "eine"],
    qualifier: "neue",
    modifier: /(?:e|en|er|em|es)$/u,
    noun: "regel",
    prepositions: GERMAN_TOPIC_PREPOSITIONS,
    possessives: new Set(["mein", "meine", "meinem", "meinen", "meiner", "meines"]),
  },
  {
    opening: ["i", "have", "a"],
    qualifier: "new",
    modifier: /(?:ly|al|ic|ive|ous|ible|able|ary|ful|less|ular|ing)$/u,
    noun: "rule",
    prepositions: new Set(["for", "about"]),
    possessives: new Set(["my"]),
  },
];
const ANNOUNCEMENT_TOPIC_WORD_RE = /^\p{L}+(?:-\p{L}+)*$/u;

function isOwnedAnnouncementTopic(words: readonly string[], form: RuleAnnouncementForm): boolean {
  return (
    words.length >= 3 &&
    form.prepositions.has(words[0] ?? "") &&
    form.possessives.has(words[1] ?? "") &&
    words
      .slice(2, -1)
      .every((word) => ANNOUNCEMENT_TOPIC_WORD_RE.test(word) && form.modifier.test(word)) &&
    ANNOUNCEMENT_TOPIC_WORD_RE.test(words.at(-1) ?? "")
  );
}

function afterRuleOpening(
  words: readonly string[],
  form: RuleAnnouncementForm,
): readonly string[] | undefined {
  if (!form.opening.every((word, index) => words[index] === word)) return;
  const rest = words.slice(form.opening.length);
  const content = rest[0] === form.qualifier ? rest.slice(1) : rest;
  return content[0] === form.noun ? content.slice(1) : undefined;
}

function matchesRuleAnnouncement(words: readonly string[], form: RuleAnnouncementForm): boolean {
  const topic = afterRuleOpening(words, form);
  return topic !== undefined && (topic.length === 0 || isOwnedAnnouncementTopic(topic, form));
}

// Both word orders express possession. Keep every topic word and restriction for the same
// whole-clause check, including material following the rule.
function announcementWords(text: string): readonly string[] {
  const words = text.replace(/^i(?:['’]ve|\s+have)\s+got\s+(?=a\s)/iu, "i have ").split(/\s+/u);
  if (!GERMAN_TOPIC_PREPOSITIONS.has(words[0]?.toLowerCase() ?? "")) return words;
  const verb = words.findIndex((word) => word.toLowerCase() === "habe");
  if (verb < 1 || words[verb + 1]?.toLowerCase() !== "ich") return words;
  return ["ich", "habe", ...words.slice(verb + 2), ...words.slice(0, verb)];
}

// Possessing a rule without stating it gives no rule to apply. Match only the whole bare clause,
// with an optional owned topic; content after a colon, a restriction or an exception stays intact.
// The original turn remains available as pronoun context for the next statement.
export function ruleAnnouncementTopic(evidence: string): readonly string[] | undefined {
  const words = announcementWords(trimAnnouncement(evidence));
  const lower = words.map((word) => word.toLowerCase());
  const form = RULE_ANNOUNCEMENT_FORMS.find((item) => matchesRuleAnnouncement(lower, item));
  if (form === undefined) return undefined;
  const possessive = lower.findIndex((word) => form.possessives.has(word));
  return possessive < 0 ? [] : words.slice(possessive);
}

// "zu meinen Berichten" is a dative plural; a rule about it is stated of "meine Berichte". The
// possessive turns back to its nominative form directly. The noun does only where its dative plural
// is its nominative plural ("Rechnungen", "Autos"). Otherwise the nominative comes from the model's
// own words ("Meine Berichte", "Meine Vorlagen"), checked against the dative. Without the final "n"
// the dative is either the nominative plural of a noun with an "-e" plural ("Berichte", "Feiertage")
// or the singular of a noun whose plural is the dative itself ("Vorlage", "Nachricht"). Where the
// stem's ending tells which (see NOUN_STEM_READINGS), only that nominative is accepted, so neither an
// echoed dative ("Feiertagen") nor a singular ("Vorlage") passes. Where common nouns of both kinds
// share the ending ("Berichte" and "Nachrichten", "Regeln" and "Mitteln"), the words cannot tell, so
// a rule keeps the person's own wording of the topic (see ruleTopicAsSaid). The topic names many
// things either way, so a rule about it must speak of many (see isDativePluralTopic).
const DATIVE_PLURAL_POSSESSIVES: Readonly<Record<string, string>> = { meinen: "meine" };
const UNCHANGED_DATIVE_PLURAL_RE = /(?:ungen|heiten|keiten|schaften|ionen|täten|innen|s)$/u;

// What a stem (the dative without its final "n") is: "plural" for the nominative plural of an "-e"
// plural, "singular" for a singular whose plural is the dative, "either" where common nouns of both
// kinds share the ending. The longest matching ending decides; `word` matches only a whole stem or a
// compound's last part after a hyphen. An ending not listed reads as either.
type NounStemReading = "plural" | "singular" | "either";
interface NounStemRule {
  readonly ending: string;
  readonly reading: NounStemReading;
  readonly word?: true;
}
const NOUN_STEM_READINGS: readonly NounStemRule[] = [
  // "Tag" and its compounds ("Feiertage", "Wochentage") beside a few feminine loanwords.
  { ending: "tage", reading: "plural" },
  ...["etage", "reportage", "sabotage", "courtage", "stage", "vintage", "gänze"].map(
    (ending): NounStemRule => ({ ending, reading: "singular", word: true }),
  ),
  { ending: "montage", reading: "either", word: true },
  // Neuter and masculine nouns whose "-e" plural ends like a feminine singular; an umlaut before
  // "-nze" marks the plural of a masculine noun ("Tänze", "Kränze", "Schwänze"), while "Pflanze",
  // "Grenze" and "Münze" stay singular.
  ...[
    "änze",
    "mente",
    "modelle",
    "duelle",
    "gestelle",
    "kartelle",
    "appelle",
    "pfade",
    "grade",
  ].map((ending): NounStemRule => ({ ending, reading: "plural" })),
  ...[
    "age",
    "abe",
    "ade",
    "ize",
    "nze",
    "ode",
    "ette",
    "elle",
    "ille",
    "ose",
    "ure",
    "üre",
    "ie",
    "ee",
    "eite",
    "iste",
    "ache",
  ].map((ending): NounStemRule => ({ ending, reading: "singular" })),
];

function matchesStemRule(stem: string, rule: NounStemRule): boolean {
  if (rule.word !== true) return stem.endsWith(rule.ending);
  return stem === rule.ending || stem.endsWith(`-${rule.ending}`);
}

function nounStemReading(stem: string): NounStemReading {
  const rules = NOUN_STEM_READINGS.filter((rule) => matchesStemRule(stem, rule));
  const longest = rules.reduce<NounStemRule | undefined>(
    (best, rule) => (best === undefined || rule.ending.length > best.ending.length ? rule : best),
    undefined,
  );
  return longest?.reading ?? "either";
}

function nominativePluralNoun(dative: string, named: string | undefined): string | undefined {
  const target = dative.normalize("NFC").toLowerCase();
  if (UNCHANGED_DATIVE_PLURAL_RE.test(target)) return dative;
  if (named === undefined || !target.endsWith("n")) return undefined;
  const stem = target.slice(0, -1);
  const reading = nounStemReading(stem);
  // Where the words cannot tell, no nominative is taken: see ruleTopicAsSaid.
  if (reading === "either") return undefined;
  const nominative = reading === "plural" ? stem : target;
  return named.normalize("NFC").toLowerCase() === nominative ? named : undefined;
}

// Whether a dative plural may be the nominative plural itself or the dative of an "-e" plural.
function leavesNominativeOpen(dative: string): boolean {
  if (UNCHANGED_DATIVE_PLURAL_RE.test(dative) || !dative.endsWith("n")) return false;
  return nounStemReading(dative.slice(0, -1)) === "either";
}

/**
 * The announced dative plural topic as the person said it ("meinen Berichten") where its words
 * cannot tell the nominative ("Berichte" or "Nachrichten") and the model named one of the two
 * readings. A rule about it keeps that wording instead of inventing a nominative or echoing the
 * dative ("Meine Berichten"). `named` are the words the model wrote for the subject.
 */
export function ruleTopicAsSaid(
  evidence: string,
  named: readonly string[],
): readonly string[] | undefined {
  const topic = ruleAnnouncementTopic(evidence);
  if (topic === undefined || topic.length < 2 || !isDativePluralTopic(evidence)) return undefined;
  const dative = (topic.at(-1) ?? "").normalize("NFC").toLowerCase();
  if (!leavesNominativeOpen(dative)) return undefined;
  const stem = dative.slice(0, -1);
  const words = topic.slice(1).map((word) => word.normalize("NFC").toLowerCase());
  const written = named.map((word) => word.normalize("NFC").toLowerCase());
  const noun = written[words.length - 1];
  const sameWords = words.slice(0, -1).every((word, index) => word === written[index]);
  return sameWords && (noun === stem || noun === dative) ? topic : undefined;
}

/**
 * The announced topic in the form a rule about it is stated in: a dative plural ("zu meinen
 * Berichten") turns into its nominative ("meine Berichte"). `named` is the noun the model wrote for
 * it, the only source for a nominative the words leave open.
 */
export function ruleSubjectTopic(evidence: string, named?: string): readonly string[] | undefined {
  const topic = ruleAnnouncementTopic(evidence);
  if (topic === undefined || topic.length < 2) return topic;
  const owner = DATIVE_PLURAL_POSSESSIVES[topic[0]?.toLowerCase() ?? ""];
  if (owner === undefined || !isDativePluralTopic(evidence)) return topic;
  const noun = nominativePluralNoun(topic.at(-1) ?? "", named);
  return noun === undefined ? undefined : [owner, ...topic.slice(1, -1), noun];
}

/** Whether the announced topic is a dative plural ("zu meinen Vorlagen"), so it names many things. */
export function isDativePluralTopic(evidence: string): boolean {
  const topic = ruleAnnouncementTopic(evidence);
  if (topic === undefined || topic.length < 2) return false;
  const words = announcementWords(trimAnnouncement(evidence)).map((word) => word.toLowerCase());
  return (
    DATIVE_PLURAL_POSSESSIVES[topic[0]?.toLowerCase() ?? ""] !== undefined &&
    words[words.length - topic.length - 1] === "zu"
  );
}

export function isBareRuleAnnouncement(evidence: string): boolean {
  return ruleAnnouncementTopic(evidence) !== undefined;
}

export function opensWithRuleAnnouncement(text: string): boolean {
  const words = announcementWords(trimAnnouncement(text)).map((word) => word.toLowerCase());
  return RULE_ANNOUNCEMENT_FORMS.some((form) => afterRuleOpening(words, form) !== undefined);
}

function trimAnnouncement(evidence: string): string {
  const text = evidence.trim();
  let end = text.length;
  while (end > 0 && isClausePunctuation(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end).trimEnd();
}

const OWN_SUBJECT = String.raw`(?:ich|i|wir|we|mein\p{L}*|my|unser\p{L}*|our)`;
const MENTAL_VERBS = String.raw`weiß|weiss|glaube|denke|meine|vermute|habe\s+gehört|know|think|believe|heard|guess|suppose`;
const WRAPPER = String.raw`(?:(?:ich|i)\s+(?:${MENTAL_VERBS})|i['’]m\s+(?:sure|aware)|i\s+am\s+(?:sure|aware)|ich\s+bin\s+(?:mir\s+)?sicher)`;
// "I know that Anna has cancer": the wrapper is the person's, the proposition is not.
const WRAPPED_PROPOSITION_RE = new RegExp(
  String.raw`(?:^|[^\p{L}])${WRAPPER}\s*,?\s+(?:dass|that)\s+(?!${OWN_SUBJECT}(?![\p{L}\p{N}]))\p{L}`,
  "iu",
);
const PROPOSITION_VERBS =
  "has|have|had|is|was|lives|works|gets|hat|hatte|ist|war|wohnt|lebt|arbeitet|bekommt|kriegt";
// The same without "that": "I know Anna has cancer". A named subject followed by its verb is another
// person's proposition; "I know Rust" names no proposition at all. The wrapper is matched without
// case, the named subject by its capital.
// The person's own subject as it starts a clause, in a pattern that keeps letter case.
const OWN_SUBJECT_BY_CAPITAL = String.raw`(?:[Ii]ch|I|[Ww]ir|[Ww]e|[Mm]ein\p{L}*|[Mm]y|[Uu]nser\p{L}*|[Oo]ur)`;
const BARE_WRAPPER_RE = new RegExp(String.raw`(?:^|[^\p{L}])${WRAPPER}\s*,?\s+`, "giu");
const NAMED_PROPOSITION_RE = new RegExp(
  String.raw`^(?!${OWN_SUBJECT_BY_CAPITAL}(?![\p{L}\p{N}]))\p{Lu}\p{L}*\s+(?:${PROPOSITION_VERBS})(?![\p{L}\p{N}])`,
  "u",
);

function wrapsNamedProposition(evidence: string): boolean {
  return [...evidence.matchAll(BARE_WRAPPER_RE)].some((match) =>
    NAMED_PROPOSITION_RE.test(evidence.slice(match.index + match[0].length)),
  );
}

const LIFE_VERBS =
  "wohnt|lebt|arbeitet|schläft|übernachtet|studiert|lives|works|stays|sleeps|studies";
const OWN_PRONOUN_RE = /(?:^|[^\p{L}])(?:ich|i|mir|mich|me|wir|we|uns|us)(?![\p{L}\p{N}])/iu;
const POSSESSIVE_RE = /(?:^|[^\p{L}])(?:mein\p{L}*|my|unser\p{L}*|our)(?![\p{L}\p{N}])/iu;
// "Anna wohnt in meiner Wohnung": another person's life, named only through the person's thing.
const OTHER_LIFE_RE = new RegExp(
  String.raw`^\p{Lu}\p{L}*\s+(?:${LIFE_VERBS})(?![\p{L}\p{N}])`,
  "u",
);

// "Anna wohnt bei mir": the person is named only as the place of another person's life.
const WITH_ME_RE = /(?:^|[^\p{L}])(?:bei\s+(?:mir|uns)|with\s+(?:me|us))(?![\p{L}\p{N}])/giu;

export function isOtherPersonsProposition(evidence: string): boolean {
  if (WRAPPED_PROPOSITION_RE.test(evidence) || wrapsNamedProposition(evidence)) return true;
  if (!OTHER_LIFE_RE.test(evidence.trimStart())) return false;
  const withoutPlace = evidence.replace(WITH_ME_RE, " ");
  const namesOnlyPlace = withoutPlace !== evidence || POSSESSIVE_RE.test(evidence);
  return namesOnlyPlace && !OWN_PRONOUN_RE.test(withoutPlace);
}
