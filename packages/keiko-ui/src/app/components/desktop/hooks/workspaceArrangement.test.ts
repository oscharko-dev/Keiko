import { describe, expect, it } from "vitest";
import type { AppWindow, CanvasSize } from "../windows/types";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import {
  LARGEST_CANVAS_FACTOR,
  MIN_WORKSPACE_ZOOM,
  adoptCanvas,
  anchorCamera,
  cameraFor,
  canvasForScreen,
  showWindow,
  showWindows,
  updateStoredWindows,
} from "./workspaceArrangement";

const LARGE: CanvasSize = { w: 1800, h: 900 };
const SMALL: CanvasSize = { w: 1200, h: 600 };
const HOME = { zoom: 1, x: 0, y: 0 };

function chat(patch: Partial<AppWindow> = {}): AppWindow {
  return {
    id: "chat-1",
    type: "chat",
    x: 90,
    y: 30,
    w: 600,
    h: 600,
    z: 1,
    cfg: {},
    max: false,
    canvas: LARGE,
    ...patch,
  };
}

/** A window saved by a version that did not record the canvas. */
function earlier(patch: Partial<AppWindow> = {}): AppWindow {
  const { canvas: _canvas, ...window } = chat(patch);
  return window;
}

describe("showWindow", () => {
  it("scales position and size by one factor per axis and leaves the stored window alone", () => {
    const stored = chat();
    expect(showWindow(stored, SMALL)).toMatchObject({ x: 60, y: 20, w: 400, h: 400 });
    expect(showWindow(stored, { w: 900, h: 900 })).toMatchObject({ x: 45, y: 30, w: 300, h: 600 });
    expect(stored).toEqual(chat());
  });

  it("shows the exact stored frame on the canvas it was placed on, without the canvas field", () => {
    const { canvas: _canvas, ...placed } = chat({ x: 90.25 });
    expect(showWindow(chat({ x: 90.25 }), { ...LARGE })).toEqual(placed);
  });

  it("keeps the identity of an unchanged window, so memoized frames do not render again", () => {
    const stored = chat();
    expect(showWindow(stored, SMALL)).toBe(showWindow(stored, { ...SMALL }));
  });

  it("scales the frame a maximized window returns to, not the maximized frame", () => {
    const stored = chat({ max: true, x: 0, y: 0, w: 1800, h: 900, prev: chat() });
    expect(showWindow(stored, SMALL)).toMatchObject({
      x: 0,
      y: 0,
      w: 1800,
      h: 900,
      prev: { x: 60, y: 20, w: 400, h: 400 },
    });
    const withoutPrevious = chat({ max: true });
    expect(showWindow(withoutPrevious, SMALL)).toMatchObject({ x: 90, w: 600 });
  });

  it("shows a window as stored while no canvas is known", () => {
    const unplaced = earlier();
    expect(showWindow(unplaced, SMALL)).toBe(unplaced);
    expect(showWindow(chat(), null)).toMatchObject({ x: 90, y: 30, w: 600, h: 600 });
    const layout = [unplaced];
    expect(showWindows(layout, SMALL)).toBe(layout);
  });
});

