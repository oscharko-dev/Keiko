import { describe, expect, it } from "vitest";

import {
  decideFactRelation,
  mostSimilarFacts,
  statesSameFact,
  type FactRelationLabel,
  type KnownFact,
} from "./fact-relation.js";

// Since #4205 L4 the model's label decides a relation; code checks only structure. No word of any
// language compares two facts.
describe("statesSameFact", () => {
  it.each([
    ["Ich nutze Vim", "ich nutze vim."],
    ["I use  Vim, daily", "I use Vim daily"],
    ["Ich heiße Jürgen", "Ich heisse Jurgen"],
  ])("reads %j and %j as one fact", (a, b) => {
    expect(statesSameFact(a, b)).toBe(true);
  });

  it.each([
    ["Anna reports to Berta", "Berta reports to Anna"],
    ["I like tables", "I don't like tables"],
    ["PostgreSQL 14", "PostgreSQL 16"],
    ["I use Vim", "I use Vim daily"],
    ["", ""],
    ["...", "..."],
  ])("keeps %j and %j apart", (a, b) => {
    expect(statesSameFact(a, b)).toBe(false);
  });
});

describe("decideFactRelation", () => {
  const known: readonly KnownFact[] = [
    { id: "k-1", body: "Ich nutze PostgreSQL 14" },
    { id: "k-2", body: "Ich wohne in Bonn", fixed: true },
  ];
  const related = known[0];
  const fixed = known[1];
  if (related === undefined || fixed === undefined) throw new Error("fixture");

  it.each([
    ["new", { kind: "new" }],
    // Confirming other words would lose them; a replacement keeps the older fact as history.
    ["same", { kind: "new" }],
    ["update", { kind: "supersede", factId: "k-1", basis: "labelled-change" }],
    ["contradiction", { kind: "supersede", factId: "k-1", basis: "labelled-change" }],
  ] as const)("follows the model's %s label for the fact it names", (label, decision) => {
    expect(decideFactRelation({ body: "Ich nutze PostgreSQL 16", label, related, known })).toEqual(
      decision,
    );
  });

  it.each(["new", "same", "update", "contradiction"] satisfies FactRelationLabel[])(
    "confirms the same words in the same order whatever the label (%s)",
    (label) => {
      expect(decideFactRelation({ body: "ich nutze PostgreSQL 14.", label, known })).toEqual({
        kind: "confirm",
        factId: "k-1",
      });
    },
  );

  it("learns a new fact when the model names no fact it was shown", () => {
    expect(decideFactRelation({ body: "Ich nutze PostgreSQL 16", label: "update", known })).toEqual(
      { kind: "new" },
    );
  });

  it("never replaces a fact the learner may not change, and confirms its exact repeat", () => {
    const body = "Ich wohne in Köln";
    expect(decideFactRelation({ body, label: "update", related: fixed, known })).toEqual({
      kind: "new",
    });
    expect(
      decideFactRelation({ body: fixed.body, label: "update", related: fixed, known }),
    ).toEqual({ kind: "confirm", factId: fixed.id });
  });
});

describe("mostSimilarFacts", () => {
  const known: readonly KnownFact[] = [
    { id: "a", body: "Ich wohne in Bonn" },
    { id: "b", body: "Ich nutze PostgreSQL 14" },
    { id: "c", body: "Ich trinke Tee" },
  ];

  it("shows the facts that read most like the message first, up to the limit", () => {
    expect(mostSimilarFacts("Ich nutze PostgreSQL 16", known, 2).map(({ id }) => id)).toEqual([
      "b",
      expect.any(String),
    ]);
    expect(mostSimilarFacts("Ich nutze PostgreSQL 16", known, 3)).toHaveLength(3);
  });

  it("keeps a dissimilar fact eligible while there is room", () => {
    expect(
      mostSimilarFacts("Ab jetzt lieber Listen", known, 8)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(["a", "b", "c"]);
  });

  it("shows nothing for a message without words", () => {
    expect(mostSimilarFacts(" ... ", known, 8)).toEqual([]);
  });
});
