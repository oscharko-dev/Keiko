import { describe, expect, it } from "vitest";

import {
  backgroundWordsOf,
  hasInformativeWord,
  poolWordsOf,
  lexicalRelevance,
  sharedInformativeWordCountInText,
  tokenize,
} from "./relevance.js";
import { memoryWordsText } from "@oscharko-dev/keiko-contracts/memory";

import { buildRecord } from "./_support.js";

describe("tokenize", () => {
  it("lowercases and splits on non-word characters", () => {
    expect(tokenize("Hello, World! 123.")).toEqual(["hello", "world", "123"]);
  });

  it("deduplicates repeated tokens", () => {
    expect(tokenize("apple Apple apple")).toEqual(["apple"]);
  });

  // #4205 L5: no stopword list and no stemming of any language; case, accents and ß fold.
  it("folds case, accents and ß, and keeps every word once", () => {
    expect(tokenize("Was ist die Größe der Straße? Die Größe!")).toEqual([
      "was",
      "ist",
      "die",
      "grosse",
      "der",
      "strasse",
    ]);
  });

  it("reads words of any script and keeps inflections apart", () => {
    expect(tokenize("Datenbank-Konfigurationen und Konfiguration")).toEqual([
      "datenbank",
      "konfigurationen",
      "und",
      "konfiguration",
    ]);
    expect(tokenize("東京 Ελλάδα مرحبا")).toEqual(["東京", "ελλαδα", "مرحبا"]);
  });

  it("returns an empty array for empty input", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize("   ,;.")).toEqual([]);
  });
});

describe("lexicalRelevance", () => {
  it.each([
    ["我喜欢喝茶", "喝茶"],
    ["東京に住む", "東京"],
    ["ฉันชอบชา", "ชา"],
  ])("matches a word within %s and respects its document frequency", (body, term) => {
    const record = buildRecord({ body, tags: [] });
    expect(lexicalRelevance(term, record)).toBeGreaterThan(0);
    const pool = poolWordsOf([body, body, body]);
    expect(pool.statedBy(term)).toBe(3);
    expect(lexicalRelevance(term, record, pool.isCommon)).toBe(0);
  });

  it("looks up each segment in its own written form", () => {
    const background = backgroundWordsOf("東京に住む", {
      documentCount: 50,
      documentsStating: (word) => (word === "東京" ? 50 : 0),
    });
    expect(background.kind === "read" && background.isCommon("東京")).toBe(true);
    expect(background.kind === "read" && background.isCommon("東京に住む")).toBe(false);
  });

  it("returns 0 when query is empty", () => {
    const record = buildRecord({ body: "anything" });
    expect(lexicalRelevance("", record)).toBe(0);
    expect(lexicalRelevance(undefined, record)).toBe(0);
  });

  it("returns 0 for a non-empty query that tokenises to nothing", () => {
    // Punctuation-only query is non-empty but yields no tokens — the empty-query-token guard fires.
    expect(lexicalRelevance("!!! ,,, ...", buildRecord({ body: "alpha beta" }))).toBe(0);
  });

  it("returns 0 when the record itself has no tokens", () => {
    expect(lexicalRelevance("alpha", buildRecord({ body: "", tags: [] }))).toBe(0);
  });

  it("returns 1.0 when query tokens exactly match record tokens", () => {
    const record = buildRecord({ body: "alpha beta" });
    expect(lexicalRelevance("alpha beta", record)).toBe(1);
  });

  it("returns Jaccard intersection / union for partial overlap", () => {
    const record = buildRecord({ body: "alpha beta gamma" });
    // query={alpha,delta}, record={alpha,beta,gamma}; intersection=1, union=4
    expect(lexicalRelevance("alpha delta", record)).toBeCloseTo(0.25);
  });

  it("matches German query and memory pairs despite umlauts and stopwords", () => {
    const record = buildRecord({ body: "Die Datenbank-Konfiguration liegt in München." });
    expect(
      lexicalRelevance("Was ist die Datenbank Konfiguration fuer Muenchen?", record),
    ).toBeGreaterThan(0);
  });

  it("includes tags in the record token set", () => {
    // body={alpha}, tag={beta} -> doc={alpha,beta}. Query={beta}: intersection=1, union=2.
    const withTag = buildRecord({ body: "alpha", tags: ["beta"] });
    expect(lexicalRelevance("beta", withTag)).toBeCloseTo(0.5);
    // Same query against a record WITHOUT the tag: zero. The tag was the only signal.
    const noTag = buildRecord({ body: "alpha" });
    expect(lexicalRelevance("beta", noTag)).toBe(0);
  });

  it("returns 0 when no tokens overlap", () => {
    const record = buildRecord({ body: "alpha" });
    expect(lexicalRelevance("zeta", record)).toBe(0);
  });

  it("is deterministic across repeated calls", () => {
    const record = buildRecord({ body: "alpha beta gamma" });
    const a = lexicalRelevance("alpha gamma", record);
    const b = lexicalRelevance("alpha gamma", record);
    expect(a).toBe(b);
  });
});

