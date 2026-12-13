// A reason given apart from the words of the decision it explains (#4684).
//
// People often state a decision and give its reason in their next message: "I chose cork for the
// walls." – "Because it absorbs echoes." The second message names no option, so nothing in it reads
// as a decision, and the reason would be lost. Here a message that opens with nothing but a reason
// is tied to the one learned decision its person stated in the message just before. Everything
// else fails closed: a reason that itself makes a choice, opens a clause of its own or gives none, a
// previous message that states no learned decision or several or takes something back, or a
// decision Keiko may not change.
//
// People also say the decision again with its reason in other words: "I keep cork for the walls
// because it absorbs echoes", "Ich bleibe bei Kork für die Wände, weil …". Such a restatement names
// the same option and purpose, in the same order, as the stored decision and differs only in the
// words that say a choice holds, so it is read as that decision with its reason, whatever a model
// labels it.
//
// The person's words are read as tokens against closed word lists, so every check is linear.

import { choicesIn, decisionClauses, optionsIn, statesChoice } from "./decision-text.js";
import type { KnownFact } from "./fact-relation.js";
import { isNegated } from "./fact-text.js";

const MAX_REASON_CHARS = 300;

function wordSet(...lines: readonly string[]): ReadonlySet<string> {
  return new Set(lines.join(" ").split(" "));
}

// The words that may stand before "because" in a message that only gives a reason: the person
// refers back to their choice ("I chose it because …", "Ich habe mich dafür entschieden, weil …"),
// or opens with a filler ("Well, because …"). A word outside this set names something of its own,
// so the sentence is not a reason for an earlier choice.
const BACK_REFERENCE_WORDS = wordSet(
  "also and chose decided did done for i i've is it it's just largely mainly mostly oh ok okay on",
  "only partly picked primarily simply so that that's them this took was well went with yeah yes",
  "ach allem auch dafuer dafür das eben einfach entschieden es gemacht genommen gewählt hab habe",
  "halt hatte hauptsächlich ich ihn ja mich na nur sie und vor",
);

// A message's own opening sentence may be no more than an acknowledgement ("Ok." "Ja.").
const ACKNOWLEDGEMENTS = wordSet(
  "ach ah gut hm hmm ja klar na oh ok okay right sure well yeah yes",
);

// "because"/"weil"/"denn" open a reason. "da" and "since" also mean "there" or "then" and "from …
// on", so they open none here.
const CONNECTIVES = wordSet("because weil denn");

// "The reason is that …", "My reason: …", "Der Grund ist, dass …", "Hauptgrund: …". Without "that",
// "dass" or a colon the words after "is" may judge the reason ("The reason is unclear to me").
const REASON_ARTICLES = wordSet("the my der mein");
const REASON_NOUNS = wordSet("reason grund hauptgrund");
const REASON_FOR = wordSet("for dafür dafuer");
const REASON_OF = wordSet("it that this");
const REASON_IS = wordSet("is was ist war");
const REASON_THAT = wordSet("that dass because weil");

// "Das liegt daran, dass …", "That's down to the fact that …".
const DUE_TO_OPENINGS: readonly (readonly string[])[] = [
  ["das", "liegt", "daran", "dass"],
  ["das", "lag", "daran", "dass"],
  ["es", "liegt", "daran", "dass"],
  ["es", "lag", "daran", "dass"],
  ["that's", "down", "to", "the", "fact", "that"],
  ["it's", "down", "to", "the", "fact", "that"],
  ["that", "is", "down", "to", "the", "fact", "that"],
  ["it", "is", "down", "to", "the", "fact", "that"],
  ["that", "was", "down", "to", "the", "fact", "that"],
];

