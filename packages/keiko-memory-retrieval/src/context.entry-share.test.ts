import type { MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";
import { describe, expect, it } from "vitest";

import { assembleContextBlock, estimateTokens } from "./context.js";
import { RetrievalError } from "./errors.js";
import { retrieveMemoryContext } from "./retrieve.js";
import type { IncludedMemory, MemoryQueryPort } from "./types.js";
import { buildRecord, memoryId, userScope } from "./_support.js";

// The count of entries and the share one entry may take are separate bounds (#4228): a caller can
// raise the count without shrinking what one memory may take.

const BUDGET = 1_200;
const CAP = 24;
const SHARE = 6;

function ranked(id: string): IncludedMemory {
  return {
    memoryId: memoryId(id),
    score: 1,
    subscores: {
      relevance: 0,
      recency: 0,
      confidence: 0,
      pinned: 0,
      correction: 0,
      graph: 0,
      semantic: 0,
      strength: 0,
      importance: 0,
    },
    inclusionReason: "lexical relevance",
  };
}

const sentence = (index: number): string => `Team ${String(index)} uses Kafka in the project.`;
const paragraph = (index: number): string =>
  `Memo ${String(index)} ${"describes the decision and its reason in some detail ".repeat(19)}`;

function assemble(
  bodies: readonly string[],
  options: { readonly entryShareSlots?: number } = {},
): ReturnType<typeof assembleContextBlock> {
  const records = bodies.map((body, index) =>
    buildRecord({ id: `m${String(index).padStart(3, "0")}`, body }),
  );
  return assembleContextBlock(
    records.map((record) => ranked(record.id)),
    records,
    { budgetTokens: BUDGET, maxIncluded: CAP, ...options },
  );
}

describe("assembleContextBlock entryShareSlots (#4228)", () => {
  it("clips every entry to a 24th of the budget when the share defaults to maxIncluded", () => {
    const result = assemble(Array.from({ length: 30 }, (_, index) => paragraph(index)));
    for (const entry of result.contextBlock.memories) {
      expect(estimateTokens(entry.bodyExcerpt)).toBeLessThanOrEqual(Math.floor(BUDGET / CAP));
    }
  });

  it("supplies all 24 one-sentence memories, none clipped", () => {
    const bodies = Array.from({ length: CAP }, (_, index) => sentence(index));
    const result = assemble(bodies, { entryShareSlots: SHARE });
    expect(result.contextBlock.memories.map((entry) => entry.bodyExcerpt)).toEqual(bodies);
    expect(result.omitted).toEqual([]);
  });

  it("supplies a long memory ranked first with its full text, short ones still following", () => {
    // About 150 words: inside a sixth of the budget.
    const long =
      `Decision ${"and its reason are written down in this paragraph ".repeat(15)}`.trim();
    expect(estimateTokens(long)).toBeLessThanOrEqual(Math.floor(BUDGET / SHARE));
    const shorts = Array.from({ length: 30 }, (_, index) => sentence(index));
    const result = assemble([long, ...shorts], { entryShareSlots: SHARE });
    const entries = result.contextBlock.memories;
    expect(entries[0]?.bodyExcerpt).toBe(long);
    expect(entries.length).toBeGreaterThan(SHARE);
    expect(entries.length).toBeLessThanOrEqual(CAP);
    expect(entries.slice(1).every((entry) => entry.bodyExcerpt.startsWith("Team "))).toBe(true);
  });

  it("takes 24 long memories up to a sixth of the budget each and omits the rest", () => {
    const result = assemble(
      Array.from({ length: CAP }, (_, index) => paragraph(index)),
      { entryShareSlots: SHARE },
    );
    const entries = result.contextBlock.memories;
    expect(entries.length).toBeGreaterThanOrEqual(SHARE - 2);
    expect(entries.length).toBeLessThan(CAP);
    for (const entry of entries) {
      expect(estimateTokens(entry.bodyExcerpt)).toBeLessThanOrEqual(Math.floor(BUDGET / SHARE));
    }
    expect(result.omitted).toHaveLength(CAP - entries.length);
    expect(new Set(result.omitted.map((item) => item.reason))).toEqual(
      new Set(["budget-exceeded"]),
    );
    expect(result.budget.used).toBeLessThanOrEqual(BUDGET);
    expect(estimateTokens(result.contextBlock.text)).toBeLessThanOrEqual(BUDGET);
  });

  it("gives a share larger than maxIncluded no effect beyond maxIncluded", () => {
    const bodies = Array.from({ length: 30 }, (_, index) => paragraph(index));
    const unset = assemble(bodies);
    expect(assemble(bodies, { entryShareSlots: CAP + 100 })).toEqual(unset);
    expect(assemble(bodies, { entryShareSlots: CAP })).toEqual(unset);
  });
});

describe("retrieveMemoryContext entryShareSlots (#4228)", () => {
  const records: readonly MemoryRecord[] = Array.from({ length: 10 }, (_, index) =>
    buildRecord({ id: `r${String(index)}`, body: paragraph(index) }),
  );
  const port: MemoryQueryPort = { listByScope: () => records };
  const request = { scopes: [userScope()], nowMs: 7 * 86_400_000, budgetTokens: BUDGET };

  function codeOf(entryShareSlots: number): unknown {
    try {
      retrieveMemoryContext({ ...request, entryShareSlots }, port);
    } catch (error) {
      return error instanceof RetrievalError ? error.code : error;
    }
    return undefined;
  }

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses entryShareSlots %s like an invalid maxIncluded",
    (entryShareSlots) => {
      expect(codeOf(entryShareSlots)).toBe("invalid-budget");
    },
  );

  it("is byte-identical to the base for a caller that does not pass it", () => {
    const base = retrieveMemoryContext({ ...request, maxIncluded: 12 }, port);
    const same = retrieveMemoryContext({ ...request, maxIncluded: 12, entryShareSlots: 12 }, port);
    const larger = retrieveMemoryContext(
      { ...request, maxIncluded: 12, entryShareSlots: 50 },
      port,
    );
    expect(same.contextBlock).toEqual(base.contextBlock);
    expect(larger.contextBlock).toEqual(base.contextBlock);
  });

  it("lets a smaller share raise what one entry may take", () => {
    const wide = retrieveMemoryContext({ ...request, maxIncluded: 24, entryShareSlots: 6 }, port);
    const narrow = retrieveMemoryContext({ ...request, maxIncluded: 24 }, port);
    const longest = (result: typeof wide): number =>
      Math.max(...result.contextBlock.memories.map((entry) => entry.bodyExcerpt.length));
    expect(longest(wide)).toBeGreaterThan(longest(narrow));
  });
});
