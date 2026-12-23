// Accessibility lab (#4958): the keyboard measurements. A Tab walk through the surface records every
// focus stop and decides keyboard trap (2.1.2), focus order (2.4.3), focus visible (2.4.7) and focus
// not obscured (2.4.11); a second opening checks that focus returns after a dialog (2.4.3); a DOM pass
// finds pointer-only controls (2.1.1). Whatever the bench cannot decide for sure is a review item.
/* global document, window */
import { installPageLibrary } from "./page-lib.mjs";
import { ROOT_SELECTOR, performStep, waitForStable } from "./surface.mjs";

const MAX_TAB_STOPS = 150;
const FOCUS_PADDING = 6;

function clipBox(rect, viewport) {
  const left = Math.max(0, Math.floor(rect.x - FOCUS_PADDING));
  const top = Math.max(0, Math.floor(rect.y - FOCUS_PADDING));
  const right = Math.min(viewport.width, Math.ceil(rect.x + rect.width + FOCUS_PADDING));
  const bottom = Math.min(viewport.height, Math.ceil(rect.y + rect.height + FOCUS_PADDING));
  if (right - left < 2 || bottom - top < 2) return undefined;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

async function shot(page, clip) {
  await page.evaluate(() => window.__a11yLab.settle());
  return page.screenshot({ clip, animations: "disabled", caret: "hide", scale: "css" });
}

/**
 * Compares the focus stop's padded box focused and not focused. Answers true when the pixels differ,
 * false when they are identical, undefined when the stop is outside the viewport.
 */
async function indicatorVisible(page, info) {
  const clip = clipBox(info.clip, page.viewportSize());
  if (clip === undefined) return undefined;
  const focused = await shot(page, clip);
  await page.evaluate(() => window.__a11yLab.blurActive());
  const blurred = await shot(page, clip);
  await page.evaluate((stop) => window.__a11yLab.focusStop(stop), info.stop);
  return !focused.equals(blurred);
}

async function focusInfo(page) {
  return page.evaluate((selector) => window.__a11yLab.focusInfo(selector), ROOT_SELECTOR);
}

/** Puts focus at the start of the surface: its first control, or the root when it takes focus. */
async function focusStart(page) {
  await page.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (
      root === null ||
      (document.activeElement !== null &&
        root.contains(document.activeElement) &&
        root !== document.body)
    )
      return;
    if (root.matches("[tabindex]")) root.focus({ preventScroll: true });
    else document.activeElement?.blur?.();
  }, ROOT_SELECTOR);
}

async function rootDescription(page) {
  return page.evaluate(
    (selector) => window.__a11yLab.describe(document.querySelector(selector) ?? document.body),
    ROOT_SELECTOR,
  );
}

/** A surface that closes on the first Tab is a review item: its controls may be out of reach. */
async function closedAtOnce(ctx, walk) {
  if (walk.stops.length > 0 || walk.end !== "closed") return false;
  await ctx.record({
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    outcome: "review",
    element: await rootDescription(ctx.page),
    detail: "The surface closed on the first Tab; can its controls be reached from the keyboard?",
  });
  return true;
}

/** Fields whose text caret marks focus; the pixel comparison hides the caret. */
const TEXT_ENTRY_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

async function checkStop(ctx, info, { visible }) {
  if (info.obscured === "covered") {
    await ctx.record({
      measurement: "focus-obscured",
      criterion: "2.4.11",
      outcome: "finding",
      element: info.element,
      detail: "Every sample point of the focused control is covered by other content.",
    });
  } else if (info.obscured === "hidden") {
    await ctx.record({
      measurement: "focus-obscured",
      criterion: "2.4.11",
      outcome: "review",
      element: info.element,
      detail:
        "The focused control is not rendered visibly; does a visible stand-in show the focus?",
    });
  } else if (info.obscured === "offscreen") {
    await ctx.record({
      measurement: "focus-obscured",
      criterion: "2.4.11",
      outcome: "review",
      element: info.element,
      detail: "The focused control lies outside the viewport.",
    });
  }
  if (!visible || info.obscured === "covered" || info.obscured === "hidden") return;
  const shown = await indicatorVisible(ctx.page, info);
  if (shown === false && TEXT_ENTRY_ROLES.has(info.element.role)) {
    await ctx.record({
      measurement: "focus-visible",
      criterion: "2.4.7",
      outcome: "review",
      element: info.element,
      detail: "Only the text caret shows focus in this field; is that enough?",
    });
  } else if (shown === false) {
    await ctx.record({
      measurement: "focus-visible",
      criterion: "2.4.7",
      outcome: "finding",
      element: info.element,
      detail: "Focused and unfocused pixels of the control are identical.",
    });
  }
}

