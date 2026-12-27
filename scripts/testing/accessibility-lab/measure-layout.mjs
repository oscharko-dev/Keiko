// Accessibility lab (#4958): the layout measurements. Target size (2.5.8) at 100 %; at 200 % the
// controls that cannot be brought into view (1.4.4); at 400 % the same plus two-dimensional scrolling
// (1.4.10). Many lost controls of one surface are one observation, so one defect (a window that
// does not fit) stays one finding. Controls that the layout hides at a zoom level but showed at
// 100 % may have an equivalent elsewhere: a person reviews them.
/* global document, window */
import { installPageLibrary } from "./page-lib.mjs";
import { ROOT_SELECTOR } from "./surface.mjs";

const EXAMPLES = 3;

export async function measureTargetSize(ctx) {
  await installPageLibrary(ctx.page);
  const targets = await ctx.page.evaluate(
    (selector) => window.__a11yLab.targetSize(document.querySelector(selector)),
    ROOT_SELECTOR,
  );
  for (const element of targets) {
    const size = `${String(Math.round(element.rect.width))} by ${String(Math.round(element.rect.height))} CSS pixels`;
    await ctx.record({
      measurement: "target-size",
      criterion: "2.5.8",
      outcome: element.uncertain ? "review" : "finding",
      element,
      detail: element.uncertain
        ? `${size}, only crowded by a target it sits in or contains.`
        : `${size}; its 24 pixel circle meets another target.`,
    });
  }
}

