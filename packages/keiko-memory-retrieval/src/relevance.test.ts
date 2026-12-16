import { describe, expect, it } from "vitest";

import { lexicalRelevance, sharedCodingInformativeWordCountInText, tokenize } from "./relevance.js";
import { buildRecord } from "./_support.js";

describe("tokenize", () => {
  it("lowercases and splits on non-word characters", () => {
    expect(tokenize("Hello, World! 123.")).toEqual(["hello", "world", "123"]);
  });

  it("deduplicates repeated tokens", () => {
    expect(tokenize("apple Apple apple")).toEqual(["apple"]);
  });

  it("folds German umlauts, ß, and common function words", () => {
    expect(tokenize("Was ist die Größe der Straße?")).toEqual(["grosse", "strasse"]);
  });

  it("normalizes simple German inflection suffixes deterministically", () => {
    expect(tokenize("Datenbank-Konfigurationen und Konfiguration")).toEqual([
      "datenbank",
      "konfiguration",
    ]);
  });

  it("returns an empty array for empty input", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize("   ,;.")).toEqual([]);
  });
});

describe("lexicalRelevance", () => {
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
  const go = "Go uses isolated sockets.";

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
  ])("recognizes independently stated CI in %s", (query) => {
    expect(sharedCodingInformativeWordCountInText(query, ci)).toBe(1);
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
    expect(sharedCodingInformativeWordCountInText(query, ci)).toBe(0);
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
    expect(sharedCodingInformativeWordCountInText("Explain CI.", fact)).toBe(0);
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
  ])("recognizes an attached technical reference to Go in %s", (query) => {
    expect(sharedCodingInformativeWordCountInText(query, go)).toBe(1);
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
    expect(sharedCodingInformativeWordCountInText(query, go)).toBe(0);
  });

  it("keeps a complete technical head in a description and a stored technical fact", () => {
    expect(
      sharedCodingInformativeWordCountInText(
        "Explain Go as a programming language.",
        "Go modules manage dependencies.",
      ),
    ).toBe(1);
  });

  it.each([
    ["DB means database.", "DB stores deployment evidence."],
    ["UI means user interface.", "UI retains the current view."],
    ["PR stands for pull request.", "PR requires review."],
    ["OS means operating system.", "OS packages travel through the pinned release."],
    ["VM means virtual machine.", "VM resources share the same root."],
    ["CD means continuous deployment.", "CD takes approved revisions only."],
    ["IO means input and output.", "IO has a bounded buffer."],
  ])("recognizes the exact established engineering expansion %s", (query, fact) => {
    expect(sharedCodingInformativeWordCountInText(query, fact)).toBe(1);
  });

  it("recognizes the definition before a predicate with an unrelated long-word vocabulary", () => {
    expect(
      sharedCodingInformativeWordCountInText(
        "CI stands for continuous integration and runs deployment checks.",
        "CI uses an isolated runner.",
      ),
    ).toBe(1);
  });

  it.each([
    ["CI ist kontinuierliche Integration.", "CI records every deployment."],
    ["CD bedeutet kontinuierliche Auslieferung.", "CD takes approved revisions only."],
    ["DB bedeutet Datenbank.", "DB stores deployment evidence."],
    ["OS heißt Betriebssystem.", "OS packages travel through the pinned release."],
    ["QA steht für Qualitätssicherung.", "QA signs every release."],
    ["UI bedeutet Benutzeroberfläche.", "UI retains the current view."],
    ["VM heißt virtuelle Maschine.", "VM resources share the same root."],
  ])("recognizes the established German expansion %s", (query, fact) => {
    expect(sharedCodingInformativeWordCountInText(query, fact)).toBe(1);
  });

  it("counts a substantive overlap even if the request has no short technical term", () => {
    expect(sharedCodingInformativeWordCountInText("Which formatter uses Prettier?", ci)).toBe(0);
    expect(
      sharedCodingInformativeWordCountInText(
        "Which formatter uses Prettier?",
        "Our formatter uses Prettier.",
      ),
    ).toBe(2);
  });
});
