// Accessibility lab (#4958): the conditions every surface is measured under. The full product of
// themes, contrast modes, languages and zoom levels is 36 conditions per surface; the standard run
// measures each criterion where it is meaningful (the table in docs/qa/accessibility-lab.md), `full`
// runs every measurement under every condition, `quick` is English, dark and 100 % only and is never
// a complete run.
import { A11Y_CONTRAST_MODES, A11Y_THEMES } from "../../../tests/e2e/support/a11y-surfaces.ts";

export const THEMES = A11Y_THEMES;
export const CONTRAST_MODES = A11Y_CONTRAST_MODES;
export const LANGUAGES = Object.freeze(["en", "de"]);

/**
 * WCAG's reflow method: a 1280 by 1024 window zoomed to 200 % is 640 by 512 CSS pixels, at 400 %
 * 320 by 256. The bench resizes the CSS viewport; the device pixel ratio does not change layout.
 */
export const ZOOMS = Object.freeze({
  100: Object.freeze({ width: 1280, height: 1024 }),
  200: Object.freeze({ width: 640, height: 512 }),
  400: Object.freeze({ width: 320, height: 256 }),
});

function step(contrast, zoom, measurements) {
  return Object.freeze({ contrast, zoom, measurements: Object.freeze(measurements) });
}

/**
 * Theme-independent measurements (pointer-only controls, target size) and the forced-colours walk
 * (forced colours replace the theme) run in the dark session of each language only.
 */
// The walk presses keys and may close a non-modal surface (focus leaving it, Escape): it is the last
// measurement of every step, so nothing after it measures a closed surface.
function standardSteps(theme) {
  const once = theme === "dark";
  return [
    step("baseline", 100, ["axe", ...(once ? ["keyboard-reach", "target-size"] : []), "walk"]),
    step("high-contrast", 100, ["axe"]),
    step("forced-colors", 100, ["axe", ...(once ? ["walk"] : [])]),
    step("baseline", 200, ["resize-text"]),
    step("baseline", 400, ["reflow", "walk"]),
  ];
}

function fullSteps() {
  const steps = [];
  for (const contrast of CONTRAST_MODES) {
    steps.push(step(contrast, 100, ["axe", "keyboard-reach", "target-size", "walk"]));
    steps.push(step(contrast, 200, ["axe", "resize-text", "walk"]));
    steps.push(step(contrast, 400, ["axe", "reflow", "walk"]));
  }
  return steps;
}

/**
 * The sessions of a run. A session opens every surface once in one theme and language and runs its
 * steps in order; `focusReturn` and `motion` list the extra openings per surface.
 * @param {"standard" | "quick" | "full"} mode
 */
export function runPlan(mode) {
  if (mode === "quick") {
    return Object.freeze({
      complete: false,
      sessions: [
        {
          theme: "dark",
          lang: "en",
          steps: [step("baseline", 100, ["axe", "keyboard-reach", "target-size", "walk"])],
        },
      ],
      focusReturn: [{ theme: "dark", lang: "en" }],
      motion: [{ theme: "dark", lang: "en" }],
    });
  }
  const sessions = [];
  for (const theme of THEMES) {
    for (const lang of LANGUAGES) {
      sessions.push({ theme, lang, steps: mode === "full" ? fullSteps() : standardSteps(theme) });
    }
  }
  const pairs = sessions.map(({ theme, lang }) => ({ theme, lang }));
  return Object.freeze({
    complete: true,
    sessions,
    focusReturn: pairs,
    motion: mode === "full" ? pairs : THEMES.map((theme) => ({ theme, lang: "en" })),
  });
}

/** Every condition a run measures, for the report header. */
export function conditionsOf(plan) {
  const out = new Set();
  for (const session of plan.sessions) {
    for (const entry of session.steps) {
      out.add(`${session.theme}/${entry.contrast}/${session.lang}/${String(entry.zoom)}%`);
    }
  }
  for (const entry of plan.motion)
    out.add(`${entry.theme}/baseline/${entry.lang}/100%/reduced-motion`);
  return [...out].sort();
}

/** A dialog reached by a step: a control, a menu entry or a shortcut (focus then returns to where it was). */
export function returnsFocus(surface) {
  return surface.kind === "dialog" && surface.path.length > 0;
}