/** Every control of the facts with its state; unavailable and clipped controls come first. */
function controlStates(facts) {
  const lost = facts.lost.map((element) => ({ element, state: "lost" }));
  const clipped = facts.clipped.map((element) => ({ element, state: "clipped" }));
  const hidden = facts.hidden.map((element) => ({ element, state: "hidden" }));
  const left = [...facts.lost, ...facts.clipped].map(identityOf);
  const reached = facts.laidOut.filter((element) => {
    const at = left.indexOf(identityOf(element));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  return [
    ...lost,
    ...clipped,
    ...hidden,
    ...reached.map((element) => ({ element, state: "reached" })),
  ];
}

/**
 * What 100 % showed: reached, partly clipped, lost and hidden controls. A control parked off screen
 * at 100 %, such as a skip link, does not count as a zoom loss.
 */
export function inventoryOf(facts) {
  return controlStates(facts).map(({ element, state }) => ({
    signature: signatureOf(element),
    label: element.label,
    state,
  }));
}

/** A usable centre hit existed at 100 %, including a control that was already clipped. */
function reachedAtBaseline(state) {
  return state === "reached" || state === "clipped";
}

/** How a control finds itself again in the inventory among its look-alikes, the surest way first. */
const SAME_CONTROL = Object.freeze([
  (was, now) => was.label === now.element.label && was.state === now.state,
  // Of several with its name, the one 100 % reached: a loss is not explained away.
  (was, now) => was.label === now.element.label && reachedAtBaseline(was.state),
  (was, now) => was.label === now.element.label,
  // A name can change in between ("2 min ago").
  (was, now) => was.state === now.state,
  () => true,
]);

/**
 * The controls that had a usable centre hit at 100 % (reached or already clipped there) and are lost,
 * clipped, hidden or gone at a zoom level; one clipped at both stays a review item. Look-alike
 * controls (row actions) share a signature, so each control is paired with one of the inventory: one
 * that was out of reach at 100 % stands for itself and for no other. A control of the zoom level
 * without a counterpart is not checked: it exists only there. A control with such a hit that nothing
 * is paired with is gone: the layout took it out of the page, or a script gave it another class.
 */
function newlyMissed(facts, inventory) {
  const open = [...inventory];
  const now = controlStates(facts);
  const before = new Map();
  for (const same of SAME_CONTROL) {
    for (const control of now) {
      if (before.has(control)) continue;
      const signature = signatureOf(control.element);
      const at = open.findIndex((was) => was.signature === signature && same(was, control));
      if (at >= 0) before.set(control, open.splice(at, 1)[0].state);
    }
  }
  const missed = (state) =>
    now
      .filter((control) => control.state === state && reachedAtBaseline(before.get(control)))
      .map((control) => control.element);
  const gone = open.filter((was) => reachedAtBaseline(was.state));
  return { lost: missed("lost"), clipped: missed("clipped"), hidden: missed("hidden"), gone };
}

/** The inventory of the surface as it is open now, at 100 %. */
export async function layoutInventory(page) {
  await installPageLibrary(page);
  const facts = await page.evaluate(
    (selector) => window.__a11yLab.layout(document.querySelector(selector)),
    ROOT_SELECTOR,
  );
  return inventoryOf(facts);
}

function signatureOf(element) {
  return [
    element.role,
    element.tag,
    element.classes.join("."),
    element.parentClasses.join("."),
    element.anchor,
  ].join("|");
}

function identityOf(element) {
  return `${signatureOf(element)}|${element.label}`;
}

function examples(elements) {
  const names = [
    ...new Set(elements.map((element) => element.label).filter((label) => label !== "")),
  ].slice(0, EXAMPLES);
  return names.length === 0 ? "" : ` (for example ${names.map((name) => `"${name}"`).join(", ")})`;
}

const PAGE_ELEMENT = Object.freeze({
  role: "document",
  tag: "html",
  classes: [],
  parentClasses: [],
  anchor: "page-scroll-x",
  label: "Workspace page",
});

function lostObservation(facts, zoom, lost) {
  if (lost.length === 0) return [];
  return [
    {
      outcome: "finding",
      element: { ...facts.root, anchor: `${facts.root.anchor}#lost` },
      detail: `${String(lost.length)} of ${String(facts.laidOut.length)} controls cannot be brought into view at ${String(zoom)} %${examples(lost)}.`,
    },
  ];
}

function clippedObservations(zoom, clipped) {
  return clipped.map((element) => ({
    outcome: "review",
    rule: "clipped-control",
    element,
    detail: `At ${String(zoom)} % a part of this control is visible, but even after scrolling one dimension stays below its size up to 24 CSS pixels. Can a person identify and operate it?`,
  }));
}

function hiddenObservation(facts, zoom, vanished) {
  if (vanished.length === 0) return [];
  return [
    {
      outcome: "review",
      element: { ...facts.root, anchor: `${facts.root.anchor}#hidden` },
      detail: `${vanished.length === 1 ? "1 control shown at 100 % is" : `${String(vanished.length)} controls shown at 100 % are`} hidden at ${String(zoom)} %${examples(vanished)}; is there an equivalent?`,
    },
  ];
}

function goneObservation(facts, zoom, gone) {
  if (gone.length === 0) return [];
  return [
    {
      outcome: "review",
      element: { ...facts.root, anchor: `${facts.root.anchor}#gone` },
      detail: `${gone.length === 1 ? "1 control reached at 100 % is" : `${String(gone.length)} controls reached at 100 % are`} no longer in the surface at ${String(zoom)} %${examples(gone)}; is there an equivalent?`,
    },
  ];
}

/**
 * A surface the workspace draws smaller at a zoom level (it fits its windows into the smaller
 * viewport) gives back part of the zoom: a person reviews how large its text really shows.
 */
function scaleObservation(facts, zoom) {
  if (typeof facts.scale !== "number" || facts.scale >= 0.99) return [];
  const magnification = (zoom / 100) * facts.scale;
  return [
    {
      outcome: "review",
      element: { ...facts.root, anchor: `${facts.root.anchor}#scale` },
      detail: `At ${String(zoom)} % the surface is drawn at ${String(Math.round(facts.scale * 100))} % of its size, so its text shows ${magnification.toFixed(1)} times as large as at 100 %.`,
    },
  ];
}

/** Horizontal scrolling counts only at 400 %, where the viewport is 320 CSS pixels wide. */
function scrollObservations(facts, zoom) {
  if (zoom !== 400) return [];
  const out = [];
  if (facts.pageScrollsX) {
    out.push({
      outcome: facts.twoD ? "review" : "finding",
      element: PAGE_ELEMENT,
      detail: facts.twoD
        ? "The page scrolls horizontally around two-dimensional content (editor, table, grid or canvas): exemption candidate."
        : "The page scrolls horizontally at 320 CSS pixels.",
    });
  }
  return [...out, ...facts.scrollersX.map(scrollerObservation)];
}

function scrollerDetail(box) {
  if (box.twoD) {
    return "This box scrolls horizontally around two-dimensional content (editor, table, grid or canvas): exemption candidate.";
  }
  return box.showsContent
    ? "This box scrolls horizontally at 320 CSS pixels."
    : "This box scrolls horizontally at 320 CSS pixels, but the bench found no text or element that reaches past its sides; does something hidden or generated (a tooltip?) widen it?";
}

function scrollerObservation(box) {
  return {
    outcome: box.showsContent && !box.twoD ? "finding" : "review",
    element: { ...box, anchor: `${box.anchor}#scroll-x` },
    detail: scrollerDetail(box),
  };
}

/** The observations of one zoom level from the page's layout facts; pure, so it is unit tested. */
export function layoutObservations(facts, zoom, inventory) {
  const measurement = zoom === 400 ? "reflow" : "resize-text";
  const criterion = zoom === 400 ? "1.4.10" : "1.4.4";
  const missed = newlyMissed(facts, inventory);
  return [
    ...lostObservation(facts, zoom, missed.lost),
    ...clippedObservations(zoom, missed.clipped),
    ...hiddenObservation(facts, zoom, missed.hidden),
    ...goneObservation(facts, zoom, missed.gone),
    ...scrollObservations(facts, zoom),
    ...scaleObservation(facts, zoom),
  ].map((observation) => ({ measurement, criterion, ...observation }));
}

export async function measureLayout(ctx, zoom, inventory) {
  await installPageLibrary(ctx.page);
  const facts = await ctx.page.evaluate(
    (selector) => window.__a11yLab.layout(document.querySelector(selector)),
    ROOT_SELECTOR,
  );
  for (const observation of layoutObservations(facts, zoom, inventory))
    await ctx.record(observation);
}
