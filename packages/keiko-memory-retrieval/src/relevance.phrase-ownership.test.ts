import { describe, expect, it } from "vitest";

import { sharedCodingInformativeWordCountInText } from "./relevance.js";

// One sentence for each way a text can use a short name. The sentence never decides: the name is
// below the length bound, so only a longer shared word counts.
const CI = "CI records every deployment.";
const GO = "Go uses isolated sockets.";

describe("a short name in Coding recall", () => {
  it.each([
    ["a plain question", "Explain CI.", CI],
    ["a stated other meaning", "CI means customer interview. Explain CI.", CI],
    ["the established expansion", "CI means continuous integration.", CI],
    ["a denied expansion", 'This is not continuous integration. CI means "the green light".', CI],
    ["a technical compound", "How long does the CI pipeline take?", CI],
    ["an interface label", 'Click the "CI" button.', CI],
    ["a code span", "Why did we choose `CI`?", CI],
    ["a language", "Why did we choose Go over Rust?", GO],
    ["a verb", "Go check the logs.", GO],
    ["a tool call", "Go test ./... is our verification command.", GO],
    ["a board game", "Explain the rules of Go, the board game.", GO],
  ])("is no evidence as %s", (_use, question, fact) => {
    expect(sharedCodingInformativeWordCountInText(question, fact)).toBe(0);
  });

  it("is no evidence beside another short name", () => {
    expect(sharedCodingInformativeWordCountInText("Explain Go and CI.", "Press Go and CI.")).toBe(
      0,
    );
  });
});
