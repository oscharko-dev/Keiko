import { describe, expect, it } from "vitest";

import {
  DECISION_STATUSES,
  isQuotedFrom,
  rawDecision,
  verifyDecision,
  type RawDecision,
  type RawReason,
} from "./decision-structure.js";

const SAID = "Ich habe mich für Kork entschieden, weil er leise ist.";
const EVIDENCE = "Ich habe mich für Kork entschieden";

function check(decision: RawDecision | null, messages: readonly string[] = [SAID]): unknown {
  return verifyDecision(decision, { evidence: EVIDENCE, messages });
}

function own(text: string, marks: Partial<RawReason> = {}): RawReason {
  return { text, by: "self", mood: "stated", polarity: "affirmed", ...marks };
}

describe("rawDecision", () => {
  it("reads a decision that matches the schema exactly", () => {
    expect(rawDecision({ status: "chosen", option: "Kork", reason: null })).toEqual({
      status: "chosen",
      option: "Kork",
      reason: null,
    });
    expect(rawDecision({ status: "chosen", option: "Kork", reason: own("er leise ist") })).toEqual({
      status: "chosen",
      option: "Kork",
      reason: own("er leise ist"),
    });
  });

  it.each([
    ["null", null],
    ["an array", [{ status: "chosen", option: "Kork", reason: null }]],
    ["a string", "chosen"],
    ["an unknown status", { status: "decided", option: "Kork", reason: null }],
    ["an upper-case status", { status: "Chosen", option: "Kork", reason: null }],
    ["a numeric option", { status: "chosen", option: 1, reason: null }],
    ["a missing reason", { status: "chosen", option: "Kork" }],
    ["a numeric reason", { status: "chosen", option: "Kork", reason: 2 }],
    ["a bare string reason", { status: "chosen", option: "Kork", reason: "er leise ist" }],
    ["an array reason", { status: "chosen", option: "Kork", reason: [own("er leise ist")] }],
    ["an extra key", { status: "chosen", option: "Kork", reason: null, sure: true }],
    ["a missing option", { status: "chosen", reason: null }],
    ["a reason without marks", { status: "chosen", option: "Kork", reason: { text: "er" } }],
    [
      "a reason with an extra key",
      { status: "chosen", option: "Kork", reason: { ...own("er leise ist"), sure: true } },
    ],
    [
      "a reason with an unknown speaker",
      { status: "chosen", option: "Kork", reason: { ...own("er leise ist"), by: "me" } },
    ],
    [
      "a reason with an unknown mood",
      { status: "chosen", option: "Kork", reason: { ...own("er leise ist"), mood: "Stated" } },
    ],
    [
      "a reason with an unknown polarity",
      { status: "chosen", option: "Kork", reason: { ...own("er leise ist"), polarity: true } },
    ],
    [
      "a reason with a numeric text",
      { status: "chosen", option: "Kork", reason: { ...own("er leise ist"), text: 3 } },
    ],
  ])("reads nothing from %s", (_, value) => {
    expect(rawDecision(value)).toBeNull();
  });
});

