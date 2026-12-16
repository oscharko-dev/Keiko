// Lexical-relevance primitive. Deterministic Jaccard over (body + tags) tokens.
// No IDF, no document-frequency state — keeps the function pure and the score reproducible
// across runs without a corpus dependency. The brief explicitly permits "normalized token
// Jaccard or simple BM25-lite without IDF — keep deterministic"; Jaccard is the simplest
// fully-deterministic choice and the cheapest to reason about for explainability.

import {
  normalizeMemoryText,
  personMemoryTags,
  sameMemoryWord,
  tokenizeMemoryText,
  type MemoryRecord,
} from "@oscharko-dev/keiko-contracts/memory";

export const tokenize = tokenizeMemoryText;

function recordTokens(record: MemoryRecord): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const t of tokenize(record.body)) tokens.add(t);
  // Keiko's own tags are not the person's words about the fact.
  for (const tag of personMemoryTags(record.tags)) {
    for (const t of tokenize(tag)) tokens.add(t);
  }
  return tokens;
}

/**
 * Jaccard similarity between the query token set and the record token set (body + tags).
 * Returns 0 for empty/undefined queries; returns 1 when the two sets are equal.
 */
export function lexicalRelevance(queryText: string | undefined, record: MemoryRecord): number {
  if (queryText === undefined || queryText === "") return 0;
  const queryTokens = new Set(tokenize(queryText));
  if (queryTokens.size === 0) return 0;
  const docTokens = recordTokens(record);
  if (docTokens.size === 0) return 0;
  let intersection = 0;
  for (const t of queryTokens) {
    if (docTokens.has(t)) intersection += 1;
  }
  // Union = |A| + |B| - |A ∩ B|
  const union = queryTokens.size + docTokens.size - intersection;
  if (union === 0) return 0;
  return intersection / union;
}

// Words that name no topic: pronouns, auxiliaries, modal verbs, particles and politeness, in the
// shared tokenizer's folded and stemmed spelling. The shared stopword list keeps them because
// capture reads them; the strict floor ignores them, so a shared "mir" or "bitte" never makes an
// unrelated memory fit a question (#4228). Words shorter than three letters are ignored as well.
const FUNCTION_WORDS: ReadonlySet<string> = new Set(
  `
  aber alle alles also auch bist bitte dabei dann danke dass dein deine deinem deinen deiner
  dich diese dieser dies dir doch dort durfen etwas euch habe haben hast hat hier ihm ihn
  ihnen ihr ihre immer jetzt kann kannst kein keine konnen konntest mal mein meine meinem
  meinen meiner mich mir muss musst mussen nicht noch nur schon sehr sein seine sich sie soll
  sollst sollen uns unser unsere wann war waren warum weil wenn werden wer wird wirst willst
  uber gibt mehr wieder viel viele machen mache nach ohne dieses diesem seinen seiner gerne
  gern einfach eigentlich wollen wurde wurdest about all any been being but can could did does
  had has have her his how into just may might must not our please shall she should some than
  thanks that their them then these they this those very was were when where who why will
  would you your yours
`
    .trim()
    .split(/\s+/u),
);
// A usage verb can connect different Coding topics without naming either of them. Normalize the
// English and German forms with the same tokenizer as the query and fact. Other profiles retain
// their existing vocabulary.
const CODING_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  ...FUNCTION_WORDS,
  ...tokenize(
    "what which use uses used using " +
      "nutze nutzt nutzen nutzte nutzten benutze benutzt benutzen benutzte benutzten " +
      "verwende verwendet verwenden verwendete verwendeten",
  ),
]);
const MIN_INFORMATIVE_CHARS = 3;

// Whole, case-sensitive aliases supply the same matching key in the question and the fact.
//
// One rule decides every mention: a written name is its topic, and only evidence of another reading
// withholds it. There are four other readings: an interface label, a literal quotation, a different
// meaning (another expansion of the same letters, another quoted one, or the board game), and "Go" as
// a verb. A phrase is
// evidence only if it says what the name is: "Go is a board game" does, "Go supports game
// development" and "CI for the game" do not. An unrecognized wording is no reason to lose a topic. "Go" can be a verb only where
// a sentence starts; inside one its capital marks a name.
// The established expansions in the languages of most European teams. The list is closed evidence: a
// similar spelling is not enough, because "continuous integrity" is not "continuous integration".
const CANONICAL_DEFINITIONS: ReadonlyMap<string, readonly string[]> = new Map(
  (
    [
      [
        "AI",
        [
          "artificial intelligence",
          "künstliche intelligenz",
          "intelligence artificielle",
          "inteligencia artificial",
          "intelligenza artificiale",
          "kunstmatige intelligentie",
          "sztuczna inteligencja",
        ],
      ],
      [
        "CD",
        [
          "continuous delivery",
          "continuous deployment",
          "kontinuierliche auslieferung",
          "kontinuierliche bereitstellung",
          "livraison continue",
          "déploiement continu",
          "entrega continua",
          "despliegue continuo",
          "implantação contínua",
          "distribuzione continua",
          "continue levering",
          "ciągłe dostarczanie",
        ],
      ],
      [
        "CI",
        [
          "continuous integration",
          "kontinuierliche integration",
          "intégration continue",
          "integración continua",
          "integração contínua",
          "integrazione continua",
          "continue integratie",
          "integrare continuă",
          "continuously integrating",
          "continuously integrated",
          "ciągła integracja",
        ],
      ],
      [
        "DB",
        [
          "database",
          "datenbank",
          "base de données",
          "base de datos",
          "base de dados",
          "banco de dados",
          "base di dati",
          "base dati",
          "databank",
          "baza danych",
        ],
      ],
      [
        "GC",
        [
          "garbage collection",
          "garbage collector",
          "speicherbereinigung",
          "ramasse miettes",
          "recolección de basura",
          "recolector de basura",
          "coleta de lixo",
          "coletor de lixo",
        ],
      ],
      [
        "IO",
        [
          "input and output",
          "input output",
          "eingabe und ausgabe",
          "ein und ausgabe",
          "ein ausgabe",
          "entrée sortie",
          "entrées sorties",
          "entrada y salida",
          "entrada salida",
          "entrada e saída",
          "ingresso e uscita",
          "invoer en uitvoer",
        ],
      ],
      [
        "IP",
        [
          "internet protocol",
          "internetprotokoll",
          "protocole internet",
          "protocolo de internet",
          "protocollo internet",
          "internetprotocol",
          "protokół internetowy",
        ],
      ],
      ["JS", ["javascript", "java script"]],
      [
        "OS",
        [
          "operating system",
          "betriebssystem",
          "système d exploitation",
          "sistema operativo",
          "sistema operacional",
          "besturingssysteem",
          "system operacyjny",
        ],
      ],
      ["PR", ["pull request", "demande de tirage", "solicitud de extracción"]],
      [
        "QA",
        [
          "quality assurance",
          "qualitätssicherung",
          "assurance qualité",
          "aseguramiento de calidad",
          "aseguramiento de la calidad",
          "garantia de qualidade",
          "garanzia di qualità",
          "kwaliteitsborging",
          "zapewnienie jakości",
        ],
      ],
      ["TS", ["typescript"]],
      [
        "UI",
        [
          "user interface",
          "benutzeroberfläche",
          "benutzerschnittstelle",
          "interface utilisateur",
          "interfaz de usuario",
          "interface de usuário",
          "interface do usuário",
          "interfaccia utente",
          "gebruikersinterface",
          "interfejs użytkownika",
        ],
      ],
      [
        "UX",
        [
          "user experience",
          "nutzererlebnis",
          "benutzererlebnis",
          "expérience utilisateur",
          "experiencia de usuario",
          "experiência do usuário",
          "esperienza utente",
          "gebruikerservaring",
        ],
      ],
      [
        "VM",
        [
          "virtual machine",
          "virtuelle maschine",
          "machine virtuelle",
          "máquina virtual",
          "macchina virtuale",
          "virtuele machine",
          "maszyna wirtualna",
        ],
      ],
    ] as const
  ).map(([name, definitions]) => [name, definitions.map(normalizeMemoryText)]),
);

