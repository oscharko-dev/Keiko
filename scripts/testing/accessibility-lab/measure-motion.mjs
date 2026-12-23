// Accessibility lab (#4958): reduced motion (2.3.3, AAA). The surface is opened anew with
// `prefers-reduced-motion: reduce`; while its last step runs, every animation or transition of
// position or transform is recorded. A finite one longer than 50 ms is a finding (opacity fades are
// not motion); an endless one, such as a progress indicator, may be essential and is reviewed.
/* global document, window */
import { PAGE_LIBRARY_SOURCE, installPageLibrary } from "./page-lib.mjs";
import { ROOT_SELECTOR, ReplayError, performStep, waitForStable } from "./surface.mjs";

export const MOTION_THRESHOLD_MS = 50;
const WATCH_MS = 2_500;

/** Pure verdict over the recorded animations, unit tested. */
export function motionObservations(records) {
  const out = [];
  for (const record of records) {
    if (record.infinite) {
      out.push({
        measurement: "reduced-motion",
        criterion: "2.3.3",
        outcome: "review",
        element: record.element,
        detail: `An endless ${record.properties.join(", ")} animation runs under reduced motion; is it essential?`,
      });
    } else if (record.duration > MOTION_THRESHOLD_MS) {
      out.push({
        measurement: "reduced-motion",
        criterion: "2.3.3",
        outcome: "finding",
        element: record.element,
        detail: `A ${String(Math.round(record.duration))} ms ${record.properties.join(", ")} animation runs under reduced motion.`,
      });
    }
  }
  return out;
}

async function startWatching(page) {
  await installPageLibrary(page);
  await page.evaluate(() => window.__a11yLab.watchMotion());
}

/**
 * Keeps watching for WATCH_MS after the surface came up (the watch has no deadline of its own, so a
 * window that loads slowly before it slides in is still seen), then stops and reads the records.
 */
async function collect(page) {
  await page.waitForTimeout(WATCH_MS);
  return page.evaluate(() => {
    window.__a11yLabMotionStop = true;
    return window.__a11yLabMotion ?? [];
  });
}

/** After a reload: waits until the surface's root is there (the update notice comes after preflight). */
async function rootShown(page) {
  await page
    .waitForFunction((selector) => document.querySelector(selector) !== null, ROOT_SELECTOR, {
      timeout: 10_000,
    })
    .catch(() => undefined);
}

/** Opens the surface under reduced motion and records the motion its opening step starts. */
export async function measureMotion(open, surface, condition, makeCtx) {
  const { context, page } = await open({
    ...condition,
    reducedMotion: "reduce",
    stopBeforeLast: surface.path.length > 0,
  });
  try {
    let records;
    if (surface.path.length === 0) {
      // The shell and the update notice: what moves while the page itself comes up, watched from
      // the first script of the reloaded document on.
      await page.addInitScript({
        content: `${PAGE_LIBRARY_SOURCE}\nwindow.__a11yLab.watchMotion();`,
      });
      await page.reload();
      await rootShown(page);
      records = await collect(page);
    } else {
      await startWatching(page);
      // A last step that opens nothing would watch nothing and read as clean: a bench error.
      if ((await performStep(page, surface.path.at(-1))) === undefined) {
        throw new ReplayError(`${surface.key} did not open while motion was watched`);
      }
      records = await collect(page);
      await waitForStable(page);
    }
    const ctx = makeCtx(page);
    for (const observation of motionObservations(records)) await ctx.record(observation);
  } finally {
    await context.close();
  }
}
