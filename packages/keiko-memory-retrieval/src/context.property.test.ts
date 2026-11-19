import { describe, expect, it } from "vitest";

import {
  checkProperty,
  propertySettings,
  type Random,
} from "../../../tests/support/property-testing.js";
import { assembleContextBlock, estimateTokens } from "./context.js";
import type { IncludedMemory } from "./types.js";
import { buildRecord, memoryId } from "./_support.js";

// Seeded properties of the assembler's three bounds (#4228): the budget, the count and the share
// one entry may take, for every mix of short and long memories.

const WORDS = ["alpha", "beta", "gamma", "delta", "kafka", "projekt", "team"] as const;
const RUNS = 300;
const NO_SIGNAL = {
  relevance: 0,
  recency: 0,
  confidence: 0,
  pinned: 0,
  correction: 0,
  graph: 0,
  semantic: 0,
  strength: 0,
  importance: 0,
};

interface Case {
  readonly bodies: readonly string[];
  readonly budgetTokens: number;
  readonly maxIncluded: number;
  readonly entryShareSlots: number | undefined;
}

function ranked(id: string): IncludedMemory {
  return {
    memoryId: memoryId(id),
    score: 1,
    subscores: NO_SIGNAL,
    inclusionReason: "lexical relevance",
  };
}

function body(random: Random, index: number): string {
  const words = random.chance(0.3) ? random.integer(40, 220) : random.integer(1, 14);
  return `m${String(index)} ${Array.from({ length: words }, () => random.pick(WORDS)).join(" ")}`;
}

function generate(random: Random): Case {
  const count = random.integer(1, 40);
  return {
    bodies: Array.from({ length: count }, (_, index) => body(random, index)),
    budgetTokens: random.integer(20, 2_000),
    maxIncluded: random.integer(1, 30),
    entryShareSlots: random.chance(0.3) ? undefined : random.integer(1, 40),
  };
}

interface Reached {
  capReached: number;
  budgetBound: number;
  clipped: number;
  shareAboveCap: number;
}

function check(value: Case, reached: Reached): void {
  const { bodies, budgetTokens, maxIncluded, entryShareSlots } = value;
  const records = bodies.map((text, index) =>
    buildRecord({ id: `m${String(index).padStart(3, "0")}`, body: text }),
  );
  const result = assembleContextBlock(
    records.map((record) => ranked(record.id)),
    records,
    { budgetTokens, maxIncluded, ...(entryShareSlots === undefined ? {} : { entryShareSlots }) },
  );
  const entries = result.contextBlock.memories;
  expect(estimateTokens(result.contextBlock.text)).toBeLessThanOrEqual(budgetTokens);
  expect(result.budget.used).toBeLessThanOrEqual(budgetTokens);
  expect(entries.length).toBeLessThanOrEqual(maxIncluded);
  const ids = entries.map((entry) => String(entry.memoryId));
  expect(ids).toEqual([...ids].sort());
  const slots = Math.max(
    1,
    Math.min(Math.min(entryShareSlots ?? maxIncluded, maxIncluded), records.length),
  );
  for (const entry of entries) {
    expect(estimateTokens(entry.bodyExcerpt)).toBeLessThanOrEqual(
      Math.max(1, Math.floor(budgetTokens / slots)),
    );
  }
  reached.capReached += entries.length === maxIncluded ? 1 : 0;
  reached.budgetBound += result.omitted.some((item) => item.reason === "budget-exceeded") ? 1 : 0;
  reached.clipped += entries.some((entry) => entry.bodyExcerpt.endsWith("…")) ? 1 : 0;
  reached.shareAboveCap += entryShareSlots !== undefined && entryShareSlots > maxIncluded ? 1 : 0;
}

describe("assembleContextBlock properties (#4228)", () => {
  it("keeps the budget, the count, the rank order and each entry's share", async () => {
    const name = "assembler bounds";
    const reached: Reached = { capReached: 0, budgetBound: 0, clipped: 0, shareAboveCap: 0 };
    await checkProperty<Case>({
      name,
      runs: RUNS,
      generate,
      property: (value) => {
        check(value, reached);
      },
    });
    const { runs } = propertySettings({ name, runs: RUNS });
    // Vacuity: each bound was actually reached; a replay of a single seed asserts correctness only.
    const floor = runs >= 100 ? Math.ceil(runs * 0.05) : 1;
    if (runs >= 20) {
      expect(reached.capReached).toBeGreaterThanOrEqual(floor);
      expect(reached.budgetBound).toBeGreaterThanOrEqual(floor);
      expect(reached.clipped).toBeGreaterThanOrEqual(floor);
      expect(reached.shareAboveCap).toBeGreaterThanOrEqual(floor);
    }
  });
});