// A clause of the person's own joined to the reason ("Because it is cheap, I chose pine", "… and I
// took oak", "Weil es billig war, habe ich …"), an instruction after a break ("…, use cork") or a
// switch to another option ("I want oak instead") states more than a reason.
const JOINERS = wordSet(", ; : – — and but so und aber also doch");
const FIRST_PERSON = wordSet("i i'm i'll ich we wir my mein meine meinem meinen meiner meines");
const OWN_CLAUSE_REACH = 3;
const BREAKS = wordSet(", ; : – —");
const POLITE = wordSet("please bitte");
const INSTRUCTIONS = wordSet(
  "use take pick choose go get buy nimm nehmt verwende benutze wähle kauf",
);
const SWITCHES = wordSet("instead rather stattdessen lieber anstatt statt anstelle");

// A reason that gives none: the person does not know, or it depends ("Because I don't know",
// "Denn es kommt darauf an").
const NO_REASON_PHRASES: readonly (readonly string[])[] = [
  ["don't", "know"],
  ["didn't", "know"],
  ["dont", "know"],
  ["not", "know"],
  ["no", "idea"],
  ["not", "sure"],
  ["depends"],
  ["weiß", "nicht"],
  ["weiss", "nicht"],
  ["weiß", "ich", "nicht"],
  ["weiss", "ich", "nicht"],
  ["nicht", "weiß"],
  ["nicht", "weiss"],
  ["nicht", "wissen"],
  ["keine", "ahnung"],
  ["nicht", "sicher"],
  ["darauf", "an"],
  ["egal"],
];

// Words that carry no reason of their own: a reason needs one other word ("Because of you").
const FUNCTION_WORDS = wordSet(
  "a an das der die du er es for he her him i ich it it's me mich mir of she sie so that the",
  "them they this us von we wegen wir you",
);

// The person's own refusal is no reason for their choice: "Because I don't want it".
const FIRST_PERSON_SUBJECTS = wordSet("i i'm ich we wir");

// A sentence that makes a choice or takes something back may be what the reason explains, and a
// previous message that takes something back leaves it open what still stands.
const TAKE_BACK_WORDS = wordSet("forget delete remove vergiss vergessen");
const TAKE_BACK_STEMS = ["lösch", "entfern"];

