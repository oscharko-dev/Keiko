import { describe, expect, it } from "vitest";
import { CheckResultOrder } from "./codingCheckResultOrder.js";

const TEST = { target: "test", editRevision: 3 };

describe("the order of a run's check results", () => {
  it("keeps the newest red instant when an earlier red result is reported later", () => {
    const order = new CheckResultOrder();
    order.red(TEST, 200);
    order.red(TEST, 100);
    // Admitted between the two red results: it answers the first one only.
    expect(order.counts(TEST, 150)).toBe(false);
    expect(order.counts(TEST, 250)).toBe(true);
  });

  it("holds the last 256 red targets and drops the one that was red longest ago", () => {
    const order = new CheckResultOrder();
    const other = (index: number): typeof TEST => ({ ...TEST, target: `other-${String(index)}` });
    order.red(TEST, 100);
    for (let index = 0; index < 255; index += 1) order.red(other(index), 200);
    // Red again: now the newest of the full 256.
    order.red(TEST, 300);
    order.red(other(255), 300);
    expect(order.counts(TEST, 250)).toBe(false);
    expect(order.counts(other(1), 150)).toBe(false);
    expect(order.counts(other(0), 150)).toBe(true);
  });

  it("holds the red results of another target or edit revision apart", () => {
    const order = new CheckResultOrder();
    order.red(TEST, 200);
    expect(order.counts({ ...TEST, target: "lint" }, 150)).toBe(true);
    expect(order.counts({ ...TEST, editRevision: 4 }, 150)).toBe(true);
  });
});
