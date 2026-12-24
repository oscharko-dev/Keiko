import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNarrowWindow, useShowRequested } from "./useNarrowWindow";

afterEach(() => vi.unstubAllGlobals());

describe("useNarrowWindow (#4967)", () => {
  it("stacks below the stacking width and keeps the layout while the window has none", () => {
    let resized: () => void = () => undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    let width = 895;
    const element = document.createElement("div");
    Object.defineProperty(element, "offsetWidth", { get: () => width });
    const ref = { current: element };
    const { result } = renderHook(() => useNarrowWindow(ref));
    const resizeTo = (next: number): boolean => {
      width = next;
      act(() => resized());
      return result.current;
    };

    expect(result.current).toBe(true);
    expect(resizeTo(896)).toBe(false);
    expect(resizeTo(400)).toBe(true);
    expect(resizeTo(896)).toBe(false);
    // A minimized window reports no width at all.
    expect(resizeTo(0)).toBe(false);
  });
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
