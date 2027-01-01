import { describe, expect, it } from "vitest";
import {
  COMPOSER_BAR_GAP,
  COMPOSER_GIVE_WAY_ORDER,
  planComposerBar,
  type ComposerControlRoom,
} from "./composerBarPlan";

const CONTROLS: readonly ComposerControlRoom[] = COMPOSER_GIVE_WAY_ORDER.map((id) => ({
  id,
  full: id === "model" || id === "rights" || id === "skill" ? 150 : 34,
  reduced: id === "model" ? 34 : id === "rights" ? 90 : 0,
}));
const FIXED = [34, 34, 34];

function occupied(reduced: ReadonlySet<string>): number {
  const widths = [...FIXED, ...CONTROLS.map((c) => (reduced.has(c.id) ? c.reduced : c.full))];
  const shown = widths.filter((width) => width > 0);
  return shown.reduce((a, b) => a + b, 0) + COMPOSER_BAR_GAP * (shown.length - 1);
}

describe("planComposerBar", () => {
  it("keeps every control where the row is wide or its width is unknown", () => {
    expect(planComposerBar(null, FIXED, CONTROLS).size).toBe(0);
    expect(planComposerBar(0, FIXED, CONTROLS).size).toBe(0);
    expect(planComposerBar(2000, FIXED, CONTROLS).size).toBe(0);
  });

  it("lets controls give way in the one documented order, and no more than the row needs", () => {
    for (let available = 260; available < 1000; available += 1) {
      const reduced = [...planComposerBar(available, FIXED, CONTROLS)];
      expect(reduced).toEqual(COMPOSER_GIVE_WAY_ORDER.slice(0, reduced.length));
      expect(occupied(new Set(reduced))).toBeLessThanOrEqual(available);
      if (reduced.length > 0) {
        expect(occupied(new Set(reduced.slice(0, -1)))).toBeGreaterThan(available);
      }
    }
  });

  it("holds a running task longer than dictation", () => {
    expect(COMPOSER_GIVE_WAY_ORDER.indexOf("dictation")).toBeLessThan(
      COMPOSER_GIVE_WAY_ORDER.indexOf("pause"),
    );
  });

  it("never moves a control that cannot give way", () => {
    const pinned: ComposerControlRoom[] = [{ id: "dictation", full: 34, reduced: 34 }];
    expect(planComposerBar(40, FIXED, pinned).size).toBe(0);
  });
});
