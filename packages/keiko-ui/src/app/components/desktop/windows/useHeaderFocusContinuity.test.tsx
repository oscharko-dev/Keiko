import type { ReactElement } from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHeaderFocusContinuity } from "./useHeaderFocusContinuity";

interface HeaderState {
  readonly zoomInHidden?: boolean;
  readonly zoomInDisabled?: boolean;
  readonly minimizeHidden?: boolean;
  readonly groupMounted?: boolean;
  readonly windowHidden?: boolean;
}

// A window header in miniature: a zoom group (zoom in + reset), a minimize button, and the focusable
// window region around it. `data-hidden` stands for a container rule hiding the element.
function Frame({ state }: { state: HeaderState }): ReactElement {
  const focus = useHeaderFocusContinuity();
  return (
    <div>
      <button type="button">elsewhere</button>
      <section
        className="window"
        aria-label="window"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the focusable window region WindowFrame renders
        tabIndex={0}
        data-hidden={state.windowHidden === true ? "true" : undefined}
      >
        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- focus tracking only, like WindowFrame's header */}
        <header ref={focus.headerRef} onFocus={focus.onHeaderFocus} onBlur={focus.onHeaderBlur}>
          {state.groupMounted === false ? null : (
            <div>
              <button
                type="button"
                data-hidden={state.zoomInHidden === true ? "true" : undefined}
                disabled={state.zoomInDisabled === true}
              >
                zoom in
              </button>
              <button type="button" className="win-zpct">
                reset
              </button>
            </div>
          )}
          <button type="button" data-hidden={state.minimizeHidden === true ? "true" : undefined}>
            minimize
          </button>
        </header>
      </section>
    </div>
  );
}

// jsdom lays nothing out: an element counts as rendered unless it or an ancestor has data-hidden.
function stubLayout(): void {
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    const rects = this.closest("[data-hidden='true']") === null ? [new DOMRect(0, 0, 24, 24)] : [];
    return Object.assign(rects, { item: (index: number) => rects[index] ?? null }) as DOMRectList;
  });
}

function setup(): { rerender: (state: HeaderState) => void } {
  stubLayout();
  const view = render(<Frame state={{}} />);
  return { rerender: (state) => view.rerender(<Frame state={state} />) };
}

const button = (name: string): HTMLElement => screen.getByRole("button", { name });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useHeaderFocusContinuity (#4596)", () => {
  it("leaves focus on a header control that stays usable", () => {
    const { rerender } = setup();
    act(() => button("zoom in").focus());
    rerender({ minimizeHidden: false });
    expect(document.activeElement).toBe(button("zoom in"));
  });

  it("moves focus to the reset when a zoom step hides the focused zoom button", () => {
    const { rerender } = setup();
    act(() => button("zoom in").focus());
    rerender({ zoomInHidden: true });
    expect(document.activeElement).toBe(button("reset"));
  });

  it("moves focus to the reset when the zoom limit disables the focused zoom button", () => {
    const { rerender } = setup();
    act(() => button("zoom in").focus());
    rerender({ zoomInDisabled: true });
    expect(document.activeElement).toBe(button("reset"));
  });

  it("moves focus to the reset when a narrower header hides the focused minimize button", () => {
    const { rerender } = setup();
    act(() => button("minimize").focus());
    rerender({ minimizeHidden: true });
    expect(document.activeElement).toBe(button("reset"));
  });

  it("moves focus to the window when a reset unmounts the zoom group", () => {
    const { rerender } = setup();
    act(() => button("reset").focus());
    rerender({ groupMounted: false });
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "window" }));
  });

  it("never takes focus back from a target outside the header", () => {
    const { rerender } = setup();
    act(() => button("zoom in").focus());
    act(() => button("elsewhere").focus());
    rerender({ zoomInHidden: true });
    expect(document.activeElement).toBe(button("elsewhere"));
  });

  it("does nothing for a window that is itself hidden", () => {
    const { rerender } = setup();
    act(() => button("minimize").focus());
    rerender({ minimizeHidden: true, windowHidden: true });
    expect(document.activeElement).not.toBe(button("reset"));
    expect(document.activeElement).not.toBe(screen.getByRole("region", { name: "window" }));
  });
});
