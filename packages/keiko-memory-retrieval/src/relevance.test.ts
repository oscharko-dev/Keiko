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
    'Explain "CI".',
    'Inspect the "CI runner" in our project.',
    "Click Go and explain CI.",
    "How does CI run when the button is disabled?",
    "Explain CI. Click Go and CI.",
  ])("recognizes independently stated CI in %s", (query) => {
    expect(sharedCodingInformativeWordCountInText(query, ci)).toBe(1);
  });

  it.each([
    "Click CI.",
    "Explain CI as a board game.",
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
    "Explain Go in our project as a programming language.",
    'Compare the "CI runner" output. Go compiler tooling?',
  ])("recognizes an attached technical reference to Go in %s", (query) => {
    expect(sharedCodingInformativeWordCountInText(query, go)).toBe(1);
  });

  it.each([
    "Go check the compiler.",
    "Go is a board game, and this compiler visualizes matches.",
    "Explain Go as a language-independent board game.",
    "Explain Go as a language-learning game.",
    "Explain Go as a language learning game.",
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