describe("updateStoredWindows", () => {
  it("returns the stored layout itself when an update changes nothing", () => {
    const stored = [chat()];
    expect(updateStoredWindows(stored, SMALL, (shown) => shown)).toBe(stored);
    expect(updateStoredWindows(stored, SMALL, (shown) => [...(shown ?? [])])).toBe(stored);
  });

  it("keeps the placed frame when an update changes something else", () => {
    const [focused] =
      updateStoredWindows([chat()], SMALL, (shown) =>
        (shown ?? []).map((window) => ({ ...window, z: 9 })),
      ) ?? [];
    expect(focused).toEqual(chat({ z: 9 }));
  });

  it("stores a window the person moved as shown, on the current canvas, and no other", () => {
    const other = chat({ id: "chat-2", x: 900 });
    const result = updateStoredWindows([chat(), other], SMALL, (shown) =>
      (shown ?? []).map((window) => (window.id === "chat-1" ? { ...window, x: 100 } : window)),
    );
    expect(result?.[0]).toEqual(chat({ x: 100, y: 20, w: 400, h: 400, canvas: SMALL }));
    expect(result?.[1]).toBe(other);
  });

  it("records the canvas of a window opened now, whatever canvas it carried", () => {
    const opened = chat({ id: "chat-9", canvas: LARGE });
    expect(updateStoredWindows([], SMALL, () => [opened])?.[0]?.canvas).toEqual(SMALL);
    expect(updateStoredWindows(null, null, () => [opened])?.[0]).not.toHaveProperty("canvas");
  });

  it("maximizes and restores at another size without losing the placed frame", () => {
    const maximized = updateStoredWindows([chat()], SMALL, (shown) =>
      (shown ?? []).map(({ x, y, w, h, ...window }) => ({
        ...window,
        x: 0,
        y: 0,
        w: SMALL.w,
        h: SMALL.h,
        max: true,
        prev: { x, y, w, h },
      })),
    );
    expect(maximized?.[0]).toMatchObject({ max: true, prev: { x: 90, w: 600 }, canvas: LARGE });
    const restored = updateStoredWindows(maximized, LARGE, (shown) =>
      (shown ?? []).map(({ prev, ...window }) => ({ ...window, ...prev, max: false })),
    );
    expect(restored?.[0]).toEqual(chat());
  });

  it("passes a missing layout through in both directions", () => {
    expect(updateStoredWindows(null, SMALL, (shown) => shown)).toBeNull();
    expect(updateStoredWindows([chat()], SMALL, () => null)).toBeNull();
  });
});

describe("adoptCanvas", () => {
  it("takes a layout that fits as placed on the current screen", () => {
    const [adopted] = adoptCanvas([earlier({ x: 700 })], SMALL, HOME);
    expect(adopted?.canvas).toEqual(SMALL);
  });

  it("recognizes a layout from a larger screen by a window beyond reach", () => {
    const layout = [earlier({}), earlier({ id: "chat-2", x: 1300, w: 500 })];
    const adopted = adoptCanvas(layout, SMALL, HOME);
    expect(adopted.map((window) => window.canvas)).toEqual([
      { w: 1800, h: 630 },
      { w: 1800, h: 630 },
    ]);
    const shown = showWindows(adopted, SMALL);
    expect(shown[1]?.x).toBe(867);
    expect((shown[1]?.x ?? 0) + (shown[1]?.w ?? 0)).toBe(SMALL.w);
  });

  it("does not mistake a panned workspace for a larger screen", () => {
    const far = [earlier({ x: 5000 })];
    expect(adoptCanvas(far, SMALL, { zoom: 1, x: -4900, y: 0 })[0]?.canvas).toEqual(SMALL);
    expect(adoptCanvas(far, SMALL, HOME)[0]?.canvas?.w).toBe(SMALL.w * LARGEST_CANVAS_FACTOR);
  });

  it("never changes a window that already has a canvas", () => {
    const placed = chat();
    const layout = [placed];
    expect(adoptCanvas(layout, SMALL, HOME)).toBe(layout);
    expect(adoptCanvas([placed, earlier({ id: "chat-2" })], SMALL, HOME)[0]).toBe(placed);
    expect(adoptCanvas([earlier({ max: true })], SMALL, HOME)[0]?.canvas).toEqual(SMALL);
  });
});

