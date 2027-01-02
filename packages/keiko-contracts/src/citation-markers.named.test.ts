import { describe, expect, it } from "vitest";
import { plainCitationMarkers, type PlainCitationMarkers } from "./citation-markers.js";

const NAMES = new Map<number, readonly string[]>([
  [1, ["Lastenheft"]],
  [2, ["Protokoll Lenkung"]],
  [3, ["Tarife, Stand [2026]"]],
  [4, ["7"]],
  [5, ["2, 3"]],
]);

const plain = (text: string): PlainCitationMarkers =>
  plainCitationMarkers(text, (index) => NAMES.get(index) ?? []);

describe("markers that repeat their source's name", () => {
  // The first three are answers of the customer path with a local Gemma model.
  it.each([
    [
      "The value of umschlag-leistung is MARK-kk1001 [1, Lastenheft].",
      "The value of umschlag-leistung is MARK-kk1001 [1].",
    ],
    ["Beschlossen [2, Protokoll Lenkung].", "Beschlossen [2]."],
    ["A [1, Lastenheft] and B [2, Protokoll Lenkung]", "A [1] and B [2]"],
    ["【1，lastenheft】 und [ 1 ; Lastenheft ]", "【1】 und [1]"],
    ["Preis [3, Tarife, Stand [2026]].", "Preis [3]."],
  ])("makes %s plain", (text, expected) => {
    expect(plain(text).text).toBe(expected);
  });

  it.each([
    "[1, Protokoll Lenkung]",
    "[9, Lastenheft]",
    "[1, Lastenheft 2]",
    "[1, Lasten]",
    "[1, 2]",
    "[4, 7]",
    "[5, 2, 3]",
    "[1, Lastenheft](https://git.invalid/lastenheft)",
    "[1, x]",
    "[Lastenheft, 1]",
    "[1, Lastenheft; 2, Protokoll Lenkung]",
    "[1, Lastenheft\n]",
    "`[1, Lastenheft]`",
    "```\n[1, Lastenheft]\n```",
  ])("leaves %s as the model wrote it", (text) => {
    expect(plain(text)).toEqual({ text, rewritten: 0 });
  });

  it("counts what it rewrote", () => {
    expect(plain("[1, Lastenheft] [1, Lastenheft] [1]").rewritten).toBe(2);
  });
});
