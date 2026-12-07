import { describe, expect, it } from "vitest";

import { eachInSequence, eachInSequenceYielding } from "./sequential.js";

const ITEMS = Array.from({ length: 1_200 }, (_, index) => index);

// Records how many synchronous steps had run when the event loop got its first turn.
async function firstTurnAfter(
  walk: (step: (item: number) => Promise<void>) => Promise<void>,
): Promise<number> {
  let done = 0;
  let turnAt = -1;
  setImmediate(() => {
    turnAt = done;
  });
  await walk((item) => {
    done = item + 1;
    return Promise.resolve();
  });
  return turnAt;
}

describe("eachInSequenceYielding", () => {
  it("gives the event loop a turn between batches of synchronous steps", async () => {
    expect(await firstTurnAfter((step) => eachInSequenceYielding(ITEMS, 500, step))).toBe(500);
  });

  it("is needed: a plain sequence of synchronous steps never lets the event loop in", async () => {
    expect(await firstTurnAfter((step) => eachInSequence(ITEMS, step))).toBe(-1);
  });

  it("keeps the order and runs every step once", async () => {
    const seen: number[] = [];
    await eachInSequenceYielding(ITEMS, 7, (item, index) => {
      seen.push(item * 10_000 + index);
      return Promise.resolve();
    });
    expect(seen).toEqual(ITEMS.map((item) => item * 10_000 + item));
  });

  it("ends the walk with the first rejection", async () => {
    const seen: number[] = [];
    const walk = eachInSequenceYielding(ITEMS, 500, (item) => {
      seen.push(item);
      return item === 600 ? Promise.reject(new Error("stop")) : Promise.resolve();
    });
    await expect(walk).rejects.toThrow("stop");
    expect(seen).toHaveLength(601);
  });
});