describe("the strict Coding topic floor", () => {
  const ci = "CI records every deployment.";
  const go = "Go isolates sockets.";

  it.each([
    "Explain CI.",
    "Explain CI as infrastructure.",
    "CI stands for continuous integration.",
    'CI means "continuous integration" in this project.',
    'Explain "CI".',
    'Inspect the "CI runner" in our project.',
    "Click Go and explain CI.",
    "How does CI run when the button is disabled?",
    "Explain CI. Click Go and CI.",
    "CI ist kontinuierliche Integration. Was haben wir dazu entschieden?",
    "CI bedeutet kontinuierliche Integration.",
    "CI is broken. What did we decide?",
    "CI ist unser Build-Server.",
    "CI is a service we run.",
    "What does CI mean?",
    "Explain CI as well as UX.",
    "We played CI tests last night.",
    "Why does CI test the toolbar extension?",
  ])("does not count the short name in %s", (query) => {
    expect(sharedInformativeWordCountInText(query, ci)).toBe(0);
  });

  it.each([
    "Click CI.",
    "Explain CI as a board game.",
    'CI means "continue immediately" in these notes.',
    'CI stands for "continue immediately".',
    "CI steht für „sofort weitermachen“.",
    "The button label is CI.",
    "CI toggle for release settings.",
    "The CI launch button starts Prettier.",
    "CI stands for continuous integration button.",
    'CI means "continuous integration" button.',
    'CI means "continuous integration" or approval button.',
    "Tap the CI.",
    "Klicke auf CI.",
    'Click "CI" for the build.',
    'Click the "CI toggle" and open Settings.',
    "Click Go and CI.",
    'Inspect "CI runner".',
    'Explain "CI',
    "Inspect CICD.",
    "Inspect ci.",
  ])("does not use a literal, UI operand, or larger word as CI in %s", (query) => {
    expect(sharedInformativeWordCountInText(query, ci)).toBe(0);
  });

  it.each([
    'This caption is "CI".',
    "Press Go and CI.",
    "The CICD panel is current.",
    "Press “Done when CI”.",
    "Press “Continue; CI”.",
    "Press “Done\nCI”.",
    "Press “Done when CI.",
    "CI as a board game.",
    'CI means "continue immediately" in these notes.',
    "Press ‘It’s ready; CI’.",
  ])("withholds a stored use of CI that does not establish a technical topic: %s", (fact) => {
    expect(sharedInformativeWordCountInText("Explain CI.", fact)).toBe(0);
  });

  it.each([
    "Was ist Go?",
    "What do we know about Go?",
    "Explain ‘Go’.",
    'Use "Go" in this project.',
    "Erkläre, wie wir Go im Projekt nutzen, und nenne Beispiele.",
    "Our project uses Go and TypeScript.",
    "We use Go as the project's programming language.",
    "Explain Go — a statically typed programming language.",
    "Go is a widely used statically typed programming language.",
    "Go compiler-toolchain?",
    "Explain Go and summarize the trade-offs.",
    "Explain the Go runtime for a toolbar extension.",
    "Explain the Go runtime for a toolbar extension, then summarize it.",
    "Go compiler is a programming toolchain or the language runtime.",
    "Explain Go in our project as a programming language.",
    'Compare the "CI runner" output. Go compiler tooling?',
    "Could you explain Go, then summarize the trade-offs?",
    "Why did we choose Go over Rust?",
    "Warum haben wir Go gewählt?",
    "Which Go version is pinned?",
    "Does Go support generics?",
    "Explain Go briefly.",
    "Explain Go (briefly).",
    "In our repository, Go handles the backend.",
    "Go is slow here.",
    "Go was chosen last year. Why?",
    "Go ist hier langsam.",
    "Go runs the tests.",
    "Go handles retries.",
    "Go compiled quickly.",
    "Go modules manage our dependencies.",
    "Go's runtime is small.",
    "Go läuft im Backend.",
    "Go kompiliert schnell.",
  ])("does not count the short name Go in %s", (query) => {
    expect(sharedInformativeWordCountInText(query, go)).toBe(0);
  });

  it.each([
    "Go check the compiler.",
    "Go is a board game, and this compiler visualizes matches.",
    "Explain Go as a language-independent board game.",
    "Explain Go as a language-learning game.",
    "Explain Go as a language learning game.",
    "Go compiler is a programming toolchain or an approval button.",
    "Go compiler is a programming toolchain or approval button.",
    "Go compiler on this screen, the green submit button.",
    "Explain Go in our project as a language-learning game.",
    "Our project uses Go as a language-learning game.",
    "Erkläre, wie wir Go im Projekt nutzen als Brettspiel.",
    "Use Go for the launch button.",
    "Read the file at use/Go.",
    "Go in this workspace—use Prettier.",
    "Go in the project's build archive.",
    'Use "Go compiler".',
    'The "Go" label opens another view.',
    "Explain Go,\nthe UI toggle.",
    "Explain the Go board game.",
    "Explain the rules of Go, the board game.",
    "Go ist unser Brettspiel.",
    "Our Go game has stones.",
    "Do you play Go?",
    "We played Go last night.",
    "Das Brettspiel Go ist alt.",
    "Ich spiele Go am Wochenende.",
    "Go always through review.",
    "Go test the build.",
    "Go inspect the logs.",
    "Go fight the flaky suite.",
    "Go ahead and fix the tests.",
    "Go, check the logs.",
    "Go to the settings page.",
    "Rename the Go button.",
  ])("withholds an ambiguous Go mention without its own technical evidence in %s", (query) => {
    expect(sharedInformativeWordCountInText(query, go)).toBe(0);
  });

  it("does not count a short name that a technical description explains", () => {
    expect(
      sharedInformativeWordCountInText(
        "Explain Go as a programming language.",
        "Go modules manage dependencies.",
      ),
    ).toBe(0);
  });

  it.each([
    ["DB means database.", "DB stores deployment evidence."],
    ["UI means user interface.", "UI retains the current view."],
    ["PR stands for pull request.", "PR requires review."],
    ["OS means operating system.", "OS packages travel through the pinned release."],
    ["VM means virtual machine.", "VM resources share the same root."],
    ["CD means continuous deployment.", "CD takes approved revisions only."],
    ["IO means input and output.", "IO has a bounded buffer."],
  ])("does not count a short name next to its established expansion: %s", (query, fact) => {
    expect(sharedInformativeWordCountInText(query, fact)).toBe(0);
  });

  it("does not count a defined short name when no longer word is shared", () => {
    expect(
      sharedInformativeWordCountInText(
        "CI stands for continuous integration and runs deployment checks.",
        "CI uses an isolated runner.",
      ),
    ).toBe(0);
  });

  it.each([
    ["CI ist kontinuierliche Integration.", "CI records every deployment."],
    ["CD bedeutet kontinuierliche Auslieferung.", "CD takes approved revisions only."],
    ["DB bedeutet Datenbank.", "DB stores deployment evidence."],
    ["OS heißt Betriebssystem.", "OS packages travel through the pinned release."],
    ["QA steht für Qualitätssicherung.", "QA signs every release."],
    ["UI bedeutet Benutzeroberfläche.", "UI retains the current view."],
    ["VM heißt virtuelle Maschine.", "VM resources share the same root."],
  ])("does not count a short name next to its German expansion: %s", (query, fact) => {
    expect(sharedInformativeWordCountInText(query, fact)).toBe(0);
  });

  it("counts a substantive overlap even if the request has no short technical term", () => {
    expect(sharedInformativeWordCountInText("Which formatter uses Prettier?", ci)).toBe(0);
    expect(
      sharedInformativeWordCountInText(
        "Which formatter uses Prettier?",
        "Our formatter uses Prettier.",
      ),
    ).toBe(3);
  });
});

