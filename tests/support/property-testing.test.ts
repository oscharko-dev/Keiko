import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  createRandom,
  LINEAR_RATIO_MAX,
  SCALING_FACTOR,
  MIN_RUNS_FOR_ANY_FLOOR,
  measureScaling,
  scalingRatio,
  propertySettings,
  seedOf,
  shrinkArray,
  shrinkRecord,
  shrinkString,
  unicodeString,
} from "./property-testing.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function draws(seed: number, count: number): number[] {
  const random = createRandom(seed);
  return Array.from({ length: count }, () => random.next());
}

async function failureOf(run: Promise<void>): Promise<Error> {
  const error: unknown = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof Error)) throw new Error("The property was expected to fail.");
  return error;
}

describe("seeded random", () => {
  it("repeats its sequence for one seed and differs between seeds", () => {
    expect(draws(42, 64)).toEqual(draws(42, 64));
    expect(draws(42, 64)).not.toEqual(draws(43, 64));
  });

  it("stays inside its bounds and reaches both ends", () => {
    const random = createRandom(7);
    const seen = new Set(Array.from({ length: 2_000 }, () => random.integer(-2, 2)));
    expect([...seen].sort((a, b) => a - b)).toEqual([-2, -1, 0, 1, 2]);
    expect(draws(9, 2_000).every((value) => value >= 0 && value < 1)).toBe(true);
  });

  it("refuses bounds and choices it cannot honour", () => {
    const random = createRandom(1);
    expect(() => random.integer(3, 2)).toThrow(RangeError);
    expect(() => random.integer(0.5, 2)).toThrow(RangeError);
    expect(() => random.pick([])).toThrow(RangeError);
  });

  it("gives every property name its own stable seed", () => {
    expect(seedOf("origin")).toBe(seedOf("origin"));
    expect(seedOf("origin")).not.toBe(seedOf("totality"));
  });
});

describe("checkProperty", () => {
  it("passes a property that holds and runs exactly the requested cases", async () => {
    let calls = 0;
    await checkProperty({
      name: "lengths are never negative",
      runs: 25,
      generate: unicodeString(20),
      property: (value) => {
        calls += 1;
        expect(value.length).toBeGreaterThanOrEqual(0);
      },
    });
    expect(calls).toBe(25);
  });

  it("reports the replay seed and a shrunk counterexample", async () => {
    const error = await failureOf(
      checkProperty({
        name: "no x",
        seed: 1234,
        runs: 500,
        generate: (random) =>
          `${"ab".repeat(random.integer(0, 30))}${random.chance(0.5) ? "x" : ""}`,
        shrink: shrinkString,
        property: (value) => {
          expect(value.includes("x")).toBe(false);
        },
      }),
    );
    expect(error.message).toContain('Property "no x" failed on case');
    expect(error.message).toContain("Replay: KEIKO_PROPERTY_SEED=1234");
    expect(error.message).toContain('Counterexample: "x"');
    expect(error.cause).toBeInstanceOf(Error);
  });

  it("finds the same counterexample again from the printed seed", async () => {
    const run = (): Promise<Error> =>
      failureOf(
        checkProperty({
          name: "below 900",
          runs: 50,
          generate: (random) => random.integer(0, 1_000),
          property: (value) => {
            expect(value).toBeLessThan(900);
          },
        }),
      );
    const first = await run();
    const seed = /KEIKO_PROPERTY_SEED=(\d+)/u.exec(first.message)?.[1] ?? "";
    vi.stubEnv("KEIKO_PROPERTY_SEED", seed);
    expect((await run()).message).toBe(first.message);
  });

  it("reports an async rejection like a thrown failure", async () => {
    const error = await failureOf(
      checkProperty({
        name: "async",
        runs: 3,
        generate: () => 1,
        property: () => Promise.reject(new Error("rejected")),
      }),
    );
    expect(error.message).toContain("Cause: rejected");
  });

  it("stops shrinking within its evaluation budget", async () => {
    let evaluations = 0;
    await failureOf(
      checkProperty({
        name: "always fails",
        runs: 1,
        generate: () => 0,
        // Endless smaller candidates, each failing: the budget must end the shrink.
        shrink: function* endless(value: number): Iterable<number> {
          yield value + 1;
        },
        property: () => {
          evaluations += 1;
          throw new Error("fails");
        },
      }),
    );
    expect(evaluations).toBeLessThanOrEqual(401);
  });
});

