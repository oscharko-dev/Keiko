import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useReadingFiles } from "./useReadingFiles";

it("gives a file up when its card is taken away or the draft is gone, not when it is ready", () => {
  const { result } = renderHook(useReadingFiles);
  const { cards } = result.current;
  let ids: readonly string[] = [];
  act(() => {
    ids = cards.begin(["ready", "taken", "left"].map((name) => new File(["x"], name)));
  });
  const [ready = "", taken = "", left = ""] = ids;
  const signals = [ready, taken, left].map(cards.signal);
  act(() => {
    cards.end(ready);
    cards.takeAway(taken);
  });
  expect(signals.map(({ aborted }) => aborted)).toEqual([false, true, false]);
  expect(result.current.files.map(({ id }) => id)).toEqual([left]);
  act(() => {
    cards.clear();
  });
  expect(signals.map(({ aborted }) => aborted)).toEqual([false, true, true]);
  expect(cards.busy()).toBe(false);
  expect(cards.signal(left).aborted).toBe(true);
});
