import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComposerMenuPress } from "./useComposerMenuPress";

const report = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-workbench-interaction", () => ({
  reportCodingWorkbenchInteraction: report,
}));

const originalHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");

afterEach(() => {
  report.mockClear();
  if (originalHitTest === undefined) Reflect.deleteProperty(document, "elementFromPoint");
  else Object.defineProperty(document, "elementFromPoint", originalHitTest);
});

function MenuRow({ activated }: { readonly activated: () => void }): ReactNode {
  const handlers = useComposerMenuPress();
  return (
    <div {...handlers}>
      <button type="button" aria-expanded={false} onClick={activated}>
        Connectors
      </button>
      <button type="button">Other action</button>
    </div>
  );
}

function menuFixture(): {
  readonly trigger: HTMLElement;
  readonly capture: ReturnType<typeof vi.fn>;
  readonly activated: ReturnType<typeof vi.fn>;
  readonly move: () => void;
  readonly cover: () => void;
} {
  const activated = vi.fn();
  render(<MenuRow activated={activated} />);
  const trigger = screen.getByRole("button", { name: "Connectors" });
  const capture = vi.fn();
  Object.defineProperty(trigger, "setPointerCapture", { value: capture });
  let bounds = new DOMRect(10, 10, 30, 30);
  let covered = false;
  vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => bounds);
  const hit = (x: number): Node =>
    !covered && x >= bounds.left && x < bounds.right ? trigger : document.body;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  return {
    trigger,
    capture,
    activated,
    move: (): void => {
      bounds = new DOMRect(60, 10, 30, 30);
    },
    cover: (): void => {
      covered = true;
    },
  };
}

function press(target: HTMLElement, pointerType = "mouse"): void {
  fireEvent.pointerDown(target, { pointerType, pointerId: 1, isPrimary: true, button: 0 });
}

function releasePointer(target: HTMLElement, x: number): void {
  fireEvent.pointerUp(target, { pointerType: "mouse", pointerId: 1, clientX: x, clientY: 25 });
  fireEvent.lostPointerCapture(target, { pointerType: "mouse", pointerId: 1 });
}

function release(target: HTMLElement, x = 25): void {
  releasePointer(target, x);
  fireEvent.click(target, { clientX: x, clientY: 25, detail: 1 });
}

describe("Workbench composer menu press", () => {
  it("uses the native click on a menu that stays under the mouse", () => {
    const { trigger, activated, capture } = menuFixture();
    press(trigger);
    release(trigger);

    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    expect(activated).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("keeps a mouse press in its original area when the same menu button moves", () => {
    const { trigger, activated, move } = menuFixture();
    press(trigger);
    move();
    release(trigger);

    expect(activated).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledExactlyOnceWith({ interaction: "composer-menu-press-kept" });
  });

  it("cancels a captured mouse press that drags away or releases on a covered button", () => {
    const { trigger, activated, move, cover } = menuFixture();
    press(trigger);
    move();
    release(trigger, 120);
    expect(activated).not.toHaveBeenCalled();

    press(trigger);
    cover();
    release(trigger, 75);
    expect(activated).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("checks that a moved trigger can still receive input before keeping its press", () => {
    const { trigger, activated, move, cover } = menuFixture();
    press(trigger);
    move();
    cover();
    release(trigger);

    expect(activated).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("lets a keyboard click through and discards a mouse press on a now unavailable trigger", () => {
    const { trigger, activated, capture } = menuFixture();
    fireEvent.click(trigger, { detail: 0 });
    press(trigger);
    trigger.setAttribute("aria-disabled", "true");
    release(trigger);
    press(trigger);
    release(trigger);

    expect(activated).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  // A background read holds the row's chips unavailable for a moment and moves them when it ends.
  it("keeps a press that began while its button was briefly unavailable", () => {
    const { trigger, activated, move, capture } = menuFixture();
    trigger.setAttribute("aria-disabled", "true");
    press(trigger);
    trigger.removeAttribute("aria-disabled");
    move();
    release(trigger);

    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    expect(activated).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledExactlyOnceWith({ interaction: "composer-menu-press-kept" });
  });

  it("leaves touch and buttons without menus to their existing handlers", () => {
    const { trigger, capture } = menuFixture();
    press(trigger, "touch");
    press(screen.getByRole("button", { name: "Other action" }));
    expect(capture).not.toHaveBeenCalled();
  });

  it("keeps drag cancellation when a touch clicks another control during the held mouse press", () => {
    const { trigger, activated, move } = menuFixture();
    press(trigger);
    move();
    const other = screen.getByRole("button", { name: "Other action" });
    fireEvent.pointerDown(other, { pointerType: "touch", pointerId: 2, isPrimary: true });
    fireEvent.click(other, { detail: 1 });
    release(trigger, 120);

    expect(activated).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("matches the click to the mouse pointer after release", () => {
    const { trigger, activated, move } = menuFixture();
    press(trigger);
    move();
    releasePointer(trigger, 120);
    const other = screen.getByRole("button", { name: "Other action" });
    fireEvent(
      other,
      new PointerEvent("click", {
        bubbles: true,
        pointerType: "touch",
        pointerId: 2,
        clientX: 120,
        clientY: 25,
        detail: 1,
      }),
    );
    fireEvent(
      trigger,
      new PointerEvent("click", {
        bubbles: true,
        pointerType: "mouse",
        pointerId: 1,
        clientX: 120,
        clientY: 25,
        detail: 1,
      }),
    );

    expect(activated).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("retires the press when mouse capture leaves before release", () => {
    const { trigger, move } = menuFixture();
    press(trigger);
    move();
    fireEvent.lostPointerCapture(trigger, { pointerId: 1, pointerType: "mouse" });
    release(trigger);

    expect(report).not.toHaveBeenCalled();
  });

  it("clears the press only when the captured pointer is cancelled", () => {
    const { trigger, activated, move } = menuFixture();
    press(trigger);
    move();
    fireEvent.pointerCancel(trigger, { pointerId: 2 });
    release(trigger);
    expect(report).toHaveBeenCalledOnce();

    press(trigger);
    fireEvent.pointerCancel(trigger, { pointerId: 1 });
    release(trigger, 75);
    expect(activated).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledOnce();
  });
});