describe("settings", () => {
  it("uses the per-name seed and the default run count unless told otherwise", () => {
    expect(propertySettings({ name: "p" })).toEqual({ seed: seedOf("p"), runs: 200 });
    expect(propertySettings({ name: "p", seed: 5, runs: 9 })).toEqual({ seed: 5, runs: 9 });
  });

  it("lets the environment replay a seed and widen the runs", () => {
    vi.stubEnv("KEIKO_PROPERTY_SEED", "0");
    vi.stubEnv("KEIKO_PROPERTY_RUNS", "5000");
    expect(propertySettings({ name: "p", seed: 5, runs: 9 })).toEqual({ seed: 0, runs: 5000 });
  });

  it.each(["-1", "1.5", "abc", "4294967296", " 7"])("refuses the seed %j", (raw) => {
    vi.stubEnv("KEIKO_PROPERTY_SEED", raw);
    expect(() => propertySettings({ name: "p" })).toThrow(RangeError);
  });

  it.each(["0", "1000001", "many"])("refuses the run count %j", (raw) => {
    vi.stubEnv("KEIKO_PROPERTY_RUNS", raw);
    expect(() => propertySettings({ name: "p" })).toThrow(RangeError);
  });
});

describe("shrinkers", () => {
  it("never splits a character while shrinking a string", () => {
    const candidates = [...shrinkString("a😀b")];
    expect(candidates).toContain("");
    expect(candidates).toContain("😀b");
    expect(candidates.every((candidate) => !/[\ud800-\udfff]/u.test(candidate))).toBe(true);
  });

  it("removes items before shrinking them, and shrinks one field at a time", () => {
    expect([...shrinkArray(["ab", "c"], shrinkString)].slice(0, 2)).toEqual([["c"], ["ab"]]);
    const shrink = shrinkRecord<{ readonly a: string; readonly b: string }>({ a: shrinkString });
    expect([...shrink({ a: "xy", b: "keep" })]).toEqual([
      { a: "", b: "keep" },
      { a: "y", b: "keep" },
      { a: "x", b: "keep" },
    ]);
  });
});

