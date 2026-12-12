import { expect, it } from "vitest";

import type { MemoryId, MemoryProposalId, UserId } from "@oscharko-dev/keiko-contracts/memory";

import { checkProperty, propertySettings } from "../../../tests/support/property-testing.js";
import { extractSalientMemories } from "./salience.js";
import type { CaptureContext, SalienceOutcome } from "./types.js";

const CONTEXT: CaptureContext = {
  userId: "fixture-user" as UserId,
  nowMs: 1,
  newMemoryId: () => "fixture-memory" as MemoryId,
  newProposalId: () => "fixture-proposal" as MemoryProposalId,
};

function learn(
  userText: string,
  modelItems: readonly object[],
  previousUserText?: string,
): Promise<readonly SalienceOutcome[]> {
  return extractSalientMemories(
    {
      userText,
      ...(previousUserText === undefined ? {} : { previousUserText }),
      knownFacts: [],
      context: CONTEXT,
    },
    {
      callModel: () => Promise.resolve(JSON.stringify(modelItems)),
      now: () => CONTEXT.nowMs,
      newMemoryId: CONTEXT.newMemoryId,
      newProposalId: CONTEXT.newProposalId,
    },
  );
}

const DECISIONS = [
  [
    "I chose canvas for the cover",
    "it folds flat",
    "I selected linen for the lining",
    "it dries quickly",
    " because ",
    ["; ", ", and ", " and ", ", "],
  ],
  [
    "Ich wähle Leinen für den Bezug",
    "es schnell trocknet",
    "ich nehme Kork für den Boden",
    "er Wärme speichert",
    ", weil ",
    ["; ", ", und ", " und ", ", "],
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
      separator: random.pick([0, 1, 2, 3] as const),
      closing: random.pick([".", "!", ""] as const),
    }),
    property: async ({ separator, closing }) => {
      for (const [first, firstReason, second, secondReason, causal, joins] of DECISIONS) {
        const outcomes = await learn(
          first +
            causal +
            firstReason +
            joins[separator] +
            second +
            causal +
            secondReason +
            closing,
          [first, second].map((claim) => ({
            type: "decision",
            body: claim,
            evidence: claim,
            about: "self",
          })),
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

it("keeps both options of an explicit choice and rejects the same words as a question or quote", async () => {
  const name = "stated-comparison-completeness";
  const { runs } = propertySettings({ name });
  let checked = 0;
  await checkProperty({
    name,
    runs,
    generate: (random) => ({
      english: random.pick(["over", "rather than", "instead of"]),
      german: random.pick(["statt", "anstatt", "gegenüber"]),
      gap: random.pick([" ", "  ", "\t"]),
    }),
    property: async ({ english, german, gap }) => {
      for (const body of [
        ["I chose linen", english, "canvas"].join(gap),
        ["Ich wähle Leinen", german, "Segeltuch"].join(gap),
      ]) {
        expect(await learn(`${body}.`, [])).toMatchObject([
          { kind: "candidate", proposal: { type: "decision", body } },
        ]);
        expect(await learn(`${body}?`, [])).toEqual([]);
        expect(await learn(`"${body}."`, [])).toEqual([]);
        checked += 3;
      }
    },
  });
  expect(checked).toBe(6 * runs);
});

it("binds a concrete recurring rule only after a stated owned topic", async () => {
  const name = "announced-rule-subject";
  const { runs } = propertySettings({ name });
  let checked = 0;
  await checkProperty({
    name,
    runs,
    generate: (random) => ({
      english: random.pick(["must show", "always show", "must include"]),
      german: random.pick([
        "müssen die Nummer ausweisen",
        "enthalten immer eine Nummer",
        "sollen die Nummer ausweisen",
      ]),
      closing: random.pick([".", "!", ""]),
    }),
    property: async ({ english, german, closing }) => {
      const englishRule = `${english} a reference number`;
      for (const [pronoun, rule, topic, earlier] of [
        ["They", englishRule, "My receipts", "I have a new rule for my receipts"],
        ["Sie", german, "Meine Quittungen", "Ich habe eine neue Regel für meine Quittungen"],
      ] as const) {
        const text = `${pronoun} ${rule}${closing}`;
        expect(await learn(text, [], `${earlier}.`)).toMatchObject([
          { kind: "candidate", proposal: { type: "procedural", body: `${topic} ${rule}` } },
        ]);
        expect(await learn(text, [], `${earlier}?`)).toEqual([]);
        expect(await learn(text, [])).toEqual([]);
        checked += 3;
      }
    },
  });
  expect(checked).toBe(6 * runs);
});

it("links only a full option from the comparison", async () => {
  const name = "comparison-option-identity";
  const { runs } = propertySettings({ name });
  let checked = 0;
  await checkProperty({
    name,
    runs,
    generate: (random) => ({
      english: random.pick(["dark", "light", "smooth"]),
      german: random.pick(["dunklen", "hellen", "glatten"]),
      join: random.pick([". ", "; "]),
      places: random.pick([
        ["Bonn", "Ulm"],
        ["Kiel", "Fulda"],
        ["Köln", "Jena"],
      ] as const),
    }),
    property: async ({ english, german, join, places: [first, second] }) => {
      const inputs = [
        [
          `I compared ${english} cork and linen`,
          `I chose ${english} cork`,
          `I chose ${english} slate`,
        ],
        [
          `Ich habe ${german} Kork und Leinen verglichen`,
          `Ich wähle ${german} Kork`,
          `Ich wähle ${german} Schiefer`,
        ],
        [
          `I compared the class in ${first} and the class in ${second}`,
          `I chose the class in ${second}`,
          "I chose the class",
        ],
        [
          `Ich habe den Kurs in ${first} und den Kurs in ${second} verglichen`,
          `Ich wähle den Kurs in ${second}`,
          "Ich wähle den Kurs",
        ],
      ];
      for (const [comparison = "", matched = "", different = ""] of inputs) {
        expect(await learn(comparison + join + matched + ".", [])).toMatchObject([
          { kind: "candidate", proposal: { body: matched, type: "decision" } },
        ]);
        expect(await learn(comparison + join + different + ".", [])).toEqual([]);
        checked += 2;
      }
    },
  });
  expect(checked).toBe(8 * runs);
});

it("links either option when the choice repeats the comparison's shared purpose", async () => {
  const name = "comparison-shared-purpose";
  const { runs } = propertySettings({ name });
  let checked = 0;
  await checkProperty({
    name,
    runs,
    generate: (random) => ({
      join: random.pick([". ", "; "]),
      pick: random.pick([0, 1] as const),
      purpose: random.pick([
        ["the walls", "the floor", "die Wände", "den Boden"],
        ["the handles", "the lid", "die Griffe", "den Deckel"],
        ["the cover", "the lining", "den Bezug", "das Futter"],
      ] as const),
    }),
    property: async ({ join, pick, purpose: [shared, other, geteilt, anders] }) => {
      const english = (["cork", "felt"] as const)[pick];
      const german = (["Kork", "Filz"] as const)[pick];
      const inputs = [
        [
          `I compared cork and felt for ${shared}`,
          `I chose ${english} for ${shared}`,
          `I chose ${english} for ${other}`,
        ],
        [
          `Ich habe Kork und Filz für ${geteilt} verglichen`,
          `Ich wähle ${german} für ${geteilt}`,
          `Ich wähle ${german} für ${anders}`,
        ],
      ];
      for (const [comparison = "", matched = "", different = ""] of inputs) {
        expect(await learn(comparison + join + matched + ".", [])).toMatchObject([
          { kind: "candidate", proposal: { body: matched, type: "decision" } },
        ]);
        expect(await learn(comparison + join + different + ".", [])).toEqual([]);
        checked += 2;
      }
    },
  });
  expect(checked).toBe(4 * runs);
});
