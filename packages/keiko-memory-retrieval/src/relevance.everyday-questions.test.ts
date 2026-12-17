import { describe, expect, it } from "vitest";

import { sharedCodingInformativeWordCountInText } from "./relevance.js";

describe("the evidence that Coding recall counts", () => {
  it.each([
    ["two characters", "Explain DB", "DB stores evidence.", 0],
    ["three characters", "Explain DB2", "DB2 stores evidence.", 1],
    ["a three-letter name", "Explain SQL", "SQL stores evidence.", 1],
  ])("starts at the length bound: %s", (_length, question, fact, count) => {
    expect(sharedCodingInformativeWordCountInText(question, fact)).toBe(count);
  });

  it.each([
    ["Which tool uses Prettier?", "CI uses runners."],
    ["Which tool is using Prettier?", "CI is using runners."],
    ["Welches Werkzeug verwendet Prettier?", "CI verwendet Runner."],
    ["Was benutzen wir?", "Wir benutzen Runner."],
  ])("ignores a shared usage verb in %s", (question, fact) => {
    expect(sharedCodingInformativeWordCountInText(question, fact)).toBe(0);
  });

  it.each([
    ["Explain the CI deployment", "CI records every deployment.", 1],
    ["Which sockets does Go use?", "Go uses isolated sockets.", 1],
    ["Welche Tabellen nutzt die DB?", "Die DB hat eine Tabelle.", 1],
    ["Which isolated sockets does Go use?", "Go uses isolated sockets.", 2],
  ])("counts the longer shared words in %s", (question, fact, count) => {
    expect(sharedCodingInformativeWordCountInText(question, fact)).toBe(count);
  });

  it.each([undefined, "", "CI", "?"])("finds none in the question %j", (question) => {
    expect(sharedCodingInformativeWordCountInText(question, "CI records every deployment.")).toBe(
      0,
    );
  });
});