// #4205 L5: which words name no topic is read from the memories weighed together, never a list.
describe("poolWordsOf", () => {
  it("names a word common once more than half of the memories, and at least three, state it", () => {
    const others = ["Er wohnt in Bonn.", "Sie mag Jazz.", "Er fährt Rad."];
    const five = ["Ich trinke Tee.", "Ich koche gern.", "Ich laufe.", "Ich male.", "Ich lese."];
    expect(poolWordsOf([...five, ...others]).isCommon("ich")).toBe(true);
    expect(poolWordsOf([...five.slice(1), "Du liest.", ...others]).isCommon("ich")).toBe(false);
    expect(poolWordsOf([...five, ...others]).isCommon("tee")).toBe(false);
    expect(poolWordsOf([...five, ...others]).isCommon("unknown")).toBe(false);
    expect(poolWordsOf(["Ich trinke Tee.", "Ich fahre Rad."]).isCommon("ich")).toBe(false);
    expect(poolWordsOf([]).isCommon("ich")).toBe(false);
  });

  // Review of #4205 L5: no statistic over the store tells "mir" from "Postgres", so a topic stays
  // evidence until it outnumbers the rest of the store.
  it.each([
    [2, 4],
    [2, 2],
    [4, 8],
    [8, 16],
    [12, 72],
    [30, 500],
  ])("keeps a topic %i of %i memories state", (topic, size) => {
    const pool = Array.from({ length: size }, (_, index) =>
      index < topic ? `Postgres Knoten ${String(index)}.` : `Ablage ${String(index)} zorlek.`,
    );
    expect(poolWordsOf(pool).isCommon("postgres")).toBe(false);
  });

  it("calls a topic common once it outnumbers the rest of the store (the known loss)", () => {
    const pool = ["Postgres 16.", "Postgres Cluster.", "Postgres Backup.", "Ich trinke Tee."];
    expect(poolWordsOf(pool).isCommon("postgres")).toBe(true);
  });

  it("counts each memory once and reports how many state a word", () => {
    const pool = poolWordsOf(["Tee Tee Tee.", "Tee bitte.", "Kaffee."]);
    expect(pool.statedBy("tee")).toBe(2);
    expect(pool.statedBy("kaffee")).toBe(1);
    expect(pool.statedBy("tea")).toBe(0);
    expect(pool.isCommon("tee")).toBe(false);
  });

  it("keeps a topic many memories of a large store state", () => {
    const filler = Array.from({ length: 470 }, (_, index) => `Ablage ${String(index)} zorlek.`);
    const java = Array.from({ length: 30 }, (_, index) => `Java Modul ${String(index)}.`);
    const common = poolWordsOf([...filler, ...java]).isCommon;
    expect(common("java")).toBe(false);
    expect(common("ablage")).toBe(true);
  });

  it("never counts a word below three characters", () => {
    const pool = Array.from({ length: 8 }, (_, index) => `Es ist ${String(index)}.`);
    expect(poolWordsOf(pool).isCommon("es")).toBe(false);
  });
});

