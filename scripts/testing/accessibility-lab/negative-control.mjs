// Accessibility lab (#4958): the negative control. Every run measures two local pages first: one
// with planted defects, at least one per measurement, and its clean twin. Each planted defect must be
// found with its criterion. The clean page permits only its deliberate manual-review controls.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { boundContext, claimBody, replayPath, waitForStable } from "./surface.mjs";

const FIXTURE_DIR = join(import.meta.dirname, "fixtures");
const CONTROL_PAGES = Object.freeze({
  planted: join(FIXTURE_DIR, "negative-control.html"),
  clean: join(FIXTURE_DIR, "clean.html"),
});

const hasClass = (name) => (finding) => finding.classes.includes(name);
const hasAnchor = (suffix) => (finding) => finding.anchor.endsWith(suffix);

/** Controls of one planted surface that are lost at 200 % and at 400 %. */
function lostWhenZoomed(id, surface) {
  const match = hasAnchor("#lost");
  return [
    { id: `${id}-at-200`, measurement: "resize-text", criterion: "1.4.4", surface, match },
    { id: `${id}-at-400`, measurement: "reflow", criterion: "1.4.10", surface, match },
  ];
}

/** A visible sliver is a review item at both zoom levels. */
function clippedWhenZoomed(id, name) {
  const shape = {
    rule: "clipped-control",
    outcome: "review",
    surface: "control-planted",
    match: hasClass(name),
  };
  return [
    { ...shape, id: `${id}-at-200`, measurement: "resize-text", criterion: "1.4.4" },
    { ...shape, id: `${id}-at-400`, measurement: "reflow", criterion: "1.4.10" },
  ];
}

/** A box inside the page that scrolls horizontally at 400 %. */
function innerScroller(id, name) {
  const match = (finding) => hasClass(name)(finding) && hasAnchor("#scroll-x")(finding);
  return { id, measurement: "reflow", criterion: "1.4.10", match };
}

/**
 * The planted defects: measurement, criterion and how the finding names the planted element. Where the
 * bench may only ask a person, `outcome` is "review"; `surface` is set where one surface must not stand
 * in for another.
 */
