import { describe, expect, it } from "vitest";
import { WIN_TYPES, WINDOW_FRAME_BORDER_PX } from "./WindowsRegistry";

// FU-1220-11.18: the panel is about 560 px tall with a window focused, and the window opened at 440.
describe("inspector window size", () => {
  it("opens tall enough for its content and can still shrink on a small screen", () => {
    const { h, w, min } = WIN_TYPES.inspector;
    expect(h).toBeGreaterThanOrEqual(600);
    // A minimum near the default size zooms the whole workspace out on a smaller screen.
    expect(min.w).toBeLessThanOrEqual(w * 0.85);
    expect(min.h).toBeLessThanOrEqual(h / 2);
  });
});

// The frame border counts against the content: a default no wider than the threshold opens as
// "Too small to show …".
describe("default window sizes", () => {
  it.each(Object.entries(WIN_TYPES))("%s opens with its content, not too small", (_type, def) => {
    expect(def.w - WINDOW_FRAME_BORDER_PX).toBeGreaterThanOrEqual(def.tiny.w);
    expect(def.h - WINDOW_FRAME_BORDER_PX).toBeGreaterThanOrEqual(def.tiny.h);
  });
});