describe("measureScaling", () => {
  const linear = (input: string): number => {
    let count = 0;
    for (let index = 0; index < input.length; index += 1) count += input.charCodeAt(index) & 1;
    return count;
  };
  const quadratic = (input: string): number => {
    let count = 0;
    for (let start = 0; start < input.length; start += 1)
      count += input.includes("y", start) ? 0 : 1;
    return count;
  };

  it("tells a linear scan from a quadratic one", () => {
    const build = (size: number): string => "x".repeat(size);
    const flat = measureScaling({ build, run: linear, size: 1_000, maximumSize: 4_096_000 });
    // Four times 16 000 characters already grows fifteenfold; a larger size only costs time.
    const steep = measureScaling({ build, run: quadratic, size: 250, maximumSize: 16_000 });
    expect(flat.measurable && steep.measurable, JSON.stringify({ flat, steep })).toBe(true);
    expect(scalingRatio(flat)).toBeLessThan(LINEAR_RATIO_MAX);
    expect(scalingRatio(steep)).toBeGreaterThan(LINEAR_RATIO_MAX);
  });

  it("times a rule that stops at a cap over repeated runs", () => {
    // Reads at most 64 characters, as a rule behind a length cap does: constant work at every size.
    const capped = (input: string): number => linear(input.slice(0, 64));
    const scaling = measureScaling({
      build: (size) => "x".repeat(size),
      run: capped,
      size: 1_000,
      maximumSize: 16_000,
    });
    expect(scaling.measurable, JSON.stringify(scaling)).toBe(true);
    expect(scaling.repetitions).toBeGreaterThan(1);
    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });

  // The floor stands for timer noise; no machine reaches a minute here, so the verdict does not
  // depend on how fast the runner is, coverage instrumentation included.
  it("reports a rule too fast to time as not measurable instead of guessing", () => {
    const scaling = measureScaling({
      build: () => "",
      run: () => 0,
      size: 1,
      maximumSize: 4,
      minimumMs: 60_000,
    });
    expect(scaling.measurable).toBe(false);
    expect(scaling.size).toBe(4);
    expect(scaling.repetitions).toBe(1 << 20);
  });

  // CI, 2026-12-22 and 23: a linear rule read 8.001 and 9.09 against a limit of 8, on the same code
  // that passed again. Timing one size to the end before the other lets a slow stretch hit one only.
  it("times the two sizes in turns, so a slow stretch does not count as growth", () => {
    let workedMs = 0;
    let largeRuns = 0;
    const sizes: number[] = [];
    const scaling = measureScaling({
      build: (size) => size,
      run: (size: number) => {
        sizes.push(size);
        largeRuns += size === 16 ? 1 : 0;
        // The calibration of the large size and its last paired round: only the fastest counts.
        const slow = size === 16 && (largeRuns <= 3 || largeRuns === 6);
        workedMs += size * 2.5 * (slow ? 3 : 1);
        return workedMs;
      },
      size: 1,
      maximumSize: 16,
      cpuMs: () => (workedMs += 0.0001),
    });
    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
    // Three calibration and three paired runs: the first measurement passed, none followed.
    expect(largeRuns).toBe(6);
    expect(sizes.slice(-6)).toEqual([4, 16, 4, 16, 4, 16]);
  });

  // The calibration decides whether the clock could measure at all. A paired timing a little under
  // the minimum only sharpens the ratio and must not turn a measured rule into an unmeasured one.
  it("stays measurable when a later timing of the small size is a little faster", () => {
    let workedMs = 0;
    let largeRuns = 0;
    const scaling = measureScaling({
      build: (size) => size,
      run: (size: number) => {
        largeRuns += size === 16 ? 1 : 0;
        workedMs += size === 4 && largeRuns >= 3 ? 9.8 : size * 2.55;
        return workedMs;
      },
      size: 1,
      maximumSize: 16,
      minimumMs: 10,
      cpuMs: () => (workedMs += 0.0001),
    });
    expect(scaling.smallMs).toBeLessThan(10);
    expect(scaling.measurable).toBe(true);
  });

  // CI, 2026-12-22: three ticks of 4 ms against 24 made a linear rule look eight times slower.
  describe.each([0.001, 4])("with a clock that advances every %d ms", (tickMs) => {
    const measured = (workMs: (size: number) => number): number => {
      let workedMs = 0;
      const scaling = measureScaling({
        build: (size) => size,
        run: (size: number) => (workedMs += workMs(size)),
        size: 1,
        maximumSize: 16,
        cpuMs: () => {
          workedMs += 0.0001;
          return Math.floor(workedMs / tickMs) * tickMs;
        },
      });
      expect(scaling.measurable).toBe(true);
      return scalingRatio(scaling);
    };

    it.each([0.01, 0.26, 0.93, 0.99, 1, 1.49, 3.7])("reads linear work of %d ms", (unitMs) => {
      const ratio = measured((size) => size * unitMs);
      expect(ratio).toBeGreaterThan(SCALING_FACTOR * 0.8);
      expect(ratio).toBeLessThan(SCALING_FACTOR * 1.2);
    });

    it.each([0.01, 0.06, 0.26, 0.99, 3.7])("reads quadratic work of %d ms", (unitMs) => {
      expect(measured((size) => size * size * unitMs)).toBeGreaterThan(SCALING_FACTOR ** 2 * 0.8);
    });
  });

  it("does not count a pause of the thread as work of the rule", () => {
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const scaling = measureScaling({
      build: (size) => "x".repeat(size),
      run: (input: string): number => {
        // A busy runner pauses the longer run; the rule itself stays linear.
        if (input.length > 1_000_000) Atomics.wait(gate, 0, 0, 200);
        return linear(input);
      },
      size: 1_000_000,
      maximumSize: 1_000_000,
      minimumMs: 1,
    });

    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });
});

describe("assertFrequencyFloor", () => {
  const floor = { what: "a tied group", share: 0.2, validatedRuns: 300 };

  it("asserts the share from the validated run count upwards", () => {
    expect(() => {
      assertFrequencyFloor({ ...floor, runs: 300, count: 60 });
    }).toThrow('"a tied group" was reached 60 times in 300 runs');
    expect(() => {
      assertFrequencyFloor({ ...floor, runs: 300, count: 61 });
    }).not.toThrow();
    expect(() => {
      assertFrequencyFloor({ ...floor, runs: 2000, count: 400 });
    }).toThrow("more than 400 are required");
  });

  it("requires a shorter but substantial run to have reached the situation at least once", () => {
    expect(() => {
      assertFrequencyFloor({ ...floor, runs: MIN_RUNS_FOR_ANY_FLOOR, count: 0 });
    }).toThrow("was never reached in 50 runs");
    expect(() => {
      assertFrequencyFloor({ ...floor, runs: MIN_RUNS_FOR_ANY_FLOOR, count: 1 });
    }).not.toThrow();
  });

  it("asserts nothing for the replay of a single seed", () => {
    expect(() => {
      assertFrequencyFloor({ ...floor, runs: 1, count: 0 });
    }).not.toThrow();
    expect(() => {
      assertFrequencyFloor({ ...floor, runs: MIN_RUNS_FOR_ANY_FLOOR - 1, count: 0 });
    }).not.toThrow();
  });
});
