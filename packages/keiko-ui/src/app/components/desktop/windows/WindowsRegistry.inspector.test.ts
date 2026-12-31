import { describe, expect, it } from "vitest";
import { WIN_TYPES } from "./WindowsRegistry";

// FU-1220-11.18: the panel is about 560 px tall with a window focused, and the window opened at 440.
describe("inspector window size", () => {
  it("opens tall enough for its content and cannot be dragged down to a stub", () => {
    const { h, w, min } = WIN_TYPES.inspector;
    expect(h).toBeGreaterThanOrEqual(600);
    expect(min.w).toBeGreaterThanOrEqual(w);
    expect(min.h).toBeGreaterThanOrEqual(440);
  });
});