/**
 * Presses Tab through the surface until focus leaves it, cycles, or the stop limit is reached.
 * `first` is a stop focus already sits on, when the walk starts there.
 */
async function forwardWalk(ctx, options, first) {
  const stops = [];
  if (first?.inRoot) {
    stops.push(first);
    await checkStop(ctx, first, options);
  }
  for (let index = 0; index < MAX_TAB_STOPS; index += 1) {
    await ctx.page.keyboard.press("Tab");
    const info = await focusInfo(ctx.page);
    if (!info.rootOpen) return { stops, end: "closed" };
    if (info.onBody || !info.inRoot) return { stops, end: "left", info };
    const seen = stops.findIndex((stop) => stop.stop === info.stop);
    if (seen !== -1) return { stops, end: "cycled", cycleStart: seen };
    stops.push(info);
    await checkStop(ctx, info, options);
  }
  return { stops, end: "limit" };
}

async function leavesWith(page, key, presses) {
  for (let index = 0; index < presses; index += 1) {
    await page.keyboard.press(key);
    const info = await focusInfo(page);
    if (!info.rootOpen || info.onBody || !info.inRoot) return true;
  }
  return false;
}

async function judgeCycle(ctx, walk) {
  if (walk.stops[0]?.rootModal) return;
  const cycle = walk.stops.slice(walk.cycleStart);
  await ctx.page.evaluate((stop) => window.__a11yLab.focusStop(stop), cycle[0].stop);
  if (await leavesWith(ctx.page, "Shift+Tab", cycle.length + 1)) return;
  if (await leavesWith(ctx.page, "Escape", 1)) return;
  const element =
    cycle.length === walk.stops.length
      ? await ctx.page.evaluate(
          (selector) => window.__a11yLab.describe(document.querySelector(selector)),
          ROOT_SELECTOR,
        )
      : cycle[0].element;
  await ctx.record({
    measurement: "keyboard-trap",
    criterion: "2.1.2",
    outcome: "finding",
    element,
    detail: `Focus cycles through ${String(cycle.length)} stops of a non-modal surface; Tab, Shift+Tab and Escape do not leave them.`,
  });
}

async function judgeReverse(ctx, stops) {
  if (stops.length < 2) return;
  await ctx.page.evaluate((stop) => window.__a11yLab.focusStop(stop), stops.at(-1).stop);
  const back = [];
  for (let index = 1; index < stops.length; index += 1) {
    await ctx.page.keyboard.press("Shift+Tab");
    back.push((await focusInfo(ctx.page)).stop);
  }
  const expected = stops
    .slice(0, -1)
    .map((stop) => stop.stop)
    .reverse();
  if (back.join(",") !== expected.join(",")) {
    const first = back.findIndex((stop, index) => stop !== expected[index]);
    const element =
      stops.find((stop) => stop.stop === expected[first])?.element ?? stops[0].element;
    await ctx.record({
      measurement: "focus-order",
      criterion: "2.4.3",
      outcome: "review",
      element,
      detail: "Shift+Tab does not retrace the Tab order.",
    });
  }
}

async function judgeWalkEnd(ctx, walk) {
  if (walk.end === "left" && walk.stops[0]?.rootModal && walk.info?.onBody === false) {
    await ctx.record({
      measurement: "focus-order",
      criterion: "2.4.3",
      outcome: "finding",
      element: walk.info.element,
      detail: "Tab moves focus out of an open modal dialog.",
    });
  } else if (walk.end === "cycled") {
    await judgeCycle(ctx, walk);
  } else if (walk.end === "limit") {
    await ctx.record({
      measurement: "keyboard-trap",
      criterion: "2.1.2",
      outcome: "review",
      element: walk.stops[0].element,
      detail: `The Tab walk did not end within ${String(MAX_TAB_STOPS)} stops.`,
    });
  }
}

/**
 * The Tab walk of one surface. `visible` adds the pixel comparison for focus visibility; `reverse`
 * the Shift+Tab comparison.
 */
export async function measureWalk(ctx, { visible = true, reverse = true } = {}) {
  await installPageLibrary(ctx.page);
  await ctx.page.mouse.move(1, 1);
  await focusStart(ctx.page);
  let walk = await forwardWalk(ctx, { visible });
  if (await closedAtOnce(ctx, walk)) return { stops: 0, end: "closed" };
  // A surface that does not take focus when it opens (a panel, a notice) loses the first Tab to
  // the page: the walk then starts again at its first control, so none of it goes unmeasured.
  const startable = walk.stops.length === 0 && walk.end === "left";
  if (
    startable &&
    (await ctx.page.evaluate((selector) => window.__a11yLab.focusFirst(selector), ROOT_SELECTOR))
  ) {
    walk = await forwardWalk(ctx, { visible }, await focusInfo(ctx.page));
  }
  await judgeWalkEnd(ctx, walk);
  if (reverse && walk.end === "left") await judgeReverse(ctx, walk.stops);
  return { stops: walk.stops.length, end: walk.end };
}

