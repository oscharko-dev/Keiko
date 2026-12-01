import { useState, type ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useZoomControlFocus } from "./useZoomControlFocus";

const MAX_ZOOM = 2;

// A zoom group in miniature: the step button hides itself once `hideAt` is reached (the zoomed
// header giving it up) and is disabled at the zoom limit, like WindowFrame's zoom in button.
function ZoomGroup({ start, hideAt }: { start: number; hideAt: number }): ReactElement {
  const [zoom, setZoom] = useState(start);
  const { resetRef, noteZoomStep } = useZoomControlFocus(zoom);
  return (
    <div>
      <button type="button">elsewhere</button>
      <button
        ref={resetRef}
        type="button"
        onClick={() => {
          setZoom(1);
        }}
      >
        reset {Math.round(zoom * 100)}%
      </button>
      <button
        type="button"
        data-hidden={zoom >= hideAt ? "true" : undefined}
        disabled={zoom >= MAX_ZOOM}
        onClick={(e) => {
          noteZoomStep(e.currentTarget);
          setZoom(Math.round((zoom + 0.1) * 10) / 10);
        }}
      >
        zoom in
      </button>
    </div>
  );
}

// jsdom lays nothing out: a button counts as rendered unless it carries data-hidden.
function stubLayout(): void {
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (
    this: HTMLElement,
  ) {
    const rects = this.dataset["hidden"] === "true" ? [] : [new DOMRect(0, 0, 24, 24)];
    return Object.assign(rects, { item: (index: number) => rects[index] ?? null }) as DOMRectList;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useZoomControlFocus (#4596)", () => {
  it("keeps focus on a zoom step button that stays usable", () => {
    stubLayout();
    render(<ZoomGroup start={1} hideAt={1.9} />);
    const zoomIn = screen.getByRole("button", { name: "zoom in" });
    zoomIn.focus();
    fireEvent.click(zoomIn);
    expect(document.activeElement).toBe(zoomIn);
  });

  it("moves focus to the reset when the step hides its own button", () => {
    stubLayout();
    render(<ZoomGroup start={1.8} hideAt={1.9} />);
    const zoomIn = screen.getByRole("button", { name: "zoom in" });
    zoomIn.focus();
    fireEvent.click(zoomIn);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "reset 190%" }));
  });

  it("moves focus to the reset when the step disables its own button at the zoom limit", () => {
    stubLayout();
    render(<ZoomGroup start={1.9} hideAt={3} />);
    const zoomIn = screen.getByRole("button", { name: "zoom in" });
    zoomIn.focus();
    fireEvent.click(zoomIn);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "reset 200%" }));
  });

  it("never moves focus for a step made while focus is elsewhere", () => {
    stubLayout();
    render(<ZoomGroup start={1.8} hideAt={1.9} />);
    const elsewhere = screen.getByRole("button", { name: "elsewhere" });
    elsewhere.focus();
    fireEvent.click(screen.getByRole("button", { name: "zoom in" }));
    expect(document.activeElement).toBe(elsewhere);
  });
});