describe("canvasForScreen", () => {
  it("is the screen while every window keeps its minimum size", () => {
    expect(canvasForScreen([chat()], SMALL)).toBe(SMALL);
    expect(canvasForScreen([], SMALL)).toBe(SMALL);
    expect(canvasForScreen([earlier()], SMALL)).toBe(SMALL);
  });

  it("stays larger than a screen on which a window would fall below its minimum", () => {
    const screen = { w: 450, h: 600 };
    const canvas = canvasForScreen([chat()], screen);
    expect(showWindow(chat(), canvas).w).toBe(WIN_TYPES.chat.min.w);
    expect(canvas.w / screen.w).toBeCloseTo(canvas.h / screen.h);
    expect(canvasForScreen([chat()], { w: 1800, h: 130 }).h).toBeGreaterThan(130);
  });

  it("is the screen while a maximized window in front hides the arrangement", () => {
    const screen = { w: 450, h: 600 };
    const maximized = chat({ id: "max", max: true, z: 5, prev: chat() });
    expect(canvasForScreen([chat(), maximized], screen)).toBe(screen);
    expect(canvasForScreen([chat({ z: 9 }), maximized], screen).w).toBeGreaterThan(screen.w);
    const hidden = { ...maximized, minimized: true };
    expect(canvasForScreen([chat(), hidden], screen).w).toBeGreaterThan(screen.w);
  });

  it("never grows a window that is smaller than its minimum on purpose, and stays bounded", () => {
    expect(canvasForScreen([chat({ w: 96, h: 96 })], LARGE)).toBe(LARGE);
    expect(canvasForScreen([chat()], { w: 20, h: 20 }).w).toBeCloseTo(20 * LARGEST_CANVAS_FACTOR);
  });
});

describe("camera", () => {
  const large = { screen: LARGE, canvas: LARGE };
  const small = { screen: SMALL, canvas: SMALL };
  // A small screen that shows twice its size, because a window is at its minimum.
  const dense = { screen: { w: 600, h: 300 }, canvas: SMALL };

  it("keeps the chosen zoom at a narrow workspace and restores the arrangement", () => {
    const screen = { w: 320, h: 320 };
    const canvas = canvasForScreen([chat({ type: "editor" }), chat()], screen);
    const anchor = anchorCamera(HOME, large);
    expect(cameraFor(anchor, { screen, canvas })).toEqual(HOME);
    expect(cameraFor(anchor, large)).toEqual(HOME);
  });

  it("keeps an unmoved camera unmoved", () => {
    expect(cameraFor(anchorCamera(HOME, large), small)).toEqual(HOME);
  });

  it("zooms out to show all of a larger canvas and returns exactly", () => {
    const anchor = anchorCamera(HOME, large);
    expect(cameraFor(anchor, dense)).toEqual({ zoom: 0.5, x: 0, y: 0 });
    expect(cameraFor(anchor, large)).toEqual(HOME);
  });

  it("shows the same part of the arrangement after a pan", () => {
    const view = { zoom: 1, x: -180, y: -90 };
    const shown = cameraFor(anchorCamera(view, large), small);
    expect(shown.x / SMALL.w).toBeCloseTo(view.x / LARGE.w);
    expect(shown.y / SMALL.h).toBeCloseTo(view.y / LARGE.h);
  });

  it("keeps the chosen zoom when the person only panned on the small screen", () => {
    const anchor = anchorCamera(HOME, large);
    const shown = cameraFor(anchor, dense);
    const panned = anchorCamera({ ...shown, x: -60 }, dense, { anchor, shown });
    expect(cameraFor(panned, large)).toMatchObject({ zoom: 1 });
    expect(cameraFor(panned, large).x).toBeCloseTo(-180);
  });

  it("never zooms in beyond a zoom chosen on the small screen", () => {
    const anchor = anchorCamera(HOME, large);
    const chosen = anchorCamera(HOME, dense, { anchor, shown: cameraFor(anchor, dense) });
    expect(cameraFor(chosen, large)).toEqual(HOME);
  });

  it("stays within the smallest workspace zoom", () => {
    const anchor = anchorCamera({ zoom: 0.4, x: 0, y: 0 }, large);
    expect(cameraFor(anchor, dense).zoom).toBe(MIN_WORKSPACE_ZOOM);
  });
});