function pointerOnlyDetail(element) {
  if (element.uncertain) return "A large pointer-only area (a backdrop or a drop zone?).";
  if (element.roving) {
    return "A pointer-only control inside a tree, list or grid item; the item's keys may operate it.";
  }
  return "A control with a pointer cursor that no keyboard focus reaches.";
}

/** Pointer-only controls (2.1.1) and positive tabindex (2.4.3), from the DOM of the surface. */
export async function measureKeyboardReach(ctx) {
  await installPageLibrary(ctx.page);
  const result = await ctx.page.evaluate((selector) => {
    const root = document.querySelector(selector);
    return {
      pointer: window.__a11yLab.pointerOnly(root),
      positive: window.__a11yLab.positiveTabindex(root),
    };
  }, ROOT_SELECTOR);
  for (const element of result.pointer) {
    await ctx.record({
      measurement: "keyboard-reach",
      criterion: "2.1.1",
      outcome: element.uncertain || element.roving ? "review" : "finding",
      element,
      detail: pointerOnlyDetail(element),
    });
  }
  for (const element of result.positive) {
    await ctx.record({
      measurement: "focus-order",
      criterion: "2.4.3",
      outcome: "finding",
      element,
      detail: "A positive tabindex takes the control out of the document order.",
    });
  }
}

async function rootClosed(page) {
  return page
    .waitForFunction(
      (selector) => {
        const root = document.querySelector(selector);
        return root === null || !window.__a11yLab.isVisible(root);
      },
      ROOT_SELECTOR,
      { timeout: 3_000, polling: 100 },
    )
    .then(() => true)
    .catch(() => false);
}

function openerElement(surface, last) {
  return {
    role: last.role,
    tag: "",
    classes: [],
    parentClasses: [],
    anchor: surface.key,
    label: last.name,
  };
}

/** How long an app may take to put focus back after its dialog closed (a close animation, a frame). */
const FOCUS_RETURN_GRACE_MS = 1_500;

/**
 * Whether focus stays lost after the dialog closed: it waits up to FOCUS_RETURN_GRACE_MS for focus
 * to land on an element, so a return that runs after the close animation is not read as lost.
 */
async function focusLost(page) {
  return page
    .waitForFunction(
      () => {
        const active = document.activeElement;
        return !(
          active === null ||
          active === document.body ||
          active === document.documentElement ||
          !active.isConnected
        );
      },
      undefined,
      { timeout: FOCUS_RETURN_GRACE_MS, polling: 50 },
    )
    .then(() => false)
    .catch((error) => {
      // Only the wait running out means lost focus; a closed page is a bench error.
      if (error instanceof Error && error.name === "TimeoutError") return true;
      throw error;
    });
}

/** Closes the open dialog with Escape and records where focus went. */
async function judgeFocusAfterEscape(ctx, { fromBody }) {
  const { page } = ctx;
  const rootElement = await page.evaluate(
    (selector) => window.__a11yLab.describe(document.querySelector(selector)),
    ROOT_SELECTOR,
  );
  const base = { measurement: "focus-return", criterion: "2.4.3", element: rootElement };
  await page.keyboard.press("Escape");
  if (!(await rootClosed(page))) {
    await ctx.record({ ...base, outcome: "review", detail: "Escape does not close the dialog." });
    return;
  }
  if ((await focusLost(page)) && !fromBody) {
    await ctx.record({
      ...base,
      outcome: "finding",
      detail: "After Escape closed the dialog, focus is on the page body.",
    });
  }
}

/**
 * Focus return (2.4.3): opens a dialog with the keyboard, closes it with Escape and finds where focus
 * went. Focus on the page body is a finding; Escape that does not close it, or a dialog that does
 * not open with Enter, is a review item.
 */
export async function measureFocusReturn(open, surface, condition, makeCtx) {
  const { context, page } = await open({ ...condition, stopBeforeLast: true });
  try {
    const ctx = makeCtx(page);
    const last = surface.path.at(-1);
    // A missing opener throws and becomes a bench error; only "nothing opened" is a review item.
    const opened = await performStep(page, last, { keyboard: true });
    if (opened === undefined || opened === "menu") {
      await ctx.record({
        measurement: "focus-return",
        criterion: "2.4.3",
        outcome: "review",
        element: openerElement(surface, last),
        detail: "The dialog did not open with Enter on its focused opener.",
      });
      return;
    }
    await waitForStable(page);
    // A shortcut opens from wherever focus was; when that was the page body, returning there is right.
    await judgeFocusAfterEscape(ctx, { fromBody: last.action === "shortcut" });
  } finally {
    await context.close();
  }
}
