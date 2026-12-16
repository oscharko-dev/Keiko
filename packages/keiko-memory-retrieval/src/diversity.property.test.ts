import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";
import { describe, expect, it } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Random,
} from "../../../tests/support/property-testing.js";
import {
  cosineSimilarity,
  MMR_DUPLICATE_COSINE,
  MMR_RELEVANCE_BAND,
  reorderByMmr,
  type MmrItem,
  type MmrSameFact,
} from "./diversity.js";

// Seeded property of the incremental MMR re-ordering (#4228): keeping each candidate's highest
// similarity to the selected vectors and raising it per pick must give exactly the order the
// definition gives, which recomputes that maximum over every selected vector on every pick.

const RUNS = 300;
const LAMBDAS = [0, 0.3, 0.5, 0.7, 0.9] as const;
// Few coarse levels, so equal MMR values occur and the original-rank tie-break is exercised.
const LEVELS = [-1, 0, 0.5, 1] as const;

interface Case {
  readonly ranked: readonly MmrItem[];
  readonly vectors: ReadonlyMap<MemoryId, Float32Array>;
  readonly lambda: number;
  readonly sameFact: MmrSameFact;
}

// How many picks the seat rule narrowed, so the property proves the band is active (vacuity).
const excluded = { count: 0 };

function referenceMmr(
  ranked: readonly MmrItem[],
  vectors: ReadonlyMap<MemoryId, Float32Array>,
  lambda: number,
  sameFact: MmrSameFact,
): readonly MmrItem[] {
  if (ranked.length <= 2 || vectors.size === 0 || lambda >= 1) return [...ranked];
  const scores = ranked.map((item) => item.score);
  const band = MMR_RELEVANCE_BAND * (Math.max(...scores) - Math.min(...scores));
  const remaining = [...ranked];
  const selected: MmrItem[] = [];
  const similarTo = (cand: MmrItem, chosen: MmrItem): number => {
    const vec = vectors.get(cand.memoryId);
    const other = vectors.get(chosen.memoryId);
    return vec === undefined || other === undefined ? 0 : cosineSimilarity(vec, other);
  };
  const similarity = (cand: MmrItem): number => {
    const vec = vectors.get(cand.memoryId);
    let max = 0;
    for (const chosen of selected) {
      const other = vectors.get(chosen.memoryId);
      if (vec === undefined || other === undefined) continue;
      max = Math.max(max, cosineSimilarity(vec, other));
    }
    return max;
  };
  while (remaining.length > 0) {
    let bestPos = 0;
    let bestValue = -Infinity;
    const seated = remaining.filter(
      (cand) =>
        !selected.some(
          (chosen) =>
            similarTo(cand, chosen) >= MMR_DUPLICATE_COSINE &&
            sameFact(cand.memoryId, chosen.memoryId),
        ),
    );
    const floor = Math.max(...seated.map((cand) => cand.score)) - band;
    if (remaining.some((cand) => cand.score < floor)) excluded.count += 1;
    remaining.forEach((cand, index) => {
      if (cand.score < floor) return;
      const value = lambda * cand.score - (1 - lambda) * similarity(cand);
      if (value > bestValue) {
        bestValue = value;
        bestPos = index;
      }
    });
    const [chosen] = remaining.splice(bestPos, 1);
    if (chosen !== undefined) selected.push(chosen);
  }
  return selected;
}

function generateCase(random: Random): Case {
  const size = random.integer(0, 24);
  const dims = random.integer(1, 4);
  const ranked: MmrItem[] = [];
  const vectors = new Map<MemoryId, Float32Array>();
  for (let index = 0; index < size; index += 1) {
    const memoryId = `m-${String(index)}` as MemoryId;
    ranked.push({ memoryId, score: random.integer(0, 40) / 40 });
    if (random.chance(0.8)) {
      vectors.set(
        memoryId,
        Float32Array.from({ length: dims }, () => random.pick(LEVELS)),
      );
    }
  }
  // The same-fact rule groups memories by a drawn fact number: close vectors of different facts and
  // of one fact both occur, so both branches of the duplicate rule are exercised.
  const fact = new Map(ranked.map((item) => [item.memoryId, random.integer(0, 3)] as const));
  const sameFact: MmrSameFact = (a, b) => fact.get(a) === fact.get(b);
  return { ranked, vectors, lambda: random.pick(LAMBDAS), sameFact };
}

describe("reorderByMmr (property)", () => {
  it("gives the order of the definition that recomputes every maximum", async () => {
    const name = "incremental MMR equals the recomputing definition";
    let reordered = 0;
    let narrowed = 0;
    await checkProperty<Case>({
      name,
      runs: RUNS,
      generate: generateCase,
      property: ({ ranked, vectors, lambda, sameFact }) => {
        const actual = reorderByMmr(ranked, vectors, lambda, sameFact).map((item) => item.memoryId);
        const before = excluded.count;
        const expected = referenceMmr(ranked, vectors, lambda, sameFact).map(
          (item) => item.memoryId,
        );
        if (excluded.count > before) narrowed += 1;
        expect(actual).toEqual(expected);
        if (actual.some((id, index) => id !== ranked[index]?.memoryId)) reordered += 1;
      },
    });
    const { runs } = propertySettings({ name, runs: RUNS });
    // Vacuity: the diversity term actually changed the order in a good share of the cases.
    assertFrequencyFloor({
      what: "an order changed by diversity",
      count: reordered,
      runs,
      share: 0.3,
      validatedRuns: RUNS,
    });
    // Vacuity of the seat rule: the relevance band left a candidate out of some pick.
    assertFrequencyFloor({
      what: "a pick narrowed by the relevance band",
      count: narrowed,
      runs,
      share: 0.3,
      validatedRuns: RUNS,
    });
  });
});