export const PLANTED = Object.freeze([
  {
    id: "axe-incomplete",
    measurement: "axe",
    criterion: "1.4.3",
    rule: "color-contrast",
    outcome: "review",
    match: hasClass("planted-axe-incomplete"),
  },
  {
    id: "axe-page-language",
    measurement: "axe",
    criterion: "3.1.1",
    rule: "html-has-lang",
    surface: "control-planted>document",
    match: () => true,
  },
  {
    id: "axe-bypass-blocks",
    measurement: "axe",
    criterion: "2.4.1",
    rule: "bypass",
    outcome: "review",
    surface: "control-planted>document",
    match: () => true,
  },
  { id: "missing-label", measurement: "axe", rule: "label", match: hasClass("planted-label") },
  {
    id: "low-contrast",
    measurement: "axe",
    criterion: "1.4.3",
    rule: "color-contrast",
    match: hasClass("planted-contrast"),
  },
  {
    id: "pointer-only",
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    match: hasClass("planted-pointer"),
  },
  {
    id: "pointer-only-in-region",
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    match: hasClass("planted-pointer-region"),
  },
  {
    id: "pointer-only-out-of-tab-order",
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    match: hasClass("planted-minus-one"),
  },
  {
    id: "clickable-container",
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    outcome: "review",
    match: hasClass("planted-card"),
  },
  {
    id: "container-of-unrendered-control",
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    match: hasClass("planted-drop"),
  },
  {
    id: "keyboard-trap",
    measurement: "keyboard-trap",
    criterion: "2.1.2",
    surface: "control-planted",
    match: () => true,
  },
  {
    id: "modal-unvisited-action",
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    outcome: "review",
    rule: "tab-stop-unvisited",
    surface: "control-planted>dialog",
    match: hasClass("planted-skipped-action"),
  },
  {
    id: "modal-unvisited-transparent-input",
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    outcome: "review",
    rule: "tab-stop-unvisited",
    surface: "control-planted>dialog",
    match: hasClass("planted-faded-input"),
  },
  {
    id: "modal-unvisited-image-map",
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    outcome: "review",
    rule: "tab-stop-unvisited",
    surface: "control-planted>dialog",
    match: hasClass("planted-map-action"),
  },
  {
    id: "modal-body-boundary",
    measurement: "focus-order",
    criterion: "2.4.3",
    outcome: "review",
    rule: "modal-body-focus",
    surface: "control-planted>native-modal",
    match: hasClass("native-control-modal"),
  },
  {
    id: "positive-tabindex",
    measurement: "focus-order",
    criterion: "2.4.3",
    match: hasClass("planted-order"),
  },
  {
    id: "invisible-focus",
    measurement: "focus-visible",
    criterion: "2.4.7",
    match: hasClass("planted-ring"),
  },
  {
    id: "autofocus-skips-start",
    measurement: "focus-visible",
    criterion: "2.4.7",
    match: hasClass("planted-late-ring"),
  },
  {
    id: "unwalked-surface",
    measurement: "focus-visible",
    criterion: "2.4.7",
    match: hasClass("planted-panel-ring"),
  },
  {
    id: "focus-obscured",
    measurement: "focus-obscured",
    criterion: "2.4.11",
    match: hasClass("planted-obscured"),
  },
  {
    id: "focus-not-returned",
    measurement: "focus-return",
    criterion: "2.4.3",
    match: hasClass("modal"),
  },
  {
    id: "unfocusable-opener",
    measurement: "focus-return",
    criterion: "2.4.3",
    outcome: "review",
    match: hasAnchor("control-planted>guarded>detail#unfocused"),
  },
  {
    id: "opener-loses-focus",
    measurement: "focus-return",
    criterion: "2.4.3",
    outcome: "review",
    match: hasAnchor("control-planted>trapped>detail#unfocused"),
  },
  ...lostWhenZoomed("clipped", "control-planted"),
  ...lostWhenZoomed("hidden-overflow", "control-planted>cut-panel"),
  ...lostWhenZoomed("look-alike-controls", "control-planted>rows-panel"),
  ...clippedWhenZoomed("partly-clipped", "planted-sliver"),
  ...clippedWhenZoomed("partly-clipped-at-padding-edge", "planted-bordered-sliver"),
  innerScroller("inner-scroller", "planted-scroller"),
  innerScroller("wrapped-scroller", "planted-wrapped-scroller"),
  {
    id: "fixed-width",
    measurement: "reflow",
    criterion: "1.4.10",
    match: hasAnchor("page-scroll-x"),
  },
  {
    id: "crowded-target",
    measurement: "target-size",
    criterion: "2.5.8",
    match: (finding) => finding.classes.some((name) => name.startsWith("planted-target")),
  },
  {
    id: "motion",
    measurement: "reduced-motion",
    criterion: "2.3.3",
    match: hasClass("planted-motion"),
  },
]);

/** Flattens observations of one control page into the facts the evaluation matches on. */
function controlFacts(observations, page) {
  return observations
    .filter((observation) => observation.surface.startsWith(page))
    .map((observation) => ({
      outcome: observation.outcome,
      surface: observation.surface,
      measurement: observation.measurement,
      criterion: observation.criterion,
      rule: observation.rule ?? null,
      classes: observation.signature.classes,
      parentClasses: observation.signature.parentClasses ?? [],
      anchor: observation.signature.anchor,
    }));
}

// These clean controls exercise documented limits of the measurements.
const CLEAN_REVIEW_MATCHERS = new Map([
  [
    "axe",
    (fact) =>
      fact.rule === "color-contrast" &&
      (hasClass("commands")(fact) || fact.parentClasses.includes("glass-wrap")),
  ],
  [
    "keyboard-reach",
    (fact) => fact.rule === null && fact.anchor.includes("data-testid=pointer-duplicate"),
  ],
  [
    "focus-obscured",
    (fact) =>
      fact.rule === null && fact.anchor === "type=file" && fact.parentClasses.includes("stand-in"),
  ],
  [
    "reflow",
    (fact) =>
      fact.rule === null &&
      fact.anchor === "#scroll-x" &&
      ["table-box", "menu", "tray"].some((name) => hasClass(name)(fact)),
  ],
]);

function expectedCleanReview(fact) {
  return (
    fact.surface === "control-clean" && CLEAN_REVIEW_MATCHERS.get(fact.measurement)?.(fact) === true
  );
}

function controlName(fact) {
  return `${fact.measurement}:${fact.rule ?? fact.criterion}`;
}

