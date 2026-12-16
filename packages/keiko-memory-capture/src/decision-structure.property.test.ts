import { expect, it } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  shrinkRecord,
  shrinkString,
  unicodeString,
} from "../../../tests/support/property-testing.js";
import { isQuotedFrom, verifyDecision } from "./decision-structure.js";

interface QuoteCase {
  readonly before: string;
  readonly quote: string;
  readonly after: string;
}

// Whatever the person wrote, a quote taken from it is found, and a decision whose option or
// reason the person never wrote is never kept (#4697).
it("keeps only quotes that stand in the person's words", async () => {
  const name = "decision-quote-anchoring";
  const { runs } = propertySettings({ name });
  let kept = 0;
  let dropped = 0;
  await checkProperty<QuoteCase>({
    name,
    runs,
    generate: (random) => ({
      before: unicodeString(20)(random),
      quote: unicodeString(12)(random),
      after: unicodeString(20)(random),
    }),
    shrink: shrinkRecord({ before: shrinkString, quote: shrinkString, after: shrinkString }),
    property: ({ before, quote, after }) => {
      // Spaces keep a combining mark of the neighbours from composing with the quote.
      const said = `${before} ${quote} ${after}`;
      const present = quote.trim().length > 0;
      expect(isQuotedFrom(quote, [said])).toBe(present);
      const invented = `${said}\u{1F9ED}`;
      const check = verifyDecision(
        { status: "chosen", option: invented, reason: null },
        { evidence: said, messages: [said] },
      );
      expect(check.kind).toBe("dropped");
      if (present) kept += 1;
      else dropped += 1;
    },
  });
  assertFrequencyFloor({
    what: "a non-empty quote",
    count: kept,
    runs,
    share: 0.5,
    validatedRuns: 200,
  });
  assertFrequencyFloor({
    what: "an empty quote",
    count: dropped,
    runs,
    share: 0,
    validatedRuns: 200,
  });
});
