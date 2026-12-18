import { describe, expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Random,
} from "../../../../../../../tests/support/property-testing";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import type { AppWindow, CanvasSize } from "../windows/types";
import { canvasForScreen, showWindows, updateStoredWindows } from "./workspaceArrangement";

// #4756: whatever a person arranged, a workspace of another size shows the same arrangement.

interface ResizeCase {
  readonly placedOn: CanvasSize;
  readonly windows: readonly AppWindow[];
  readonly screens: readonly CanvasSize[];
}

const TYPES: readonly AppWindow["type"][] = ["chat", "files", "coding", "chatHistory", "quality"];

function screen(random: Random): CanvasSize {
  // Fractions of a pixel are what a display scaling of 125% produces.
  return {
    w: random.integer(320, 3840) + random.pick([0, 0.2, 0.4, 0.8]),
    h: random.integer(240, 2160) + random.pick([0, 0.2, 0.4, 0.8]),
  };
}

function appWindow(random: Random, index: number, placedOn: CanvasSize): AppWindow {
  const type = random.pick(TYPES);
  const { min } = WIN_TYPES[type];
  return {
    id: `${type}-${String(index)}`,
    type,
    x: random.integer(-100, Math.round(placedOn.w)),
    y: random.integer(0, Math.round(placedOn.h)),
    w: min.w + random.integer(0, 700),
    h: min.h + random.integer(0, 500),
    z: index + 1,
    cfg: {},
    max: false,
    canvas: placedOn,
  };
}

function resizeCase(random: Random): ResizeCase {
  const placedOn = screen(random);
  return {
    placedOn,
    windows: Array.from({ length: random.integer(1, 6) }, (_, index) =>
      appWindow(random, index, placedOn),
    ),
    screens: Array.from({ length: random.integer(1, 5) }, () => screen(random)),
  };
}

function* shrinkCase(value: ResizeCase): Iterable<ResizeCase> {
  for (let index = 0; index < value.windows.length; index += 1)
    yield { ...value, windows: value.windows.filter((_, at) => at !== index) };
  for (let index = 0; index < value.screens.length; index += 1)
    yield { ...value, screens: value.screens.filter((_, at) => at !== index) };
}

function overlap(a: AppWindow, b: AppWindow): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe("workspace arrangement on any screen", () => {
  it("never makes windows overlap, keeps their minimum and returns exactly", async () => {
    const name = "workspace arrangement survives any sequence of sizes";
    const settings = propertySettings({ name });
    let separate = 0;
    let zoomedOut = 0;
    await checkProperty<ResizeCase>({
      name,
      ...settings,
      generate: resizeCase,
      shrink: shrinkCase,
      property: ({ placedOn, windows, screens }) => {
        let stored: AppWindow[] | null = [...windows];
        const before = showWindows(stored, placedOn);
        for (const size of screens) {
          const canvas = canvasForScreen(stored ?? [], size);
          if (canvas.w > size.w) zoomedOut += 1;
          const shown = showWindows(stored ?? [], canvas);
          shown.forEach((window, index) => {
            const { min } = WIN_TYPES[window.type];
            // The largest canvas bounds how far a tiny screen can keep minimum sizes.
            if (canvas.w / size.w < 3.3) {
              expect(window.w).toBeGreaterThanOrEqual(min.w - 1);
              expect(window.h).toBeGreaterThanOrEqual(min.h - 1);
            }
            for (let other = index + 1; other < shown.length; other += 1) {
              if (overlap(before[index]!, before[other]!)) continue;
              separate += 1;
              expect(overlap(window, shown[other]!)).toBe(false);
            }
          });
          // Focusing a window at this size is not a placement.
          stored = updateStoredWindows(stored, canvas, (current) =>
            (current ?? []).map((window, index) => (index === 0 ? { ...window, z: 99 } : window)),
          );
        }
        expect(showWindows(stored ?? [], placedOn).map(({ z: _z, ...window }) => window)).toEqual(
          before.map(({ z: _z, ...window }) => window),
        );
      },
    });
    assertFrequencyFloor({
      what: "a pair of separate windows on another screen",
      count: separate,
      runs: settings.runs,
      share: 1,
      validatedRuns: 200,
    });
    assertFrequencyFloor({
      what: "a screen too small for the minimum sizes",
      count: zoomedOut,
      runs: settings.runs,
      share: 0.5,
      validatedRuns: 200,
    });
  });
});
