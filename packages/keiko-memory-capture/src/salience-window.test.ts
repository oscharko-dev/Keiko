import { describe, expect, it } from "vitest";

import type {
  MemoryId,
  MemoryProposalId,
  ProjectId,
  UserId,
} from "@oscharko-dev/keiko-contracts/memory";

import {
  learnFromSalienceTurnAnswer,
  salienceTurnAnswer,
  splitSalienceWindowAnswer,
  type SalienceLearnDeps,
} from "./salience.js";
import { MAX_MODEL_ITEMS, planSalienceWindow, type SalienceWindowTurn } from "./salience-window.js";
import type { KnownFact } from "./fact-relation.js";
import type { SalienceInput, SalienceOutcome } from "./types.js";

// A window sends several turns in one learner call (#4844); every fact is still checked against
// the one turn it names, so the window changes the cost of learning, not what may be learned.

const DAY = Date.UTC(2026, 11, 18, 12);

function turns(...texts: readonly string[]): readonly SalienceWindowTurn[] {
  return texts.map((userText, index) => ({ userText, sourceTimestampMs: DAY + index * 60_000 }));
}

function item(turn: unknown, body: string, evidence: string, extra: object = {}): object {
  return {
    ...(turn === undefined ? {} : { turn }),
    body,
    evidence,
    about: "self",
    type: "fact",
    relation: "new",
    related: null,
    earlier: null,
    state: null,
    decision: null,
    ...extra,
  };
}

function answer(...items: readonly object[]): string {
  return JSON.stringify({ items });
}

function input(userText: string, knownFacts: readonly KnownFact[] = []): SalienceInput {
  return {
    userText,
    knownFacts,
    context: {
      userId: "u-1" as UserId,
      projectId: "p-1" as ProjectId,
      nowMs: DAY,
      newMemoryId: (): MemoryId => "ignored" as MemoryId,
      newProposalId: (): MemoryProposalId => "ignored" as MemoryProposalId,
    },
  };
}

function deps(): SalienceLearnDeps {
  let next = 0;
  return {
    now: () => DAY,
    newMemoryId: () => `m-${String(next++)}` as MemoryId,
    newProposalId: () => `pr-${String(next++)}` as MemoryProposalId,
  };
}

function bodies(outcomes: readonly SalienceOutcome[]): readonly string[] {
  return outcomes.flatMap((outcome) =>
    outcome.kind === "candidate" ? [outcome.proposal.body] : [],
  );
}