describe("verifyDecision", () => {
  it("keeps a chosen option quoted from the evidence with its quoted reason", () => {
    expect(check({ status: "chosen", option: "Kork", reason: own("er leise ist") })).toEqual({
      kind: "kept",
      reason: "er leise ist",
      reasonDisowned: false,
    });
  });

  it("keeps a chosen option without a reason", () => {
    expect(check({ status: "chosen", option: "Kork", reason: null })).toEqual({
      kind: "kept",
      reason: null,
      reasonDisowned: false,
    });
  });

  it.each(["", "   "])("learns nothing from a blank reason %j, which quotes no words", (reason) => {
    expect(check({ status: "chosen", option: "Kork", reason: own(reason) })).toEqual({
      kind: "dropped",
      drop: "decision-unanchored",
    });
  });

  it("reads a reason from another of the person's own sources", () => {
    const previous = "Weil er leise ist.";
    expect(
      check({ status: "chosen", option: "Kork", reason: own("er leise ist") }, [
        EVIDENCE,
        previous,
      ]),
    ).toEqual({ kind: "kept", reason: "er leise ist", reasonDisowned: false });
  });

  it.each([
    ["someone else's", { by: "other" }],
    ["asked", { mood: "asked" }],
    ["supposed", { mood: "supposed" }],
    ["denied", { polarity: "negated" }],
  ] as const)("keeps the choice but not a reason the model marks as %s", (_, marks) => {
    expect(check({ status: "chosen", option: "Kork", reason: own("er leise ist", marks) })).toEqual(
      { kind: "kept", reason: null, reasonDisowned: true },
    );
  });

  it("learns nothing from an unstructured item", () => {
    expect(check(null)).toEqual({ kind: "dropped", drop: "decision-unstructured" });
  });

  it.each(DECISION_STATUSES.filter((status) => status !== "chosen"))(
    "learns nothing the model classifies as %s",
    (status) => {
      expect(check({ status, option: "Kork", reason: null })).toEqual({
        kind: "dropped",
        drop: "decision-not-chosen",
      });
    },
  );

  it.each([
    ["an invented option", { status: "chosen", option: "Filz", reason: null }],
    ["an empty option", { status: "chosen", option: "  ", reason: null }],
    ["an option only in the reason", { status: "chosen", option: "leise", reason: null }],
    ["an invented reason", { status: "chosen", option: "Kork", reason: own("er billig ist") }],
    [
      "an invented reason marked as someone else's",
      { status: "chosen", option: "Kork", reason: own("er billig ist", { by: "other" }) },
    ],
    ["a part of a word as option", { status: "chosen", option: "or", reason: null }],
    ["a single letter as option", { status: "chosen", option: "K", reason: null }],
    [
      "a paraphrased reason",
      { status: "chosen", option: "Kork", reason: own("weil es ruhig ist") },
    ],
  ] as const)("learns nothing from %s", (_, decision) => {
    expect(check(decision)).toEqual({ kind: "dropped", drop: "decision-unanchored" });
  });
});

describe("isQuotedFrom", () => {
  it("ignores composition and runs of whitespace, nothing else", () => {
    expect(isQuotedFrom("für  Kork", ["Ich habe mich fu\u0308r Kork entschieden"])).toBe(true);
    expect(isQuotedFrom("für KORK", ["Ich habe mich für Kork entschieden"])).toBe(false);
    expect(isQuotedFrom("für Korken", ["Ich habe mich für Kork entschieden"])).toBe(false);
    expect(isQuotedFrom("Kor", ["Ich habe mich für Kork entschieden"])).toBe(false);
    expect(isQuotedFrom("ork", ["Ich habe mich für Kork entschieden"])).toBe(false);
    expect(isQuotedFrom("Kork entschieden.", ["Ich habe mich für Kork entschieden."])).toBe(true);
  });

  it.each([
    ["C", "I use C# daily", false],
    ["C", "I use C++ daily", false],
    ["C#", "I use C# daily", true],
    ["C++", "I use C++ daily", true],
    ["snake", "my snake_case names", false],
    ["Kork", "\u{1D49C}Kork", false],
    ["Kork", "Kork\u{1D49C}", false],
    ["\u{1D49C}", "x \u{1D49C} y", true],
    ["Kork", "\u{1F600}Kork", true],
  ])("reads %j in %j as a whole quote: %s", (quote, source, whole) => {
    expect(isQuotedFrom(quote, [source])).toBe(whole);
  });

  it("finds no quote in no source", () => {
    expect(isQuotedFrom("Kork", [])).toBe(false);
  });
});

describe("quotes on character boundaries", () => {
  it("never quotes half of a character", () => {
    expect(isQuotedFrom("\ud835", ["𝒜"])).toBe(false);
    expect(isQuotedFrom("\udc9c", ["𝒜"])).toBe(false);
    expect(isQuotedFrom("𝒜", ["𝒜"])).toBe(true);
    expect(isQuotedFrom("\udfff", ["\udfff"])).toBe(true);
  });
});