interface Token {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

const TOKEN_RE = /[\p{L}\p{N}'’]+|[,;:–—]/gu;

// The words of a text, lower-cased with one apostrophe, and where each stands in it.
function tokensOf(text: string): readonly Token[] {
  return [...text.matchAll(TOKEN_RE)].map((match) => ({
    word: match[0].toLowerCase().replaceAll("’", "'"),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function wordsOf(text: string): readonly string[] {
  return tokensOf(text.normalize("NFC"))
    .map((token) => token.word)
    .filter((word) => !BREAKS.has(word));
}

function startsWithPhrase(
  words: readonly string[],
  at: number,
  phrase: readonly string[],
): boolean {
  return phrase.every((word, offset) => words[at + offset] === word);
}

function containsPhrase(words: readonly string[], phrase: readonly string[]): boolean {
  return words.some((_word, at) => startsWithPhrase(words, at, phrase));
}

function trimEndOf(text: string, marks: string): string {
  let end = text.length;
  while (end > 0 && marks.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

// The token after an optional word of a set, or the same token.
function skipOptional(tokens: readonly Token[], at: number, words: ReadonlySet<string>): number {
  const token = tokens[at];
  return token !== undefined && words.has(token.word) ? at + 1 : at;
}

function isWordAt(tokens: readonly Token[], at: number, words: ReadonlySet<string>): boolean {
  const token = tokens[at];
  return token !== undefined && words.has(token.word);
}

// After "the reason (for it) is": a colon, or "that"/"dass" with an optional comma before it.
function afterReasonIs(tokens: readonly Token[], at: number): number | null {
  if (tokens[at]?.word === ":") return at + 1;
  const next = skipOptional(tokens, at, BREAKS);
  return isWordAt(tokens, next, REASON_THAT) ? next + 1 : null;
}

// Where the reason starts after a named reason opening, as a token index.
function namedReasonEnd(tokens: readonly Token[]): number | null {
  let at = skipOptional(tokens, 0, REASON_ARTICLES);
  if (tokens[at]?.word === "main") at += 1;
  if (!isWordAt(tokens, at, REASON_NOUNS)) return null;
  at = skipOptional(tokens, at + 1, REASON_FOR);
  at = skipOptional(tokens, at, REASON_OF);
  if (tokens[at]?.word === ":") return at + 1;
  return isWordAt(tokens, at, REASON_IS) ? afterReasonIs(tokens, at + 1) : null;
}

function dueToEnd(tokens: readonly Token[]): number | null {
  const words = tokens.map((token) => (token.word === "," ? "" : token.word)).filter(Boolean);
  const opening = DUE_TO_OPENINGS.find((phrase) => startsWithPhrase(words, 0, phrase));
  if (opening === undefined) return null;
  // The opening's last word stands after as many tokens as it has words, plus a comma before it.
  let seen = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.word !== ",") seen += 1;
    if (seen === opening.length) return index + 1;
  }
  return null;
}

function restAfter(sentence: string, tokens: readonly Token[], end: number): string | null {
  const last = tokens[end - 1];
  if (last === undefined || end >= tokens.length) return null;
  return sentence.slice(last.end).trimStart();
}

function reasonAfterOpener(sentence: string): string | null {
  const tokens = tokensOf(sentence);
  const named = namedReasonEnd(tokens) ?? dueToEnd(tokens);
  if (named !== null) return restAfter(sentence, tokens, named);
  const connective = tokens.findIndex((token) => CONNECTIVES.has(token.word));
  if (connective < 0) return null;
  const prefix = tokens.slice(0, connective);
  if (!prefix.every((token) => BREAKS.has(token.word) || BACK_REFERENCE_WORDS.has(token.word))) {
    return null;
  }
  return restAfter(sentence, tokens, connective + 1);
}

// The reason's text: from the opener to the sentence's end, without its closing stop.
function reasonText(rest: string): string | null {
  const reason = trimEndOf(rest, ".!…").trim();
  if (reason.length < 3 || reason.length > MAX_REASON_CHARS) return null;
  return [".", "!", "?", "…", "\n"].some((mark) => reason.includes(mark)) ? null : reason;
}

function opensOwnClause(tokens: readonly Token[]): boolean {
  return tokens.some(
    (token, at) =>
      JOINERS.has(token.word) &&
      tokens.slice(at + 1, at + 1 + OWN_CLAUSE_REACH).some((next) => FIRST_PERSON.has(next.word)),
  );
}

function givesInstruction(tokens: readonly Token[]): boolean {
  return tokens.some(
    (token, at) =>
      BREAKS.has(token.word) &&
      isWordAt(tokens, skipOptional(tokens, at + 1, POLITE), INSTRUCTIONS),
  );
}

function refusesOwnChoice(reason: string, words: readonly string[]): boolean {
  return FIRST_PERSON_SUBJECTS.has(words[0] ?? "") && isNegated(reason);
}

// Only a reason: no choice, clause of the person's own, instruction or switch, a reason at all, and
// a word that says why.
function onlyReason(reason: string): boolean {
  const tokens = tokensOf(reason.normalize("NFC"));
  const words = wordsOf(reason);
  return (
    !statesChoice(reason) &&
    !opensOwnClause(tokens) &&
    !givesInstruction(tokens) &&
    !words.some((word) => SWITCHES.has(word)) &&
    !NO_REASON_PHRASES.some((phrase) => containsPhrase(words, phrase)) &&
    !refusesOwnChoice(reason, words) &&
    words.some((word) => !FUNCTION_WORDS.has(word))
  );
}

function takesBack(text: string): boolean {
  return wordsOf(text).some(
    (word) => TAKE_BACK_WORDS.has(word) || TAKE_BACK_STEMS.some((stem) => word.startsWith(stem)),
  );
}

function isAcknowledgement(sentence: string): boolean {
  return wordsOf(sentence).every((word) => ACKNOWLEDGEMENTS.has(word));
}

/** The reason a message opens with when it gives nothing but a reason, or null. */
export function followUpReason(
  sentences: readonly string[],
): { readonly sentence: string; readonly reason: string } | null {
  const at = sentences.findIndex((sentence) => !isAcknowledgement(sentence));
  const opening = sentences[at]?.trim();
  if (opening === undefined || opening.endsWith("?")) return null;
  const later = sentences.slice(at + 1);
  if (later.some((sentence) => statesChoice(sentence) || takesBack(sentence))) return null;
  const rest = reasonAfterOpener(opening);
  const reason = rest === null ? null : reasonText(rest);
  return reason !== null && onlyReason(reason) ? { sentence: opening, reason } : null;
}

function folded(text: string): string {
  return trimEndOf(text.normalize("NFC").toLowerCase(), ".!").trim();
}

function isWordCharacter(character: string): boolean {
  return character !== "" && /[\p{L}\p{N}]/u.test(character);
}

// The decision's words stand whole in the earlier message: "I chose oak" is not in "I chose
// oakwood planks".
function statesWhole(earlier: string, body: string): boolean {
  let from = earlier.indexOf(body);
  while (from >= 0) {
    const before = earlier.charAt(from - 1);
    const after = earlier.charAt(from + body.length);
    if (!isWordCharacter(before) && !isWordCharacter(after)) return true;
    from = earlier.indexOf(body, from + 1);
  }
  return false;
}

// The anchors a learned decision is found by in the person's words: the words it was learned from,
// then its own wording.
function anchorsOf(fact: KnownFact): readonly string[] {
  return [fact.evidence, fact.body]
    .map((text) => folded(text ?? ""))
    .filter((text) => text.length > 0);
}

function statesFact(text: string, fact: KnownFact): boolean {
  return anchorsOf(fact).some((anchor) => statesWhole(text, anchor));
}

// A bracket sets off an aside. A reason is tied to a choice only when the message clearly makes that
// one choice, so a bracket that may name an option keeps it in the text: it makes a choice ("(I
// picked oak for the floor)"), adds one ("(and oak for the floor)") or gives something a purpose
// ("(oak for the floor)", also "(see the notes for details)"). Only a bracket with none of these
// ("(samples are in the shed)") is an aside that is left out.
const BRACKET_CLOSES: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
]);
// "and" adds an option only where it opens the bracket ("(and oak for the floor)"); inside an aside
// it joins two remarks ("(samples are in the shed and receipts are at home)").
const OPTION_OPENERS = wordSet("and und sowie");
const OPTION_WORDS = wordSet("or oder for für");

function namesOption(content: string): boolean {
  const words = wordsOf(content);
  return (
    OPTION_OPENERS.has(words[0] ?? "") ||
    words.some((word) => OPTION_WORDS.has(word)) ||
    statesChoice(content)
  );
}

function bracketContent(content: string): string {
  return namesOption(content) ? ` , ${content} , ` : " ";
}

// For every position, where the next ")" and the next "]" stand: one pass from the end, so an
// unclosed bracket costs nothing more than any other character.
function nextClosings(text: string): ReadonlyMap<string, Int32Array> {
  const closings = new Map(
    [...BRACKET_CLOSES.values()].map((close) => [close, new Int32Array(text.length + 1).fill(-1)]),
  );
  for (const [close, positions] of closings) {
    for (let at = text.length - 1; at >= 0; at -= 1) {
      positions[at] = text.charAt(at) === close ? at : (positions[at + 1] ?? -1);
    }
  }
  return closings;
}

export function withoutBrackets(text: string): string {
  if (!text.includes("(") && !text.includes("[")) return text;
  const closings = nextClosings(text);
  let plain = "";
  let from = 0;
  let at = 0;
  while (at < text.length) {
    const close = BRACKET_CLOSES.get(text.charAt(at));
    const end = close === undefined ? -1 : (closings.get(close)?.[at + 1] ?? -1);
    if (end < 0) {
      at += 1;
    } else {
      plain += text.slice(from, at) + bracketContent(text.slice(at + 1, end));
      from = end + 1;
      at = from;
    }
  }
  return plain + text.slice(from);
}

// The parts of a message in which a choice may stand: its sentences, split where a further choice
// opens ("I chose cork for the walls, and I picked oak for the floor").
function choiceClausesOf(text: string): readonly string[] {
  return withoutBrackets(text)
    .split(/[.!?;\n]+/u)
    .flatMap((sentence) => decisionClauses(sentence))
    .map((clause) => folded(clause))
    .filter((clause) => clause.length > 0);
}

// The message states no choice besides the decision's: no clause apart from the decision's states
// a choice, and the decision's clause states at most one ("I chose cork for the walls and oak for the
// floor" states two). Where the decision's words reach over several clauses, the whole message may
// state only one.
function statesOnlyChoiceOf(clauses: readonly string[], fact: KnownFact): boolean {
  const counts = clauses.map((clause) => choicesIn(clause));
  const own = clauses.findIndex((clause) => statesFact(clause, fact));
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (own < 0) return total <= 1;
  const ownCount = counts[own] ?? 0;
  return ownCount <= 1 && total === ownCount;
}

/**
 * The one learned decision the person stated in their previous message, which a reason-only message
 * explains. The message must state no choice besides that decision, so a reason is never tied to a stored
 * decision while the person may have meant another choice they made beside it; and that choice must
 * be exactly one learned decision Keiko may change. Undefined otherwise, or when the message takes
 * something back.
 */
export function decisionStatedBefore(
  known: readonly KnownFact[],
  previousUserText: string | undefined,
): KnownFact | undefined {
  if (previousUserText === undefined || takesBack(previousUserText)) return undefined;
  const earlier = folded(previousUserText);
  const stated = known.filter(
    (fact) => fact.type === "decision" && fact.fixed !== true && statesFact(earlier, fact),
  );
  const [decision] = stated;
  if (stated.length !== 1 || decision === undefined) return undefined;
  return statesOnlyChoiceOf(choiceClausesOf(previousUserText), decision) ? decision : undefined;
}

// The words that only say a choice is made or holds: "I chose", "I keep", "I am sticking with",
// "Ich wähle", "Ich bleibe bei", "Ich habe mich … entschieden", "nach wie vor". Two statements that
// differ only in these words state one decision; every other word must be the same, in order.
const DECISION_FRAME = wordSet(
  "i i'm i'll am will ich still also now to on for with at as als auf",
  "keep keeps keeping kept sticks stays remains stick sticking stuck stay staying stayed remain remaining continue continuing",
  "go going went chose choose chosen choosing decide decided opt opted pick picked select selected",
  "settle settled",
  "wähle wählte gewählt entscheide entschied entschieden beschlossen mich habe hab für",
  "bleibe bleiben blieb bei dabei behalte behält behalten nehme nahm weiterhin immer noch nach wie vor auch",
);

// A negation or a near miss: "I don't keep", "I no longer keep", "I almost kept", "keinen Kork".
const NEGATION_WORDS = wordSet(
  "not no never nicht nie nimmer anymore longer almost nearly beinahe fast",
);

function negates(words: readonly string[]): boolean {
  return words.some(
    (word) => NEGATION_WORDS.has(word) || word.startsWith("kein") || word.endsWith("n't"),
  );
}

// The verb a decision is made about is part of the frame too: "decided to set", "chose to use",
// "beschlossen, … zu setzen". It sits after "decided to" or forms the "zu" infinitive of a German
// decision.
const DECIDING_VERBS = wordSet("decide decided decides chose choose opted opt");
const GERMAN_DECIDING_VERBS = wordSet(
  "entschieden entscheide entschied beschlossen beschließe beschloss",
);

function framedPositions(words: readonly string[]): ReadonlySet<number> {
  const framed = new Set<number>();
  const german = words.some((word) => GERMAN_DECIDING_VERBS.has(word));
  for (const [index, word] of words.entries()) {
    if (DECIDING_VERBS.has(word) && words[index + 1] === "to") framed.add(index + 1).add(index + 2);
    if (german && word === "zu" && words[index + 1]?.endsWith("n") === true) {
      framed.add(index).add(index + 1);
    }
  }
  return framed;
}

// A decision that gives something a value: "set the review interval to two weeks", "das
// Intervall auf zwei Wochen zu setzen". Only there does the action say nothing beyond the value, so
// "I keep the review interval" may restate it. It is read from the safe side: the action gives a
// value, and what follows its "to", "at" or "auf" is that value and nothing else, an amount with at
// most an article before it and a unit after it. "put the notes at desk 12", "auf den Tisch 12 zu
// legen", "set the theme to dark", "remove notes tied to the trip" or "ban cork" give no such value,
// and a restatement must repeat their action.
const VALUE_JOINS = wordSet("to at auf");
// Number words: "two", "fourteen", "twenty"; "twenty one" is read as two of them.
const ENGLISH_NUMBERS = wordSet(
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen",
  "seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred",
  "thousand half",
);
const GERMAN_NUMBERS = wordSet(
  "eins zwei drei vier fünf sechs sieben acht neun zehn elf zwölf dreizehn vierzehn fünfzehn",
  "sechzehn siebzehn achtzehn neunzehn hundert tausend halb halbe halben doppelt doppelte",
);
const GERMAN_TENS = wordSet("zwanzig dreißig vierzig fünfzig sechzig siebzig achtzig neunzig");
const GERMAN_ROOTS = wordSet("ein zwei drei vier fünf sechs sieben acht neun");

// "einundzwanzig", "dreihundert": a number root joined to a ten, a hundred or a thousand.
function isGermanNumber(word: string): boolean {
  if (GERMAN_NUMBERS.has(word) || GERMAN_TENS.has(word)) return true;
  const and = word.indexOf("und");
  if (and > 0 && GERMAN_ROOTS.has(word.slice(0, and))) return GERMAN_TENS.has(word.slice(and + 3));
  const scale = ["hundert", "tausend"].find((suffix) => word.endsWith(suffix));
  return scale !== undefined && GERMAN_ROOTS.has(word.slice(0, -scale.length));
}

// The units a value may carry: "two weeks", "zehn Tage", "50 percent".
const VALUE_UNITS = wordSet(
  "day days week weeks month months year years hour hours minute minutes second seconds percent",
  "tag tage tagen woche wochen monat monate monaten jahr jahre jahren stunde stunden minute minuten",
  "sekunde sekunden prozent",
);
const VALUE_ACTIONS = wordSet(
  "set change switch move raise lower increase decrease reduce limit cap adjust update put fix",
  "setzen stellen einstellen umstellen ändern erhöhen senken reduzieren begrenzen festlegen",
  "anpassen verschieben legen",
);
const ARTICLES = wordSet("a an the der die das den dem des ein eine einen einem einer eines");

// The action a framed decision states ("set" in "decided to set", "setzen" in "… zu setzen").
function framedActions(words: readonly string[], framed: ReadonlySet<number>): readonly string[] {
  return [...framed].flatMap((index) => {
    const word = words[index] ?? "";
    return word === "to" || word === "zu" ? [] : [word];
  });
}

function isAmount(word: string): boolean {
  return /^\p{N}+(?:[.,]\p{N}+)?$/u.test(word) || ENGLISH_NUMBERS.has(word) || isGermanNumber(word);
}

// An amount may take two words: "twenty one", "2.5".
const AMOUNT_WORDS = 2;

// Where an amount of at most two words ends, or -1 if none starts at `from`.
function amountEnd(words: readonly string[], from: number): number {
  let at = from;
  while (at - from < AMOUNT_WORDS && isAmount(words[at] ?? "")) at += 1;
  return at === from ? -1 : at;
}

// Whether the words from `at` on are only the decision's own frame ("zu setzen").
function onlyFrameFrom(words: readonly string[], at: number, framed: ReadonlySet<number>): boolean {
  const rest = words.length - at;
  if (rest > framed.size) return false;
  return Array.from({ length: rest }, (_unused, offset) => at + offset).every((index) =>
    framed.has(index),
  );
}

// A qualifier that only describes the amount: "auf die bisherigen zwei Wochen", "to the usual 14
// days".
const AMOUNT_QUALIFIERS = wordSet(
  "previous current usual same former existing",
  "bisherige bisherigen aktuelle aktuellen gleiche gleichen übliche üblichen gewohnte gewohnten",
);

function valueStart(words: readonly string[], join: number): number {
  let at = join + 1;
  if (ARTICLES.has(words[at] ?? "")) at += 1;
  if (AMOUNT_QUALIFIERS.has(words[at] ?? "")) at += 1;
  return at;
}

// Whether the words after a join are a value and nothing more: an optional article, an amount, an
// optional unit, then only the decision's own frame.
function namesValue(words: readonly string[], join: number, framed: ReadonlySet<number>): boolean {
  if (!VALUE_JOINS.has(words[join] ?? "")) return false;
  const start = valueStart(words, join);
  const end = amountEnd(words, start);
  if (end < 0) return false;
  return onlyFrameFrom(words, VALUE_UNITS.has(words[end] ?? "") ? end + 1 : end, framed);
}

function assignsValue(words: readonly string[], framed: ReadonlySet<number>): boolean {
  const actions = framedActions(words, framed);
  return (
    actions.length > 0 &&
    actions.every((action) => VALUE_ACTIONS.has(action)) &&
    words.some((_word, index) => !framed.has(index) && namesValue(words, index, framed))
  );
}

// A decision may be named by what it is about alone when its action says nothing beyond that:
// it gives something a value ("set … to two weeks") or its only verb is the choice itself ("I chose
// cork for the walls"). An action of its own anywhere, also after the purpose as German puts it
// ("Kork für die Wände zu verbieten", "Kork für die Wände verboten"), keeps the head apart.
function headNamesDecision(decision: string): boolean {
  const words = wordsOf(decision);
  const framed = framedPositions(words);
  if (assignsValue(words, framed)) return true;
  return framed.size === 0 && statesChoice(decision);
}

// The words of a decision that say what was decided, without the action of a decision that only
// gives something a value.
function unframedWords(text: string): readonly string[] {
  const words = wordsOf(text);
  const framed = framedPositions(words);
  if (!assignsValue(words, framed)) return words;
  return words.filter((_word, index) => !framed.has(index));
}

function withoutFrame(words: readonly string[]): readonly string[] {
  return words.filter((word) => !DECISION_FRAME.has(word));
}

// The word that joins what a decision is about to its value or purpose: "set the review interval
// to two weeks", "cork for the walls", "das Intervall auf zwei Wochen".
const HEAD_JOINS = wordSet("to at as on for als auf für");

// What a decision is about, before its value or purpose: "the review interval" of "I decided to
// set the review interval to two weeks", "cork" of "I chose cork for the walls". Empty when the
// decision has no such join.
function headOf(words: readonly string[]): readonly string[] {
  const first = words.findIndex((word) => !DECISION_FRAME.has(word));
  if (first < 0) return [];
  const join = words.findIndex((word, index) => index > first && HEAD_JOINS.has(word));
  return join < 0 ? [] : withoutFrame(words.slice(first, join));
}

function sameWords(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((word, index) => word === b[index]);
}

// The statement names only what the decision is about and leaves out its value or purpose: "I
// keep the review interval" for "I decided to set the review interval to two weeks". It adds no
// word of its own, and names more than pronouns and articles.
function namesHeadOf(stated: readonly string[], storedWords: readonly string[]): boolean {
  return (
    stated.some((word) => !FUNCTION_WORDS.has(word)) &&
    sameWords(withoutArticles(stated), withoutArticles(headOf(storedWords)))
  );
}

// An article names nothing of its own: "I keep cork" names the head of "I chose the cork for …".
function withoutArticles(words: readonly string[]): readonly string[] {
  return words.filter((word) => !ARTICLES.has(word));
}

/**
 * Whether a statement says a stored decision again in other words: the same option and purpose,
 * in the same order, or only what the decision is about without its value or purpose; no negation
 * or near miss, and nothing else. Several decisions a statement may name stay apart through
 * {@link decisionRestatedBy}.
 */
export function restatesDecision(statement: string, decision: string): boolean {
  const statementWords = wordsOf(statement);
  if (negates(statementWords) || isNegated(statement)) return false;
  const stated = withoutArticles(withoutFrame(statementWords));
  if (stated.length === 0) return false;
  if (sameWords(stated, withoutArticles(withoutFrame(wordsOf(decision))))) return true;
  // A statement that names an action of its own ("I decided to disable …") is a decision of its
  // own unless it repeats the stored one's action; only a statement without one may leave the
  // stored action out or name only what the decision is about, and only of a decision that states
  // one option ("I keep cork" names no part of "cork for the walls and felt for the floor").
  if (framedPositions(statementWords).size > 0) return false;
  const storedWords = unframedWords(decision);
  return (
    sameWords(stated, withoutArticles(withoutFrame(storedWords))) ||
    (namesHeadOf(stated, storedWords) && headNamesDecision(decision) && optionsIn(decision) <= 1)
  );
}

/**
 * Whether a statement says a learned decision again, in the words Keiko stored it in or in the
 * person's own words it was learned from.
 */
export function restatesKnownDecision(statement: string, fact: KnownFact): boolean {
  return [fact.body, fact.evidence].some(
    (text) => text !== undefined && restatesDecision(statement, text),
  );
}

/** The one learned decision Keiko may change that a statement says again, or undefined. */
export function decisionRestatedBy(
  known: readonly KnownFact[],
  statement: string,
): KnownFact | undefined {
  const restated = known.filter(
    (fact) =>
      fact.type === "decision" && fact.fixed !== true && restatesKnownDecision(statement, fact),
  );
  return restated.length === 1 ? restated[0] : undefined;
}

const FIRST_PERSON_OPENERS = wordSet("i i'm i'll ich");

// The person speaks of themselves from the first word, or after one leading word and a comma.
function opensInFirstPerson(tokens: readonly Token[]): boolean {
  if (isWordAt(tokens, 0, FIRST_PERSON_OPENERS)) return true;
  return tokens[1]?.word === "," && isWordAt(tokens, 2, FIRST_PERSON_OPENERS);
}

/**
 * The person's own sentences that state a choice and give its reason ("I keep cork for the walls
 * because it absorbs echoes"): the claim before the reason, and the reason.
 */
export function reasonedClaims(sentences: readonly string[]): readonly {
  readonly sentence: string;
  readonly claim: string;
  readonly reason: string;
}[] {
  return sentences.flatMap((raw) => {
    const sentence = raw.trim();
    const tokens = tokensOf(sentence);
    if (sentence.endsWith("?") || !opensInFirstPerson(tokens)) return [];
    const connective = tokens.find((token) => CONNECTIVES.has(token.word));
    if (connective === undefined) return [];
    const claim = trimEndOf(sentence.slice(0, connective.start), " \t,;:–—-");
    const reason = reasonText(sentence.slice(connective.end).trimStart());
    return reason !== null && onlyReason(reason) ? [{ sentence, claim, reason }] : [];
  });
}
