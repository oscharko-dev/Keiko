import { describe, expect, it } from "vitest";

import {
  DECISION_STATUSES,
  isQuotedFrom,
  rawDecision,
  verifyDecision,
  type RawDecision,
} from "./decision-structure.js";

const SAID = "Ich habe mich für Kork entschieden, weil er leise ist.";
const EVIDENCE = "Ich habe mich für Kork entschieden";

function check(decision: RawDecision | null, messages: readonly string[] = [SAID]): unknown {
  return verifyDecision(decision, { evidence: EVIDENCE, messages });
}

describe("rawDecision", () => {
  it("reads a decision that matches the schema exactly", () => {
    expect(rawDecision({ status: "chosen", option: "Kork", reason: null })).toEqual({
      status: "chosen",
      option: "Kork",
      reason: null,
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
    ["an extra key", { status: "chosen", option: "Kork", reason: null, sure: true }],
    ["a missing option", { status: "chosen", reason: null }],
  ])("reads nothing from %s", (_, value) => {
    expect(rawDecision(value)).toBeNull();
  });
});

describe("verifyDecision", () => {
  it("keeps a chosen option quoted from the evidence with its quoted reason", () => {
    expect(check({ status: "chosen", option: "Kork", reason: "er leise ist" })).toEqual({
      kind: "kept",
      reason: "er leise ist",
    });
  });

  it("keeps a chosen option without a reason", () => {
    expect(check({ status: "chosen", option: "Kork", reason: null })).toEqual({
      kind: "kept",
      reason: null,
    });
  });

  it.each(["", "   "])("reads a blank reason %j as none", (reason) => {
    expect(check({ status: "chosen", option: "Kork", reason })).toEqual({
      kind: "kept",
      reason: null,
    });
  });

  it("reads a reason from the person's previous message", () => {
    const previous = "Weil er leise ist.";
    expect(
      check({ status: "chosen", option: "Kork", reason: "er leise ist" }, [EVIDENCE, previous]),
    ).toEqual({ kind: "kept", reason: "er leise ist" });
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
    ["an invented reason", { status: "chosen", option: "Kork", reason: "er billig ist" }],
    ["a part of a word as option", { status: "chosen", option: "or", reason: null }],
    ["a single letter as option", { status: "chosen", option: "K", reason: null }],
    ["a paraphrased reason", { status: "chosen", option: "Kork", reason: "weil es ruhig ist" }],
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

  it("finds no quote in no source", () => {
    expect(isQuotedFrom("Kork", [])).toBe(false);
  });
});
