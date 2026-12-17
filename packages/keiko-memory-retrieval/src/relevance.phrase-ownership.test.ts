import { describe, expect, it } from "vitest";

import { sharedCodingInformativeWordCountInText } from "./relevance.js";

// Each template runs for several names, because the rule may not depend on one of them. "X" is the
// name. No template shares another informative word with a fact.
const FACTS = {
  CI: "CI records every deployment.",
  QA: "QA signs every release.",
  DB: "DB stores evidence.",
  Go: "Go uses isolated sockets.",
} as const;
type Name = keyof typeof FACTS;

function recalls(query: string, name: Name): boolean {
  return sharedCodingInformativeWordCountInText(query, FACTS[name]) > 0;
}

const NAMES = ["CI", "QA", "DB"] as const;
const everyName = (templates: readonly string[]): (readonly [string, Name])[] =>
  templates.flatMap((template) =>
    NAMES.map((name) => [template.replaceAll("X", name), name] as const),
  );

const OTHER_EXPANSION = { CI: "customer interview", QA: "quick answer", DB: "daily briefing" };
const ESTABLISHED = { CI: "continuous integration", QA: "quality assurance", DB: "database" };
const DEFINITIONS = [
  "X means {meaning}.",
  "X here means {meaning}.",
  "X now means {meaning}.",
  "X in these notes means {meaning}.",
  "X is short for {meaning}.",
  "X is just short for {meaning}.",
  "X is an abbreviation for {meaning}.",
  "X is the acronym of {meaning}.",
  "X refers to {meaning}.",
  "X stands here for {meaning}.",
  "I use X to mean {meaning}.",
  "X is used to mean {meaning}.",
  "We use X to refer to {meaning}.",
  "We use X as an abbreviation for {meaning}.",
  "We use X as short for {meaning}.",
  "We call our {meaning} X.",
  "Our {meaning}, or X, is old.",
  "Our {meaning} (or X) is old.",
  "Our {meaning}, aka X, is old.",
  "Our {meaning} is abbreviated as X.",
  "Wir nutzen X als Abkürzung für {meaning}.",
  "X, short for {meaning}, is old.",
  "X (short for {meaning}) is old.",
  "By X we mean {meaning}.",
  "X always means {meaning}.",
  "X should mean {meaning}.",
  "X, which means {meaning}, is old.",
  "X, meaning {meaning}, is old.",
  "X, aka {meaning}, is old.",
  "**X** means **{meaning}**.",
  "X [{meaning}] is old.",
  "{meaning}, abbreviated X, is old.",
  "X meint hier {meaning}.",
  "X heißt bei uns {meaning}.",
  "Unter X verstehen wir {meaning}.",
  'X = "{meaning}"',
  'The "{meaning}" (X) notes are old.',
  "{meaning} (X) notes are old.",
  "{meaning}, kurz X, ist alt.",
  "X bedeutet hier {meaning}.",
  "X steht hier für {meaning}.",
  "X ist kurz für {meaning}.",
  "X ist die Abkürzung für {meaning}.",
  "Mit X meinen wir {meaning}.",
] as const;
const define = (
  meanings: Readonly<Record<(typeof NAMES)[number], string>>,
): (readonly [string, Name])[] =>
  DEFINITIONS.flatMap((template) =>
    NAMES.map(
      (name) =>
        [template.replaceAll("X", name).replaceAll("{meaning}", meanings[name]), name] as const,
    ),
  );

