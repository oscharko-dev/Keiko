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
// One rule decides every mention: a written name is its topic, and evidence of another reading
// withholds it. There are four other readings: an interface label, a literal quotation, a different
// meaning (another expansion of the same letters, another quoted one, or the board game), and "Go" as
// a verb. Only words that belong to the name are evidence: the phrase it heads, the action it is the
// operand of, or the words that define it. "Go is a board game" is evidence, "Go supports game
// development" and "CI checks icon sizes" are not. An unrecognized wording is no reason to lose a
// topic. A stated other meaning holds for the whole text, except for a mention with its own technical
// proof. "Go" needs positive evidence of a name wherever a verb can stand.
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
// Markdown emphasis says nothing about the role of a word.
const EMPHASIS_MARKS = /\*+|(?<![\p{L}\p{N}_])_{1,3}(?=\p{L})|(?<=\p{L})_{1,3}(?![\p{L}\p{N}_])/gu;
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
    "button buttons caption captions checkbox dropdown icon icons indicator label labels menu option " +
      "screen tab toggle toolbar " +
      "beschreibung beschriftung knopf schaltfläche schaltflächen symbol umschaltung werkzeugleiste",
  ),
);
// The other established meaning of the language's name.
const BOARD_GAME_WORDS = new Set(tokenize("game games brettspiel brettspiele spiel spiele"));
const PLAY_FORMS = new Set(
  tokenize("play plays played playing spielen spielst spielt spielte spielten gespielt"),
);
// Directly before the name these words say that it is played.
const PLAYED_NAME_CUES = new Set([...BOARD_GAME_WORDS, ...PLAY_FORMS]);
const GERMAN_PLAY_FORMS = new Set(tokenize("spielen gespielt"));
const APPROVAL_ARTICLES: ReadonlySet<string> = new Set("a the ein das".split(" "));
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
// "Clicking CI" and "pressed Go" name the operand directly.
const OPERAND_ACTIONS = new Set([
  ...INTERFACE_ACTIONS,
  ...tokenize("clicking clicked tapping tapped pressing pressed geklickt getippt gedrückt"),
]);
const TOPIC_ROLES: ReadonlySet<string> = new Set(["as", "als"]);
// "means X" gives a name a meaning; "is X" and "as X" describe what it names.
const MEANING_LINKS: ReadonlySet<string> = new Set(["means", "bedeutet", "heisst"]);
const DEFINITION_LINKS: ReadonlySet<string> = new Set([
  "is",
  "ist",
  "was",
  "war",
  ...MEANING_LINKS,
]);
const ALTERNATIVE_LINKS: ReadonlySet<string> = new Set(["or", "oder"]);
const COORDINATORS: ReadonlySet<string> = new Set([...ALTERNATIVE_LINKS, "and", "und"]);
const DESCRIPTION_LINKS: ReadonlySet<string> = new Set([
  ...TOPIC_ROLES,
  ...DEFINITION_LINKS,
  ..."has supports uses hat nutzt".split(" "),
]);
const DESCRIPTION_MODIFIERS: ReadonlySet<string> = new Set(
  "a an the our its very sehr ein eine einen unser unsere widely used statically typed dedicated isolated main".split(
    " ",
  ),
);
// An imperative is never followed by a finite verb, so the word before one is a name. A finite verb
// is an auxiliary or carries an inflected ending. Plural nouns share the English one, and they follow
// only a name as well. Adverbs with such an ending do follow the verb.
// Words that open a request. Directly after one of them "Go" starts a clause, as at a sentence start.
const CLAUSE_CONDITIONS: ReadonlySet<string> = new Set(
  "if when while once after before until unless wenn während sobald falls nachdem bevor".split(" "),
);
// "Fix the lint and Go celebrate" joins two requests. "Use python and Go" names two objects.
const QUESTION_WORDS: ReadonlySet<string> = new Set(
  "what how why when where who which was wie warum wann wo wer".split(" "),
);
const EXECUTION_COMPOUNDS = new Set(
  tokenize("build config yaml job jobs pipeline pipelines runner runners server servers"),
);
// After a stated other meaning a technical word proves the name only where it is attached to it.
const PLATFORM = "(?:github|gitlab|jenkins|docker|kubernetes|azure devops|circleci)";
// Only words without an everyday sense: an interview has a script, and a brand has an image.
const MACHINERY = `(?:${PLATFORM}(?: image| container| workflow| pipeline)?|server|runner|cluster|linter)s?`;
const SOFTWARE = String.raw`(?:${PLATFORM} \S+|build|binary|binaries|artifact|deployment|commit|pull request|linter|server|runner|cluster)s?`;
const DETERMINER =
  "(?:(?:the|our|an?|every|all|each|den|die|das|einen?|unsere?n?|der|unserem|unserer) )?";
const PLACE = `(?:in|on|via|inside|auf) ${DETERMINER}`;
// "CI in GitHub Actions", "CI, which runs on Jenkins", "CI in Docker is slow", "CI triggers builds"
const PROOFS_AFTER: readonly RegExp[] = [
  `${PLACE}github actions `,
  `(?:(?:which|that) )?(?:fails?|failing|runs?|running|works?) ${PLACE}${PLATFORM} `,
  `(?:(?:der|die|das) )?${PLACE}${PLATFORM} (?:is )?(?:slow|red|green|broken|fails?|lauft|fehl) `,
  `(?:uses?|needs?|requires?|nutzt|braucht) ${DETERMINER}${PLATFORM} `,
  `(?:builds?|triggers?|compiles?|deploys?|tests?|runs?|starts?|executes?|lints?|baut|testet|startet) ${DETERMINER}${SOFTWARE} `,
].map((pattern) => new RegExp(`^${pattern}`, "u"));
// "Which server runs CI?"
const PROOF_BEFORE = new RegExp(
  `(?:^| )${MACHINERY} (?:runs?|hosts?|executes?|triggers?|starts?|lauft|startet) (?:in )?${DETERMINER}$`,
  "u",
);
// "How do we configure CI?", "Which runner does CI use?", "Warum startet CI den Build nicht?"
const PROOFS_AROUND: readonly (readonly [RegExp, RegExp])[] = [
  [
    new RegExp(
      `(?:^| )(?:configure|configured|configures|konfigurieren|konfiguriert) (?:wir |ich )?${DETERMINER}$`,
      "u",
    ),
    /^(?:$|(?:in|on|for|with|to|and|or|via|now|here|fur|auf|mit|und) )/u,
  ],
  [
    new RegExp(`(?:^| )${MACHINERY} (?:does|do|did|can|should) ${DETERMINER}$`, "u"),
    /^(?:use|run|need|trigger|start) /u,
  ],
  [
    new RegExp(`(?:^| )(?:startet|baut|testet|triggert) ${DETERMINER}$`, "u"),
    new RegExp(`^${DETERMINER}${SOFTWARE} `, "u"),
  ],
];
const RELATIVE_PRONOUNS: ReadonlySet<string> = new Set("which that der die das".split(" "));
const MAX_ATTACHED_WORDS = 7;
// An expansion explains an unknown quotation only if its sentence contrasts nothing.
const CONTRAST_WORDS: ReadonlySet<string> = new Set(
  (
    "not t never no nothing nobody none neither nor unlike instead rather wrong else cannot " +
    "other others different unrelated irrelevant contrary anything ignore off forget hardly false " +
    "misreading mistake misunderstanding old elsewhere excluded " +
    "keineswegs keinesfalls mitnichten vergiss alte irrtum ausser " +
    "nicht kein keine keinen keiner nichts nie niemals statt anstatt anders falsch falsche"
  ).split(" "),
);
// These sentences contrast something else than the meaning.
const HARMLESS_CONTRASTS: readonly RegExp[] = [
  /(?:^| )(?:not|nicht) (?:only|just|nur) /gu,
  /(?:^| )(?:never|not|t) (?:skip|disable|remove|stop|break) /gu,
  /(?:^| )(?:never|not|t) (?:block|bypass|worry|forget|sure) /gu,
  /(?:^| )(?:problem|reason|cause|issue|bottleneck) (?:is|was) not /gu,
  /(?:^| )(?:problem|grund|ursache) (?:ist|war) nicht /gu,
  /(?:^| )(?:not|never|t) (?:slow|fast|optional|skipped|red|green) /gu,
  /(?:^| )(?:not|t) (?:stable|broken|ready|running|working) /gu,
  /(?:^| )nicht (?:schnell|langsam|rot|stabil) /gu,
  /(?:^| )(?:not|t) mean (?=(?:less|more|fewer|that) )/gu,
  /(?:^| )(?:not|t) intended to (?=(?:replace|be) )/gu,
  /(?:^| )it is not (?:our|the) (?=that )/gu,
  /(?:^| )(?:why|warum) (?:is|isn) (?:t|not) /gu,
];
const STATED_MEANING = /^(?:is|was) (?:exactly )?what (?:we|i) (?:mean|meant) /u;
// "cannot merge without continuous integration"
const NEEDED_BEFORE = /(?:^| )(?:without|ohne) (?:(?:an?|the|our|eine|die) )?$/u;
// "not a signal but continuous integration", while "But continuous integration is not …" opens
const CORRECTED_BEFORE =
  /(?:^| )(?:but|sondern) (?:(?:about|um) )?(?:(?:an?|the|our|eine|die) )?$/u;