function isCodingAlias(spelling: string): boolean {
  return spelling === "Go" || CANONICAL_DEFINITIONS.has(spelling);
}
const CODING_WORD = /[\p{L}\p{M}\p{N}_]+/gu;
const SENTENCE_END = /[.!?;](?=\s|$)/u;
// A line break after a comma continues the phrase.
const LINE_BREAK = /(?<!,[\t ]?\r?)[\r\n]/u;
const CONDITION = /(?<=\s)(?:when|while|if|wenn|während|sobald)(?=\s)/u;
const CODING_CONTEXT_BOUNDARY = new RegExp(
  [SENTENCE_END, LINE_BREAK, CONDITION].map(({ source }) => source).join("|"),
  "giu",
);
const LABEL_WORDS = new Set(
  tokenize(
    "button buttons caption captions icon icons indicator label labels option screen toggle toolbar " +
      "beschreibung beschriftung knopf schaltfläche schaltflächen symbol umschaltung werkzeugleiste",
  ),
);
// The other established meaning of the language's name.
const BOARD_GAME_WORDS = new Set(tokenize("game games brettspiel brettspiele spiel spiele"));
// Directly before the name these words say that it is played.
const PLAYED_NAME_CUES = new Set([
  ...BOARD_GAME_WORDS,
  ...tokenize("play plays played playing spielen spielst spielt spielte spielten gespielt"),
]);
const TECHNICAL_TOPIC_WORDS = new Set(
  tokenize(
    "compiler infrastructure language module modules programming runtime socket sockets " +
      "toolchain tooling laufzeit modul module programmiersprache",
  ),
);
const PROJECT_WORDS = new Set(
  tokenize("project repository workspace stack projekt vorhaben arbeitsbereich"),
);
const USE_WORDS = new Set(
  tokenize(
    "use uses used using nutze nutzt nutzen benutze benutzt benutzen verwende verwendet verwenden",
  ),
);
const DIRECT_REQUEST_WORDS = new Set([
  ...USE_WORDS,
  ...tokenize("about define describe explain inspect beschreibe definiere erkläre über"),
]);
const DEFINITION_PREFIXES: ReadonlySet<string> = new Set(["what is", "was ist"]);
const DIRECT_DETERMINERS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "ein",
  "eine",
  "einen",
  "das",
  "den",
  "die",
]);
const INTERFACE_LINKS: ReadonlySet<string> = new Set(["on", "auf"]);
const INTERFACE_ACTIONS = new Set(
  tokenize(
    "click tap press klicke klickt klicken anklicken tippe tippt tippen antippen drücke drückt drücken",
  ),
);
const TOPIC_ROLES: ReadonlySet<string> = new Set(["as", "als"]);
// "means X" gives a name a meaning; "is X" and "as X" describe what it names.
const MEANING_LINKS: ReadonlySet<string> = new Set(["means", "bedeutet", "heisst"]);
const DEFINITION_LINKS: ReadonlySet<string> = new Set(["is", "ist", ...MEANING_LINKS]);
const ALTERNATIVE_LINKS: ReadonlySet<string> = new Set(["or", "oder"]);
const COORDINATORS: ReadonlySet<string> = new Set([...ALTERNATIVE_LINKS, "and", "und"]);
const DESCRIPTION_LINKS: ReadonlySet<string> = new Set([
  ...TOPIC_ROLES,
  ...DEFINITION_LINKS,
  ..."has supports uses hat nutzt".split(" "),
]);
const DESCRIPTION_MODIFIERS: ReadonlySet<string> = new Set(
  "a an the our its ein eine einen unser unsere widely used statically typed dedicated isolated main".split(
    " ",
  ),
);
// An imperative is never followed by a finite verb, so the word before one is a name. A finite verb
// is an auxiliary or carries an inflected ending. Plural nouns share the English one, and they follow
// only a name as well. Adverbs with such an ending do follow the verb.
// Words that open a request. Directly after one of them "Go" starts a clause, as at a sentence start.
const CLAUSE_LEAD_INS: ReadonlySet<string> = new Set(
  (
    "now please then okay ok so well first next finally afterwards also just yes no hey hi thanks " +
    "alright great good right bitte jetzt dann nun zuerst danach anschließend also ja gut danke erst"
  )
    .split(" ")
    .map(normalizeMemoryText),
);
// What a person is told to "go" and do. A name is rarely followed by one of these.
const COMMAND_VERBS: ReadonlySet<string> = new Set(
  (
    "to ahead back through over check fix see look find get make read open update remove delete add " +
    "ask tell verify inspect review try refactor rename investigate ensure confirm resolve repair " +
    "replace write create show explain search"
  ).split(" "),
);
const OBJECT_PRONOUNS: ReadonlySet<string> = new Set("it them that those these".split(" "));
const FINITE_AUXILIARIES: ReadonlySet<string> = new Set(
  (
    "is are was were has have had can could does did will would should " +
    "ist sind war waren hat haben hatte hatten kann konnen konnte konnten wird werden wurde wurden " +
    "soll sollen sollte sollten"
  ).split(" "),
);
const INFLECTED_ENDING = /(?:[^siu]s|[^e]ed|iert|[bkmz]t|[^g]ht|(?:nn|ng)t)$/u;
const VERB_ADVERBS: ReadonlySet<string> = new Set(
  (
    "always sometimes perhaps besides across towards afterwards backwards forwards downwards " +
    "upwards inwards outwards onwards sideways upstairs downstairs indoors outdoors overseas"
  ).split(" "),
);
// "The name of our button" and "one of the oldest board games" still say what something is.
const NAMING_NOUNS: ReadonlySet<string> = new Set(
  "name names one kind sort type form variant version art eine einer eines".split(" "),
);
const OWNERSHIP_LINKS: ReadonlySet<string> = new Set(["has", "hat"]);
const PARTITIVE_LINKS: ReadonlySet<string> = new Set(["of", "von"]);
const PROJECT_LINKS: ReadonlySet<string> = new Set("in within for im fur".split(" "));
const TOPIC_SCOPE_LINKS: ReadonlySet<string> = new Set([
  ...PROJECT_LINKS,
  ..."at from of on to with an bei mit nach von zu".split(" "),
]);
const TECHNICAL_PHRASE_END_WORDS: ReadonlySet<string> = new Set([
  ...DESCRIPTION_LINKS,
  ...TOPIC_SCOPE_LINKS,
  ...COORDINATORS,
  "manage",
  "manages",
]);
const NOMINAL_END_WORDS: ReadonlySet<string> = new Set([
  ...TECHNICAL_PHRASE_END_WORDS,
  ...DIRECT_DETERMINERS,
]);
// A phrase that says what a name is ends before the next clause or scope.
const DESCRIPTION_END_WORDS: ReadonlySet<string> = new Set(
  [
    ...CODING_FUNCTION_WORDS,
    ...TECHNICAL_PHRASE_END_WORDS,
    ...(
      "by per via behind under over between through after before without against inside outside " +
      "durch hinter unter uber zwischen nach vor ohne gegen neben"
    ).split(" "),
  ].filter(
    (word) =>
      !DESCRIPTION_MODIFIERS.has(word) &&
      !DIRECT_DETERMINERS.has(word) &&
      !ALTERNATIVE_LINKS.has(word),
  ),
);
// Words that carry the name as their own text, so "Go for the launch button" is what it says.
const CAPTION_WORDS = new Set(
  tokenize(
    "button buttons caption captions label labels knopf schaltfläche schaltflächen beschriftung",
  ),
);
// Inside a phrase these words start the next one: "the language our game uses".
const PHRASE_START_WORDS: ReadonlySet<string> = new Set([
  ...DIRECT_DETERMINERS,
  ...(
    "our its this that their your der des dem unser unsere unseren unserem unserer unseres " +
    "dieser dieses diesem diesen"
  ).split(" "),
]);
const RELATIVE_WORDS: ReadonlySet<string> = new Set(
  "which whose that der die das welche welcher welches dessen deren".split(" "),
);
// They can follow a noun without continuing its phrase.
const PHRASE_ADVERBS: ReadonlySet<string> = new Set(
  "here there now today currently too hier dort jetzt heute derzeit auch".split(" "),
);
const NON_LATIN_LETTER = /[^\P{L}\p{Script=Latin}]/u;
const PROJECT_DETERMINERS: ReadonlySet<string> = new Set(
  "this the our dieses dem diesem unser".split(" "),
);
const SHORT_TOPIC_QUOTES: ReadonlyMap<string, string> = new Map([
  ["`", "`"],
  ["'", "'"],
  ['"', '"'],
  ["“", "”"],
  ["„", "“"],
  ["‘", "’"],
]);

