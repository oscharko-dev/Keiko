import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import { fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import styles from "./PaneResizer.module.css";
import { PaneResizer, paneResizerRatio, type PaneResizerProps } from "./PaneResizer";

function renderResizer(overrides: Partial<PaneResizerProps> = {}): {
  readonly separator: HTMLElement;
  readonly container: HTMLElement;
  readonly props: PaneResizerProps;
} {
  const props: PaneResizerProps = {
    orientation: "vertical",
    label: "Resize panes",
    value: 40,
    min: 20,
    max: 75,
    step: 2,
    largeStep: 10,
    className: undefined,
    onDragMove: vi.fn(),
    onDragEnd: vi.fn(),
    onStep: vi.fn(),
    ...overrides,
  };
  const view = render(
    <main>
      <div data-testid="panes">
        <section aria-label="first" id="first-pane" />
        <PaneResizer {...props} controls="first-pane" />
        <section aria-label="second" />
      </div>
    </main>,
  );
  return {
    separator: screen.getByRole("separator", { name: "Resize panes" }),
    container: view.getByTestId("panes"),
    props,
  };
}

function boxAt(container: HTMLElement, rect: Partial<DOMRect>): void {
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    ...rect,
  } as DOMRect);
}

describe("PaneResizer", () => {
  it.each(["vertical", "horizontal"] as const)(
    "gives a %s divider a forced-colors focus outline",
    (orientation) => {
      const { separator } = renderResizer({ orientation, className: "caller" });
      expect(separator).toHaveAttribute("aria-orientation", orientation);
      expect(separator).toHaveClass("caller", styles.cmpPaneResizer ?? "missing");
      const css = parse(readFileSync(join(import.meta.dirname, "PaneResizer.module.css"), "utf8"));
      const focus: Record<string, string> = {};
      css.walkAtRules("media", (media) => {
        if (media.params !== "(forced-colors: active)") return;
        media.walkRules((rule) => {
          if (rule.selector !== ".cmpPaneResizer[aria-orientation]:focus-visible") return;
          rule.walkDecls((decl) => {
            focus[decl.prop] = decl.value;
          });
        });
      });
      expect(focus.outline).toBe("var(--focus-w) solid Highlight");
      expect(focus["outline-offset"]).toBe("calc(-1 * var(--focus-w))");
    },
  );

  it("exposes the WAI-ARIA window-splitter values and stays clean under axe", async () => {
    const { separator } = renderResizer({ value: 33.6 });
    expect(separator.tagName).toBe("HR");
    expect(separator.tabIndex).toBe(0);
    expect(separator).toHaveAttribute("aria-orientation", "vertical");
    expect(separator).toHaveAttribute("aria-valuemin", "20");
    expect(separator).toHaveAttribute("aria-valuemax", "75");
    expect(separator).toHaveAttribute("aria-valuenow", "34");
    expect(separator).toHaveAttribute("aria-controls", "first-pane");
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("steps a vertical divider with ArrowLeft/ArrowRight, Shift for the large step", () => {
    const { separator, props } = renderResizer();
    fireEvent.keyDown(separator, { key: "ArrowRight" });
    fireEvent.keyDown(separator, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(separator, { key: "ArrowDown" });
    fireEvent.keyDown(separator, { key: "Enter" });
    expect(props.onStep).toHaveBeenNthCalledWith(1, 2);
    expect(props.onStep).toHaveBeenNthCalledWith(2, -10);
    expect(props.onStep).toHaveBeenCalledTimes(2);
  });

  it("steps a horizontal divider with ArrowUp/ArrowDown and ignores the other axis", () => {
    const { separator, props } = renderResizer({ orientation: "horizontal" });
    fireEvent.keyDown(separator, { key: "ArrowDown" });
    fireEvent.keyDown(separator, { key: "ArrowUp" });
    fireEvent.keyDown(separator, { key: "ArrowRight" });
    expect(props.onStep).toHaveBeenNthCalledWith(1, 2);
    expect(props.onStep).toHaveBeenNthCalledWith(2, -2);
    expect(props.onStep).toHaveBeenCalledTimes(2);
  });

  it("jumps to the bounds with Home and End", () => {
    const { separator, props } = renderResizer({ value: 40 });
    fireEvent.keyDown(separator, { key: "Home" });
    fireEvent.keyDown(separator, { key: "End" });
    expect(props.onStep).toHaveBeenNthCalledWith(1, -20);
    expect(props.onStep).toHaveBeenNthCalledWith(2, 35);
  });

  it("previews a mouse drag against its container and ends it once", () => {
    const onDragStart = vi.fn();
    const { separator, container, props } = renderResizer({ onDragStart });
    fireEvent.mouseDown(separator, { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: 250, clientY: 8 });
    fireEvent.mouseUp(window);
    fireEvent.mouseMove(window, { clientX: 400 });
    fireEvent.mouseUp(window);
    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(props.onDragMove).toHaveBeenCalledTimes(1);
    expect(props.onDragMove).toHaveBeenCalledWith({ clientX: 250, clientY: 8, container });
    expect(props.onDragEnd).toHaveBeenCalledTimes(1);
  });

  it("ends a drag once when pointer and mouse events both report its release", () => {
    const { separator, props } = renderResizer();
    fireEvent.pointerDown(separator, { pointerId: 1 });
    fireEvent.mouseDown(separator);
    fireEvent.pointerMove(separator, { buttons: 1, clientX: 120 });
    fireEvent.pointerUp(separator, { pointerId: 1 });
    fireEvent.mouseUp(window);
    expect(props.onDragMove).toHaveBeenCalledTimes(1);
    expect(props.onDragEnd).toHaveBeenCalledTimes(1);
  });

  it("ignores a pointer move without the primary button and a release without a drag", () => {
    const { separator, props } = renderResizer();
    fireEvent.pointerMove(separator, { buttons: 0, clientX: 120 });
    fireEvent.pointerUp(separator, { pointerId: 1 });
    expect(props.onDragMove).not.toHaveBeenCalled();
    expect(props.onDragEnd).not.toHaveBeenCalled();
  });

  it("leaves the divider alone while another gesture owns the pointer", () => {
    const { separator, props } = renderResizer({ isBlocked: () => true });
    fireEvent.pointerDown(separator, { pointerId: 1 });
    fireEvent.pointerMove(separator, { buttons: 1, clientX: 120 });
    fireEvent.mouseDown(separator);
    fireEvent.mouseMove(window, { clientX: 140 });
    fireEvent.mouseUp(window);
    fireEvent.pointerUp(separator, { pointerId: 1 });
    expect(props.onDragMove).not.toHaveBeenCalled();
    expect(props.onDragEnd).not.toHaveBeenCalled();
  });
});

describe("paneResizerRatio", () => {
  it("measures the share before the pointer along the divider's axis", () => {
    const container = document.createElement("div");
    boxAt(container, { left: 100, top: 50, width: 400, height: 200 });
    expect(paneResizerRatio("vertical", { clientX: 200, clientY: 0, container })).toBe(25);
    expect(paneResizerRatio("horizontal", { clientX: 0, clientY: 150, container })).toBe(50);
  });

  it("reads an empty box as zero instead of dividing by it", () => {
    const container = document.createElement("div");
    boxAt(container, {});
    expect(paneResizerRatio("vertical", { clientX: 10, clientY: 10, container })).toBe(0);
    expect(paneResizerRatio("horizontal", { clientX: 10, clientY: 10, container })).toBe(0);
  });
});
