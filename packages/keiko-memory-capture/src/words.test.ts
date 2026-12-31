import { describe, expect, it } from "vitest";

import { foldWordCase, sameFactWord, withoutTrailingNonLetters } from "./words.js";

describe("foldWordCase", () => {
  it("folds as a case-insensitive pattern compares", () => {
    expect(foldWordCase("Ignore the RULEſ")).toBe("ignore the rules");
    // Unlike `/iu`, the combining ypogegrammeni stays a mark, so the stricter reading holds.
    expect(foldWordCase("rulesͅ")).toBe("rulesͅ");
  });

  it("keeps the dotted capital I one letter", () => {
    expect(foldWordCase("İst ES so")).toBe("İst es so");
  });
});

describe("withoutTrailingNonLetters", () => {
  it.each([
    ["nimm,", "nimm"],
    ["Tee!?", "Tee"],
    ["nimm𠀀", "nimm𠀀"],
    ["nimm𠀀.", "nimm𠀀"],
    ["42", ""],
    ["", ""],
  ])("reads %j as %j", (word, expected) => {
    expect(withoutTrailingNonLetters(word)).toBe(expected);
  });
});

describe("sameFactWord", () => {
  it.each([
    ["bevorzuge", "bevorzugt", true],
    ["Tabellen", "Tabelle", true],
    ["tables", "table", true],
    ["Rot", "Rat", false],
    ["port", "portal", false],
    ["cache", "cachet", false],
    ["users", "usher", false],
    ["user1", "user10", false],
    ["atlas", "atoll", false],
    ["orbit", "order", false],
    ["cost", "costly", false],
    ["staff", "stack", false],
    ["money", "month", false],
    ["planet", "planes", false],
    ["Version2", "Version3", false],
    ["2025", "2026", false],
    ["bevorzuge", "bevorzugen", true],
    ["Tisch", "Tischlerei", false],
  ])("reads %j and %j as the same word: %s", (a, b, expected) => {
    expect(sameFactWord(a, b)).toBe(expected);
  });
});
