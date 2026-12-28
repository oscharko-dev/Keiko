import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNarrowWindow, useShowRequested } from "./useNarrowWindow";

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty("font-size");
});

describe("useNarrowWindow (#4967)", () => {
  it.each([
    ["16px", 896],
    ["20px", 1120],
  ] as const)(
    "matches the inclusive 56rem container query at root font %s",
    (fontSize, boundary) => {
      document.documentElement.style.fontSize = fontSize;
      let resized: (entries: readonly { contentRect: { width: number } }[]) => void = () =>
        undefined;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: typeof resized) {
            resized = callback;
          }
          observe(): void {}
          disconnect(): void {}
        },
      );
      let width: number = boundary - 1;
      const element = document.createElement("div");
      Object.defineProperty(element, "offsetWidth", { get: () => Math.round(width) });
      const ref = { current: element };
      const { result } = renderHook(() => useNarrowWindow(ref));
      const resizeTo = (next: number): boolean => {
        width = next;
        act(() => resized([{ contentRect: { width } }]));
        return result.current;
      };

      expect(result.current).toBe(true);
      expect(resizeTo(boundary)).toBe(true);
      expect(resizeTo(boundary + 0.25)).toBe(false);
      expect(resizeTo(0)).toBe(false);
      expect(resizeTo(400)).toBe(true);
    },
  );
});

describe("useShowRequested (#4967)", () => {
  it("shows what the window was opened for once, and not again after a change of width", () => {
    const show = vi.fn();
    const { rerender } = renderHook(
      ({ narrow, selected }) => useShowRequested(show, narrow, [["a.ts", selected]]),
      { initialProps: { narrow: false, selected: null as string | null } },
    );

    rerender({ narrow: true, selected: null });
    expect(show).not.toHaveBeenCalled();
    rerender({ narrow: true, selected: "a.ts" });
    expect(show).toHaveBeenCalledTimes(1);
    rerender({ narrow: false, selected: "a.ts" });
    rerender({ narrow: true, selected: "a.ts" });
    expect(show).toHaveBeenCalledTimes(1);
  });
});
