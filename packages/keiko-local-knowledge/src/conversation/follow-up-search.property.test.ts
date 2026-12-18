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
