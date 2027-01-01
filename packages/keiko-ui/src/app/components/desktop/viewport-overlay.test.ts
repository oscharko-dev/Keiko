import { describe, expect, it } from "vitest";
import { viewportOverlayPosition } from "./viewport-overlay";

describe("viewport overlay geometry", () => {
  it.each([
    { left: -50, top: 300, bottom: 332 },
    { left: 390, top: 300, bottom: 332 },
    { left: 100, top: 8, bottom: 40 },
    { left: 100, top: 600, bottom: 632 },
  ])("keeps a tall overlay inside a narrow viewport for anchor %j", (anchor) => {
    const result = viewportOverlayPosition({
      anchor,
      width: 500,
      height: 600,
      viewportWidth: 420,
      viewportHeight: 360,
      gap: 8,
      preferUp: true,
    });
    expect(result.left).toBeGreaterThanOrEqual(16);
    expect(result.top).toBeGreaterThanOrEqual(16);
    expect(result.left + result.width).toBeLessThanOrEqual(404);
    expect(result.top + result.maxHeight).toBeLessThanOrEqual(344);
  });

  it("stays inside the window it belongs to, and gets narrower where the window is", () => {
    const input = {
      anchor: { left: 230, top: 600, bottom: 634 },
      width: 320,
      height: 200,
      viewportWidth: 1100,
      viewportHeight: 700,
      gap: 8,
      preferUp: true,
    };
    expect(viewportOverlayPosition({ ...input, bounds: { left: 100, right: 430 } })).toMatchObject({
      left: 108,
      width: 314,
    });
    expect(viewportOverlayPosition({ ...input, bounds: { left: 100, right: 900 } })).toMatchObject({
      left: 230,
      width: 320,
    });
    expect(viewportOverlayPosition(input).left).toBe(230);
  });

  it("opens above a bottom composer and falls below a top anchor", () => {
    const input = {
      width: 300,
      height: 450,
      viewportWidth: 1100,
      viewportHeight: 700,
      gap: 6,
      preferUp: false,
    };
    expect(
      viewportOverlayPosition({ ...input, anchor: { left: 50, top: 620, bottom: 660 } }).openUp,
    ).toBe(true);
    expect(
      viewportOverlayPosition({ ...input, anchor: { left: 50, top: 30, bottom: 70 } }).openUp,
    ).toBe(false);
  });

  it("uses the lower side when it alone can show the full reading", () => {
    const result = viewportOverlayPosition({
      anchor: { left: 50, top: 120, bottom: 148 },
      width: 260,
      height: 120,
      viewportWidth: 390,
      viewportHeight: 320,
      gap: 8,
      preferUp: true,
      minimumHeightAbove: 120,
    });
    expect(result).toMatchObject({ openUp: false, top: 156, maxHeight: 120 });
  });
});
