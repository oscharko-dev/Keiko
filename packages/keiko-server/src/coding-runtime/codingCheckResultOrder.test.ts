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

  it("holds the red results of another target or edit revision apart", () => {
    const order = new CheckResultOrder();
    order.red(TEST, 200);
    expect(order.counts({ ...TEST, target: "lint" }, 150)).toBe(true);
    expect(order.counts({ ...TEST, editRevision: 4 }, 150)).toBe(true);
  });
});
