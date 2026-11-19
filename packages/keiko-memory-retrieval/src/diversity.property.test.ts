import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";
import { describe, expect, it } from "vitest";

import {
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  propertySettings,
  scalingRatio,
  shrinkArray,
  type Random,
} from "../../../tests/support/property-testing.js";
import { memoryId } from "./_support.js";
import { cosineSimilarity, deferNearDuplicates } from "./diversity.js";

// Seeded properties of the near-duplicate guard (#4228). Candidates sit on a few axes with noise of
// three sizes, so a draw mixes exact paraphrases, related-but-different vectors and unrelated ones.

const DIMENSIONS = 5;
const NOISE = [0.02, 0.1, 0.5] as const;
const THRESHOLDS = [0.5, 0.9, 0.95, 0.99] as const;
const RUNS = 300;

interface Candidate {
  readonly id: string;
  readonly vector: readonly number[] | undefined;
}

interface Case {
  readonly candidates: readonly Candidate[];
  readonly threshold: number;
  readonly limit: number;
}

function uniqueIds(random: Random, count: number): string[] {
  const ids = new Set<string>();
  while (ids.size < count) ids.add(random.integer(0, 0xffffff).toString(16).padStart(6, "0"));
  return [...ids];
}

function clusteredVector(random: Random): readonly number[] {
  const axis = random.integer(0, DIMENSIONS - 1);
  const noise = random.pick(NOISE);
  return Array.from(
    { length: DIMENSIONS },
    (_, at) => (at === axis ? 1 : 0) + random.next() * noise,
  );
}

function generateCase(random: Random): Case {
  const ids = uniqueIds(random, random.integer(0, 40));
  return {
    candidates: ids.map((id) => ({
      id,
      vector: random.chance(0.15) ? undefined : clusteredVector(random),
    })),
    threshold: random.pick(THRESHOLDS),
    limit: random.integer(1, 8),
  };
}

// Pairwise orthogonal vectors (one axis each): no pair can reach any threshold above zero.
function generateOrthogonalCase(random: Random): Case {
  const ids = uniqueIds(random, random.integer(0, 24));
  return {
    candidates: ids.map((id, at) => ({
      id,
      vector: random.chance(0.15)
        ? undefined
        : Array.from({ length: 24 }, (_, axis) => (axis === at ? 0.5 + random.next() : 0)),
    })),
    threshold: random.pick(THRESHOLDS),
    limit: random.integer(1, 8),
  };
}

function* shrinkCase(value: Case): Iterable<Case> {
  for (const candidates of shrinkArray(value.candidates)) yield { ...value, candidates };
}

function vectorsOf(candidates: readonly Candidate[]): Map<MemoryId, Float32Array> {
  const vectors = new Map<MemoryId, Float32Array>();
  for (const { id, vector } of candidates) {
    if (vector !== undefined) vectors.set(memoryId(id), Float32Array.from(vector));
  }
  return vectors;
}

interface Outcome {
  readonly order: readonly number[]; // input index per output position
  readonly deferredCount: number;
  readonly vectors: readonly (Float32Array | undefined)[]; // by input index
}

function run(input: Case): Outcome {
  const items = input.candidates.map((candidate) => ({ memoryId: memoryId(candidate.id) }));
  const vectors = vectorsOf(input.candidates);
  const result = deferNearDuplicates(items, vectors, {
    threshold: input.threshold,
    limit: input.limit,
  });
  const indexOf = new Map(items.map((item, at) => [item.memoryId, at]));
  return {
    order: result.ordered.map((item) => indexOf.get(item.memoryId) ?? -1),
    deferredCount: result.deferredCount,
    vectors: items.map((item) => vectors.get(item.memoryId)),
  };
}

function similar(a: Float32Array | undefined, b: Float32Array | undefined, t: number): boolean {
  return a !== undefined && b !== undefined && cosineSimilarity(a, b) >= t;
}