const NEGATIONS: ReadonlySet<string> = new Set("not t no nicht kein keine keinen".split(" "));
// "continuous integration, not delivery"
const AFFIRMED_AFTER: readonly RegExp[] = [
  STATED_MEANING,
  /^(?:is meant |ist gemeint )?(?:not|nicht|rather than) (?!(?:meant|gemeint|the|what|relevant) )/u,
];
const DENYING_ANSWERS: readonly RegExp[] = [
  /^(?:no|nein|not|nope) /u,
  /^(?:that|this|it) (?:is|s|isn) (?:not|t) (?:what|it|the|our|meant) /u,
  /^das (?:ist|war) nicht (?:was|gemeint|der|die) /u,
];
const MAX_ANSWER_WORDS = 3;
const DENIED_READING =
  /(?:^| )(?:not|t|never) (?:read|treat|take|interpret|understand|see|think of) $/u;
const MEANING_QUESTIONS: ReadonlySet<string> = new Set(
  "is are heisst bedeutet steht ist".split(" "),
);
const MAX_CONTRAST_WORDS = 40;
// A tool call is a name if the command and its arguments have a verb of their own.
const TOOL_SUBCOMMANDS: ReadonlySet<string> = new Set(
  (
    "build clean doc env fix fmt generate get install list mod run telemetry test tool version " +
    "vet work"
  ).split(" "),
);
const TOOL_OWN_WORDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["work", new Set(["sync", "init", "use"])],
  ["tool", new Set(["cover", "trace", "pprof"])],
  ["telemetry", new Set(["on", "off"])],
]);
// These cannot be the plural noun of a request, such as "Go fix crashes" or "Go install updates".
const TOOL_VERBS: ReadonlySet<string> = new Set(
  (
    "is was has must should can fails failed takes took ist writes rewrites creates explains " +
    "removes adds requires produces resolves"
  ).split(" "),
);
const TOOL_ARGUMENT_VERBS: ReadonlySet<string> = new Set([
  ...TOOL_VERBS,
  ..."crashes passes works hangs runs prints reports shows returns starts updates needs uses".split(
    " ",
  ),
]);
const OBJECTLESS_COMMANDS: ReadonlySet<string> = new Set(["env", "version", "telemetry"]);
// Only the Go tool takes "./...", a module command or a capitalized environment variable.
const TOOL_ONLY: readonly RegExp[] = [
  /^\s+mod (?:download|edit|graph|init|tidy|vendor|verify|why)(?!\p{L})(?! (?:the|it|our|my|this|that|these|those|a) )/u,
  /^\s+env (?:-\S+ ){0,2}C?GO\p{Lu}/u,
];
const TOOL_COMMAND =
  /^Go (?:build|clean|doc|env|fix|fmt|generate|get|install|list|mod|run|test|tool|version|vet|work)(?![\p{L}\p{N}])/u;
