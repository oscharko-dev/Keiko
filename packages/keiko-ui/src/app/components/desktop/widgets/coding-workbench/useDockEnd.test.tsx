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

/** The dock got another height, and the browser has not told the observers of sizes yet. */
function resizeDock(clientHeight: number): void {
  layout.clientHeight = clientHeight;
}

function Dock({ decision }: { readonly decision?: string }): ReactNode {
  const dock = useDockEnd(decision);
  return (
    <div data-testid="dock" ref={dock}>
      <p>status</p>
      <p>notice</p>
      <textarea aria-label="Draft" />
      <button type="button">Repository</button>
    </div>
  );
}

function swipe(on: HTMLElement, by: number): void {
  fireEvent.touchStart(on, { touches: [{ clientY: 100 }] });
  fireEvent.touchMove(on, { touches: [{ clientY: 100 + by }] });
}

function tabIn(): void {
  fireEvent.keyDown(document.body, { key: "Tab" });
  screen.getByRole("button").focus();
}

const keyOn = (role: string, key: string) => (): boolean =>
  fireEvent.keyDown(screen.getByRole(role), { key });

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
    ["a finger", (): void => swipe(screen.getByTestId("dock"), 60)],
    ["Page Up", keyOn("button", "PageUp")],
    ["Home", keyOn("textbox", "Home")],
    ["Tab from outside", tabIn],
    ["the caret going up", keyOn("textbox", "ArrowUp")],
    ["the caret going back", keyOn("textbox", "ArrowLeft")],
    ["the scrollbar", (): boolean => fireEvent.pointerDown(screen.getByTestId("dock"))],
    ["a selection in the draft", (): boolean => fireEvent.pointerDown(screen.getByRole("textbox"))],
    ["a selection in a notice", (): boolean => fireEvent.pointerDown(screen.getByText("notice"))],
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

  // WebKit, 2027-01-01: a wider window cut the dock's position to the new size and reported that
  // scroll ahead of the resize. The dock took it for the person's and left the controls below the edge.
  it("goes back to its end when the browser cut its position to a new size", () => {
    render(<Dock />);
    grow(140);
    resizeDock(120);
    scrollTo(0);
    expect(screen.getByTestId("dock").scrollTop).toBe(140);
  });

  it("stays where the person scrolled it while the window changes its size", () => {
    render(<Dock />);
    grow(140);
    fireEvent.wheel(screen.getByTestId("dock"), { deltaY: -40 });
    resizeDock(120);
    scrollTo(0);
    grow(180);
    expect(screen.getByTestId("dock").scrollTop).toBe(0);
  });

  it("leaves a later move alone once the new size was told", () => {
    render(<Dock />);
    resizeDock(120);
    grow(180);
    scrollTo(0);
    expect(screen.getByTestId("dock").scrollTop).toBe(0);
  });

  it("leaves the next move alone when a scroll came with the new size", () => {
    render(<Dock />);
    grow(180);
    resizeDock(120);
    scrollTo(40);
    expect(screen.getByTestId("dock").scrollTop).toBe(180);
    scrollTo(20);
    expect(screen.getByTestId("dock").scrollTop).toBe(20);
  });

  // Firefox and Chromium, 2026-12-22: opening the repository list removed a line and put it back in
  // one frame. The dock stayed 21 px short of its end, and the controls stood below the window's edge.
  it.each<[string, () => unknown]>([
    ["nobody touched it", (): void => undefined],
    ["a control was pressed", (): boolean => fireEvent.pointerDown(screen.getByRole("button"))],
    ["a list was opened by an arrow key", keyOn("button", "ArrowDown")],
    ["a list was walked upwards", keyOn("button", "ArrowUp")],
    ["a key was used elsewhere", (): boolean => fireEvent.keyDown(document.body, { key: "Home" })],
    [
      "the wheel turned at the end",
      (): boolean => fireEvent.wheel(screen.getByTestId("dock"), { deltaY: 40 }),
    ],
    [
      "a control was used right after Tab",
      (): void => {
        tabIn();
        fireEvent.click(screen.getByRole("button"));
      },
    ],
    [
      "the draft was typed into right after the caret went back",
      (): void => {
        const draft = screen.getByRole("textbox");
        fireEvent.keyDown(draft, { key: "ArrowLeft" });
        fireEvent.input(draft, { target: { value: "typed" } });
      },
    ],
    [
      "the draft was sent right after the caret went back",
      (): void => {
        const draft = screen.getByRole("textbox");
        fireEvent.keyDown(draft, { key: "ArrowLeft" });
        fireEvent.keyDown(draft, { key: "Enter" });
      },
    ],
    [
      "the page was zoomed with the wheel",
      (): boolean => fireEvent.wheel(screen.getByTestId("dock"), { deltaY: -40, ctrlKey: true }),
    ],
    ["a finger moved up", (): void => swipe(screen.getByTestId("dock"), -60)],
    [
      "Tab was used in another window",
      (): boolean => fireEvent.keyDown(document.body, { key: "Tab" }),
    ],
    [
      "the composer walked its own list",
      (): void => {
        const draft = screen.getByRole("textbox");
        draft.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
        fireEvent.keyDown(draft, { key: "ArrowUp" });
      },
    ],
    [
      "an unsteady finger tapped a control",
      (): void => {
        swipe(screen.getByRole("button"), 3);
        fireEvent.click(screen.getByRole("button"));
      },
    ],
    [
      "a touch on the draft was cancelled",
      (): void => {
        fireEvent.pointerDown(screen.getByRole("textbox"));
        fireEvent.pointerCancel(document.body);
      },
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
    await new Promise((painted) => requestAnimationFrame(painted));
    scrollTo(0);
    grow(180);
    expect(screen.getByTestId("dock").scrollTop).toBe(0);
  });

  // Chromium and Firefox report the scroll of a layout one frame after the change was painted.
  it("returns to its end when the browser reports its own scroll a frame after the change", async () => {
    render(<Dock />);
    grow(140);
    await changeContent();
    await new Promise((painted) => requestAnimationFrame(painted));
    scrollTo(20);
    expect(screen.getByTestId("dock").scrollTop).toBe(140);
  });

  // Each note lasts two frames of its own: the frames of the first change must not end the second's.
  it("keeps the note of a second change when the first one's frame is painted", async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let last = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback): number => {
      last += 1;
      frames.set(last, callback);
      return last;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    render(<Dock />);
    grow(140);
    await changeContent();
    const first = [...frames.keys()].at(-1) ?? 0;
    await changeContent();
    // Had the second change not called the first one's frame off, both of its frames would run here.
    frames.get(first)?.(0);
    if (frames.has(first)) frames.get(last)?.(0);
    scrollTo(20);
    expect(screen.getByTestId("dock").scrollTop).toBe(140);
  });

  it("returns to its end when only a size inside it changed for a moment", async () => {
    render(<Dock />);
    grow(140);
    screen.getByRole("textbox").style.height = "auto";
    await Promise.resolve();
    scrollTo(20);
    expect(screen.getByTestId("dock").scrollTop).toBe(140);
  });

  it("forgets a gesture that is over", async () => {
    render(<Dock />);
    grow(140);
    const dock = screen.getByTestId("dock");
    fireEvent.wheel(dock, { deltaY: -40 });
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

  it("lets a person leave the end in steps smaller than a pixel", () => {
    render(<Dock />);
    grow(140);
    const dock = screen.getByTestId("dock");
    scrollTo(39.5);
    expect(dock.scrollTop).toBe(39.5);
    scrollTo(38.5);
    grow(180);
    expect(dock.scrollTop).toBe(38.5);
  });

  it("stops listening and watching once it is gone", async () => {
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    const added = vi.spyOn(window, "addEventListener");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const { unmount } = render(<Dock />);
    const signals = added.mock.calls.flatMap(([, , options]) =>
      typeof options === "object" && options.signal !== undefined ? [options.signal] : [],
    );
    expect(signals.length).toBeGreaterThan(0);
    await changeContent();
    disconnect.mockClear();
    cancel.mockClear();
    unmount();
    expect(signals.every(({ aborted }) => aborted)).toBe(true);
    expect(disconnect).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("works where the browser reports no sizes", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    render(<Dock />);
    expect(screen.getByTestId("dock")).toBeVisible();
  });
});