function sorted(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

const coverage = { cases: 0, deferred: 0, tail: 0, noPair: 0 };

describe("near-duplicate guard properties", () => {
  it("keeps exactly the input order when no pair reaches the threshold", async () => {
    let nonEmpty = 0;
    await checkProperty({
      name: "guard keeps input order without a similar pair",
      runs: RUNS,
      generate: generateOrthogonalCase,
      shrink: shrinkCase,
      property: (input) => {
        const outcome = run(input);
        expect(outcome.order).toEqual(input.candidates.map((_, at) => at));
        expect(outcome.deferredCount).toBe(0);
        if (input.candidates.length > 1) nonEmpty += 1;
      },
    });
    expect(nonEmpty).toBeGreaterThanOrEqual(propertySettings({ name: "x", runs: RUNS }).runs / 2);
  });

  it("returns a permutation whose deferred tail repeats an earlier kept candidate", async () => {
    await checkProperty({
      name: "guard output is a permutation with justified deferrals",
      runs: RUNS,
      generate: generateCase,
      shrink: shrinkCase,
      property: (input) => {
        const { order, deferredCount, vectors } = run(input);
        const count = input.candidates.length;
        expect(sorted(order)).toEqual(Array.from({ length: count }, (_, at) => at));
        const front = order.slice(0, count - deferredCount);
        const deferred = order.slice(count - deferredCount);
        // Both groups keep their original relative order.
        expect(front).toEqual(sorted(front));
        expect(deferred).toEqual(sorted(deferred));
        // The kept window is the first `limit` of the non-deferred candidates.
        const kept = front.slice(0, input.limit);
        for (const candidate of deferred) {
          const witness = kept.some(
            (earlier) =>
              earlier < candidate && similar(vectors[candidate], vectors[earlier], input.threshold),
          );
          expect(witness).toBe(true);
        }
        coverage.cases += 1;
        if (deferredCount > 0) coverage.deferred += 1;
        if (front.length > input.limit) coverage.tail += 1;
      },
    });
  });

  it("keeps candidates inside the assembler's reach pairwise below the threshold", async () => {
    await checkProperty({
      name: "guard kept window is pairwise distinct",
      runs: RUNS,
      generate: generateCase,
      shrink: shrinkCase,
      property: (input) => {
        const { order, deferredCount, vectors } = run(input);
        const kept = order.slice(0, Math.min(input.limit, order.length - deferredCount));
        for (const [at, first] of kept.entries()) {
          for (const second of kept.slice(at + 1)) {
            expect(similar(vectors[first], vectors[second], input.threshold)).toBe(false);
          }
        }
        if (kept.length > 1) coverage.noPair += 1;
      },
    });
  });

  it("does not depend on the memory ids", async () => {
    await checkProperty({
      name: "guard result is independent of ids",
      runs: RUNS,
      generate: (random) => ({ input: generateCase(random), salt: random.integer(1, 0xffff) }),
      property: ({ input, salt }) => {
        const renamed: Case = {
          ...input,
          candidates: input.candidates.map((candidate, at) => ({
            ...candidate,
            id: (0xffffff - (at * 7919 + salt)).toString(16).padStart(6, "0"),
          })),
        };
        expect(run(renamed)).toEqual(run(input));
      },
    });
  });

  it("reached the interesting cases (vacuity guard)", () => {
    const { runs } = propertySettings({ name: "x", runs: RUNS });
    // Draws of 0 to 40 candidates on five axes with three noise sizes defer in most larger draws
    // and leave a tail behind the kept window in many; require a clear share of the runs.
    expect(coverage.cases).toBeGreaterThanOrEqual(runs);
    expect(coverage.deferred).toBeGreaterThanOrEqual(runs * 0.4);
    expect(coverage.tail).toBeGreaterThanOrEqual(runs * 0.1);
    expect(coverage.noPair).toBeGreaterThanOrEqual(runs * 0.3);
  });

  // Worst case for the walk: five distinct kept candidates, then every other candidate repeats the
  // last kept one, so each of them is compared against all five kept vectors and deferred.
  it("scales linearly in the number of candidates for a fixed limit", () => {
    const dimension = 256;
    const axisVector = (axis: number): Float32Array =>
      Float32Array.from({ length: dimension }, (_, at) => (at === axis ? 1 : 0));
    const scaling = measureScaling({
      size: 64,
      maximumSize: 4096,
      minimumMs: 3,
      build: (size) => {
        const items = Array.from({ length: size + 5 }, (_, at) => ({
          memoryId: memoryId(`m${String(at)}`),
        }));
        const vectors = new Map<MemoryId, Float32Array>(
          items.map((item, at) => [item.memoryId, axisVector(Math.min(at, 4))]),
        );
        return { items, vectors };
      },
      run: ({ items, vectors }) =>
        deferNearDuplicates(items, vectors, { threshold: 0.95, limit: 6 }),
    });
    expect(scaling.measurable).toBe(true);
    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });
});