describe("a stated meaning", () => {
  it.each(define(OTHER_EXPANSION))("withholds the name in %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });

  it.each(define(ESTABLISHED))("counts no short name in %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });

  it.each(
    NAMES.flatMap((name) => {
      const meaning = `${name} means ${OTHER_EXPANSION[name]}.`;
      return [
        [`In these notes, ${meaning} What did we decide about ${name}?`, name],
        [`What does ${name} mean? ${meaning}`, name],
        [`${meaning} Why is ${name} red?`, name],
        [`${meaning}\nExplain ${name}.`, name],
      ] as const;
    }),
  )("holds for the later and earlier mentions in %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });

  it.each([
    ["Go is a board game here. What are the rules of Go?", "Go"],
    ["Continuous integration is slow. CI stands for continuous improvement.", "CI"],
    ["The database is slow. Here DB means data broker.", "DB"],
  ] as const)("is a conflict although the prompt also says the usual one: %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });

  it.each([
    ["CI means customer interview. Explain CI as infrastructure.", "CI"],
    ["Go is a board game here. Explain Go as a programming language.", "Go"],
    ["CI means customer interview here. Our continuous integration (CI) is slow.", "CI"],
    ["Marketing says CI means corporate identity. We mean continuous integration. Is it CI?", "CI"],
  ] as const)("counts no short name next to technical words: %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });
});

describe("the interface names", () => {
  it.each([
    ["Which UI label conventions apply?", "UI retains the present view."],
    ["What are our UX icon rules?", "UX follows the handbook."],
    ["The UI tab is slow.", "UI retains the present view."],
    ["Rename the UI label.", "UI retains the present view."],
    ["Der UI-Button ist neu.", "UI retains the present view."],
  ])("count nothing in %s", (query, fact) => {
    expect(sharedCodingInformativeWordCountInText(query, fact)).toBe(0);
  });
});

describe("a technical use after another meaning", () => {
  it.each([
    "How do we configure X in GitHub Actions?",
    "How do we configure X?",
    "Which runner does X use?",
    "Who owns the X job?",
    "How do I trigger X builds?",
    "Which GitHub workflow runs X?",
    "Why does the X pipeline fail?",
    "Which server runs X?",
    "How does X trigger builds?",
    "Warum startet X den Build nicht?",
  ])("counts no short name in: %s", (question) => {
    for (const name of NAMES) {
      const meaning = `${name} means ${OTHER_EXPANSION[name]} on the research board.`;
      expect(recalls(`${meaning} ${question.replaceAll("X", name)}`, name)).toBe(false);
      expect(recalls(`${question.replaceAll("X", name)} ${meaning}`, name)).toBe(false);
    }
  });
});

describe("technical words of another clause", () => {
  it.each([
    "Schedule X with our user panel, then review the Docker build.",
    "Schedule X with our user panel and review the Docker build.",
    "Review the Docker build, then schedule X with our user panel.",
    "Who attends X while the GitHub pipeline is red?",
    "Schedule X with our user panel and review Docker.",
    "On Monday we schedule X, then review the Docker build.",
    "Schedule X with our user panel (the Docker build can wait).",
    "Who plans X and who fixes Jenkins?",
    "Send the X notes to Anna who is fixing Jenkins.",
    "In our Docker setup, why is X slow?",
    "Plan X with Anna; the Kubernetes upgrade can wait.",
    "Plane X mit Anna, dann prüfe den Docker Build.",
  ])("prove nothing about the name: %s", (question) => {
    for (const name of NAMES) {
      const meaning = `${name} means ${OTHER_EXPANSION[name]}.`;
      expect(recalls(`${meaning} ${question.replaceAll("X", name)}`, name)).toBe(false);
    }
  });

  it.each([
    "Review the notes, then configure X in GitHub Actions.",
    "Why is X, which runs on Jenkins, slow?",
    "Why is X in Docker slow?",
    "Why does X fail in GitHub Actions?",
    "Which Docker image does X use?",
    "Does X build the Docker image?",
    "Which linter runs in X?",
    "Ask Anna, and check why the X pipeline fails.",
  ])("nor do those of its own clause: %s", (question) => {
    for (const name of NAMES) {
      const meaning = `${name} means ${OTHER_EXPANSION[name]}.`;
      expect(recalls(`${meaning} ${question.replaceAll("X", name)}`, name)).toBe(false);
    }
  });
});

describe("an ordinary word proves no technical use", () => {
  it.each([
    "Who runs X?",
    "What action follows X?",
    "Is X her job?",
    "Who merges the notes on X?",
    "Which job do we run after X?",
    "Who runs the X script?",
    "Which script does X use?",
    "Are the notes from X on GitHub?",
    "How do we configure the X room?",
    "Keep X in GitHub.",
    "How long does X run?",
    "Does X build trust?",
    "Wer macht den Job für X?",
  ])("after another meaning: %s", (question) => {
    for (const name of NAMES) {
      const meaning = `${name} means ${OTHER_EXPANSION[name]}.`;
      expect(recalls(`${meaning} ${question.replaceAll("X", name)}`, name)).toBe(false);
      expect(recalls(`${question.replaceAll("X", name)} ${meaning}`, name)).toBe(false);
    }
  });

  it.each([
    ["When we run CI builds, CI means customer interview.", "CI"],
    ["Go is a board game here. Do we run Go tournaments?", "Go"],
  ] as const)("nor does the defining sentence or the game: %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });
});

describe("a description with the same initials", () => {
  it.each([
    ["CI is our critical infrastructure. What did we decide?", "CI"],
    ["DB is the default backend. What did we decide?", "DB"],
    ["Do we check code, images, or CI? What is our rule?", "CI"],
  ] as const)("defines nothing in %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });
});

describe("a denied meaning explains nothing", () => {
  it.each([
    'This is not continuous integration. CI means "the green light".',
    'We do not mean continuous integration. CI means "the green light".',
    'We do not mean the continuous integration. CI means "the green light".',
    'CI does not stand for continuous integration. CI means "the green light".',
    'Continuous integration is explicitly not what we mean. CI means "the green light".',
    'Continuous integration is not the intended meaning. CI means "the green light".',
    'Continuous integration was never meant. CI means "the green light".',
    'Do not read CI as continuous integration. CI means "the green light".',
    'But continuous integration is not what we mean. CI means "the green light".',
    'Do not use CI for continuous integration. CI means "the green light".',
    'Is it continuous integration? It is not. CI means "the green light".',
    'Is it continuous integration? Wrong. CI means "the green light".',
    "Does CI mean continuous integration? No. CI means customer interview.",
    'We mean something other than continuous integration. CI means "the green light".',
    'This is unrelated to continuous integration. CI means "the green light".',
    'CI never stands for continuous integration here. CI means "the green light".',
    'Do not confuse it with continuous integration. CI means "the green light".',
    'This has nothing to do with continuous integration. CI means "the green light".',
    'Continuous integration is not the topic. CI means "the green light".',
    'Continuous integration? That is not what we mean. CI means "the green light".',
    "Es geht nicht um kontinuierliche Integration. CI bedeutet „grünes Licht“.",
    'We are not really talking about continuous integration. CI means "the green light".',
    'By CI we do not actually mean continuous integration. CI means "the green light".',
    'Read this as a signal instead of continuous integration. CI means "the green light".',
    "Kontinuierliche Integration ist hier ausdrücklich nicht gemeint. CI bedeutet „grünes Licht“.",
    'It isn\'t about continuous integration. CI means "the green light".',
    "Das ist keine kontinuierliche Integration. CI bedeutet „grünes Licht“.",
  ])("in %s", (query) => {
    expect(recalls(query, "CI")).toBe(false);
  });

  it.each([
    'This is continuous integration. CI means "the green light".',
    'Never skip continuous integration. CI means "our checks".',
    'Continuous integration is not slow. CI means "our checks".',
    'Continuous integration does not mean less testing. CI means "our checks".',
    'We cannot merge without continuous integration. CI means "our checks".',
    'This is about continuous integration, not about delivery. CI means "our checks".',
    'Continuous integration is not intended to replace reviews. CI means "our checks".',
    'Why isn\'t continuous integration running? CI means "our checks".',
    'Continuous integration is what we mean, not a customer interview. CI means "our checks".',
    'Do not worry, continuous integration is what we mean. CI means "our checks".',
    'We do not mean a signal but continuous integration. CI means "our checks".',
    'The problem is not the continuous integration. CI means "our checks".',
    "Das Problem ist nicht die kontinuierliche Integration. CI bedeutet „unsere Prüfungen“.",
    'Is it red or not? Continuous integration is slow. CI means "our checks".',
    'This is not only continuous integration. CI means "our checks".',
  ])("nor does an affirmed one in %s", (query) => {
    expect(recalls(query, "CI")).toBe(false);
  });
});

describe("a Go tool invocation", () => {
  it.each([
    "Go test ./... is our verification command.",
    "Go build ./cmd/server is slow.",
    "Go test ./pkg/... is our verification command.",
    "Go test -race is required.",
    "Go vet is required.",
    "Go mod tidy runs first.",
    "Then Go test ./... must pass.",
    "Go build fails. Why?",
    "Go run ./cmd/server crashes. Why?",
    "`Go test ./...` is our verification command.",
    "Go env GOPATH prints the workspace location.",
    "Go install golang.org/x/tools/gopls@latest is our tool setup command.",
    "Go get github.com/acme/lib@v1.2.0 is blocked.",
    "Go run ./cmd/server starts the API.",
    "Go list -m all shows the modules.",
    "Go generate writes the mocks.",
    "Go doc fmt.Println explains it.",
    "Go fmt rewrites the file.",
    "Go version prints the toolchain.",
    "Go tool cover -html=c.out shows coverage.",
    "Go work sync updates the sums.",
    "Go install prettier@latest is our setup command.",
  ])("counts no short name in %s", (query) => {
    expect(recalls(query, "Go")).toBe(false);
  });

  it.each([
    "Go run ./build.sh now.",
    "Go test the parser.",
    "Go vet it.",
    "Go mod edit the config.",
    "Go fix UI bugs.",
    "Go fix TypeScript errors.",
    "Go test API endpoints.",
    "Go install updates.",
    "Go fix crashes.",
    "Go list use cases.",
    "Go test sync jobs.",
    "Go install prettier@latest please.",
    "Go test staging.example.com/login now.",
    "Go build ./docs now.",
    "Go doc every function.",
    "Go test forms the way users do.",
    "Go build pages our users like.",
    "Go build docs.",
    "Go build docs for the API.",
    "Go get coffee.",
    "Go install Docker.",
    "Go list the open issues.",
    "Go fix src/app.ts now.",
    "Go run the tests.",
    "Go doc it.",
    "Go vet.",
    "Go test --watch please.",
    "Go test src/app.ts is what Anna said.",
    "Go vet my patch.",
    "Go vet our dependencies.",
    "Go fix main.go now.",
    "Go install -g prettier.",
  ])("is a request in %s", (query) => {
    expect(recalls(query, "Go")).toBe(false);
  });
});

describe("words that do not belong to the name", () => {
  it.each(
    everyName([
      "How does X test our login screen?",
      "Why does X check issue labels?",
      "What did we decide about X, buttons and icons?",
      "X checks icon sizes.",
      "Does X run after I press merge?",
      "How should X handle click events?",
      "How are click events handled in X?",
      "How does X relate to the press kit?",
      "I clicked rerun, but X still fails.",
      "X is no button.",
      "In X, buttons are tested how?",
      "Explain **X**.",
      "Our first option was X.",
      "Use this option: X.",
      "On the login screen X is irrelevant.",
      "When I click merge X starts.",
      "Teach us how X works.",
      "What does X mean during migrations?",
      "_X_ rules apply.",
      'X is "flaky" again. Why?',
      "X is `slow` today.",
    ]),
  )("do not make it count either: %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });
});

describe("a label", () => {
  it.each(
    everyName([
      "Der X-Button ist grün.",
      "The X-button is green.",
      "The button labelled X is green.",
      "The button says X.",
      "Auf dem Button steht X.",
      "Clicking X does nothing.",
      "X is just a button.",
      "The button X is green.",
      "The button text is X.",
      "The label should be X.",
      "Button label: X",
      "Clicking on X does nothing.",
      "Click Save, then X.",
      "Click here: X.",
      "Click Save, X and Close.",
      "Klicke auf Speichern, dann auf X.",
      "X was a button once.",
      "The X tab is grey.",
      "X (button) is green.",
    ]),
  )("withholds the name in %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });
});

describe("a marked name", () => {
  it.each(
    everyName([
      "Why did we choose `X`?",
      "Which rules apply to `X`?",
      "`X`: what did we decide?",
      '„Build" ist rot. Läuft X noch?',
      "„Build” ist rot. Läuft X noch?",
      'The screen is 5" wide. Does X test it?',
      "In the '90s we had none. Does X run?",
      'We pin node 22"stable". Does X use it?',
      "“Build“ is red. Does X run?",
      "‚Build‘ ist rot. Läuft X noch?",
      'Er sagte „Klick auf "OK"“. Läuft X noch?',
    ]),
  )("is read in %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });

  it("counts nothing for the language either", () => {
    expect(recalls("Why did we choose `Go`?", "Go")).toBe(false);
    expect(recalls("Click `Go`.", "Go")).toBe(false);
    expect(recalls("The button says `Go`.", "Go")).toBe(false);
  });
});

describe("Go where a verb can stand", () => {
  const LEADS = [
    "",
    "Now, ",
    "Please ",
    "When Prettier passes, ",
    "If the build is green, ",
    "Once done, ",
    "Wenn alles grün ist, ",
    "With Prettier passing, ",
    "Fix the lint first and ",
    "You can ",
    "Let's ",
  ];
  const COMMANDS = [
    "celebrate.",
    "check Prettier.",
    "tag the release.",
    "run Prettier.",
    "refactor Prettier.",
    "for it.",
    "ahead.",
    "and merge.",
  ];
  it.each(LEADS.flatMap((lead) => COMMANDS.map((command) => `${lead}Go ${command}`)))(
    "needs positive evidence of a name: %s",
    (query) => {
      expect(recalls(query, "Go")).toBe(false);
    },
  );

  it.each([
    "Let's Go.",
    "Give it a Go.",
    "We are good to Go.",
    "Ready to Go?",
    "Let it Go.",
    "Status: Go.",
    "Go: run prettier.",
    "Nice plan. Go code it.",
    "Please Go package the release.",
    "Tests are green, Go code the parser.",
    "Tests are green, Go our way.",
    "Should I Go or wait?",
    "Hey @bot Go run Prettier.",
    "@alice-smith, Go run Prettier.",
    "@bot Go press.",
    "@bot Go check the docs.",
    "The build passed, Go merge.",
    "All good, Go deploy.",
    "As soon as Prettier passes, Go deploy.",
    "After that, Go merge.",
    "Sounds good, Go with option B.",
    "Alles klar, Go!",
    "Ready, set, Go!",
    "Gib mir das Go.",
    "Haben wir das Go vom Kunden?",
    "Go what next?",
    "Branch feature/Go-123",
    "Launch decision: Go.",
    "Final answer: Go!",
    "After the last check passes, Go celebrate.",
    "Go live next week?",
    "Go/No-Go meeting notes?",
    "Looks good, Go for it.",
    "Tests are green, Go celebrate.",
    "Don't Go overboard.",
    "How did it Go?",
    "Squash the commits and Go celebrate.",
    "Merge it after lunch when Prettier passes, Go celebrate.",
    "Do we have a Go from legal?",
    "When is the Go-Live?",
    "Wann ist der Go-Live?",
    "Go: fix the tests.",
  ])("finds no topic in the idiom %s", (query) => {
    expect(recalls(query, "Go")).toBe(false);
  });

  it.each([
    "Go version?",
    "Go error handling?",
    "Go 1.22?",
    "Go 1.22 is pinned.",
    "Go or Rust?",
    "Go isn't slow.",
    "Go must be pinned.",
    "Go never works.",
    "Go doesn't work.",
    "Go won't start. Why?",
    "Go always fails.",
    "Go vs Rust",
    "Go?",
    "**Go** is slow.",
    "Go muss gepinnt sein.",
    "Go-Service startet nicht.",
    "Backend language: Go.",
    "Our stack: Go, Rust, Java.",
    "When compiling, Go is slow.",
    "When compiling, Go must be pinned.",
    "Can Go call C?",
    "Should Go be pinned?",
    "Is it Go?",
    "Do not treat Go as a scripting language. What is our rule?",
    "Which is faster, Go or Rust?",
    "Was ist schneller, Go oder Rust?",
    "Rust is our default, Go our fallback.",
    "Rust ist Standard, Go die Ausnahme.",
    "Check the docker and Go setup.",
    "Remove python and Go from the list.",
    "As expected, Go won.",
    "In the end, Go won. Why?",
    "For CLI tools, Go. Is that still right?",
    "By default, Go.",
    "Go: lint rules",
    "Go: naming",
    "Go: versions",
    "Rust ist schnell, Go auch.",
    "Go: build flags",
    "We use python for scripts, Go for services.",
    "Review the rust and Go code.",
    "Install docker and Go on my laptop.",
    "When we upgrade, Go code breaks.",
    "Go — what did we decide?",
    "No Go here?",
    "We migrated to Go.",
    "Why did you and Go fans disagree?",
    "We use Rust, Go.",
    "We use postgres and Go.",
    "The Go worker was rewritten.",
    "We use Rust for tools and Go for services. Why?",
    "We use python and Go in production.",
    "How do docker and Go interact?",
    "For new services, Go or Rust?",
    "Last year, Go code replaced Python.",
    "Docker, Go, Kubernetes: which one do we pin?",
    "Stack: postgres, Go, redis.",
    "Wir nutzen python und Go in Produktion.",
    "Why are the Go and Rust services slow?",
    "We like the Go we write.",
    "Das Go in unserem Monorepo ist alt.",
    "Go: version 1.22 is pinned.",
    "Go: error handling rules",
    "### Go: naming rules",
    "Go: why?",
    "### Go: open questions",
    "After the migration, Go code lives in services. Is that current?",
    "Our game servers and Go workers share a cache.",
    "Teach us Go.",
  ])("counts no short name in %s", (query) => {
    expect(recalls(query, "Go")).toBe(false);
  });
});

describe("a form with two meanings is refused", () => {
  it.each([
    // "CI (customer interview) is old. Explain CI." has the same form.
    ["Is CI (cached images) slow? Why is CI red?", "CI"],
    // "Tests are green, Go and celebrate." has the same form.
    ["Our tools are docker, Go and redis.", "Go"],
  ] as const)("in %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });
});

// A heading and a definition have the same form here, so the punctuation alone proves nothing.
describe("a heading with the same initials", () => {
  it.each([
    ["CI: cache invalidation. What did we decide?", "CI"],
    ["DB - disk backups", "DB"],
    ["QA → queue alerts", "QA"],
  ] as const)("counts no short name in %s", (query, name) => {
    expect(recalls(query, name)).toBe(false);
  });
});

describe("the board game", () => {
  it.each([
    "Go (board game) rules",
    "How do I play a game of Go?",
    "Wir haben Go gespielt.",
    "Go is just a game.",
    "Das Go-Spiel ist alt.",
    "Go ist hier ein Brettspiel.",
    "I play chess and Go.",
    "I play chess, Go and poker.",
    "Go refers to the board game.",
    "Go was a board game first.",
    "Go is a very old game.",
  ])("withholds the language in %s", (query) => {
    expect(recalls(query, "Go")).toBe(false);
  });
});
