// Accessibility lab (#4958): runs the condition plan over a list of surfaces. The same runner measures
// Keiko and the negative-control pages; only the `open` function differs. A measurement that throws
// is a bench error: coverage that silently disappears would make a run look clean.
/* global document, window */
import { ZOOMS, returnsFocus } from "./conditions.mjs";
import { measureAxe } from "./measure-axe.mjs";
import { measureFocusReturn, measureKeyboardReach, measureWalk } from "./measure-keyboard.mjs";
import { layoutInventory, measureLayout, measureTargetSize } from "./measure-layout.mjs";
import { measureMotion } from "./measure-motion.mjs";
import { ROOT_SELECTOR, waitForStable } from "./surface.mjs";

/** The in-app high-contrast step and the media features, as the axe smoke drives them. */
async function applyContrast(page, mode) {
  await page.emulateMedia({
    contrast: mode === "high-contrast" ? "more" : "no-preference",
    forcedColors: mode === "forced-colors" ? "active" : "none",
  });
  await page.evaluate((highContrast) => {
    if (highContrast) document.documentElement.dataset.hc = "more";
    else document.documentElement.removeAttribute("data-hc");
  }, mode === "high-contrast");
}

/** Whether the surface is open. A probe that fails is no answer: it becomes a bench error. */
async function rootOpen(page) {
  return page.evaluate((selector) => {
    const root = document.querySelector(selector);
    return root !== null && window.__a11yLab?.isVisible(root) === true;
  }, ROOT_SELECTOR);
}

function errorMessage(error) {
  return error instanceof Error ? error.message.split("\n")[0] : String(error);
}

async function runMeasurement(ctx, name, inventory) {
  const { condition } = ctx;
  if (name === "axe") return measureAxe(ctx);
  if (name === "keyboard-reach") return measureKeyboardReach(ctx);
  if (name === "target-size") return measureTargetSize(ctx);
  if (name === "resize-text") return measureLayout(ctx, 200, inventory);
  if (name === "reflow") return measureLayout(ctx, 400, inventory);
  if (name === "walk") {
    // Zoom is a CSS viewport at device pixel ratio 1: a ring the workspace scales down can fall
    // below one pixel, which real browser zoom would still draw. Pixels are compared at 100 % only.
    return measureWalk(ctx, {
      visible: condition.zoom === 100,
      reverse: condition.contrast === "baseline" && condition.zoom === 100,
    });
  }
  throw new Error(`Unknown measurement ${name}`);
}

const ZOOM_MEASUREMENTS = Object.freeze({
  200: Object.freeze({ measurement: "resize-text", criterion: "1.4.4" }),
  400: Object.freeze({ measurement: "reflow", criterion: "1.4.10" }),
});

/**
 * A surface the layout closes when the viewport shrinks (a window that swaps its content for a
 * "too small" notice, say) is a review item of the zoom criterion, not a bench error.
 */
async function recordClosedByZoom(ctx, surface) {
  const zoom = ZOOM_MEASUREMENTS[ctx.condition.zoom];
  if (zoom === undefined) return false;
  const { width, height } = ZOOMS[ctx.condition.zoom];
  await ctx.record({
    ...zoom,
    outcome: "review",
    element: {
      role: surface.kind,
      tag: "",
      classes: [],
      parentClasses: [],
      anchor: `${surface.key}#closed`,
      label: surface.name ?? "",
    },
    detail: `The surface closes when the viewport shrinks to ${String(width)} by ${String(height)} CSS pixels (${String(ctx.condition.zoom)} %); is its content still reachable?`,
  });
  return true;
}

export function measurementContext(page, surface, condition, recorder) {
  return {
    page,
    condition,
    record: (observation, place) =>
      recorder.record(
        page,
        place === "document" ? (surface.documentPlace ?? "Document") : surface.key,
        condition,
        observation,
      ),
  };
}

async function runStep({ page, surface, session, step, recorder, errors, inventory }) {
  await page.setViewportSize(ZOOMS[step.zoom]);
  await applyContrast(page, step.contrast);
  await waitForStable(page);
  const condition = {
    theme: session.theme,
    contrast: step.contrast,
    lang: session.lang,
    zoom: step.zoom,
  };
  const ctx = measurementContext(page, surface, condition, recorder);
  if (!(await rootOpen(page))) {
    if (await recordClosedByZoom(ctx, surface)) return;
    // At 100 % a closed surface is a bench error: measuring the page behind it would read as clean.
    errors.push({
      surface: surface.key,
      condition,
      measurement: step.measurements.join("+"),
      message: "the surface was not open when its measurements began",
    });
    return;
  }
  for (const [index, name] of step.measurements.entries()) {
    if (index > 0 && !(await rootOpen(page))) {
      errors.push({
        surface: surface.key,
        condition,
        measurement: name,
        message: `the surface closed during ${step.measurements[index - 1]}; ${name} was not measured`,
      });
      return;
    }
    try {
      await runMeasurement(ctx, name, inventory);
    } catch (error) {
      errors.push({
        surface: surface.key,
        condition,
        measurement: name,
        message: errorMessage(error),
      });
    }
  }
}

/**
 * One session of one surface: open it once in the session's theme and language and run its steps.
 * A surface a measurement or a zoom level closed is opened again for the next step.
 */
async function measureSession({ open, surface, session, recorder, errors }) {
  console.log(`accessibility-lab: measure ${surface.key} ${session.theme}/${session.lang}`);
  let opened = await open({ theme: session.theme, lang: session.lang });
  try {
    const inventory = await layoutInventory(opened.page);
    for (const step of session.steps) {
      if (!(await rootOpen(opened.page))) {
        await opened.context.close();
        opened = await open({ theme: session.theme, lang: session.lang });
      }
      await runStep({ page: opened.page, surface, session, step, recorder, errors, inventory });
    }
  } finally {
    await opened.context.close();
  }
}

async function guarded(errors, surface, condition, measurement, action) {
  try {
    await action();
  } catch (error) {
    errors.push({ surface: surface.key, condition, measurement, message: errorMessage(error) });
  }
}

/**
 * Runs a whole plan. `targets` is a list of `{ surface, open, lang }` where `open(options)` opens
 * the surface in a fresh page and `surface` is the language's own copy of it.
 */
export async function runPlanOver(plan, targetsFor, recorder, errors) {
  for (const session of plan.sessions) {
    for (const { surface, open } of targetsFor(session.lang)) {
      try {
        await measureSession({ open, surface, session, recorder, errors });
      } catch (error) {
        errors.push({
          surface: surface.key,
          condition: { theme: session.theme, lang: session.lang },
          measurement: "open",
          message: errorMessage(error),
        });
      }
    }
  }
  for (const entry of plan.focusReturn) {
    for (const { surface, open } of targetsFor(entry.lang).filter((target) =>
      returnsFocus(target.surface),
    )) {
      const condition = { theme: entry.theme, contrast: "baseline", lang: entry.lang, zoom: 100 };
      await guarded(errors, surface, condition, "focus-return", () =>
        measureFocusReturn(open, surface, condition, (page) =>
          measurementContext(page, surface, condition, recorder),
        ),
      );
    }
  }
  for (const entry of plan.motion) {
    for (const { surface, open } of targetsFor(entry.lang)) {
      const condition = {
        theme: entry.theme,
        contrast: "baseline",
        lang: entry.lang,
        zoom: 100,
        motion: "reduced-motion",
      };
      await guarded(errors, surface, condition, "reduced-motion", () =>
        measureMotion(open, surface, condition, (page) =>
          measurementContext(page, surface, condition, recorder),
        ),
      );
    }
  }
}
