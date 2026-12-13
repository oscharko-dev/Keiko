import { describe, expect, it } from "vitest";

import {
  LINEAR_RATIO_MAX,
  measureScaling,
  scalingRatio,
} from "../../../tests/support/property-testing.js";
import {
  choicesIn,
  comparisonIncludesOption,
  isDeniedChoice,
  isNearMissChoice,
} from "./decision-text.js";

describe("comparisonIncludesOption", () => {
  it.each([
    ["I compared cork with felt, which is cheap", "felt"],
    ["I compared cork, which is cheap, with felt", "cork"],
    ["I compared cork, which is cheap, and felt", "felt"],
    ["Ich habe Kork mit Filz, der billig ist, verglichen", "filz"],
  ])("reads an aside as part of its option (%s)", (comparison, option) => {
    expect(comparisonIncludesOption(comparison, option)).toBe(true);
  });

  it.each([
    ["I compared cork with felt, that, and wool", "wool"],
    ["I compared cork, which is cheap, felt and wool", "wool"],
    ["I compared cork, felt, and wool", "wool"],
    ["Ich habe Kork, der billig ist, Filz und Wolle verglichen", "wolle"],
  ])("reads a list of three as no two-way comparison (%s)", (comparison, option) => {
    expect(comparisonIncludesOption(comparison, option)).toBe(false);
  });
});

describe("isNearMissChoice", () => {
  it.each([
    ["Ich habe mich fast für Kork interessiert und mich dann für Tee entschieden", false],
    ["Ich habe mich fast für Kork und dann für Tee entschieden", false],
    ["Ich habe beinahe Kork gewählt", true],
    ["Ich habe mich für die wirklich fast neuen Möbel entschieden", false],
    ["Fast habe ich immer Kork gewählt", false],
    ["Beinahe habe ich mich immer für Kork entschieden", false],
    ["Ich habe mich fast für alle Räume entschieden", false],
    ["Fast habe ich Kork für alle Räume gewählt", true],
    ["Fast habe ich, nach langem Nachdenken, Kork gewählt", true],
    ["I almost, honestly, chose cork", true],
    ["I, almost, chose cork", true],
    ["Ich habe, fast, Kork gewählt", true],
    ["Ich habe mich, fast, für Kork und dann, nach langem Nachdenken, für Tee entschieden", false],
  ])("reads %j as a near miss: %s", (clause, nearMiss) => {
    expect(isNearMissChoice(clause)).toBe(nearMiss);
  });

  it.each(["mich fast ", "I almost ", "fast schon fest für "])(
    "reads a clause in linear time however many near-miss words it repeats (%j)",
    (piece) => {
      const scaling = measureScaling({
        build: (size) => `${piece.repeat(Math.ceil(size / piece.length))}entschieden`,
        run: (text) => isNearMissChoice(text),
        size: 2_000,
        maximumSize: 2_000,
      });
      expect(scaling.measurable, JSON.stringify(scaling)).toBe(true);
      expect(scalingRatio(scaling), JSON.stringify(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
    },
  );
});

describe("isDeniedChoice", () => {
  it.each([
    ["I did not choose cork", true],
    ["I never chose cork", true],
    ["I didn't pick cork", true],
    ["I did not really choose cork", true],
    ["I never hesitated to choose cork", false],
    ["I chose not to use Redis", false],
    ["Ich habe mich nicht für Kork entschieden", true],
    ["Ich habe mich für Kork nicht entschieden", true],
    ["Ich habe mich für das nicht entschieden", true],
    ["Ich habe mich für die nicht brennbaren Möbel entschieden", true],
    ["Ich habe mich für das nicht letzte Woche entschieden", true],
    ["Ich habe mich für Kork, nicht für Filz entschieden", false],
  ])("reads %j as a denied choice: %s", (clause, denied) => {
    expect(isDeniedChoice(clause)).toBe(denied);
  });

  it.each([
    "I did not choose cork, ",
    "Ich habe mich nicht für Kork, nicht für Filz entschieden, ",
  ])("reads a clause in linear time however many denied choices it repeats (%j)", (piece) => {
    const scaling = measureScaling({
      build: (size) => piece.repeat(Math.ceil(size / piece.length)),
      run: (text) => isDeniedChoice(text),
      size: 4_000,
      maximumSize: 4_000,
    });
    expect(scaling.measurable, JSON.stringify(scaling)).toBe(true);
    expect(scalingRatio(scaling), JSON.stringify(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });
});

describe("choicesIn", () => {
  it.each([
    ["I chose cork for the walls", 1],
    ["I decided to set the review interval to two weeks", 1],
    ["I chose cork for the walls and oak for the floor", 2],
    ["I chose cork for the walls, oak for the floor", 2],
    ["I chose cork, felt and wool", 2],
    ["I chose oak, finally", 1],
    ["I chose cork for the walls, which is cheap", 1],
    ["I chose cork for the walls and I chose oak for the floor", 2],
    ["Ich wähle Kork für die Wände und Eiche für den Boden", 2],
    ["I almost chose cork", 0],
    ["I like tea", 0],
  ])("counts the choices %j states", (clause, count) => {
    expect(choicesIn(clause)).toBe(count);
  });
});
