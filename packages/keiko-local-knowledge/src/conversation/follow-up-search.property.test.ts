// Linear-time property of the follow-up search grammar (#4799): a model reply is hostile input, so
// recognising a `SEARCH:` line never takes more than linear time, whatever runs of marks it holds.

import { describe, expect, it } from "vitest";

import {
  LINEAR_RATIO_MAX,
  measureScaling,
  scalingRatio,
} from "../../../../tests/support/property-testing.js";
import { isFollowUpSearchShaped, parseFollowUpSearchRequest } from "./follow-up-search.js";

const HANG_GUARD_MS = 5_000;
const MINIMUM_MS = 10;

type Shape = (size: number) => string;

// Runs of emphasis marks and quotes that are not at the end are what an end-anchored pattern
// rescans from every position.
const SHAPES: readonly (readonly [string, Shape])[] = [
  ["emphasis run before a word", (size): string => `${"*".repeat(size)}x`],
  ["underscore run inside a search line", (size): string => `SEARCH: ${"_".repeat(size)}x`],
  ["quote run inside a search line", (size): string => `SEARCH: ${"\u201c".repeat(size)}x`],
  ["space run before an inner carriage return", (size): string => `SEARCH:${" ".repeat(size)}x\ry`],
  ["tab run before an inner line feed", (size): string => `SEARCH:${"\t".repeat(size)}x\ny`],
  [
    "nonbreaking spaces before an inner line break",
    (size): string => `SEARCH:${"\u00a0".repeat(size)}x\ry`,
  ],
  ["whitespace before a missing colon", (size): string => `SEARCH${" ".repeat(size)}x`],
  ["whitespace before a colon", (size): string => `SEARCH${" ".repeat(size)}: words`],
  ["backtick runs on both sides", (size): string => `${"`".repeat(size)}a${"`".repeat(size)}b`],
];

function expectLinear(name: string, build: Shape, rule: (text: string) => unknown): void {
  const scaling = measureScaling({
    build,
    run: rule,
    size: 2_000,
    maximumSize: 64_000,
    minimumMs: MINIMUM_MS,
  });
  const detail = `${name}: ${JSON.stringify(scaling)}`;
  expect(scaling.largeMs, detail).toBeLessThan(HANG_GUARD_MS);
  if (scaling.measurable) expect(scalingRatio(scaling), detail).toBeLessThan(LINEAR_RATIO_MAX);
  else expect(scaling.largeMs, detail).toBeLessThan(MINIMUM_MS * LINEAR_RATIO_MAX);
}

describe("follow-up search grammar in linear time", () => {
  for (const [name, build] of SHAPES) {
    it(`recognises a reply with ${name} in linear time`, () => {
      expectLinear(name, build, isFollowUpSearchShaped);
      expectLinear(name, build, parseFollowUpSearchRequest);
    });
  }
});

describe("follow-up search line boundaries", () => {
  it.each([
    ["line", "\u2028"],
    ["paragraph", "\u2029"],
  ])("rejects an internal %s separator", (_name, separator) => {
    for (const reply of [`SEARCH${separator}: notice period`, `SEARCH: notice${separator}period`]) {
      expect(isFollowUpSearchShaped(reply)).toBe(false);
      expect(parseFollowUpSearchRequest(reply)).toBeUndefined();
    }
  });

  it.each(["\t", "\u00a0"])("trims a run of %j before the words", (space) => {
    const reply = `SEARCH:${space.repeat(4096)}notice period`;
    expect(isFollowUpSearchShaped(reply)).toBe(true);
    expect(parseFollowUpSearchRequest(reply)).toBe("notice period");
  });
});

describe("spacing around a follow-up search colon", () => {
  it.each(["\u00a0", "\u3000"])("recognises padded search words after %j", (padding) => {
    const prefix = `SEARCH${" \t".repeat(8192)}`;
    const request = `${prefix}:${padding}notice period`;
    expect(isFollowUpSearchShaped(request)).toBe(true);
    expect(parseFollowUpSearchRequest(request)).toBe("notice period");
    expect(parseFollowUpSearchRequest(`${prefix}:${padding}`)).toBeUndefined();
  });
});
