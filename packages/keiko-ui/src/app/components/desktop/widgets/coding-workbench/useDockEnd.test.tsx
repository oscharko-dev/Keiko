import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { useDockEnd } from "./useDockEnd";

const observers: { readonly notify: () => void }[] = [];

class RecordedResizeObserver {
  public readonly observe = vi.fn();
  public readonly disconnect = vi.fn();
  public constructor(callback: () => void) {
    observers.push({ notify: callback });
  }
}

const layout = { scrollHeight: 100, clientHeight: 100 };

function Dock({ decision }: { readonly decision?: string }): ReactNode {
  const dock = useDockEnd(decision);
  return (
    <div data-testid="dock" ref={dock}>
      <p>status</p>
    </div>
  );
}

function grow(height: number): void {
  layout.scrollHeight = height;
  act(() => observers.at(-1)?.notify());
}

beforeEach(() => {
  observers.length = 0;
  Object.assign(layout, { scrollHeight: 100, clientHeight: 100 });
  vi.stubGlobal("ResizeObserver", RecordedResizeObserver);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    () => layout.scrollHeight,
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    () => layout.clientHeight,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useDockEnd", () => {
  it("stays at its end while the status line grows past the room above it", () => {
    render(<Dock />);
    grow(140);
    expect(screen.getByTestId("dock").scrollTop).toBe(140);
  });

  it("leaves the dock where the person scrolled it", () => {
    render(<Dock />);
    grow(140);
    const dock = screen.getByTestId("dock");
    dock.scrollTop = 0;
    act(() => void dock.dispatchEvent(new Event("scroll")));
    grow(180);
    expect(dock.scrollTop).toBe(0);
    dock.scrollTop = 80;
    act(() => void dock.dispatchEvent(new Event("scroll")));
    grow(200);
    expect(dock.scrollTop).toBe(200);
  });

  // A browser reports a scroll one frame later. By then the status line may have grown again, so the
  // dock is no longer at its end although nobody scrolled up. jsdom does not clamp a scroll position; a browser does, and that is the case here.
  it("keeps following when its own scroll is reported after the dock grew again", () => {
    render(<Dock />);
    const dock = screen.getByTestId("dock");
    let top = 0;
    Object.defineProperty(dock, "scrollTop", {
      get: () => top,
      set: (value: number) => {
        top = Math.max(0, Math.min(value, layout.scrollHeight - layout.clientHeight));
      },
    });
    grow(140);
    layout.scrollHeight = 180;
    act(() => void dock.dispatchEvent(new Event("scroll")));
    grow(180);
    expect(dock.scrollTop).toBe(80);
  });

  // Firefox in CI, 2026-12-22: a notice left and the draft grew within one frame. The browser had
  // pulled the dock up in between, and that counted as a person scrolling away from its end.
  it("keeps following when the browser pulled it up while its content changed height", () => {
    render(<Dock />);
    const dock = screen.getByTestId("dock");
    grow(140);
    dock.scrollTop = 0;
    layout.scrollHeight = 180;
    act(() => void dock.dispatchEvent(new Event("scroll")));
    grow(180);
    expect(dock.scrollTop).toBe(180);
  });

  it("shows a new decision from its start and returns to the end once it is answered", () => {
    layout.scrollHeight = 160;
    const { rerender } = render(<Dock />);
    const dock = screen.getByTestId("dock");
    expect(dock.scrollTop).toBe(160);
    rerender(<Dock decision="permission-1" />);
    expect(dock.scrollTop).toBe(0);
    grow(180);
    expect(dock.scrollTop).toBe(0);
    rerender(<Dock />);
    expect(dock.scrollTop).toBe(180);
  });

  // Review of #4923: a decision that fitted the dock counted as its end, so the next status line
  // scrolled the question away.
  it("keeps a decision that fitted the dock at its start while the dock grows", () => {
    const { rerender } = render(<Dock decision="permission-1" />);
    const dock = screen.getByTestId("dock");
    grow(180);
    expect(dock.scrollTop).toBe(0);
    grow(200);
    expect(dock.scrollTop).toBe(0);
    dock.scrollTop = 100;
    act(() => void dock.dispatchEvent(new Event("scroll")));
    grow(220);
    expect(dock.scrollTop).toBe(220);
    rerender(<Dock />);
    expect(dock.scrollTop).toBe(220);
  });

  it("works where the browser reports no sizes", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    render(<Dock />);
    expect(screen.getByTestId("dock")).toBeVisible();
  });
});