/** Every planted defect must match and only deliberate review controls may appear on the clean page. */
export function evaluateControl(observations) {
  const planted = controlFacts(observations, "control-planted");
  const clean = controlFacts(observations, "control-clean");
  const cases = PLANTED.map((entry) => {
    const found = planted.some(
      (finding) =>
        finding.outcome === (entry.outcome ?? "finding") &&
        finding.measurement === entry.measurement &&
        (entry.surface === undefined || finding.surface === entry.surface) &&
        (entry.criterion === undefined || finding.criterion === entry.criterion) &&
        (entry.rule === undefined || finding.rule === entry.rule) &&
        entry.match(finding),
    );
    return { id: entry.id, measurement: entry.measurement, found };
  });
  const missed = cases.filter((entry) => !entry.found).map((entry) => entry.id);
  const falseFindings = clean.filter((fact) => fact.outcome === "finding").map(controlName);
  const unexpectedReviews = clean
    .filter((fact) => fact.outcome === "review" && !expectedCleanReview(fact))
    .map(controlName);
  return {
    passed: missed.length === 0 && falseFindings.length === 0 && unexpectedReviews.length === 0,
    cases,
    missed,
    falseFindings,
    unexpectedReviews,
  };
}

/** A dialog of a control page, opened by pressing the buttons with the given names in turn. */
function controlDialog(base, page, suffix, ...openers) {
  return {
    ...base,
    key: `control-${page}>${suffix}`,
    kind: "dialog",
    name: `Control ${suffix} (${page})`,
    depth: openers.length,
    path: openers.map((name) => ({
      action: "click",
      opens: "surface",
      scope: "root",
      role: "button",
      name,
      nth: 0,
    })),
  };
}

/** The panels only the planted page has, each with the buttons that open it. */
const PLANTED_PANELS = Object.freeze([
  ["late-panel", "Open late panel"],
  ["cut-panel", "Open cut panel"],
  ["rows-panel", "Open rows panel"],
  ["guarded>detail", "Open guarded panel", "Open detail"],
  ["trapped>detail", "Open trapped panel", "Open detail"],
]);

/** The two control pages as surfaces: the page itself and its panels and dialog. */
export function controlSurfaces() {
  const out = [];
  for (const [name, file] of Object.entries(CONTROL_PAGES)) {
    const base = {
      kind: "shell",
      path: [],
      file,
      documentPlace: `control-${name}>document`,
      emptyState: false,
      windowType: null,
      depth: 0,
    };
    out.push({ ...base, key: `control-${name}`, name: `Control page (${name})` });
    out.push(controlDialog(base, name, "panel", "Open panel"));
    out.push(controlDialog(base, name, "native-modal", "Open native dialog"));
    if (name === "planted")
      out.push(...PLANTED_PANELS.map((panel) => controlDialog(base, name, ...panel)));
    out.push(
      controlDialog(
        base,
        name,
        "dialog",
        name === "planted" ? "Open broken dialog" : "Open dialog",
      ),
    );
  }
  return out;
}

/** Opens a control page in a fresh context, then the surface's path. */
export function controlOpener(browser, surface) {
  return async (options) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 1024 },
      deviceScaleFactor: 1,
      reducedMotion: options.reducedMotion ?? "no-preference",
    });
    await boundContext(context);
    const page = await context.newPage();
    await page.goto(pathToFileURL(surface.file).href);
    await claimBody(page);
    await waitForStable(page, "body");
    return replayPath({ context, page }, surface, options);
  };
}

/** The control plan: every measurement once, in the conditions that make each planted defect show. */
export const CONTROL_PLAN = Object.freeze({
  complete: true,
  sessions: [
    {
      theme: "dark",
      lang: "en",
      steps: [
        {
          contrast: "baseline",
          zoom: 100,
          measurements: ["axe", "keyboard-reach", "target-size", "walk"],
        },
        { contrast: "forced-colors", zoom: 100, measurements: ["walk"] },
        { contrast: "baseline", zoom: 200, measurements: ["resize-text"] },
        { contrast: "baseline", zoom: 400, measurements: ["reflow"] },
      ],
    },
  ],
  focusReturn: [{ theme: "dark", lang: "en" }],
  motion: [{ theme: "dark", lang: "en" }],
});