const MAX_INVOCATION = 120;
const TIME_PREPOSITIONS: ReadonlySet<string> = new Set("after before until".split(" "));
// "Status: Go" is an approval, "Backend language: Go" is a name.
const APPROVAL_KEYS: ReadonlySet<string> = new Set(
  "status decision answer verdict vote result entscheidung antwort ergebnis".split(" "),
);
// What belongs to a language: "Go code breaks", "the rust and Go services".
const LANGUAGE_NOUNS: ReadonlySet<string> = new Set(
  (
    "api binary binaries code compiler dependencies generics module modules package packages " +
    "routine routines runtime setup service services tooling toolchain version versions worker workers"
  ).split(" "),
);
const REQUEST_VERBS: ReadonlySet<string> = new Set(
  (
    "fix run test build merge push commit rebase deploy finish wait stop start clean format lint " +
    "install open close update remove delete add revert restart refactor rename"
  ).split(" "),
);
const OBJECT_REQUESTS: ReadonlySet<string> = new Set(
  "use compare explain describe define inspect prefer show like".split(" "),
);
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
    "to live ahead back through over check fix see look find get make read update remove delete add " +
    "ask tell verify inspect review try refactor rename investigate ensure confirm resolve repair " +
    "replace write create show explain search"
  ).split(" "),
);
const OBJECT_PRONOUNS: ReadonlySet<string> = new Set("it them that those these".split(" "));
const FINITE_AUXILIARIES: ReadonlySet<string> = new Set(
  (
    "is are was were has have had can could does did will would should " +
    "ist sind war waren hat haben hatte hatten kann konnen konnte konnten wird werden wurde wurden " +
    "soll sollen sollte sollten must might shall cannot muss mussen darf durfen isn aren wasn"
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
const APPROVAL_SOURCES: ReadonlySet<string> = new Set("from von vom".split(" "));
const CHOICE_SCOPES: ReadonlySet<string> = new Set("by for in at fur bei".split(" "));
const PAST_FORMS: ReadonlySet<string> = new Set(
  "won broke went took fell got lost came".split(" "),
);
// "@bot Go check it" and "Hey @alice-smith, Go check it" address someone first.
const ADDRESS =
  /^\s*(?:(?:hey|hi|hello|hallo|ok|okay|please|bitte|thanks)\s+)?@[\p{L}\p{N}][\p{L}\p{N}/._-]{0,80},?\s+$/iu;
const MAX_ADDRESS = 120;
const PAIR_DETERMINERS: ReadonlySet<string> = new Set("our unser unsere die".split(" "));
const PLACE_LINKS: ReadonlySet<string> = new Set("on in from auf im".split(" "));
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
// Elements that show the name as their text. An option or a screen is something else as well.
const TEXT_CARRIERS = new Set([...CAPTION_WORDS, ...tokenize("checkbox icon menu tab toggle")]);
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
  "here there now today currently too once first again hier dort jetzt heute derzeit auch".split(
    " ",
  ),
);
const DESCRIPTION_ADVERBS: ReadonlySet<string> = new Set([
  ...PHRASE_ADVERBS,
  ...(
    "just only simply really actually also still always usually normally typically should must will " +
    "which nur bloss einfach eigentlich immer normalerweise"
  ).split(" "),
]);
// Every wording that defines a name, read from the words after it. Scope and adverbs can come first:
// "CI in these notes means", "CI steht hier für", "By CI we mean".
const ADVERB_PATTERN = `(?:(?:${[...DESCRIPTION_ADVERBS].join("|")}) )*`;
const DEFINITION_PATTERN = new RegExp(
  "^" +
    ADVERB_PATTERN +
    String.raw`(?:(?:in|within|at|bei|im|fur|for|with) (?:\S+ ){1,3}?)?` +
    ADVERB_PATTERN +
    "(?:is used )?(?:(?:to|as|als) )?" +
    "(?:means?|say|meant|meaning|refer to|bedeute[nt]|heisst|meint|bezeichnet|denotes|abbreviates|aka|refers to|" +
    "(?:we|i|you|they) (?:mean|meant)|meinen wir|meine ich|verstehen wir|" +
    `stands ${ADVERB_PATTERN}for|steht ${ADVERB_PATTERN}fur|` +
    `(?:(?:is|ist) ${ADVERB_PATTERN})?(?:(?:the|an?|our|die|das|eine?|unsere?) )?` +
    "(?:short|shorthand|abbreviation|acronym|kurz|kurzform|abkurzung|kurzel) (?:for|of|fur|von)) " +
    ADVERB_PATTERN +
    "(?:bei uns )?",
  "u",
);
const DEFINITION_WORDS = 12;
// A label says the name: "the button labelled CI", "Auf dem Button steht CI".
const ACTION_LINKS: ReadonlySet<string> = new Set("then next dann danach".split(" "));
const CAPTION_VERBS: ReadonlySet<string> = new Set(
  "be say says said reads labelled labeled called named titled steht lautet namens".split(" "),
);
const INTERFACE_NAMES: ReadonlySet<string> = new Set(["UI", "UX"]);
const CAPTION_FILLERS: ReadonlySet<string> = new Set("text name should must will can".split(" "));
const CALLING_VERBS: ReadonlySet<string> = new Set("call calls nennen nennt".split(" "));
const NAMING_PREFIXES: ReadonlySet<string> = new Set(
  "aka short kurz abbreviated abgekurzt called genannt".split(" "),
);
const SPEAKERS: ReadonlySet<string> = new Set("i you we they let us".split(" "));
// Only a verb forms these compounds: "the Go-Live", "a go-ahead".
const COMPARISON_LINKS: ReadonlySet<string> = new Set("vs versus".split(" "));
const READY_WORDS: ReadonlySet<string> = new Set("good ready set".split(" "));
const SUPPORT_VERBS: ReadonlySet<string> = new Set("do does did".split(" "));
const VERB_COMPOUNDS: ReadonlySet<string> = new Set("live to ahead no getter around".split(" "));
const NEGATED_ARTICLES: ReadonlySet<string> = new Set("no kein keine".split(" "));
const MODAL_ADVERBS: ReadonlySet<string> = new Set(
  "never still only often rarely usually always just now also currently immer nie noch nur oft selten meist".split(
    " ",
  ),
);
const NON_LATIN_LETTER = /[^\P{L}\p{Script=Latin}]/u;
const PROJECT_DETERMINERS: ReadonlySet<string> = new Set(
  "this the our dieses dem diesem unser".split(" "),
);
const SHORT_TOPIC_QUOTES: ReadonlyMap<string, string> = new Map([
  ["`", "`"],
  ["'", "'"],
  ['"', '"”'],
  ["“", "”“"],
  ["‚", "‘’"],
  ["„", '“”"'],
  ["‘", "’"],
]);

interface CodingQuotation {
  readonly start: number;
  readonly end: number;
  readonly content: string | undefined;
}

/**
 * An inch sign follows a digit, the apostrophe of "the '90s" stands before one, and a word-ending
 * apostrophe is possessive.
 */
function isOpeningMark(text: string, start: number): boolean {
  if (text[start] === '"')
    return !/^\d"(?!\p{L})/u.test(text.slice(Math.max(0, start - 1), start + 3));
  if (/^['’]\d0s/u.test(text.slice(start, start + 4))) return false;
  return (
    text[start] !== "'" || !/[\p{L}\p{M}\p{N}_]$/u.test(text.slice(Math.max(0, start - 2), start))
  );
}

const MAX_QUOTATION_LOOKAHEAD = 200;

/** „Build" may close with a straight mark, unless its own closing mark still follows. */
function closingMarks(text: string, start: number): string | undefined {
  const mark = text.charAt(start);
  const closing = SHORT_TOPIC_QUOTES.get(mark);
  if (mark !== "„" || closing === undefined) return closing;
  const ahead = text.slice(start + 1, start + MAX_QUOTATION_LOOKAHEAD);
  return /^[^„.!?\n]*[“”]/u.test(ahead) ? "“”" : closing;
}

/** Whether the mark closes the quotation instead of standing inside a word. */
function isClosingMark(text: string, start: number, closing: string): boolean {
  const mark = text.charAt(start);
  if (!closing.includes(mark)) return false;
  return !/['’]/u.test(mark) || !/^[\p{L}\p{M}\p{N}_]/u.test(text.slice(start + 1, start + 3));
}

function codingQuotations(text: string): CodingQuotation[] {
  const quotations: CodingQuotation[] = [];
  let opening: { readonly start: number; readonly closing: string } | undefined;
  for (const match of text.matchAll(/['"“”„‚‘’`]/gu)) {
    const start = match.index;
    if (opening === undefined) {
      const closing = isOpeningMark(text, start) ? closingMarks(text, start) : undefined;
      if (closing !== undefined) opening = { start, closing };
    } else if (isClosingMark(text, start, opening.closing)) {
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
  readonly isQuestion: boolean;
  /** Whether "when" or "if" opens this part of the sentence. */
  readonly isConditional: boolean;
}

function* codingContexts(text: string): Iterable<CodingContext> {
  const quotations = codingQuotations(text);
  let offset = 0;
  let firstQuote = 0;
  let quoteIndex = 0;
  let isConditional = false;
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
      isQuestion: boundary[0] === "?",
      isConditional,
    };
    isConditional = CLAUSE_CONDITIONS.has(boundary[0].toLowerCase());
    offset = boundary.index + boundary[0].length;
    firstQuote = quoteIndex;
  }
  yield {
    text: text.slice(offset),
    offset,
    quotations: quotations.slice(firstQuote),
    isQuestion: false,
    isConditional,
  };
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
  readonly isQuestion: boolean;
  /** Whether an interface action before the name is still open, so that the name can be its operand. */
  readonly isActionOpen: boolean;
  readonly isConditional: boolean;
  /** The first word of the clause that ends before the name. */
  readonly clauseStart: number;
  /** Whether the words before the role define the name ("means", "is short for"). */
  readonly defines?: boolean;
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
  if (matchesCodingWord(words, cueIndex, OPERAND_ACTIONS)) return true;
  return (
    INTERFACE_LINKS.has(codingWord(words, cueIndex)) &&
    areAdjacentWords(sentence, words[cueIndex - 1], words[cueIndex]) &&
    matchesCodingWord(words, cueIndex - 1, OPERAND_ACTIONS)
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

/** The role after any definitional wording, wherever it starts in the clause after the name. */
function definedRole(mention: CodingMention): CodingMention | undefined {
  const { sentence, words, next, end } = mention;
  // "What does CI mean during migrations?" asks for the meaning.
  if (isAskedSubject(mention)) return undefined;
  const spoken = words
    .slice(next, next + DEFINITION_WORDS)
    .map((_, offset) => `${codingWord(words, next + offset)} `)
    .join("");
  const match = DEFINITION_PATTERN.exec(spoken);
  if (match === null) return undefined;
  const tail = next + match[0].trim().split(/\s+/u).length;
  const last = words[tail - 1];
  if (last === undefined || /[:=?]/u.test(sentence.slice(end, last.index))) return undefined;
  return { ...topicTail(mention, tail), defines: true };
}

/** "CI is just a button": the description starts after the adverb. */
function skipRoleAdverbs(role: CodingMention): CodingMention {
  let { next } = role;
  while (
    DESCRIPTION_ADVERBS.has(codingWord(role.words, next)) &&
    areAdjacentWords(role.sentence, role.words[next], role.words[next + 1])
  )
    next += 1;
  return next === role.next ? role : topicTail(role, next);
}

function attachedRoleDescription(mention: CodingMention): CodingMention | undefined {
  return definedRole(mention) ?? linkedRoleDescription(mention) ?? adverbialRole(mention);
}

/** "Go now is a game" */
function adverbialRole(mention: CodingMention): CodingMention | undefined {
  const { words, next } = mention;
  if (!DESCRIPTION_ADVERBS.has(codingWord(words, next))) return undefined;
  return DEFINITION_LINKS.has(codingWord(words, next + 1))
    ? topicTail(mention, next + 2)
    : undefined;
}

function linkedRoleDescription(mention: CodingMention): CodingMention | undefined {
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

/** "CI is no button" denies the description. */
function isDenied(mention: CodingMention, start: number): boolean {
  return NEGATED_ARTICLES.has(codingWord(mention.words, start));
}

/** Whether the phrase that starts here calls its subject by one of these nouns. */
function describesAs(
  mention: CodingMention,
  start: number,
  nouns: readonly ReadonlySet<string>[],
): boolean {
  if (isDenied(mention, start)) return false;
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
    // "data base" and "Type Script" are spellings of the one word.
    if (expected.length === 1 && wording.slice(0, 2).join("") === definition) return true;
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
  if (spellsName(spelling, wording)) return !isParaphrase(spelling, wording);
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

function sharedPrefixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && a[length] === b[length]) length += 1;
  return length;
}

// Long enough to tell "integrating" from "integrity" beside "integration".
const MIN_SHARED_STEM = 7;
const MAX_EXPANSION_WORDS = 4;

/**
 * "CI means continually integrating changes" states the usual meaning. Every word that spells
 * the name needs the stem of its counterpart; one different word is another meaning.
 */
function isParaphrase(spelling: string, wording: readonly string[]): boolean {
  return (CANONICAL_DEFINITIONS.get(spelling) ?? []).some((definition) => {
    const expected = definition.split(" ");
    return (
      expected.length === spelling.length &&
      expected.every((word, index) => {
        const stated = wording[index] ?? "";
        return sameMemoryWord(stated, word) || sharedPrefixLength(stated, word) >= MIN_SHARED_STEM;
      })
    );
  });
}

/** Whether other words than the established ones spell the name. Any other wording is neutral. */
function spellsOtherMeaning(spelling: string, expansion: readonly string[]): boolean {
  return (
    spellsName(spelling, expansion) &&
    !isEstablishedExpansion(spelling, expansion) &&
    !isParaphrase(spelling, expansion)
  );
}

function isOtherExpansion(role: CodingMention): boolean {
  const spelling = role.words[role.index]?.[0] ?? "";
  return spellsOtherMeaning(spelling, expansionWords(role, spelling.length));
}

/**
 * "CI (customer interview)" and 'CI = "customer interview"'. A colon or a dash is no definition:
 * "CI: cache invalidation" is a heading.
 */
function hasOtherGlossAfter(mention: CodingMention): boolean {
  const { sentence, words, next, end } = mention;
  const following = words[next];
  if (following === undefined) return false;
  const gap = sentence.slice(end, following.index);
  return /^\s*(?:[([]|==?)\s*["'“„‘`]?$/u.test(gap) && isOtherExpansion(mention);
}

/** Where the wording before the name ends, if a bracket or a naming word joins the two. */
function glossBoundary({ sentence, words, index, start }: CodingMention): number | undefined {
  if (/^["'”“’`]?\s*\(["'“„‘`]?$/u.test(sentence.slice(endOfPrevious(words, index), start)))
    return index;
  let boundary = TOPIC_ROLES.has(codingWord(words, index - 1)) ? index - 1 : index;
  const naming = codingWord(words, boundary - 1);
  if (ALTERNATIVE_LINKS.has(naming)) {
    // "customer interview, or CI" renames; "Rust or CI" does not.
    return /[,(]/u.test(gapBefore(sentence, words, boundary - 1)) ? boundary - 1 : undefined;
  }
  if (!NAMING_PREFIXES.has(naming)) return undefined;
  boundary -= 1;
  return DEFINITION_LINKS.has(codingWord(words, boundary - 1)) ? boundary - 1 : boundary;
}

function endOfPrevious(words: CodingWords, index: number): number {
  const previous = words[index - 1];
  return previous === undefined ? 0 : endOfWord(previous);
}

/** "customer interview (CI)", "customer interview, kurz CI" and "we call our customer interview CI" */
function hasOtherGlossBefore(mention: CodingMention, spelling: string): boolean {
  const { sentence, words, index } = mention;
  const called = [1, 2].some((distance) =>
    CALLING_VERBS.has(codingWord(words, index - spelling.length - distance)),
  );
  const boundary = glossBoundary(mention) ?? (called ? index : undefined);
  if (boundary === undefined || boundary < spelling.length) return false;
  const first = boundary - spelling.length;
  // "code, images, or CI" is a list.
  const stated = sentence.slice(words[first]?.index, endOfPrevious(words, boundary));
  if (/[,;]/u.test(stated)) return false;
  const expansion = words
    .slice(first, boundary)
    .map((_, offset) => codingWord(words, first + offset));
  return (
    !hasVocabulary(DESCRIPTION_END_WORDS, expansion) && spellsOtherMeaning(spelling, expansion)
  );
}

/** Whether the words beside the name spell it out with another meaning. */
function hasOtherGloss(mention: CodingMention, spelling: string): boolean {
  return (
    CANONICAL_DEFINITIONS.has(spelling) &&
    (hasOtherGlossAfter(mention) || hasOtherGlossBefore(mention, spelling))
  );
}

/** "Our continuous integration (CI) is slow" proves the usual meaning for this mention. */
function hasEstablishedGloss(mention: CodingMention, spelling: string): boolean {
  const { sentence, words, index, start } = mention;
  const last = words[index - 1];
  if (last === undefined || !/^\s*\($/u.test(sentence.slice(endOfWord(last), start))) return false;
  const first = Math.max(0, index - MAX_EXPANSION_WORDS);
  return isEstablishedExpansion(
    spelling,
    words.slice(first, index).map((_, offset) => codingWord(words, first + offset)),
  );
}

/** Whether an attached role gives the name a meaning of its own, such as "customer interview". */
function hasOtherDefinition(role: CodingMention): boolean {
  const { sentence, words, next, end } = role;
  const first = words[next];
  const gap = first === undefined ? "" : sentence.slice(end, first.index);
  const quote = role.quotations.get(end + gap.length - gap.trimStart().length);
  const link = codingWord(words, next - 1);
  const defines = role.defines === true || MEANING_LINKS.has(link) || /^f[ou]r$/u.test(link);
  if (quote === undefined) return defines && isOtherExpansion(role);
  // "CI is "flaky"" describes it. Only a wording that spells the name defines it there.
  return defines ? isOtherQuotation(role, quote.content) : isOtherExpansion(role);
}

function isFiniteVerb(written: string): boolean {
  if (FINITE_AUXILIARIES.has(normalizeMemoryText(written))) return true;
  // Capitals say nothing about the role: "Go Check Prettier" is the same command.
  const word = written.toLowerCase();
  if (word.length <= 3 || VERB_ADVERBS.has(word)) return false;
  // A German stem change ("läuft", "fällt") marks the third person as well.
  return INFLECTED_ENDING.test(word) || (word.endsWith("t") && /[äöü]/u.test(word));
}

/** "Go: error handling rules" is a heading; "Go: fix the tests" and "Go: celebrate" are not. */
function isHeading(mention: CodingMention, gap: string): boolean {
  if (/^\s+[-—–]\s+$/u.test(gap)) return isFunctionStart(mention);
  if (!/^\s*:\s*$/u.test(gap) || precedesCommandVerb(mention)) return false;
  return !opensRequest(mention) && (namesSubject(mention) || isFunctionStart(mention));
}

/** "Go: lint rules" is a heading too, but "Go: install Prettier" and "Go: run prettier" are not. */
function opensRequest({ words, next }: CodingMention): boolean {
  const word = codingWord(words, next);
  const object = words[next + 1]?.[0] ?? "";
  return word === "run" || (REQUEST_VERBS.has(word) && /^\p{Lu}/u.test(object));
}

/** "Go: naming" and "Go: versions" name a subject, "Go: celebrate" does not. */
function namesSubject({ words, next }: CodingMention): boolean {
  return words.length - next > 1 || /(?:ing|[^s]s)$/u.test(codingWord(words, next));
}

/** A command continues with its verb; a description, relative clause or second name does not. */
function isDescribedName(mention: CodingMention, gap: string): boolean {
  const { words, next } = mention;
  const following = codingWord(words, next);
  return (
    /^\s*\(\s*$/u.test(gap) ||
    isHeading(mention, gap) ||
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

/**
 * Whether a request can start at the name, so that "Go" would be its verb. The clause before it
 * decides: a condition, a request or a finished statement can be followed by one. "We use python and
 * Go" and "For new services, Go" cannot.
 */
function canStartClause(mention: CodingMention): boolean {
  const { sentence, words, index, start } = mention;
  const previous = words[index - 1];
  if (previous === undefined || isAddressed(mention)) return true;
  // "As expected, Go won"
  if (PAST_FORMS.has(codingWord(words, mention.next))) return false;
  if (sentence.slice(endOfWord(previous), start).includes(",")) {
    return (
      endsInRequest(mention) ||
      followsCondition(mention) ||
      followsRequest(mention) ||
      followsStatement(mention)
    );
  }
  if (!COORDINATORS.has(codingWord(words, index - 1))) return followsSpeaker(mention);
  return words[mention.next] !== undefined && followsRequest(mention);
}

function isAddressed({ sentence, start }: CodingMention): boolean {
  return start <= MAX_ADDRESS && ADDRESS.test(sentence.slice(0, start));
}

const MAX_TIME_WORDS = 3;

/** "If the build passes, Go", "With Prettier passing, Go" */
function followsCondition(mention: CodingMention): boolean {
  const { words, index, clauseStart, isConditional } = mention;
  const first = codingWord(words, clauseStart);
  // "After the migration, Go code lives there" names a time, which no request needs to follow.
  const isTime = TIME_PREPOSITIONS.has(first) && index - clauseStart <= MAX_TIME_WORDS;
  if (isTime) return OBJECT_PRONOUNS.has(codingWord(words, clauseStart + 1));
  if (isConditional || CLAUSE_CONDITIONS.has(first)) return true;
  if (CLAUSE_CONDITIONS.has(codingWord(words, 0))) return true;
  return first === "with" && codingWord(words, index - 1).endsWith("ing");
}

/** "Fix the lint and Go", "Squash the commits and Go" */
function followsRequest({ words, index, clauseStart }: CodingMention): boolean {
  let first = clauseStart;
  while (first < index && CLAUSE_LEAD_INS.has(codingWord(words, first))) first += 1;
  // "Docker and Go" has no object, so the first word is the other name.
  if (index - first < 3) return false;
  const verb = codingWord(words, first);
  if (REQUEST_VERBS.has(verb)) return true;
  const object = codingWord(words, first + 1);
  return (
    !FUNCTION_WORDS.has(verb) &&
    !OBJECT_REQUESTS.has(verb) &&
    !TIME_PREPOSITIONS.has(verb) &&
    !TOPIC_SCOPE_LINKS.has(verb) &&
    (DIRECT_DETERMINERS.has(object) || OBJECT_PRONOUNS.has(object))
  );
}

/** "All good, Go deploy." and "Alles klar, Go!" end with the request. */
function endsInRequest({ words, next, isQuestion, clauseStart }: CodingMention): boolean {
  // "For CLI tools, Go." and "By default, Go." name the choice.
  if (CHOICE_SCOPES.has(codingWord(words, clauseStart))) return false;
  return !isQuestion && words.length - next < 2;
}

const MAX_STATEMENT_WORDS = 16;

/** "Tests are green, Go" */
function followsStatement({ words, index, next, clauseStart }: CodingMention): boolean {
  // "For our services, Go" starts with a scope and states nothing yet.
  if (TOPIC_SCOPE_LINKS.has(codingWord(words, clauseStart))) return false;
  const first = Math.max(clauseStart, index - MAX_STATEMENT_WORDS);
  const statement = words.slice(first, index).map(([word]) => word);
  // "We use Python for scripts, Go for services" repeats the pattern with the next name.
  const link = codingWord(words, next);
  if (TOPIC_SCOPE_LINKS.has(link) && statement.includes(link)) return false;
  return statement.some((word) => isFiniteVerb(word));
}

/** "You can Go", "let's Go" */
function followsSpeaker({ words, index }: CodingMention): boolean {
  const word = codingWord(words, index - 1);
  const before = codingWord(words, index - 2);
  if (word === "s") return before === "let";
  if (word === "us") return before === "let";
  // "Don't Go overboard"
  if (word === "t") return before === "don" || before === "didn";
  if (word === "let") return false;
  // "How did it Go?"
  if (word === "it") return SUPPORT_VERBS.has(before);
  return SPEAKERS.has(word) || (SPEAKERS.has(before) && FINITE_AUXILIARIES.has(word));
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
  if (OBJECT_PRONOUNS.has(object) && verb === "for") return true;
  return isContentVerb(verb) && startsObject(object);
}

function isContentVerb(word: string): boolean {
  return (
    !FUNCTION_WORDS.has(word) &&
    !PHRASE_START_WORDS.has(word) &&
    !TOPIC_SCOPE_LINKS.has(word) &&
    !isFiniteVerb(word)
  );
}

function startsObject(word: string): boolean {
  return DIRECT_DETERMINERS.has(word) || PROJECT_DETERMINERS.has(word) || OBJECT_PRONOUNS.has(word);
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

/** "Rust, Go and Python", "postgres, Go, redis" and "Our stack: Go, Rust" list the name with others. */
function isListItem(mention: CodingMention): boolean {
  const { sentence, words, index, start, clauseStart } = mention;
  const previous = words[index - 1];
  if (previous === undefined) return false;
  const gap = sentence.slice(endOfWord(previous), start);
  const isValue = /^\s*:\s+$/u.test(gap) && !APPROVAL_KEYS.has(codingWord(words, index - 1));
  // The item before is one word, or it ends with a name: "We use Rust, Go."
  const isFollower =
    gap.includes(",") &&
    !followsLeadIn(mention) &&
    (index - clauseStart === 1 || /^\p{Lu}/u.test(previous[0]));
  return (isValue || isFollower) && continuesList(mention, isValue || /^\p{Lu}/u.test(previous[0]));
}

function continuesList(
  { sentence, words, next, end }: CodingMention,
  endsWithName: boolean,
): boolean {
  const item = COORDINATORS.has(codingWord(words, next)) ? next + 1 : next;
  const following = words[item];
  if (following === undefined) return endsWithName;
  const isJoined = item !== next || sentence.slice(end, following.index).includes(",");
  const after = words[item + 1];
  const isOneWord =
    after === undefined || /[,:]/u.test(sentence.slice(endOfWord(following), after.index));
  return isJoined && (isOneWord || /^\p{Lu}/u.test(following[0]));
}

/** "Rust and Go check types" joins two names although a command verb follows. */
function joinsNames({ words, index }: CodingMention): boolean {
  return (
    COORDINATORS.has(codingWord(words, index - 1)) && /^\p{Lu}/u.test(words[index - 2]?.[0] ?? "")
  );
}

function gapBefore(sentence: string, words: CodingWords, index: number): string {
  const previous = words[index - 1];
  return previous === undefined ? "" : sentence.slice(endOfWord(previous), words[index]?.index);
}

/** Whether the words before the capital show a name. Where a verb can stand they do not. */
function hasNamePosition(mention: CodingMention): boolean {
  const { sentence, words, index, start } = mention;
  const previous = words[index - 1];
  if (isListItem(mention)) return true;
  if (previous === undefined) return false;
  const gap = sentence.slice(endOfWord(previous), start);
  if (!/^,?[\t\p{Zs}]+$/u.test(gap) || followsLeadIn(mention)) return false;
  if (canStartClause(mention)) return false;
  const isBoundary = gap.includes(",") || COORDINATORS.has(codingWord(words, index - 1));
  return !isBoundary || joinsNames(mention) || !precedesCommandVerb(mention);
}

/** "Go version?", "Go 1.22" and "Go-Service" cannot be a request. */
function isNominalStart(mention: CodingMention, following: RegExpExecArray): boolean {
  return hasNominalSuffix(mention, following) || isNominalQuestion(mention);
}

/** "Go version?" asks about a name; a request has a verb that needs none. */
function isNominalQuestion(mention: CodingMention): boolean {
  const { sentence, index, end, isQuestion } = mention;
  return (
    isQuestion &&
    !isFunctionStart(mention) &&
    (index === 0 || followsLeadIn(mention)) &&
    !sentence.slice(end).includes(",") &&
    !precedesCommandVerb(mention)
  );
}

/** "Go what next?" has no noun, while "Go or Rust?" goes on with another name. */
function isFunctionStart({ words, next }: CodingMention): boolean {
  const word = codingWord(words, next);
  return QUESTION_WORDS.has(word);
}

function hasNominalSuffix(mention: CodingMention, following: RegExpExecArray): boolean {
  const { sentence, words, next, end } = mention;
  const gap = sentence.slice(end, following.index);
  // "feature/Go-123" is an identifier.
  if (/^[-‐‑]$/u.test(gap)) return !/^\d/u.test(following[0]);
  if (!/^[\t\p{Zs}]+$/u.test(gap)) return false;
  if (/^\d/u.test(following[0]) || COMPARISON_LINKS.has(codingWord(words, next))) return true;
  // "Go doesn't work": only a finite verb is contracted with "not".
  if (codingWord(words, next + 1) === "t") return following[0].endsWith("n");
  return MODAL_ADVERBS.has(codingWord(words, next)) && isFiniteVerb(words[next + 1]?.[0] ?? "");
}

/** What follows settles these, whatever clause stands before: "Go code", "Go or Rust?", "Go our fallback". */
function isLanguageUse(mention: CodingMention): boolean {
  const { sentence, words, index, next, end, isQuestion } = mention;
  const following = words[next];
  if (following === undefined || !hasHorizontalGap(sentence, end, following.index)) return false;
  const word = codingWord(words, next);
  if (LANGUAGE_NOUNS.has(word)) return !takesObject(codingWord(words, next + 1));
  if (isQuestion && ALTERNATIVE_LINKS.has(word))
    return !precedesCommandVerb(mention) && !followsSpeaker(mention);
  return index > 0 && continuesNamePair(mention, word);
}

/** "Go code it" and "Go package the release" are requests; "Go code that fails" is not. */
function takesObject(word: string): boolean {
  return word !== "that" && startsObject(word);
}

/** "Rust is our default, Go our fallback" and "Install docker and Go on my laptop" */
function continuesNamePair({ words, index, clauseStart }: CodingMention, word: string): boolean {
  if (word === "auch" || word === "too") return true;
  if (PAIR_DETERMINERS.has(word)) {
    const first = Math.max(clauseStart, index - MAX_STATEMENT_WORDS);
    return words.slice(first, index).some(([verb]) => verb === "is" || verb === "ist");
  }
  return COORDINATORS.has(codingWord(words, index - 1)) && PLACE_LINKS.has(word);
}

/** "./cmd/server", "golang.org/x/tools@latest" and "fmt.Println", but not "src/app.ts" */
function isPathArgument(token: string): boolean {
  if (token.startsWith("./") || token.startsWith("../")) return true;
  const file = token.slice(token.lastIndexOf("/") + 1);
  const extension = file.slice(file.lastIndexOf(".") + 1);
  const isOtherFile = token.includes("/") && file.includes(".") && !file.includes("@");
  if (isOtherFile && extension !== "go") return false;
  return /[\p{L}\d][/.@=][\p{L}\d]/u.test(token);
}

/** How many arguments follow the command: flags with their values, paths and its own words. */
function countToolArguments(command: string, tokens: readonly string[]): number {
  const own = TOOL_OWN_WORDS.get(command);
  const takesNames = command === "env" || command === "doc";
  const end = tokens.findIndex((token, index) => {
    const isFlagValue = tokens[index - 1]?.startsWith("-") === true;
    const isName = (isFlagValue || takesNames) && (/^\p{Lu}/u.test(token) || token === "all");
    return !(token.startsWith("-") || isName || own?.has(token) === true || isPathArgument(token));
  });
  return end === -1 ? tokens.length : end;
}

/** "Go env GOPATH prints …" and "Go test fails" state something; "Go install prettier now" asks. */
function isToolInvocation({ sentence, end }: CodingMention): boolean {
  const after = sentence.slice(end, end + MAX_INVOCATION);
  const [gap, command = "", ...tokens] = after.split(/[\t\p{Zs}]+/u);
  if (gap !== "" || !TOOL_SUBCOMMANDS.has(command)) return false;
  if (TOOL_ONLY.some((form) => form.test(after))) return true;
  const count = countToolArguments(command, tokens);
  // The sentence can end at the dots of "./...".
  if (tokens.slice(0, count + 1).some((token) => /\/\.{2,3}$/u.test(token))) return true;
  const word = (tokens[count] ?? "").replace(/[.,!?]{1,3}$/u, "");
  const isStated = count > 0 || OBJECTLESS_COMMANDS.has(command);
  return (isStated ? TOOL_ARGUMENT_VERBS : TOOL_VERBS).has(word);
}

/** Whether the sentence around the capital shows a name, where a verb could not stand. */
function isWrittenName(mention: CodingMention): boolean {
  if (isToolInvocation(mention)) return true;
  if (isLanguageUse(mention) || hasNamePosition(mention) || isListedSubject(mention)) return true;
  const following = mention.words[mention.next];
  if (following === undefined) return mention.isQuestion && !followsSpeaker(mention);
  return isFollowedAsName(mention, following);
}

/** Whether the words after the capital could not follow a verb. */
function isFollowedAsName(mention: CodingMention, following: RegExpExecArray): boolean {
  const { sentence, end } = mention;
  const gap = sentence.slice(end, following.index);
  const possessive = /^['’]$/u.test(gap) && following[0] === "s";
  return (
    possessive ||
    isNominalStart(mention, following) ||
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

/** "play Go", "play chess and Go", "a game of Go" and "Go gespielt" */
function isPlayedName(mention: CodingMention): boolean {
  const { sentence, words, index, next, start } = mention;
  const previous = words[index - 1];
  if (!isGoMention(mention) || previous === undefined) return false;
  if (matchesCodingWord(words, next, GERMAN_PLAY_FORMS)) return true;
  // "I play chess, Go and poker"
  if (/^,\s+$/u.test(sentence.slice(endOfWord(previous), start)))
    return matchesCodingWord(words, index - 2, PLAY_FORMS);
  if (!hasHorizontalGap(sentence, endOfWord(previous), start)) return false;
  const link = codingWord(words, index - 1);
  if (COORDINATORS.has(link)) return matchesCodingWord(words, index - 3, PLAY_FORMS);
  const cue = PARTITIVE_LINKS.has(link) ? index - 2 : index - 1;
  return matchesCodingWord(words, cue, PLAYED_NAME_CUES) && !isScopeNoun(mention, cue);
}

/** "the Go-Live" is the verb, "good to Go" an idiom, and "a Go from legal" an approval. */
function isVerbalNoun(mention: CodingMention): boolean {
  const { sentence, words, next, end } = mention;
  if (!isGoMention(mention)) return false;
  const following = words[next];
  const gap = following === undefined ? "" : sentence.slice(end, following.index);
  if (/^[-‐‑/]$/u.test(gap) && VERB_COMPOUNDS.has(codingWord(words, next))) return true;
  return isVerbIdiom(mention) || isApproval(mention, following, gap);
}

/** "good to Go", "let it Go", "a No-Go" */
function isVerbIdiom({ sentence, words, index }: CodingMention): boolean {
  const link = codingWord(words, index - 1);
  const before = codingWord(words, index - 2);
  if (link === "no" && /^[-‐‑]$/u.test(gapBefore(sentence, words, index))) return true;
  return (link === "to" && READY_WORDS.has(before)) || (link === "it" && before === "let");
}

/** "give it a Go", "the Go from legal": the article has no other noun. */
function isApproval(
  { words, index, next }: CodingMention,
  following: RegExpExecArray | undefined,
  gap: string,
): boolean {
  const article = codingWord(words, index - 1);
  if (!APPROVAL_ARTICLES.has(article)) return false;
  const link = codingWord(words, next);
  if (APPROVAL_SOURCES.has(link)) return true;
  if (article === "the" || article === "das") return following === undefined;
  if (COORDINATORS.has(link)) return false;
  return (
    following === undefined ||
    TOPIC_SCOPE_LINKS.has(link) ||
    (/^\s+$/u.test(gap) && informativeWords(following[0], FUNCTION_WORDS).length === 0)
  );
}

function hasOtherPhrase(mention: CodingMention): boolean {
  const { sentence, words, next, end } = mention;
  const following = words[next];
  if (following === undefined) return false;
  const gap = sentence.slice(end, following.index);
  if (/^\s*\(\s*$/u.test(gap)) return namesOtherReading(mention, next);
  if (/^\s*[,:—–]\s*$/u.test(gap))
    return DIRECT_DETERMINERS.has(codingWord(words, next)) && namesOtherReading(mention, next);
  if (!isGoMention(mention) || !/^(?:[\t\p{Zs}]+|[-‐‑])$/u.test(gap)) return false;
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

/** Whether a word ends the noun phrase that the name starts, as "our" and "checks" do. */
function endsNamePhrase(mention: CodingMention, index: number): boolean {
  const { words } = mention;
  const word = words[index]?.[0] ?? "";
  return (
    NOMINAL_END_WORDS.has(codingWord(words, index)) ||
    PHRASE_START_WORDS.has(codingWord(words, index)) ||
    isCodingAlias(word) ||
    (!matchesCodingWord(words, index, LABEL_WORDS) && isFiniteVerb(word))
  );
}

/** "Why does CI check issue labels?": the auxiliary makes the next word a verb. */
function isAskedSubject({ words, index }: CodingMention): boolean {
  return SUPPORT_VERBS.has(codingWord(words, index - 1));
}

function attachedLabelNoun(
  mention: CodingMention,
): { word: RegExpExecArray; index: number } | undefined {
  const { sentence, words, next, end } = mention;
  // An icon or a tab is what the UI and the UX are about.
  if (INTERFACE_NAMES.has(words[mention.index]?.[0] ?? "") || isAskedSubject(mention))
    return undefined;
  let previousEnd = end;
  let index = next;
  let word = words[index];
  while (word !== undefined && isPhraseGap(sentence.slice(previousEnd, word.index))) {
    if (endsNamePhrase(mention, index)) return undefined;
    if (matchesCodingWord(words, index, LABEL_WORDS) && headsNamePhrase(mention, index))
      return { word, index };
    previousEnd = endOfWord(word);
    index += 1;
    word = words[index];
  }
  return undefined;
}

function isPhraseGap(gap: string): boolean {
  return /^(?:[\t\p{Zs}]+|[-‐‑])$/u.test(gap);
}

/** "The CI launch button starts" names a button; "the UI button color" names a color. */
function headsNamePhrase(mention: CodingMention, index: number): boolean {
  return headsItsPhrase(mention, index) || isFiniteVerb(mention.words[index + 1]?.[0] ?? "");
}

function hasAttachedLabel(mention: CodingMention, cue: number | undefined): boolean {
  return (
    (cue !== undefined && isCaption(mention, cue)) ||
    isLabelName(mention) ||
    attachedLabelNoun(mention) !== undefined
  );
}

/** "The button says CI", "the button text is CI", "the label should be CI" */
function isCaption({ sentence, words }: CodingMention, cue: number): boolean {
  const link = codingWord(words, cue);
  if (!DEFINITION_LINKS.has(link) && !CAPTION_VERBS.has(link)) return false;
  const skipped = CAPTION_FILLERS.has(codingWord(words, cue - 1)) ? cue - 2 : cue - 1;
  return (
    matchesCodingWord(words, skipped, TEXT_CARRIERS) &&
    areAdjacentWords(sentence, words[cue - 1], words[cue])
  );
}

/** "Button label: CI" and "the button CI is green" */
function isLabelName({ sentence, words, index, next, start }: CodingMention): boolean {
  const label = words[index - 1];
  if (label === undefined || !matchesCodingWord(words, index - 1, TEXT_CARRIERS)) return false;
  const gap = sentence.slice(endOfWord(label), start);
  if (/^\s*:\s*$/u.test(gap)) return true;
  const following = codingWord(words, next);
  return /^\s+$/u.test(gap) && (following === "" || FINITE_AUXILIARIES.has(following));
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
    // "CI, buttons and icons" is a list, and "in CI, buttons are tested" has another subject.
    return matchesCodingWord(words, start, LABEL_WORDS) && words[start + 1] === undefined;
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
  surroundings: Pick<
    CodingMention,
    "quotations" | "isExplained" | "isQuestion" | "isActionOpen" | "isConditional" | "clauseStart"
  >,
): CodingMention | undefined {
  const start = quote === undefined ? word.index : quote.start;
  const end = quote === undefined ? endOfWord(word) : quote.end;
  // A quoted phrase can supply its leading alias, so its span is traversed at most once.
  const previous = words[index - 1];
  if (previous !== undefined && previous.index >= start) return undefined;
  let next = index + 1;
  while ((words[next]?.index ?? end) < end) next += 1;
  return { sentence, words, index, next, start, end, ...surroundings };
}

/**
 * "redefined" states another meaning, which holds for every mention in the text. "proven" is a
 * technical description, which holds against such a statement.
 */
type TopicEvidence = "withheld" | "redefined" | "proven" | "described" | "absent";

function roleEvidence(role: CodingMention, spelling: string): TopicEvidence {
  const description = technicalRole(role, spelling);
  if (description !== undefined) return hasLabelApposition(description) ? "withheld" : "proven";
  const stated = skipRoleAdverbs(role);
  if (describesAs(stated, stated.next, [LABEL_WORDS])) return "withheld";
  if (describesAs(stated, stated.next, [BOARD_GAME_WORDS]) || hasOtherDefinition(stated))
    return "redefined";
  return "described";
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
  if (nominal !== undefined) return "proven";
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
    (isCodeSpan(mention) ||
      (following !== undefined &&
        hasHorizontalGap(sentence, end, following.index) &&
        (isFiniteVerb(following[0]) || informativeWords(following[0], FUNCTION_WORDS).length > 0)))
  );
}

/** Backticks mark an identifier, never a verb. */
function isCodeSpan({ sentence, start }: CodingMention): boolean {
  return sentence[start] === "`";
}

/** Whether the words directly around the name make it a label, a played game or a verb. */
function hasOtherAttachment(mention: CodingMention, cue: number | undefined): boolean {
  return (
    (cue !== undefined && isInterfaceOperand(mention, cue)) ||
    isInfinitiveOperand(mention) ||
    hasAttachedLabel(mention, cue) ||
    isPlayedName(mention) ||
    isVerbalNoun(mention)
  );
}

/** "CI anklicken" */
function isInfinitiveOperand({ words, next }: CodingMention): boolean {
  return (
    codingWord(words, next).endsWith("en") && matchesCodingWord(words, next, INTERFACE_ACTIONS)
  );
}

/** "executed" is proven by the technical sentence around the name, unless that sentence redefines it. */
type TopicReading = "topic" | "none" | "redefined" | "executed" | "proven";

function readTopic(
  mention: CodingMention,
  spelling: string,
  quote: CodingQuotation | undefined,
): TopicReading {
  const cue = precedingTopicCue(mention);
  if (hasOtherGloss(mention, spelling)) return "redefined";
  if (hasOtherAttachment(mention, cue)) return "none";
  const project = adjacentProjectNoun(mention);
  const direct = hasDirectTopicRequest(mention, cue);
  const evidence = attachedTopicEvidence(mention, direct, project, spelling);
  if (evidence === "redefined") return "redefined";
  if (isWithheld(mention, evidence, spelling)) return "none";
  const described = evidence !== "absent";
  if (
    !isWrittenTopic(mention, spelling, quote) &&
    !hasExplicitShortTopic(mention, spelling, quote, direct, project, described)
  )
    return "none";
  const isProven = evidence === "proven" || hasEstablishedGloss(mention, spelling);
  return topicReading(mention, isProven);
}

function topicReading(mention: CodingMention, isProven: boolean): TopicReading {
  if (isProven) return asksMeaning(mention) ? "topic" : "proven";
  return isAttachedToSoftware(mention) ? "executed" : "topic";
}

/** "Does CI mean continuous integration?" asks for the meaning and states none. */
function asksMeaning({ words, isQuestion }: CodingMention): boolean {
  const first = codingWord(words, 0);
  return isQuestion && (SUPPORT_VERBS.has(first) || MEANING_QUESTIONS.has(first));
}

/** "Do not read CI as continuous integration" */
function isWithheld(mention: CodingMention, evidence: TopicEvidence, spelling: string): boolean {
  if (evidence === "withheld") return true;
  const reading = attachedWords(mention, 1);
  return (
    reading.startsWith("as ") &&
    DENIED_READING.test(attachedWords(mention, -1)) &&
    (CANONICAL_DEFINITIONS.get(spelling) ?? []).some((definition) => reading.includes(definition))
  );
}

/** "When I click merge CI starts": the name has its own finite verb, so it is no operand. */
function isStatementSubject({ sentence, words, next, end }: CodingMention): boolean {
  const following = words[next];
  return (
    following !== undefined &&
    hasHorizontalGap(sentence, end, following.index) &&
    isFiniteVerb(following[0])
  );
}

/** "`Go test ./...`" in backticks is the command itself. */
function isToolCommand({ sentence, start }: CodingMention, quote: CodingQuotation): boolean {
  return sentence.charAt(start) === "`" && TOOL_COMMAND.test(quote.content ?? "");
}

/** Whether the text uses the name as a name, outside an interface action and a literal quotation. */
function isWrittenTopic(
  mention: CodingMention,
  spelling: string,
  quote: CodingQuotation | undefined,
): boolean {
  if (mention.isActionOpen && !isStatementSubject(mention)) return false;
  if (quote !== undefined && isToolCommand(mention, quote)) return true;
  if (quote !== undefined && !isMarkedName(mention, spelling, quote)) return false;
  return CANONICAL_DEFINITIONS.has(spelling) || isCodeSpan(mention) || isWrittenName(mention);
}

function isSentenceEnd(text: string, words: CodingWords, index: number): boolean {
  return index <= 0 || index >= words.length || /[.!?;\n]/u.test(gapBefore(text, words, index));
}

function spokenPhrase(spoken: readonly string[], start: number, end: number): string {
  return spoken
    .slice(start, end)
    .map((word) => `${word} `)
    .join("");
}

function isAffirmed(before: string, after: string): boolean {
  const isCorrection =
    CORRECTED_BEFORE.test(before) && before.split(" ").some((word) => NEGATIONS.has(word));
  return (
    isCorrection ||
    NEEDED_BEFORE.test(before) ||
    AFFIRMED_AFTER.some((affirmed) => affirmed.test(after))
  );
}

function hasContrast(statement: string): boolean {
  return statement.split(" ").some((word) => CONTRAST_WORDS.has(word));
}

/** "No.", "That is not what we mean." and "It is not." after the meaning */
function isDenyingAnswer(
  text: string,
  words: CodingWords,
  spoken: readonly string[],
  start: number,
): boolean {
  let end = start;
  while (end - start <= MAX_ANSWER_WORDS && end < words.length) {
    end += 1;
    if (isSentenceEnd(text, words, end)) break;
  }
  const answer = spokenPhrase(spoken, start, end);
  if (end - start <= MAX_ANSWER_WORDS && hasContrast(answer)) return true;
  return DENYING_ANSWERS.some((denial) => denial.test(`${answer}${spoken[end] ?? ""} `));
}

/**
 * Whether the sentence of the meaning, or the answer after it, can deny it. Any word of contrast is
 * enough: "This is not continuous integration" and "Don't confuse it with continuous integration"
 * explain nothing.
 */
function isDeniedAt(
  text: string,
  words: CodingWords,
  spoken: readonly string[],
  start: number,
  end: number,
): boolean {
  let first = start;
  while (start - first < MAX_CONTRAST_WORDS && !isSentenceEnd(text, words, first)) first -= 1;
  let last = end;
  while (last - end < MAX_CONTRAST_WORDS && !isSentenceEnd(text, words, last)) last += 1;
  if (isDenyingAnswer(text, words, spoken, last)) return true;
  const before = spokenPhrase(spoken, first, start);
  const after = spokenPhrase(spoken, end, last);
  if (isAffirmed(before, after)) return false;
  let statement = before + after;
  for (const harmless of HARMLESS_CONTRASTS) statement = statement.replaceAll(harmless, " ");
  return hasContrast(statement);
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
      .filter((_, start) => {
        const stated = phrases.find((phrase) =>
          phrase.every((word, offset) => sameMemoryWord(spoken[start + offset] ?? "", word)),
        );
        return (
          stated !== undefined && !isDeniedAt(text, words, spoken, start, start + stated.length)
        );
      })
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

/** "press merge" is an action; "the press release" and "are click events handled" are not. */
function opensAction(words: CodingWords, index: number): boolean {
  if (!matchesCodingWord(words, index, INTERFACE_ACTIONS)) return false;
  const before = codingWord(words, index - 1);
  return (
    !PHRASE_START_WORDS.has(before) &&
    !FINITE_AUXILIARIES.has(before) &&
    informativeWords(before, FUNCTION_WORDS).length === 0
  );
}

/** "Click Save, then CI" goes on with the action; "I clicked rerun, but CI fails" does not. */
function closesAction(sentence: string, words: CodingWords, index: number): boolean {
  const word = codingWord(words, index);
  if (FINITE_AUXILIARIES.has(word)) return true;
  const gap = gapBefore(sentence, words, index);
  if (/[;—–]/u.test(gap)) return true;
  return (
    gap.includes(",") &&
    !ACTION_LINKS.has(word) &&
    !COORDINATORS.has(word) &&
    !isCodingAlias(words[index]?.[0] ?? "")
  );
}

/** "the CI job" and "CI-Server", but not "Does CI build trust?" */
function isExecutionCompound(sentence: string, words: CodingWords, index: number): boolean {
  return (
    matchesCodingWord(words, index + 1, EXECUTION_COMPOUNDS) &&
    !(codingWord(words, index + 1) === "builds" && startsObject(codingWord(words, index + 2))) &&
    isPhraseGap(gapBefore(sentence, words, index + 1)) &&
    !FINITE_AUXILIARIES.has(codingWord(words, index - 1)) &&
    !SUPPORT_VERBS.has(codingWord(words, index - 1))
  );
}

/** The words on one side of the name, up to the next punctuation, each followed by a blank. */
function attachedWords({ sentence, words, index, next }: CodingMention, step: 1 | -1): string {
  const attached: string[] = [];
  let at = step === 1 ? next : index - 1;
  while (attached.length < MAX_ATTACHED_WORDS && words[at] !== undefined) {
    const gap = gapBefore(sentence, words, step === 1 ? at : at + 1);
    const word = codingWord(words, at);
    const opensRelative = attached.length === 0 && step === 1 && RELATIVE_PRONOUNS.has(word);
    if (!/^[\t\p{Zs}]+$/u.test(opensRelative ? gap.replace(",", "") : gap)) break;
    if (step === 1) attached.push(`${word} `);
    else attached.unshift(`${word} `);
    at += step;
  }
  return attached.join("");
}

/**
 * Whether a technical word is attached to the name. "Schedule CI with our panel and review Docker"
 * only mentions one beside it, which proves nothing.
 */
function isAttachedToSoftware(mention: CodingMention): boolean {
  if (isExecutionCompound(mention.sentence, mention.words, mention.index)) return true;
  const before = attachedWords(mention, -1);
  const after = attachedWords(mention, 1);
  return (
    PROOFS_AFTER.some((proof) => proof.test(after)) ||
    PROOF_BEFORE.test(before) ||
    PROOFS_AROUND.some(([left, right]) => left.test(before) && right.test(after))
  );
}

type WordPosition = Pick<CodingMention, "isActionOpen" | "clauseStart">;

const FIRST_POSITION: WordPosition = { isActionOpen: false, clauseStart: 0 };

/** What stands before each word: an open interface action, and the clause that ends there. */
function wordPositions(sentence: string, words: CodingWords): readonly WordPosition[] {
  let isActionOpen = false;
  let nextClause = 0;
  return words.map((_, index) => {
    const clauseStart = nextClause;
    if (/[,;:—–]/u.test(gapBefore(sentence, words, index))) nextClause = index;
    isActionOpen =
      opensAction(words, index) || (isActionOpen && !closesAction(sentence, words, index));
    return { isActionOpen, clauseStart };
  });
}

type TopicReadings = Map<string, Set<TopicReading>>;

/** A sentence that defines the name otherwise cannot prove its usual sense by its other words. */
function mergeReadings(readings: TopicReadings, sentence: TopicReadings): void {
  for (const [spelling, found] of sentence) {
    for (const reading of found) {
      const settled = found.has("redefined") ? "topic" : "proven";
      addReading(readings, spelling, reading === "executed" ? settled : reading);
    }
  }
}

function addReading(readings: TopicReadings, spelling: string, reading: TopicReading): void {
  const known = readings.get(spelling) ?? new Set<TopicReading>();
  readings.set(spelling, known.add(reading));
}

function collectSentenceTopics(
  readings: TopicReadings,
  context: CodingContext,
  words: CodingWords,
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
  const positions = wordPositions(sentence, words);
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
    const mention = codingMention(sentence, words, word, index, quotation, {
      quotations: quotationsByStart,
      isExplained,
      isQuestion: context.isQuestion,
      isConditional: context.isConditional,
      ...(positions[index] ?? FIRST_POSITION),
    });
    if (mention !== undefined)
      addReading(readings, spelling, readTopic(mention, spelling, quotation));
  }
}

/** "Marketing says CI means corporate identity. We mean continuous integration." */
function isRestated(text: string, spelling: string): boolean {
  const spoken = ` ${normalizeMemoryText(text)}`;
  return (CANONICAL_DEFINITIONS.get(spelling) ?? []).some((definition) =>
    ["we mean", "i mean", "wir meinen", "ich meine"].some((speaker) =>
      spoken.includes(` ${speaker} ${definition}`),
    ),
  );
}

/** A stated other meaning holds for every mention that does not prove the usual one itself. */
function isTopic(readings: ReadonlySet<TopicReading>): boolean {
  return readings.has("proven") || (readings.has("topic") && !readings.has("redefined"));
}

function shortCodingTerms(markdown: string): ReadonlySet<string> {
  const terms = new Set<string>();
  const readings: TopicReadings = new Map();
  const text = markdown.replaceAll(EMPHASIS_MARKS, "");
  const explanations = explanationsIn(text);
  for (const context of codingContexts(text)) {
    const words = [...context.text.matchAll(CODING_WORD)];
    if (!words.some(([word]) => isCodingAlias(word))) continue;
    const sentence: TopicReadings = new Map();
    collectSentenceTopics(sentence, context, words, explanations);
    mergeReadings(readings, sentence);
  }
  for (const [spelling, found] of readings) {
    if (found.has("redefined") && isRestated(text, spelling)) found.delete("redefined");
    if (isTopic(found)) terms.add(spelling);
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