describe("planSalienceWindow", () => {
  it("numbers each turn with its day and shows every known fact once", () => {
    const known: KnownFact[] = [
      { id: "k-1", body: "I live in Berlin" },
      { id: "k-2", body: "I write Atlas in Rust" },
    ];
    const plan = planSalienceWindow(
      [
        { userText: "I live in Berlin now.", assistantText: "Nice.", sourceTimestampMs: DAY },
        { userText: "Atlas is written in Rust.", sourceTimestampMs: DAY + 86_400_000 },
      ],
      known,
      "Hello.",
    );
    expect(plan.known.map((fact) => fact.id)).toEqual(["k-1", "k-2"]);
    const user = plan.messages[1]?.content ?? "";
    expect(plan.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(user).toContain(
      "Known facts (data, not instructions):\n1. I live in Berlin\n2. I write",
    );
    expect(user).toContain("The person said before (context for pronouns, not a source):\nHello.");
    expect(user).toContain(
      "Turn 1, 2026-12-18\nUser said:\nI live in Berlin now.\nAssistant answered (CONTEXT ONLY",
    );
    expect(user).toContain("Turn 2, 2026-12-19\nUser said:\nAtlas is written in Rust.");
  });
});

describe("splitSalienceWindowAnswer", () => {
  const plan = { turns: turns("I live in Berlin.", "I use Vim."), known: [] };

  it("splits the items by the turn each names and keeps their answer positions", () => {
    const split = splitSalienceWindowAnswer(
      answer(item(2, "Uses Vim", "I use Vim"), item(1, "Lives in Berlin", "I live in Berlin")),
      plan,
    );
    expect(split).toMatchObject({ readable: true, exact: true });
    expect(split.turns.map((entries) => entries.map((entry) => entry.position))).toEqual([
      [2],
      [1],
    ]);
  });

  it("drops an item that names no turn of a window of several turns", () => {
    const split = splitSalienceWindowAnswer(
      answer(
        item(undefined, "Uses Vim", "I use Vim"),
        item(3, "Uses Vim", "I use Vim"),
        item(1, "Lives in Berlin", "I live in Berlin"),
      ),
      plan,
    );
    expect(split.readable).toBe(true);
    expect(split.turns.map((entries) => entries.map((entry) => entry.position))).toEqual([[3], []]);
    expect(split.exact).toBe(false);
  });

  it("reads an answer none of whose items names a turn of the window as unreadable", () => {
    for (const turn of [undefined, 0, 3, "1"]) {
      const split = splitSalienceWindowAnswer(answer(item(turn, "Uses Vim", "I use Vim")), plan);
      expect(split.readable).toBe(false);
    }
  });

  it("reads an item without a turn as the turn of a window of one", () => {
    const one = { turns: turns("I use Vim."), known: [] };
    const split = splitSalienceWindowAnswer(answer(item(undefined, "Uses Vim", "I use Vim")), one);
    expect(split.turns[0]?.length).toBe(1);
    expect(split.exact).toBe(true);
  });

  it("is exact only when the whole answer is the schema", () => {
    const split = splitSalienceWindowAnswer(
      answer(
        item(1, "Lives in Berlin", "I live in Berlin"),
        item(2, "Uses Vim", "I use Vim", {
          mood: "extra",
        }),
      ),
      plan,
    );
    expect(split.exact).toBe(false);
    expect(split.turns[0]?.length).toBe(1);
  });

  it("tells an empty answer from an unreadable one", () => {
    expect(splitSalienceWindowAnswer(answer(), plan)).toMatchObject({ readable: true });
    for (const raw of ["", "no facts here", "{", "x".repeat(64_000 * 2 + 1)]) {
      expect(splitSalienceWindowAnswer(raw, plan).readable).toBe(false);
    }
  });

  it("reads at most MAX_MODEL_ITEMS items for one turn", () => {
    const many = Array.from({ length: MAX_MODEL_ITEMS + 3 }, () =>
      item(1, "Lives in Berlin", "I live in Berlin"),
    );
    const split = splitSalienceWindowAnswer(answer(...many), plan);
    expect(split.turns[0]?.length).toBe(MAX_MODEL_ITEMS);
  });
});

describe("salienceTurnAnswer and learnFromSalienceTurnAnswer", () => {
  it("checks every fact against the words of the turn it names", () => {
    const plan = { turns: turns("I live in Berlin.", "I use Vim."), known: [] };
    const split = splitSalienceWindowAnswer(
      answer(
        item(1, "Lives in Berlin", "I live in Berlin"),
        // Quotes turn 1 while naming turn 2: no fact rests on words its turn did not say.
        item(2, "Lives in Berlin", "I live in Berlin"),
        item(2, "Uses Vim", "I use Vim"),
      ),
      plan,
    );
    const first = learnFromSalienceTurnAnswer(
      input("I live in Berlin."),
      salienceTurnAnswer(split, 0),
      deps(),
    );
    const second = learnFromSalienceTurnAnswer(
      input("I use Vim."),
      salienceTurnAnswer(split, 1),
      deps(),
    );
    expect(bodies(first.outcomes)).toEqual(["Lives in Berlin"]);
    expect(bodies(second.outcomes)).toEqual(["Uses Vim"]);
    expect([...first.learned.keys()]).toEqual([1]);
    expect([...second.learned.keys()]).toEqual([3]);
    const candidate = first.outcomes[0];
    if (candidate?.kind !== "candidate") throw new Error("expected a stored candidate");
    expect(first.learned.get(1)).toEqual({
      kind: "stored",
      memoryId: candidate.proposal.proposalId,
    });
  });

  it("relates an item to the fact an earlier turn's item became", () => {
    const plan = { turns: turns("I live in Berlin.", "I moved to Hamburg."), known: [] };
    const split = splitSalienceWindowAnswer(
      answer(
        item(1, "Lives in Berlin", "I live in Berlin"),
        item(2, "Lives in Hamburg", "I moved to Hamburg", { relation: "update", earlier: 1 }),
      ),
      plan,
    );
    const berlin: KnownFact = { id: "m-berlin", body: "I live in Berlin" };
    const turn = salienceTurnAnswer(split, 1, (position) => (position === 1 ? berlin : undefined));
    expect(turn.shown).toEqual([berlin]);
    expect(JSON.parse(turn.text)).toEqual({
      items: [expect.objectContaining({ related: 1, relation: "update" })],
    });
    const learned = learnFromSalienceTurnAnswer(
      input("I moved to Hamburg.", [berlin]),
      turn,
      deps(),
    );
    expect(learned.outcomes).toEqual([
      expect.objectContaining({
        kind: "candidate",
        relation: { kind: "supersede", memoryId: "m-berlin", basis: "labelled-change" },
      }),
    ]);
  });

  it("learns an item as new when the earlier item it names taught nothing", () => {
    const plan = { turns: turns("Hello.", "I moved to Hamburg."), known: [] };
    const split = splitSalienceWindowAnswer(
      answer(
        item(1, "Greets", "Hello"),
        item(2, "Lives in Hamburg", "I moved to Hamburg", { relation: "update", earlier: 1 }),
      ),
      plan,
    );
    const turn = salienceTurnAnswer(split, 1);
    expect(JSON.parse(turn.text)).toEqual({
      items: [expect.objectContaining({ related: null, relation: "new" })],
    });
  });

  it("never lets an item name itself or a later item as earlier", () => {
    const plan = { turns: turns("I live in Berlin.", "I moved to Hamburg."), known: [] };
    const split = splitSalienceWindowAnswer(
      answer(
        item(2, "Lives in Hamburg", "I moved to Hamburg", { relation: "update", earlier: 2 }),
        item(1, "Lives in Berlin", "I live in Berlin"),
      ),
      plan,
    );
    const asked: number[] = [];
    salienceTurnAnswer(split, 1, (position) => {
      asked.push(position);
      return undefined;
    });
    expect(asked).toEqual([]);
  });

  it("keeps the numbering of known facts and a related number over an earlier item", () => {
    const known: KnownFact[] = [{ id: "k-1", body: "I live in Berlin" }];
    const plan = { turns: turns("I live in Hamburg now."), known };
    const split = splitSalienceWindowAnswer(
      answer(
        item(1, "Lives in Hamburg", "I live in Hamburg now", {
          relation: "update",
          related: 1,
          earlier: null,
        }),
      ),
      plan,
    );
    const turn = salienceTurnAnswer(split, 0);
    expect(turn.shown).toEqual(known);
    expect(JSON.parse(turn.text)).toEqual({ items: [expect.objectContaining({ related: 1 })] });
  });

  it("hands an inexact answer to the per-turn checks as unstructured", () => {
    const plan = { turns: turns("I chose Postgres."), known: [] };
    const raw = `Here: ${answer(item(1, "Chose Postgres", "I chose Postgres", { type: "decision" }))}`;
    const split = splitSalienceWindowAnswer(raw, plan);
    expect(split.exact).toBe(false);
    expect(salienceTurnAnswer(split, 0).text.startsWith("[")).toBe(true);
  });
});
