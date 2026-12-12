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
]);

function englishSubjectNumber(subject: readonly string[]): GrammaticalNumber {
  const head = subject.at(-1)?.toLowerCase() ?? "";
  if (head.length === 0 || ENGLISH_OPEN_NUMBER.has(head)) return "open";
  if (/(?:us|is|as|ss)$/u.test(head)) return "singular";
  return head.endsWith("s") ? "plural" : "singular";
}

function germanSubjectNumber(subject: readonly string[]): GrammaticalNumber {
  const possessive = subject[0]?.toLowerCase() ?? "";
  return GERMAN_SINGULAR_POSSESSIVES.has(possessive) ? "singular" : "open";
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

// "meine" and "unsere" introduce a feminine thing or many things, never a neuter one.
const GERMAN_FEMININE_OR_PLURAL_POSSESSIVES = new Set(["meine", "unsere"]);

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
