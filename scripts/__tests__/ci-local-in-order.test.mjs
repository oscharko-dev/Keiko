import { describe, expect, it } from "vitest";

import { inOrder } from "../lib/ci-local/in-order.mjs";

describe("inOrder", () => {
  it("starts a step only after the one before it has ended", async () => {
    const seen = [];
    const answers = await inOrder([1, 2, 3], async (item) => {
      seen.push(`start ${String(item)}`);
      await Promise.resolve();
      seen.push(`end ${String(item)}`);
      return item * 2;
    });
    expect(seen).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
    expect(answers).toEqual([2, 4, 6]);
  });

  it("starts nothing after a step that failed", async () => {
    const seen = [];
    const failing = inOrder(["a", "b", "c"], async (item) => {
      seen.push(item);
      if (item === "b") throw new Error("stop");
    });
    await expect(failing).rejects.toThrow("stop");
    expect(seen).toEqual(["a", "b"]);
  });

  it("answers an empty list at once", async () => {
    expect(await inOrder([], () => Promise.reject(new Error("never")))).toEqual([]);
  });
});