// Review of #4205 L5: a word the store mostly states neither raises nor dilutes the lexical score.
describe("lexicalRelevance with the store's common words", () => {
  const pool = [
    "Ich trinke Tee.",
    "Ich koche gern.",
    "Ich laufe.",
    "Ich male.",
    "Ich lese.",
    "Er wohnt in Bonn.",
    "Sie mag Jazz.",
    "Er fährt Rad.",
    "Sie liest viel.",
  ];
  const common = poolWordsOf(pool).isCommon;

  it("scores a memory sharing only a common word at zero", () => {
    const record = buildRecord({ body: "Ich trinke Tee." });
    expect(lexicalRelevance("Was koche ich?", record)).toBeGreaterThan(0);
    expect(lexicalRelevance("Was koche ich?", record, common)).toBe(0);
  });

  it("scores the shared topic word alone", () => {
    const record = buildRecord({ body: "Ich trinke Tee." });
    expect(lexicalRelevance("Welchen Tee trinke ich?", record, common)).toBeCloseTo(2 / 3);
  });

  it("finds no informative word in a question of common or short words", () => {
    expect(hasInformativeWord("Ich?", common)).toBe(false);
    expect(hasInformativeWord("Is it?")).toBe(false);
    expect(hasInformativeWord("Tee?", common)).toBe(true);
  });
});

// Schema v2 (#4205 build step 1): a learned fact stores the model's statement, and the person's
// words that prove it keep it findable for a question in those words (#4212).
describe("memoryWordsText", () => {
  const learned = buildRecord({
    body: "Prefers plain text.",
    evidenceSpan: "I actually like plain text",
  });

  it("reads the statement and the person's words that prove it", () => {
    expect(memoryWordsText(learned)).toBe("Prefers plain text.\nI actually like plain text");
    expect(
      sharedInformativeWordCountInText("How do I like my answers?", memoryWordsText(learned)),
    ).toBeGreaterThan(0);
    expect(lexicalRelevance("like answers", learned)).toBeGreaterThan(0);
  });

  it("reads the statement once when there is no other evidence", () => {
    expect(memoryWordsText(buildRecord({ body: "Uses Vim" }))).toBe("Uses Vim");
    expect(memoryWordsText(buildRecord({ body: "Uses Vim", evidenceSpan: " Uses Vim " }))).toBe(
      "Uses Vim",
    );
    expect(memoryWordsText(buildRecord({ body: "Uses Vim", evidenceSpan: "  " }))).toBe("Uses Vim");
  });
});