interface CodingQuotation {
  readonly start: number;
  readonly end: number;
  readonly content: string | undefined;
}

function codingQuotations(text: string): CodingQuotation[] {
  const quotations: CodingQuotation[] = [];
  let opening: { readonly start: number; readonly closing: string } | undefined;
  for (const match of text.matchAll(/['"“”„‘’`]/gu)) {
    const [mark] = match;
    const start = match.index;
    if (opening === undefined) {
      const closing = SHORT_TOPIC_QUOTES.get(mark);
      // A word-ending apostrophe is possessive, not an opening quotation mark.
      if (
        closing !== undefined &&
        (mark !== "'" || !/[\p{L}\p{M}\p{N}_]$/u.test(text.slice(Math.max(0, start - 2), start)))
      ) {
        opening = { start, closing };
      }
    } else if (
      mark === opening.closing &&
      (!/['’]/u.test(mark) || !/^[\p{L}\p{M}\p{N}_]/u.test(text.slice(start + 1, start + 3)))
    ) {
      quotations.push({
        start: opening.start,
        end: start + 1,
        content: text.slice(opening.start + 1, start).trim(),
      });
      opening = undefined;
    }
  }
  if (opening !== undefined) {
    quotations.push({ start: opening.start, end: text.length, content: undefined });
  }
  return quotations;
}

interface CodingContext {
  readonly text: string;
  readonly offset: number;
  readonly quotations: readonly CodingQuotation[];
}

function* codingContexts(text: string): Iterable<CodingContext> {
  const quotations = codingQuotations(text);
  let offset = 0;
  let firstQuote = 0;
  let quoteIndex = 0;
  for (const boundary of text.matchAll(CODING_CONTEXT_BOUNDARY)) {
    let quote = quotations[quoteIndex];
    while (quote !== undefined && quote.end <= boundary.index) {
      quoteIndex += 1;
      quote = quotations[quoteIndex];
    }
    if (quote !== undefined && quote.start <= boundary.index) continue;
    yield {
      text: text.slice(offset, boundary.index),
      offset,
      quotations: quotations.slice(firstQuote, quoteIndex),
    };
    offset = boundary.index + boundary[0].length;
    firstQuote = quoteIndex;
  }
  yield { text: text.slice(offset), offset, quotations: quotations.slice(firstQuote) };
}

function hasVocabulary(vocabulary: ReadonlySet<string>, words: Iterable<string>): boolean {
  for (const word of words) {
    if (vocabulary.has(word)) return true;
  }
  return false;
}

type CodingWords = readonly RegExpExecArray[];

function codingWord(words: CodingWords, index: number): string {
  return normalizeMemoryText(words[index]?.[0] ?? "");
}

function matchesCodingWord(
  words: CodingWords,
  index: number,
  vocabulary: ReadonlySet<string>,
): boolean {
  return hasVocabulary(vocabulary, tokenize(words[index]?.[0] ?? ""));
}

interface CodingMention {
  readonly sentence: string;
  readonly words: CodingWords;
  readonly index: number;
  readonly next: number;
  readonly start: number;
  readonly end: number;
  readonly quotations: ReadonlyMap<number, CodingQuotation>;
  /** Whether the prompt spells the established expansion out, apart from what follows this name. */
  readonly isExplained: boolean;
}

function endOfWord(word: RegExpExecArray): number {
  return word.index + word[0].length;
}

function hasHorizontalGap(sentence: string, start: number, end: number): boolean {
  return /^[\t\p{Zs}]+$/u.test(sentence.slice(start, end));
}

function areAdjacentWords(
  sentence: string,
  left: RegExpExecArray | undefined,
  right: RegExpExecArray | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    hasHorizontalGap(sentence, endOfWord(left), right.index)
  );
}

function precedingTopicCue(mention: CodingMention): number | undefined {
  const { sentence, words, index, start } = mention;
  const previous = words[index - 1];
  if (previous === undefined || !hasHorizontalGap(sentence, endOfWord(previous), start)) {
    return undefined;
  }
  if (!DIRECT_DETERMINERS.has(codingWord(words, index - 1))) return index - 1;
  return areAdjacentWords(sentence, words[index - 2], previous) ? index - 2 : undefined;
}

function isInterfaceOperand(mention: CodingMention, cueIndex: number): boolean {
  const { sentence, words } = mention;
  if (matchesCodingWord(words, cueIndex, INTERFACE_ACTIONS)) return true;
  return (
    INTERFACE_LINKS.has(codingWord(words, cueIndex)) &&
    areAdjacentWords(sentence, words[cueIndex - 1], words[cueIndex]) &&
    matchesCodingWord(words, cueIndex - 1, INTERFACE_ACTIONS)
  );
}

function hasDirectTopicRequest(mention: CodingMention, cueIndex: number | undefined): boolean {
  if (cueIndex === undefined) return false;
  const { sentence, words } = mention;
  if (matchesCodingWord(words, cueIndex, DIRECT_REQUEST_WORDS)) return true;
  const definition = codingWord(words, cueIndex - 1) + " " + codingWord(words, cueIndex);
  return (
    DEFINITION_PREFIXES.has(definition) &&
    areAdjacentWords(sentence, words[cueIndex - 1], words[cueIndex])
  );
}

function adjacentProjectNoun(mention: CodingMention): number | undefined {
  const { sentence, words, next, end } = mention;
  const linker = words[next];
  if (linker === undefined || !PROJECT_LINKS.has(codingWord(words, next))) return undefined;
  if (!/^,?[\t\p{Zs}]+$/u.test(sentence.slice(end, linker.index))) return undefined;
  const first = next + 1;
  if (!areAdjacentWords(sentence, linker, words[first])) return undefined;
  const noun = PROJECT_DETERMINERS.has(codingWord(words, first)) ? first + 1 : first;
  if (noun !== first && !areAdjacentWords(sentence, words[first], words[noun])) return undefined;
  return matchesCodingWord(words, noun, PROJECT_WORDS) ? noun : undefined;
}

function hasProjectUse(
  mention: CodingMention,
  direct: boolean,
  project: number | undefined,
): boolean {
  const { sentence, words, index, start } = mention;
  if (project !== undefined) {
    // The local use verb can precede the alias or follow its project phrase.
    return (
      direct ||
      (matchesCodingWord(words, project + 1, USE_WORDS) &&
        areAdjacentWords(sentence, words[project], words[project + 1]))
    );
  }
  const cue = words[index - 1];
  return (
    cue !== undefined &&
    hasHorizontalGap(sentence, endOfWord(cue), start) &&
    hasVocabulary(USE_WORDS, tokenize(cue[0])) &&
    matchesCodingWord(words, index - 2, PROJECT_WORDS) &&
    areAdjacentWords(sentence, words[index - 2], cue)
  );
}

function skipDescriptionModifiers(sentence: string, words: CodingWords, start: number): number {
  let index = start;
  while (
    DESCRIPTION_MODIFIERS.has(codingWord(words, index)) &&
    areAdjacentWords(sentence, words[index], words[index + 1])
  ) {
    index += 1;
  }
  return index;
}

function hasProjectPossessive(
  sentence: string,
  word: RegExpExecArray,
  suffix: RegExpExecArray,
): boolean {
  return (
    hasVocabulary(PROJECT_WORDS, tokenize(word[0])) &&
    suffix[0] === "s" &&
    /^['’]$/u.test(sentence.slice(endOfWord(word), suffix.index))
  );
}

function endsTechnicalPhrase(
  sentence: string,
  words: CodingWords,
  end: number,
  next: number,
): boolean {
  const following = words[next];
  if (following === undefined) return true;
  const gap = sentence.slice(end, following.index);
  return (
    /^[\t\p{Zs}]*[,:][\t\p{Zs}]*$/u.test(gap) ||
    (hasHorizontalGap(sentence, end, following.index) &&
      TECHNICAL_PHRASE_END_WORDS.has(codingWord(words, next)))
  );
}

function technicalPhraseEnd(
  sentence: string,
  words: CodingWords,
  head: number,
): number | undefined {
  let index = head;
  let word = words[index];
  while (word !== undefined && matchesCodingWord(words, index, TECHNICAL_TOPIC_WORDS)) {
    const end = endOfWord(word);
    const next = words[index + 1];
    if (endsTechnicalPhrase(sentence, words, end, index + 1)) return index + 1;
    if (next === undefined) return undefined;
    if (
      !hasHorizontalGap(sentence, end, next.index) &&
      !/^[-‐‑]$/u.test(sentence.slice(end, next.index))
    ) {
      return undefined;
    }
    index += 1;
    word = next;
  }
  return undefined;
}

function technicalDescriptionEnd(mention: CodingMention, direct: boolean): number | undefined {
  const { sentence, words, next, end } = mention;
  const word = words[next];
  if (word === undefined) return undefined;
  const gap = direct ? /^(?:[\t\p{Zs}]*[,—–])?[\t\p{Zs}]+$/u : /^[\t\p{Zs}]+$/u;
  if (!gap.test(sentence.slice(end, word.index))) return undefined;
  const description =
    DESCRIPTION_LINKS.has(codingWord(words, next)) &&
    areAdjacentWords(sentence, word, words[next + 1])
      ? next + 1
      : next;
  let head = skipDescriptionModifiers(sentence, words, description);
  const modifier = words[head];
  const suffix = words[head + 1];
  if (
    modifier !== undefined &&
    suffix !== undefined &&
    hasProjectPossessive(sentence, modifier, suffix) &&
    areAdjacentWords(sentence, suffix, words[head + 2])
  ) {
    head = skipDescriptionModifiers(sentence, words, head + 2);
  }
  return technicalPhraseEnd(sentence, words, head);
}

function topicLinkEnd(mention: CodingMention, index: number): number | undefined {
  const { sentence, words } = mention;
  const first = codingWord(words, index);
  if (TOPIC_ROLES.has(first) || DEFINITION_LINKS.has(first)) return index;
  const pair = first + " " + codingWord(words, index + 1);
  if (
    (pair === "stands for" || pair === "steht fur") &&
    areAdjacentWords(sentence, words[index], words[index + 1])
  ) {
    return index + 1;
  }
  return undefined;
}

function topicTail(mention: CodingMention, tail: number | undefined): CodingMention {
  if (tail === undefined) return mention;
  const last = mention.words[tail - 1];
  return last === undefined ? mention : { ...mention, next: tail, end: endOfWord(last) };
}

function attachedRoleDescription(mention: CodingMention): CodingMention | undefined {
  const { sentence, words } = mention;
  let { next, end } = mention;
  const cue = words[next];
  if (
    cue !== undefined &&
    matchesCodingWord(words, next, USE_WORDS) &&
    hasHorizontalGap(sentence, end, cue.index)
  ) {
    next += 1;
    end = endOfWord(cue);
  }
  const link = words[next];
  if (
    link === undefined ||
    !/^(?:[\t\p{Zs}]+|[\t\p{Zs}]*,[\t\p{Zs}]+)$/u.test(sentence.slice(end, link.index))
  ) {
    return undefined;
  }
  const last = topicLinkEnd(mention, next);
  if (last === undefined) return undefined;
  return topicTail(mention, last + 1);
}

function canonicalWords(
  role: CodingMention,
  expansion: readonly string[],
): CodingMention | undefined {
  const { sentence, words, next, end } = role;
  const first = words[next];
  if (first === undefined || !hasHorizontalGap(sentence, end, first.index)) return undefined;
  const head = skipDescriptionModifiers(sentence, words, next);
  for (const [offset, expected] of expansion.entries()) {
    const index = head + offset;
    if (codingWord(words, index) !== expected) return undefined;
    if (offset > 0 && !areAdjacentWords(sentence, words[index - 1], words[index])) return undefined;
  }
  const after = head + expansion.length;
  const last = words[after - 1];
  return last !== undefined && endsTechnicalPhrase(sentence, words, endOfWord(last), after)
    ? { ...role, next: after, end: endOfWord(last) }
    : undefined;
}

function canonicalQuote(
  role: CodingMention,
  expansion: readonly string[],
  quote: CodingQuotation,
): CodingMention | undefined {
  const { sentence, words, next, end } = role;
  const content = normalizeMemoryText(quote.content ?? "").replaceAll(/\s+/gu, " ");
  const after = next + expansion.length;
  return content === expansion.join(" ") &&
    hasHorizontalGap(sentence, end, quote.start) &&
    endsTechnicalPhrase(sentence, words, quote.end, after)
    ? { ...role, next: after, end: quote.end }
    : undefined;
}

function canonicalDefinition(role: CodingMention, spelling: string): CodingMention | undefined {
  const definitions = CANONICAL_DEFINITIONS.get(spelling);
  const first = role.words[role.next];
  if (definitions === undefined || first === undefined) return undefined;
  const gap = role.sentence.slice(role.end, first.index);
  const quote = role.quotations.get(role.end + gap.length - gap.trimStart().length);
  for (const definition of definitions) {
    const expansion = definition.split(" ");
    const match =
      quote === undefined
        ? canonicalWords(role, expansion)
        : canonicalQuote(role, expansion, quote);
    if (match !== undefined) return match;
  }
  return undefined;
}

function technicalDefinition(role: CodingMention, spelling: string): CodingMention | undefined {
  const canonical = canonicalDefinition(role, spelling);
  if (canonical !== undefined) return canonical;
  const end = technicalDescriptionEnd(role, false);
  return end === undefined ? undefined : topicTail(role, end);
}

function continuesRole(description: CodingMention, following: CodingMention): boolean {
  const { sentence, words, next } = description;
  if (ALTERNATIVE_LINKS.has(codingWord(words, next))) return true;
  if (
    DESCRIPTION_MODIFIERS.has(codingWord(words, following.next)) ||
    matchesCodingWord(words, following.next, TECHNICAL_TOPIC_WORDS)
  ) {
    return true;
  }
  const label = attachedLabelNoun(following);
  return (
    label !== undefined &&
    endsTechnicalPhrase(sentence, words, endOfWord(label.word), label.index + 1)
  );
}

function technicalRole(role: CodingMention, spelling: string): CodingMention | undefined {
  const { sentence, words } = role;
  let description = technicalDefinition(role, spelling);
  while (description !== undefined && COORDINATORS.has(codingWord(words, description.next))) {
    const coordinator = words[description.next];
    if (
      coordinator === undefined ||
      !hasHorizontalGap(sentence, description.end, coordinator.index)
    ) {
      break;
    }
    const following = topicTail(description, description.next + 1);
    if (!continuesRole(description, following)) break;
    description = technicalDefinition(following, spelling);
  }
  return description;
}

// A noun says what something is only as the head of its phrase: a "toolbar extension" is an
// extension, and "game development" is no game.
function headsItsPhrase(mention: CodingMention, index: number): boolean {
  const { sentence, words } = mention;
  const word = words[index];
  const following = words[index + 1];
  if (word === undefined || following === undefined) return true;
  const next = codingWord(words, index + 1);
  return (
    !hasHorizontalGap(sentence, endOfWord(word), following.index) ||
    informativeWords(following[0], FUNCTION_WORDS).length === 0 ||
    PHRASE_ADVERBS.has(next) ||
    DESCRIPTION_LINKS.has(next) ||
    FINITE_AUXILIARIES.has(next)
  );
}

/** Whether a word inside the phrase keeps describing the subject instead of starting another phrase. */
function keepsSubject(words: CodingWords, index: number): boolean {
  const word = codingWord(words, index);
  const before = codingWord(words, index - 1);
  if (PARTITIVE_LINKS.has(word)) return NAMING_NOUNS.has(before);
  return (
    !PHRASE_START_WORDS.has(word) ||
    NAMING_NOUNS.has(before) ||
    PARTITIVE_LINKS.has(before) ||
    ALTERNATIVE_LINKS.has(before)
  );
}

/** Whether the word at this index still describes what the phrase started to name. */
function continuesDescription(mention: CodingMention, start: number, index: number): boolean {
  const { sentence, words } = mention;
  const word = words[index];
  // The next mention of the same name reads on from there, which keeps long texts linear.
  if (word === undefined || word[0] === words[mention.index]?.[0]) return false;
  const previous = words[index - 1];
  if (index > start && previous !== undefined) {
    if (/[,;:—–()]/u.test(sentence.slice(endOfWord(previous), word.index))) return false;
    if (!keepsSubject(words, index)) return false;
  }
  const spelling = codingWord(words, index);
  return (
    NAMING_NOUNS.has(spelling) ||
    PARTITIVE_LINKS.has(spelling) ||
    !DESCRIPTION_END_WORDS.has(spelling)
  );
}

/** Whether the phrase that starts here calls its subject by one of these nouns. */
function describesAs(
  mention: CodingMention,
  start: number,
  nouns: readonly ReadonlySet<string>[],
): boolean {
  for (let index = start; continuesDescription(mention, start, index); index += 1) {
    if (
      nouns.some((vocabulary) => matchesCodingWord(mention.words, index, vocabulary)) &&
      headsItsPhrase(mention, index)
    )
      return true;
  }
  return false;
}

/** Whether the phrase that starts here calls its subject an interface label or the board game. */
function namesOtherReading(mention: CodingMention, start: number): boolean {
  return describesAs(mention, start, [BOARD_GAME_WORDS, LABEL_WORDS]);
}

/** Whether the wording contains an established expansion. A short inflection is the same word. */
function isEstablishedExpansion(spelling: string, wording: readonly string[]): boolean {
  return (CANONICAL_DEFINITIONS.get(spelling) ?? []).some((definition) => {
    const expected = definition.split(" ");
    return wording.some((_, start) =>
      expected.every((word, offset) => sameMemoryWord(wording[start + offset] ?? "", word)),
    );
  });
}

/** Whether the wording has a word of an established expansion, as a paraphrase of it does. */
function sharesExpansionWord(spelling: string, wording: readonly string[]): boolean {
  return (CANONICAL_DEFINITIONS.get(spelling) ?? []).some((definition) =>
    definition
      .split(" ")
      .some(
        (expected) =>
          expected.length >= MIN_INFORMATIVE_CHARS &&
          wording.some((word) => sameMemoryWord(word, expected)),
      ),
  );
}

/**
 * Whether a quotation states another meaning. Words that spell the name conflict with the
 * established ones. Any other wording is only unrecognized: it is literal text, unless the prompt
 * explains the name itself or the wording shares a word with the established expansion. Another
 * script cannot be compared at all.
 */
function isOtherQuotation(role: CodingMention, content: string | undefined): boolean {
  if (content === undefined) return true;
  if (NON_LATIN_LETTER.test(content)) return false;
  const spelling = role.words[role.index]?.[0] ?? "";
  const wording = [...content.matchAll(CODING_WORD)].map(([word]) => normalizeMemoryText(word));
  if (isEstablishedExpansion(spelling, wording)) return false;
  if (spellsName(spelling, wording)) return !isParaphrase(role, spelling, wording);
  return !role.isExplained && !sharesExpansionWord(spelling, wording);
}

/** The words that describe the subject, across "and" only until they can spell the name. */
function expansionWords(role: CodingMention, letters: number): string[] {
  const { words, next } = role;
  const expansion: string[] = [];
  for (let index = next; index < words.length; index += 1) {
    const word = codingWord(words, index);
    if (COORDINATORS.has(word) && expansion.length > 0 && expansion.length < letters) continue;
    if (!continuesDescription(role, next, index)) break;
    if (!DESCRIPTION_MODIFIERS.has(word)) expansion.push(word);
  }
  return expansion;
}

function spellsName(spelling: string, wording: readonly string[]): boolean {
  const initials = wording.map((word) => word.charAt(0)).join("");
  return initials.startsWith(spelling.toLowerCase());
}

/** "Continuous integration is slow. CI means continuously integrated changes." */
function isParaphrase(role: CodingMention, spelling: string, wording: readonly string[]): boolean {
  return role.isExplained && sharesExpansionWord(spelling, wording);
}

/** Whether other words than the established ones spell the name. Any other wording is neutral. */
function spellsOtherMeaning(
  role: CodingMention,
  spelling: string,
  expansion: readonly string[],
): boolean {
  return (
    spellsName(spelling, expansion) &&
    !isEstablishedExpansion(spelling, expansion) &&
    !isParaphrase(role, spelling, expansion)
  );
}

function isOtherExpansion(role: CodingMention): boolean {
  const spelling = role.words[role.index]?.[0] ?? "";
  return spellsOtherMeaning(role, spelling, expansionWords(role, spelling.length));
}

/** Whether "CI (customer interview)", "CI = ..." or "customer interview (CI)" spells it out. */
function hasOtherGloss(mention: CodingMention, spelling: string): boolean {
  const { sentence, words, index, next, start, end } = mention;
  if (!CANONICAL_DEFINITIONS.has(spelling)) return false;
  const following = words[next];
  if (following !== undefined && /^\s*[(=]\s*$/u.test(sentence.slice(end, following.index)))
    return isOtherExpansion(mention);
  const first = index - spelling.length;
  const last = words[index - 1];
  if (first < 0 || last === undefined) return false;
  if (!/^\s*\($/u.test(sentence.slice(endOfWord(last), start))) return false;
  const expansion = words.slice(first, index).map((_, offset) => codingWord(words, first + offset));
  return (
    !hasVocabulary(DESCRIPTION_END_WORDS, expansion) &&
    spellsOtherMeaning(mention, spelling, expansion)
  );
}

/** Whether an attached role gives the name a meaning of its own, or another reading. */
function hasOtherRole(role: CodingMention): boolean {
  const { sentence, words, next, end } = role;
  if (namesOtherReading(role, next)) return true;
  const first = words[next];
  const gap = first === undefined ? "" : sentence.slice(end, first.index);
  const quote = role.quotations.get(end + gap.length - gap.trimStart().length);
  const link = codingWord(words, next - 1);
  const expands = MEANING_LINKS.has(link) || link === "for" || link === "fur";
  return quote === undefined
    ? expands && isOtherExpansion(role)
    : isOtherQuotation(role, quote.content);
}

function isFiniteVerb(written: string): boolean {
  if (FINITE_AUXILIARIES.has(normalizeMemoryText(written))) return true;
  // Capitals say nothing about the role: "Go Check Prettier" is the same command.
  const word = written.toLowerCase();
  if (word.length <= 3 || VERB_ADVERBS.has(word)) return false;
  // A German stem change ("läuft", "fällt") marks the third person as well.
  return INFLECTED_ENDING.test(word) || (word.endsWith("t") && /[äöü]/u.test(word));
}

/** A command continues with its verb; a description, relative clause or second name does not. */
function isDescribedName(mention: CodingMention, gap: string): boolean {
  const { words, next } = mention;
  const following = codingWord(words, next);
  return (
    /^\s*[:(]\s*$/u.test(gap) ||
    (/^,\s+$/u.test(gap) && RELATIVE_WORDS.has(following)) ||
    (COORDINATORS.has(following) && DIRECT_DETERMINERS.has(codingWord(words, next + 1)))
  );
}

/** "Go tool is fine": a finite verb after the next word makes that word part of the subject. */
function isNounSubject({ sentence, words, next }: CodingMention, noun: RegExpExecArray): boolean {
  return (
    areAdjacentWords(sentence, noun, words[next + 1]) &&
    FINITE_AUXILIARIES.has(codingWord(words, next + 1))
  );
}

/** Whether the word before the name opens a request: "Please Go check", "Okay, now Go fix". */
function followsLeadIn({ sentence, words, index }: CodingMention): boolean {
  if (!CLAUSE_LEAD_INS.has(codingWord(words, index - 1))) return false;
  const before = codingWord(words, index - 2);
  return (
    CLAUSE_LEAD_INS.has(before) ||
    COORDINATORS.has(before) ||
    !areAdjacentWords(sentence, words[index - 2], words[index - 1])
  );
}

/** Whether a new clause can start here. "Rust and Go" joins two names instead. */
function canStartClause({ sentence, words, index, start }: CodingMention): boolean {
  const previous = words[index - 1];
  if (previous === undefined || sentence.slice(endOfWord(previous), start).includes(","))
    return true;
  return (
    COORDINATORS.has(codingWord(words, index - 1)) && !/^\p{Lu}/u.test(words[index - 2]?.[0] ?? "")
  );
}

/**
 * Whether a verb follows that a person is told to "go" and do. Any content word with an object is
 * one ("Go tag the release"); without an object it can be a noun ("Go build times matter").
 */
function precedesCommandVerb({ words, next }: CodingMention): boolean {
  const index = COORDINATORS.has(codingWord(words, next)) ? next + 1 : next;
  const verb = codingWord(words, index);
  const object = codingWord(words, index + 1);
  if (COMMAND_VERBS.has(verb)) return true;
  return (
    !FUNCTION_WORDS.has(verb) &&
    !PHRASE_START_WORDS.has(verb) &&
    !TOPIC_SCOPE_LINKS.has(verb) &&
    !isFiniteVerb(verb) &&
    (DIRECT_DETERMINERS.has(object) ||
      PROJECT_DETERMINERS.has(object) ||
      OBJECT_PRONOUNS.has(object))
  );
}

/** "Go and Rust are fast" and "Go, Rust and Java are pinned" list the name with others. */
function isListedSubject({ sentence, words, next, end }: CodingMention): boolean {
  let previousEnd = end;
  let items = 0;
  for (let index = next; index < words.length; index += 1) {
    const word = words[index];
    // The next mention of the same name reads on from there, which keeps long texts linear.
    if (word === undefined || word[0] === "Go") return false;
    const gap = sentence.slice(previousEnd, word.index);
    const joined = COORDINATORS.has(codingWord(words, index));
    if (!/^,?[\t\p{Zs}]+$/u.test(gap)) return false;
    if (!joined && !gap.includes(",") && !COORDINATORS.has(codingWord(words, index - 1)))
      return items > 0 && FINITE_AUXILIARIES.has(codingWord(words, index));
    if (!joined) items += 1;
    previousEnd = endOfWord(word);
  }
  return false;
}

/**
 * Whether the words before the capital show a name. The start of a clause does not: a verb can
 * stand there, so what follows decides.
 */
function hasNamePosition(mention: CodingMention): boolean {
  const { sentence, words, index, start } = mention;
  const previous = words[index - 1];
  return (
    previous !== undefined &&
    /^,?[\t\p{Zs}]+$/u.test(sentence.slice(endOfWord(previous), start)) &&
    !followsLeadIn(mention) &&
    !(canStartClause(mention) && precedesCommandVerb(mention))
  );
}

/** Whether the sentence around the capital shows a name, where a verb could not stand. */
function isWrittenName(mention: CodingMention): boolean {
  const { sentence, words, next, end } = mention;
  if (hasNamePosition(mention) || isListedSubject(mention)) return true;
  const following = words[next];
  if (following === undefined) return false;
  const gap = sentence.slice(end, following.index);
  const possessive = /^['’]$/u.test(gap) && following[0] === "s";
  return (
    possessive ||
    isDescribedName(mention, gap) ||
    (hasHorizontalGap(sentence, end, following.index) &&
      (isFiniteVerb(following[0]) || isNounSubject(mention, following)))
  );
}

/** "In our game Go handles the physics" places the name; "the game Go" calls it a game. */
function isScopeNoun({ sentence, words }: CodingMention, noun: number): boolean {
  let index = noun - 1;
  while (
    (DESCRIPTION_MODIFIERS.has(codingWord(words, index)) ||
      DIRECT_DETERMINERS.has(codingWord(words, index)) ||
      PROJECT_DETERMINERS.has(codingWord(words, index))) &&
    areAdjacentWords(sentence, words[index], words[index + 1])
  )
    index -= 1;
  return (
    PROJECT_LINKS.has(codingWord(words, index)) &&
    areAdjacentWords(sentence, words[index], words[index + 1])
  );
}

function isGoMention({ words, index }: CodingMention): boolean {
  return words[index]?.[0] === "Go";
}

function isPlayedName(mention: CodingMention): boolean {
  const { sentence, words, index, start } = mention;
  const previous = words[index - 1];
  return (
    isGoMention(mention) &&
    previous !== undefined &&
    hasHorizontalGap(sentence, endOfWord(previous), start) &&
    matchesCodingWord(words, index - 1, PLAYED_NAME_CUES) &&
    !isScopeNoun(mention, index - 1)
  );
}

function hasOtherPhrase(mention: CodingMention): boolean {
  const { sentence, words, next, end } = mention;
  const following = words[next];
  if (following === undefined) return false;
  const gap = sentence.slice(end, following.index);
  if (/^\s*[,:(—–]\s*$/u.test(gap))
    return DIRECT_DETERMINERS.has(codingWord(words, next)) && namesOtherReading(mention, next);
  if (!isGoMention(mention) || !hasHorizontalGap(sentence, end, following.index)) return false;
  // What "Go" is written on is its text, and "Go game" is the game. A verb in between ends that.
  const link = codingWord(words, next);
  if (TOPIC_SCOPE_LINKS.has(link)) return describesAs(mention, next + 1, [CAPTION_WORDS]);
  // Only an interface element has an icon or a label of its own.
  if (OWNERSHIP_LINKS.has(link)) return describesAs(mention, next + 1, [LABEL_WORDS]);
  return !isFiniteVerb(following[0]) && describesAs(mention, next, [BOARD_GAME_WORDS]);
}

function hasDirectRequestBoundary(mention: CodingMention): boolean {
  const next = mention.words[mention.next];
  if (next === undefined) return mention.sentence.slice(mention.end).trim() === "";
  return (
    COORDINATORS.has(codingWord(mention.words, mention.next)) &&
    hasHorizontalGap(mention.sentence, mention.end, next.index)
  );
}

function hasExplicitShortTopic(
  mention: CodingMention,
  spelling: string,
  quote: CodingQuotation | undefined,
  direct: boolean,
  project: number | undefined,
  description: boolean,
): boolean {
  const abbreviation = CANONICAL_DEFINITIONS.has(spelling);
  if (quote !== undefined) {
    if (quote.content === undefined || hasVocabulary(LABEL_WORDS, tokenize(quote.content))) {
      return false;
    }
    if (quote.content !== spelling) {
      // A longer quoted acronym needs its own project-scoped request outside the quote.
      return abbreviation && direct && project !== undefined;
    }
  }
  return (
    description ||
    (direct && hasDirectRequestBoundary(mention)) ||
    hasProjectUse(mention, direct, project)
  );
}

function attachedLabelNoun(
  mention: CodingMention,
): { word: RegExpExecArray; index: number } | undefined {
  const { sentence, words, next, end } = mention;
  let previousEnd = end;
  let index = next;
  let word = words[index];
  while (word !== undefined && hasHorizontalGap(sentence, previousEnd, word.index)) {
    if (NOMINAL_END_WORDS.has(codingWord(words, index)) || isCodingAlias(word[0])) return undefined;
    if (matchesCodingWord(words, index, LABEL_WORDS)) return { word, index };
    previousEnd = endOfWord(word);
    index += 1;
    word = words[index];
  }
  return undefined;
}

function hasAttachedLabel(mention: CodingMention, cue: number | undefined): boolean {
  const { sentence, words } = mention;
  return (
    (cue !== undefined &&
      DEFINITION_LINKS.has(codingWord(words, cue)) &&
      matchesCodingWord(words, cue - 1, LABEL_WORDS) &&
      areAdjacentWords(sentence, words[cue - 1], words[cue])) ||
    attachedLabelNoun(mention) !== undefined
  );
}

function attachedApposition(mention: CodingMention): number | undefined {
  const { sentence, words, next, end } = mention;
  const hasScope = TOPIC_SCOPE_LINKS.has(codingWord(words, next));
  let previousEnd = end;
  let index = next;
  let word = words[index];
  while (word !== undefined) {
    const gap = sentence.slice(previousEnd, word.index);
    if (/^[\t\p{Zs}]*,[\t\p{Zs}]+$/u.test(gap)) return index;
    if (isCodingAlias(word[0])) return undefined;
    if (!hasScope || !hasHorizontalGap(sentence, previousEnd, word.index)) return undefined;
    if (index !== next && TECHNICAL_PHRASE_END_WORDS.has(codingWord(words, index)))
      return undefined;
    previousEnd = endOfWord(word);
    index += 1;
    word = words[index];
  }
  return undefined;
}

function hasLabelApposition(mention: CodingMention): boolean {
  const { sentence, words } = mention;
  const start = attachedApposition(mention);
  if (start === undefined) return false;
  if (!DESCRIPTION_MODIFIERS.has(codingWord(words, start))) {
    return matchesCodingWord(words, start, LABEL_WORDS);
  }
  let index = start + 1;
  while (areAdjacentWords(sentence, words[index - 1], words[index])) {
    if (TECHNICAL_PHRASE_END_WORDS.has(codingWord(words, index))) return false;
    if (matchesCodingWord(words, index, LABEL_WORDS)) return true;
    index += 1;
  }
  return false;
}

function codingMention(
  sentence: string,
  words: CodingWords,
  word: RegExpExecArray,
  index: number,
  quote: CodingQuotation | undefined,
  quotations: ReadonlyMap<number, CodingQuotation>,
  isExplained: boolean,
): CodingMention | undefined {
  const start = quote === undefined ? word.index : quote.start;
  const end = quote === undefined ? endOfWord(word) : quote.end;
  // A quoted phrase can supply its leading alias, so its span is traversed at most once.
  const previous = words[index - 1];
  if (previous !== undefined && previous.index >= start) return undefined;
  let next = index + 1;
  while ((words[next]?.index ?? end) < end) next += 1;
  return { sentence, words, index, next, start, end, quotations, isExplained };
}

type TopicEvidence = "withheld" | "technical" | "absent";

function roleEvidence(role: CodingMention, spelling: string): TopicEvidence {
  const description = technicalRole(role, spelling);
  if (description === undefined) return hasOtherRole(role) ? "withheld" : "technical";
  return hasLabelApposition(description) ? "withheld" : "technical";
}

function attachedTopicEvidence(
  mention: CodingMention,
  direct: boolean,
  project: number | undefined,
  spelling: string,
): TopicEvidence {
  const projectEnd = project === undefined ? undefined : project + 1;
  const nominal = technicalDescriptionEnd(mention, direct);
  const subject = topicTail(mention, projectEnd ?? nominal);
  const role = attachedRoleDescription(subject) ?? attachedRoleDescription(mention);
  if (role !== undefined) return roleEvidence(role, spelling);
  if (hasLabelApposition(topicTail(mention, nominal ?? projectEnd))) return "withheld";
  if (nominal !== undefined) return "technical";
  return hasOtherPhrase(mention) ? "withheld" : "absent";
}

/**
 * Whether the sentence goes on with the quoted name, as in "the `CI` job" or "`Go` is fast". A
 * longer quotation, or one that only ends the phrase, is literal text.
 */
function isMarkedName(mention: CodingMention, spelling: string, quote: CodingQuotation): boolean {
  const { sentence, words, next, end } = mention;
  const following = words[next];
  return (
    quote.content === spelling &&
    following !== undefined &&
    hasHorizontalGap(sentence, end, following.index) &&
    (isFiniteVerb(following[0]) || informativeWords(following[0], FUNCTION_WORDS).length > 0)
  );
}

/** Whether the words directly around the name make it a label, a played game or other letters. */
function hasOtherAttachment(
  mention: CodingMention,
  cue: number | undefined,
  spelling: string,
): boolean {
  return (
    (cue !== undefined && isInterfaceOperand(mention, cue)) ||
    hasAttachedLabel(mention, cue) ||
    isPlayedName(mention) ||
    hasOtherGloss(mention, spelling)
  );
}

function isTechnicalAlias(
  mention: CodingMention,
  spelling: string,
  quote: CodingQuotation | undefined,
  hasInterfaceAction: boolean,
): boolean {
  const cue = precedingTopicCue(mention);
  if (hasOtherAttachment(mention, cue, spelling)) return false;
  const project = adjacentProjectNoun(mention);
  const direct = hasDirectTopicRequest(mention, cue);
  const evidence = attachedTopicEvidence(mention, direct, project, spelling);
  if (evidence === "withheld") return false;
  const named = CANONICAL_DEFINITIONS.has(spelling) || isWrittenName(mention);
  const written = quote === undefined || isMarkedName(mention, spelling, quote);
  if (named && !hasInterfaceAction && written) return true;
  return hasExplicitShortTopic(mention, spelling, quote, direct, project, evidence === "technical");
}

/** Where the prompt first and last spells out what each abbreviation stands for. */
type Explanations = ReadonlyMap<string, readonly [first: number, last: number]>;

function explanationsIn(text: string): Explanations {
  const words = [...text.matchAll(CODING_WORD)];
  if (!words.some(([word]) => CANONICAL_DEFINITIONS.has(word))) return new Map();
  const spoken = words.map(([word]) => normalizeMemoryText(word));
  const explanations = new Map<string, readonly [number, number]>();
  for (const [spelling, definitions] of CANONICAL_DEFINITIONS) {
    // An abbreviation that the prompt does not contain needs no explanation.
    if (!words.some(([word]) => word === spelling)) continue;
    const phrases = definitions.map((definition) => definition.split(" "));
    const offsets = words
      .filter((_, start) =>
        phrases.some((phrase) =>
          phrase.every((word, offset) => sameMemoryWord(spoken[start + offset] ?? "", word)),
        ),
      )
      .map(({ index }) => index);
    const first = offsets[0];
    if (first !== undefined) explanations.set(spelling, [first, offsets.at(-1) ?? first]);
  }
  return explanations;
}

/** The rest of the sentence can deny a meaning ("not continuous integration"), so it is left out. */
function isExplainedBeside(
  explanations: Explanations,
  spelling: string,
  position: number,
  sentenceEnd: number,
): boolean {
  const range = explanations.get(spelling);
  return range !== undefined && (range[0] < position || range[1] >= sentenceEnd);
}

function collectSentenceTopics(
  terms: Set<string>,
  context: CodingContext,
  words: CodingWords,
  hasInterfaceAction: boolean,
  explanations: Explanations,
): void {
  const { text: sentence, offset } = context;
  const quotations = context.quotations.map(({ start, end, content }) => ({
    start: start - offset,
    end: end - offset,
    content,
  }));
  const quotationsByStart = new Map(quotations.map((quote) => [quote.start, quote]));
  let quoteIndex = 0;
  let quote = quotations[quoteIndex];
  for (const [index, word] of words.entries()) {
    const [spelling] = word;
    if (!isCodingAlias(spelling)) continue;
    while (quote !== undefined && word.index >= quote.end) {
      quoteIndex += 1;
      quote = quotations[quoteIndex];
    }
    const quotation = quote !== undefined && word.index >= quote.start ? quote : undefined;
    const isExplained = isExplainedBeside(
      explanations,
      spelling,
      offset + word.index,
      offset + sentence.length,
    );
    const mention = codingMention(
      sentence,
      words,
      word,
      index,
      quotation,
      quotationsByStart,
      isExplained,
    );
    if (mention !== undefined && isTechnicalAlias(mention, spelling, quotation, hasInterfaceAction))
      terms.add(spelling);
  }
}

function shortCodingTerms(text: string): ReadonlySet<string> {
  const terms = new Set<string>();
  const explanations = explanationsIn(text);
  for (const context of codingContexts(text)) {
    const words = [...context.text.matchAll(CODING_WORD)];
    if (!words.some(([word]) => isCodingAlias(word))) continue;
    const vocabulary = new Set(tokenize(context.text));
    // In an interface action, even a bare abbreviation needs its own topic evidence.
    const hasInterfaceAction = hasVocabulary(vocabulary, INTERFACE_ACTIONS);
    collectSentenceTopics(terms, context, words, hasInterfaceAction, explanations);
  }
  return terms;
}

function informativeWords(text: string, functionWords: ReadonlySet<string>): readonly string[] {
  return tokenize(text).filter(
    (word) => word.length >= MIN_INFORMATIVE_CHARS && !functionWords.has(word),
  );
}

/**
 * Number of the question's informative words that the record's body states, counting a short
 * inflection as the same word ("Tabelle" and "Tabellen"). Tags are not read: they are labels the
 * system set, not words the person said.
 */
export function sharedInformativeWordCount(
  queryText: string | undefined,
  record: MemoryRecord,
): number {
  return sharedInformativeWordCountInText(queryText, record.body);
}

/** The same count for any text a memory stands for, such as a fact it superseded. */
export function sharedInformativeWordCountInText(
  queryText: string | undefined,
  text: string,
): number {
  return countSharedTopicWords(queryText, text, FUNCTION_WORDS);
}

function countSharedTopicWords(
  queryText: string | undefined,
  text: string,
  functionWords: ReadonlySet<string>,
): number {
  if (queryText === undefined || queryText === "") return 0;
  const recordWords = informativeWords(text, functionWords);
  if (recordWords.length === 0) return 0;
  return informativeWords(queryText, functionWords).filter((word) =>
    recordWords.some((recordWord) => sameMemoryWord(word, recordWord)),
  ).length;
}

/** The strict Coding recall floor also accepts explicit, whole short technical terms. */
export function sharedCodingInformativeWordCountInText(
  queryText: string | undefined,
  text: string,
): number {
  if (queryText === undefined || queryText.length === 0) return 0;
  const normalCount = countSharedTopicWords(queryText, text, CODING_FUNCTION_WORDS);
  const queryTerms = shortCodingTerms(queryText);
  if (queryTerms.size === 0) return normalCount;
  const recordTerms = shortCodingTerms(text);
  return normalCount + [...queryTerms].filter((term) => recordTerms.has(term)).length;
}
