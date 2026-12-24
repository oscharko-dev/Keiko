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

/**
 * What 100 % showed, by signature: the names of the controls it reached and of those it did not (lost
 * or hidden). A control hidden or lost at a zoom level counts only when 100 % reached it: a skip link
 * parked off screen is no zoom defect. Look-alike controls (row actions) share a signature, so each one
 * is kept: one that was out of reach at 100 % does not take the others out of the zoom checks.
 */
export function inventoryOf(facts) {
  const inventory = new Map();
  const entryOf = (element) => {
    const signature = signatureOf(element);
    if (!inventory.has(signature)) inventory.set(signature, { reached: [], missed: [] });
    return inventory.get(signature);
  };
  for (const element of facts.laidOut) entryOf(element).reached.push(element.label);
  for (const element of facts.lost) {
    const entry = entryOf(element);
    take(entry.reached, element.label);
    entry.missed.push(element.label);
  }
  for (const element of facts.hidden) entryOf(element).missed.push(element.label);
  return inventory;
}

/** Takes one occurrence of a name off a list; answers whether it was there. */
function take(names, name) {
  const at = names.indexOf(name);
  if (at >= 0) names.splice(at, 1);
  return at >= 0;
}

/**
 * The elements that 100 % reached and a zoom level does not. As many look-alikes as 100 % missed are
 * left out: first those with the same name, then one with a name 100 % did not show (a name that
 * changed in between).
 */
function newlyMissed(elements, inventory) {
  const missed = new Map([...inventory].map(([key, entry]) => [key, [...entry.missed]]));
  const wasMissed = (element) => take(missed.get(signatureOf(element)) ?? [], element.label);
  return elements
    .filter((element) => (inventory.get(signatureOf(element))?.reached.length ?? 0) > 0)
    .filter((element) => !wasMissed(element))
    .filter((element) => {
      const signature = signatureOf(element);
      const known = inventory.get(signature).reached.includes(element.label);
      return known || missed.get(signature).pop() === undefined;
    });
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

export function signatureOf(element) {
  return [
    element.role,
    element.tag,
    element.classes.join("."),
    element.parentClasses.join("."),
    element.anchor,
  ].join("|");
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

function lostObservation(facts, zoom, inventory) {
  const lost = newlyMissed(facts.lost, inventory);
  if (lost.length === 0) return [];
  return [
    {
      outcome: "finding",
      element: { ...facts.root, anchor: `${facts.root.anchor}#lost` },
      detail: `${String(lost.length)} of ${String(facts.laidOut.length)} controls cannot be brought into view at ${String(zoom)} %${examples(lost)}.`,
    },
  ];
}

function hiddenObservation(facts, zoom, inventory) {
  const vanished = newlyMissed(facts.hidden, inventory);
  if (vanished.length === 0) return [];
  return [
    {
      outcome: "review",
      element: { ...facts.root, anchor: `${facts.root.anchor}#hidden` },
      detail: `${String(vanished.length)} controls shown at 100 % are hidden at ${String(zoom)} %${examples(vanished)}; is there an equivalent?`,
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
    : "This box scrolls horizontally at 320 CSS pixels, but nothing drawn reaches past its sides; does a hidden part (a tooltip?) widen it?";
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
  return [
    ...lostObservation(facts, zoom, inventory),
    ...hiddenObservation(facts, zoom, inventory),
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
