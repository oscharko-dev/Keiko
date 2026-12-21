import { describe, expect, it } from "vitest";

import { poolWordsOf, sharedInformativeWordCountInText } from "./relevance.js";

describe("the evidence that Coding recall counts", () => {
  it.each([
    ["two characters", "Explain DB", "DB stores evidence.", 0],
    ["three characters", "Explain DB2", "DB2 stores evidence.", 1],
    ["a three-letter name", "Explain SQL", "SQL stores evidence.", 1],
  ])("starts at the length bound: %s", (_length, question, fact, count) => {
    expect(sharedInformativeWordCountInText(question, fact)).toBe(count);
  });

  // #4205 L5: no list names a usage verb; a word most stored facts share names no topic.
  it.each([
    ["Which tool uses Prettier?", "CI uses runners.", "uses"],
    ["Welches Werkzeug verwendet Prettier?", "CI verwendet Runner.", "verwendet"],
  ])("ignores a verb most stored facts share in %s", (question, fact, verb) => {
    const projects = ["Atlas", "Borealis", "Cirrus", "Dorado", "Eridanus", "Fornax", "Gemini"];
    const pool = [fact, ...projects.map((name, index) => `${name} ${verb} Tool${String(index)}.`)];
    expect(sharedInformativeWordCountInText(question, fact, poolWordsOf(pool).isCommon)).toBe(0);
  });

  it.each([
    ["Explain the CI deployment", "CI records every deployment.", 1],
    ["Which sockets does Go use?", "Go uses isolated sockets.", 1],
    ["Welche Tabellen nutzt die DB?", "Die DB hat eine Tabelle.", 2],
    ["Which isolated sockets does Go use?", "Go uses isolated sockets.", 2],
  ])("counts the longer shared words in %s", (question, fact, count) => {
    expect(sharedInformativeWordCountInText(question, fact)).toBe(count);
  });

  it.each([undefined, "", "CI", "?"])("finds none in the question %j", (question) => {
    expect(sharedInformativeWordCountInText(question, "CI records every deployment.")).toBe(0);
  });
});
