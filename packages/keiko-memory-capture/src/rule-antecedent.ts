// Whether a rule's opening pronoun can refer to the subject the person announced one turn earlier
// (#4684). Only grammatical number is judged, and only where the words determine it: a pronoun or a
// subject whose number stays open agrees with either.

type GrammaticalNumber = "singular" | "plural" | "open";

// "für meinen Drucker" and "für mein Notizbuch" name one thing; "meine" may be one or many.
const GERMAN_SINGULAR_POSSESSIVES = new Set([
  "mein",
  "meinen",
  "meinem",
  "meines",
  "unser",
  "unseren",
  "unserem",
  "unseres",
]);
const GERMAN_SINGULAR_PRONOUNS = new Set(["es", "er"]);
const GERMAN_SINGULAR_VERB_RE = /^(?:muss|soll|darf|kann|ist|hat|wird)$/u;
const GERMAN_PLURAL_VERB_RE =
  /^(?:müssen|muessen|sollen|dürfen|duerfen|können|sind|haben|werden)$/u;

// A head ending in "-us", "-is", "-as" or "-ss" is usually one thing ("status", "analysis",
// "canvas", "process"); these words read either way or form their plural without "-s".
const ENGLISH_OPEN_NUMBER = new Set([
  "series",
  "species",
  "means",
  "news",
  "lens",
  "people",
  "children",
  "data",
  "staff",
  "team",
  "family",
  "geese",
  "mice",
  "lice",
  "feet",
  "teeth",
  "oxen",
  "sheep",
  "fish",
  "deer",
  "moose",
  "swine",
  "bison",
  "salmon",
  "trout",
  "cattle",
  "police",
  "offspring",
]);
// Words whose singular and plural are the same ("aircraft") or that read either way ("media").
const ENGLISH_INVARIANT_NOUNS = new Set(["aircraft", "spacecraft", "hovercraft", "media"]);
// Irregular and borrowed plurals that do not end in "-s". Each is listed whole, so a singular that
// merely ends alike ("pizza", "taxi", "specimen") keeps its number.
const ENGLISH_IRREGULAR_PLURALS = new Set([
  "men",
  "women",
  "cacti",
  "fungi",
  "alumni",
  "stimuli",
  "nuclei",
  "radii",
  "larvae",
  "antennae",
  "criteria",
  "phenomena",
  "bacteria",
  "curricula",
  "memoranda",
]);
const ENGLISH_COMPOUND_MEN_RE = /(?:sales|crafts|fisher|business|chair|fire|police)(?:wo)?men$/u;

function englishSubjectNumber(subject: readonly string[]): GrammaticalNumber {
  const head = subject.at(-1)?.toLowerCase() ?? "";
  if (head.length === 0 || ENGLISH_OPEN_NUMBER.has(head) || ENGLISH_INVARIANT_NOUNS.has(head))
    return "open";
  if (ENGLISH_IRREGULAR_PLURALS.has(head) || ENGLISH_COMPOUND_MEN_RE.test(head)) return "plural";
  if (/(?:us|is|as|ss)$/u.test(head)) return "singular";
  return head.endsWith("s") ? "plural" : "singular";
}

// "meine" and "unsere" introduce a feminine thing or many things, never a neuter one.
const GERMAN_FEMININE_OR_PLURAL_POSSESSIVES = new Set(["meine", "unsere"]);

// After "meine" or "unsere" the noun tells the number where its ending is a feminine singular
// suffix ("meine Rechnung"); the plural forms end otherwise ("meine Rechnungen"). Any other noun
// leaves the number open.
const GERMAN_FEMININE_SINGULAR_NOUN_RE = /(?:ung|heit|keit|schaft|ion|tät)$/u;

function germanSubjectNumber(subject: readonly string[]): GrammaticalNumber {
  const possessive = subject[0]?.toLowerCase() ?? "";
  if (GERMAN_SINGULAR_POSSESSIVES.has(possessive)) return "singular";
  const head = (subject.at(-1) ?? "").normalize("NFC").toLowerCase();
  return subject.length > 1 &&
    GERMAN_FEMININE_OR_PLURAL_POSSESSIVES.has(possessive) &&
    GERMAN_FEMININE_SINGULAR_NOUN_RE.test(head)
    ? "singular"
    : "open";
}

function pronounNumber(pronoun: string, verb: string): GrammaticalNumber {
  if (pronoun === "it" || GERMAN_SINGULAR_PRONOUNS.has(pronoun)) return "singular";
  if (pronoun === "they") return "plural";
  // German "sie" is one feminine thing or many; its verb tells which.
  if (GERMAN_PLURAL_VERB_RE.test(verb)) return "plural";
  return GERMAN_SINGULAR_VERB_RE.test(verb) ? "singular" : "open";
}

function isEnglishPronoun(pronoun: string): boolean {
  return pronoun === "it" || pronoun === "they";
}

export function pronounAgreesWithSubject(rule: string, subject: readonly string[]): boolean {
  const [pronoun = "", verb = ""] = rule.trim().toLowerCase().split(/\s+/u);
  if (
    pronoun === "es" &&
    GERMAN_FEMININE_OR_PLURAL_POSSESSIVES.has(subject[0]?.toLowerCase() ?? "")
  )
    return false;
  const ruleNumber = pronounNumber(pronoun, verb);
  const subjectNumber = isEnglishPronoun(pronoun)
    ? englishSubjectNumber(subject)
    : germanSubjectNumber(subject);
  return ruleNumber === "open" || subjectNumber === "open" || ruleNumber === subjectNumber;
}

/** Whether a rule's opening pronoun and verb may speak of many things ("Sie müssen", not "Sie muss"). */
export function ruleMayBePlural(rule: string): boolean {
  const [pronoun = "", verb = ""] = rule.trim().toLowerCase().split(/\s+/u);
  return pronounNumber(pronoun, verb) !== "singular";
}
