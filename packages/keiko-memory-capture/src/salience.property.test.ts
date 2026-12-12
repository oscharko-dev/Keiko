import { expect, it } from "vitest";

import type { MemoryId, MemoryProposalId, UserId } from "@oscharko-dev/keiko-contracts/memory";

import { checkProperty, propertySettings } from "../../../tests/support/property-testing.js";
import { extractSalientMemories } from "./salience.js";
import type { CaptureContext } from "./types.js";

const CONTEXT: CaptureContext = {
  userId: "fixture-user" as UserId,
  nowMs: 1,
  newMemoryId: () => "fixture-memory" as MemoryId,
  newProposalId: () => "fixture-proposal" as MemoryProposalId,
};

const DECISIONS = [
  [
    "I chose canvas for the cover",
    "it folds flat",
    "I chose linen for the lining",
    "it dries quickly",
    " because ",
    ["; ", ", and ", " and "],
  ],
  [
    "Ich wähle Leinen für den Bezug",
    "es schnell trocknet",
    "ich wähle Kork für den Boden",
    "er Wärme speichert",
    ", weil ",
    ["; ", ", und ", " und "],
  ],
] as const;

it("binds reasons to the evidenced decision across coordinating boundaries", async () => {
  const name = "stated-decision-reason-locality";
  const { runs } = propertySettings({ name });
  let checked = 0;
  await checkProperty({
    name,
    runs,
    generate: (random) => ({
      separator: random.pick([0, 1, 2] as const),
      closing: random.pick([".", "!", ""] as const),
    }),
    property: async ({ separator, closing }) => {
      for (const [first, firstReason, second, secondReason, causal, joins] of DECISIONS) {
        const outcomes = await extractSalientMemories(
          {
            userText:
              first +
              causal +
              firstReason +
              joins[separator] +
              second +
              causal +
              secondReason +
              closing,
            knownFacts: [],
            context: CONTEXT,
          },
          {
            callModel: () =>
              Promise.resolve(
                JSON.stringify(
                  [first, second].map((claim) => ({
                    type: "decision",
                    body: claim,
                    evidence: claim,
                    about: "self",
                  })),
                ),
              ),
            now: () => CONTEXT.nowMs,
            newMemoryId: CONTEXT.newMemoryId,
            newProposalId: CONTEXT.newProposalId,
          },
        );
        const reasons = outcomes.map((outcome) => {
          const payload = outcome.kind === "candidate" ? outcome.proposal.payload : undefined;
          return payload?.kind === "key-value"
            ? payload.entries.find(({ key }) => key === "reason")?.value
            : undefined;
        });
        expect(reasons).toEqual([firstReason, secondReason]);
        checked += 2;
      }
    },
  });
  expect(checked).toBe(4 * runs);
});
