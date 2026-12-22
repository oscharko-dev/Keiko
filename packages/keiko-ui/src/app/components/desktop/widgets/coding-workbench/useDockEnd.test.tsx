import { act, fireEvent, render, screen } from "@testing-library/react";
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
      <textarea aria-label="Draft" />
      <button type="button">Repository</button>
    </div>
  );
}

/** A line leaves and is back at once: the height is the same, but the content changed. */
async function changeContent(): Promise<void> {
  const line = screen.getByText("status");
  const dock = screen.getByTestId("dock");
  line.remove();
  dock.prepend(line);
  // The observer of changes answers in a microtask.
  await Promise.resolve();
}

/** What a browser reports when the dock's place changed, whoever moved it. */
function scrollTo(top: number): void {
  const dock = screen.getByTestId("dock");
  dock.scrollTop = top;
  act(() => void dock.dispatchEvent(new Event("scroll")));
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

  it.each<[string, () => unknown]>([
    ["the wheel", (): boolean => fireEvent.wheel(screen.getByTestId("dock"), { deltaY: -40 })],
    ["a finger", (): boolean => fireEvent.touchMove(screen.getByTestId("dock"))],
    ["a key", (): boolean => fireEvent.keyDown(screen.getByRole("button"), { key: "PageUp" })],
    [
      "the caret",
      (): boolean => fireEvent.keyDown(screen.getByRole("textbox"), { key: "ArrowUp" }),
    ],
    ["the scrollbar", (): boolean => fireEvent.pointerDown(screen.getByTestId("dock"))],
    ["a text selection", (): boolean => fireEvent.pointerDown(screen.getByRole("textbox"))],
  ])("leaves the dock where the person scrolled it with %s", async (_means, gesture) => {
    render(<Dock />);
    grow(140);
    const dock = screen.getByTestId("dock");
    gesture();
    await changeContent();
    scrollTo(0);
    grow(180);
    expect(dock.scrollTop).toBe(0);
    scrollTo(80);
    grow(200);
    expect(dock.scrollTop).toBe(200);
  });

  // Firefox and Chromium, 2026-12-22: opening the repository list removed a line and put it back in
  // one frame. The dock stayed 21 px short of its end, and the controls stood below the window's edge.
  it.each<[string, () => unknown]>([
    ["nobody touched it", (): void => undefined],
    ["a control was pressed", (): boolean => fireEvent.pointerDown(screen.getByRole("button"))],
    [
      "a list was opened by key",
      (): boolean => fireEvent.keyDown(screen.getByRole("button"), { key: "ArrowDown" }),
    ],
    [
      "a selection in the draft had ended",
      (): void => {
        fireEvent.pointerDown(screen.getByRole("textbox"));
        fireEvent.pointerUp(document.body);
      },
    ],
    [
      "the scrollbar was let go unseen",
      (): void => {
        fireEvent.pointerDown(screen.getByTestId("dock"));
        window.dispatchEvent(new MouseEvent("pointermove", { buttons: 0 }));
      },
    ],
  ])("returns to its end after the browser moved it by itself and %s", async (_case, before) => {
    render(<Dock />);
    grow(140);
    before();
    await changeContent();
    scrollTo(20);
    expect(screen.getByTestId("dock").scrollTop).toBe(140);
    grow(180);
    expect(screen.getByTestId("dock").scrollTop).toBe(180);
  });

  // A search in the page and a screen reader scroll without any event of their own.
  it("leaves the dock where it was scrolled while nothing in it changed", async () => {
    render(<Dock />);
    grow(140);
    await changeContent();
    await new Promise((painted) => requestAnimationFrame(painted));
    scrollTo(0);
    grow(180);
    expect(screen.getByTestId("dock").scrollTop).toBe(0);
  });

  it("forgets a gesture that is over", async () => {
    render(<Dock />);
    grow(140);
    const dock = screen.getByTestId("dock");
    fireEvent.wheel(dock, { deltaY: 40 });
    await changeContent();
    dock.scrollTop = 20;
    const late = new Event("scroll");
    Object.defineProperty(late, "timeStamp", { value: late.timeStamp + 600 });
    act(() => void dock.dispatchEvent(late));
    expect(dock.scrollTop).toBe(140);
  });

  // A browser reports a scroll one frame later. By then the status line may have grown again, so the
  // dock is no longer at its end although nobody scrolled up. jsdom does not clamp a scroll position; a
  // browser does, and that is the case here.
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
  it("keeps following when the browser pulled it up while its content changed height", async () => {
    render(<Dock />);
    const dock = screen.getByTestId("dock");
    grow(140);
    await changeContent();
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
