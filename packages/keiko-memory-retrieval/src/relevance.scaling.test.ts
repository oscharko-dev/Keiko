import { describe, expect, it } from "vitest";

import {
  LINEAR_RATIO_MAX,
  measureScaling,
  scalingRatio,
} from "../../../tests/support/property-testing.js";
import { sharedInformativeWordCountInText } from "./relevance.js";

describe("the Coding word comparison on long texts", () => {
  it.each(["CI is red ", "isolated sockets ", "Tabelle Tabellen ", "a, ", ",\n"])(
    "compares a repeated %j in linear time",
    (unit) => {
      const scaling = measureScaling({
        build: (size) => unit.repeat(Math.ceil(size / unit.length)),
        run: (text) => sharedInformativeWordCountInText(text, text),
        size: 2_000,
        maximumSize: 32_000,
      });
      expect(scaling.measurable).toBe(true);
      expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
    },
    20_000,
  );
});
