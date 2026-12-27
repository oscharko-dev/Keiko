// Accessibility lab (#4958): the keyboard measurements. A Tab walk through the surface records every
// focus stop and decides keyboard trap (2.1.2), focus order (2.4.3), focus visible (2.4.7) and focus
// not obscured (2.4.11); a second opening checks that focus returns after a dialog (2.4.3); a DOM pass
// finds pointer-only controls (2.1.1). Whatever the bench cannot decide for sure is a review item.
/* global document, window */
import { installPageLibrary } from "./page-lib.mjs";
import { ROOT_SELECTOR, performStep, verifyReplayed, waitForStable } from "./surface.mjs";

const TEMP_TABINDEX = "data-a11y-lab-temp-tabindex";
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
 * false when they are identical, "kept" when focus came straight back after the blur (no unfocused
 * picture exists), undefined when the stop is outside the viewport.
 */
async function indicatorVisible(page, info) {
  const clip = clipBox(info.clip, page.viewportSize());
  if (clip === undefined) return undefined;
  const focused = await shot(page, clip);
  if (!(await page.evaluate(() => window.__a11yLab.blurActive()))) return "kept";
  const blurred = await shot(page, clip);
  await page.evaluate((stop) => window.__a11yLab.focusStop(stop), info.stop);
  return !focused.equals(blurred);
}

async function focusInfo(page) {
  return page.evaluate((selector) => window.__a11yLab.focusInfo(selector), ROOT_SELECTOR);
}

/**
 * Puts focus on the surface itself, wherever the app placed it, so the walk's first Tab enters its
 * first control. A root that does not take focus gets a temporary tabindex="-1" (outside the Tab
 * order) for this. A real Tab press, unlike a scripted focus after the mouse opened the surface,
 * makes the browser show :focus-visible styles.
 */
async function focusStart(page) {
  await page.evaluate(
    ({ selector, marker }) => {
      const root = document.querySelector(selector);
      if (root === null) return;
      if (!root.matches("[tabindex]")) {
        root.setAttribute("tabindex", "-1");
        root.setAttribute(marker, "");
      }
      root.focus({ preventScroll: true });
    },
    { selector: ROOT_SELECTOR, marker: TEMP_TABINDEX },
  );
}

/** Takes the temporary tabindex off again. */
async function restoreStart(page) {
  await page.evaluate((marker) => {
    for (const element of document.querySelectorAll(`[${marker}]`)) {
      element.removeAttribute("tabindex");
      element.removeAttribute(marker);
    }
  }, TEMP_TABINDEX);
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
  const verdict = visibilityVerdict(await indicatorVisible(ctx.page, info), info.element.role);
  if (verdict !== undefined) {
    await ctx.record({
      measurement: "focus-visible",
      criterion: "2.4.7",
      element: info.element,
      ...verdict,
    });
  }
}

/** The outcome of the pixel comparison: a finding only when the unfocused picture is identical. */
export function visibilityVerdict(shown, role) {
  if (shown === "kept") {
    return {
      outcome: "review",
      detail: "Focus came straight back when the bench took it away; check the indicator by hand.",
    };
  }
  if (shown !== false) return undefined;
  return TEXT_ENTRY_ROLES.has(role)
    ? {
        outcome: "review",
        detail: "Only the text caret shows focus in this field; is that enough?",
      }
    : { outcome: "finding", detail: "Focused and unfocused pixels of the control are identical." };
}

/** Presses Tab through the surface until focus leaves it, cycles, or the stop limit is reached. */
async function forwardWalk(ctx, options) {
  const stops = [];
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

/** The surface is still modal when Tab leaves its tree. */
export function leftModal(walk) {
  return walk.end === "left" && walk.info?.rootModal === true;
}

async function recordModalExit(ctx, info) {
  const criterion = { measurement: "focus-order", criterion: "2.4.3" };
  if (info.onBody) {
    const focusReading = info.documentHasFocus ? "" : " and the document has lost focus";
    await ctx.record({
      ...criterion,
      rule: "modal-body-focus",
      outcome: "review",
      element: await rootDescription(ctx.page),
      detail: `Tab left the modal open without a focused page control${focusReading}. Check how keyboard focus returns to the dialog.`,
    });
    return;
  }
  await ctx.record({
    ...criterion,
    outcome: "finding",
    element: info.element,
    detail: "Tab moves focus out of an open modal dialog.",
  });
}

async function judgeWalkEnd(ctx, walk) {
  if (leftModal(walk)) {
    await recordModalExit(ctx, walk.info);
  } else if (walk.end === "cycled") {
    await judgeCycle(ctx, walk);
  } else if (walk.end === "closed") {
    // The surface closed mid-walk (it may close when focus leaves it, also for the bench's own blur):
    // the controls after the last stop were not walked, which a person checks.
    await ctx.record({
      measurement: "keyboard-reach",
      criterion: "2.1.1",
      outcome: "review",
      element: walk.stops.at(-1).element,
      detail: `The surface closed during the Tab walk after ${String(walk.stops.length)} stops; the controls after this one were not walked.`,
    });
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
 * the Shift+Tab comparison. Every scroll position is put back afterwards (a document replaced during
 * the walk has none).
 */
export async function measureWalk(ctx, { visible = true, reverse = true } = {}) {
  await installPageLibrary(ctx.page);
  await ctx.page.mouse.move(1, 1);
  await ctx.page.evaluate(() => window.__a11yLab.keepScroll());
  try {
    return await walkSurface(ctx, { visible, reverse });
  } finally {
    await ctx.page.evaluate(() => window.__a11yLab?.restoreScroll());
  }
}

async function currentTabInventory(page) {
  return page.evaluate(
    (selector) => window.__a11yLab.tabInventory(document.querySelector(selector)),
    ROOT_SELECTOR,
  );
}

async function recordClosedSurface(ctx) {
  await ctx.record({
    measurement: "keyboard-reach",
    criterion: "2.1.1",
    rule: "tab-stop-unvisited",
    outcome: "review",
    element: { role: "", tag: "", classes: [], parentClasses: [], anchor: "surface", label: "" },
    detail:
      "The surface closed after the Tab walk, so stops the walk missed could not be checked; can every control be reached with the keyboard?",
  });
}

async function recordUnvisitedStops(ctx, walk, initial) {
  if (walk.end !== "cycled" && walk.end !== "left") return;
  const expected = new Set(initial.flatMap((group) => group.stops));
  const visited = new Set(walk.stops.map((info) => info.stop));
  // Count candidates that were still eligible at the end of the walk. Tab alone cannot establish
  // whether a different key or control lets someone perform the same action.
  const current = await currentTabInventory(ctx.page);
  if (current === null) {
    // One visited member reaches its group; with every group reached there is nothing to compare.
    if (initial.some(({ stops }) => !stops.some((stop) => visited.has(stop))))
      await recordClosedSurface(ctx);
    return;
  }
  for (const { stops, element } of current) {
    if (!stops.some((stop) => expected.has(stop)) || stops.some((stop) => visited.has(stop)))
      continue;
    await ctx.record({
      measurement: "keyboard-reach",
      criterion: "2.1.1",
      rule: "tab-stop-unvisited",
      outcome: "review",
      element,
      detail:
        "The Tab walk ended without reaching this eligible stop; can it be reached with the keyboard?",
    });
  }
}

async function walkSurface(ctx, { visible, reverse }) {
  // The walk starts at the surface's start even when the app focused a later control (a composer,
  // a middle field) or nothing in it (a panel, a notice), so none of its controls goes unmeasured.
  await focusStart(ctx.page);
  let initial;
  let walk;
  try {
    initial = await currentTabInventory(ctx.page);
    walk = await forwardWalk(ctx, { visible });
  } finally {
    await restoreStart(ctx.page);
  }
  if (await closedAtOnce(ctx, walk)) return { stops: 0, end: "closed" };
  await recordUnvisitedStops(ctx, walk, initial);
  await judgeWalkEnd(ctx, walk);
  if (reverse && walk.end === "left") await judgeReverse(ctx, walk.stops);
  return { stops: walk.stops.length, end: walk.end };
}

function pointerOnlyDetail(element) {
  if (element.uncertain) return "A large pointer-only area (a backdrop or a drop zone?).";
  if (element.ariaHidden) {
    return "A pointer-only control hidden from assistive technology: a duplicate of a keyboard control, or a drag target?";
  }
  if (element.holdsControl) {
    return "A pointer-only container around a control that Tab reaches; does that control do the same?";
  }
  if (element.roving) {
    return "A pointer-only control inside a tree, list or grid item; the item's keys may operate it.";
  }
  return "A control with a pointer cursor that no keyboard focus reaches.";
}

/** Whether a person has to judge a pointer-only element, instead of the bench calling it a finding. */
function pointerOnlyUncertain(element) {
  return element.uncertain || element.roving || element.ariaHidden || element.holdsControl;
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
      outcome: pointerOnlyUncertain(element) ? "review" : "finding",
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

/** The review item of a dialog the keyboard step did not open; each reason has its own key. */
function notOpened(opener, opened) {
  const review = { measurement: "focus-return", criterion: "2.4.3", outcome: "review" };
  if (opened !== "unfocused") {
    const detail = "The dialog did not open with Enter on its focused opener.";
    return { ...review, element: opener, detail };
  }
  return {
    ...review,
    element: { ...opener, anchor: `${opener.anchor}#unfocused` },
    detail: "The opener does not take or keep keyboard focus, so Enter did not reach it.",
  };
}

/**
 * Focus return (2.4.3): opens a dialog with the keyboard, closes it with Escape and finds where focus
 * went. Focus on the page body is a finding; Escape that does not close it, a dialog that does not
 * open with Enter, or an opener that does not take or keep the focus is a review item.
 */
export async function measureFocusReturn(open, surface, condition, makeCtx) {
  const { context, page } = await open({ ...condition, stopBeforeLast: true });
  try {
    const ctx = makeCtx(page);
    const last = surface.path.at(-1);
    // A missing opener throws and becomes a bench error; only "nothing opened" is a review item.
    const opened = await performStep(page, last, { keyboard: true });
    if (opened === undefined || opened === "menu" || opened === "unfocused") {
      await ctx.record(notOpened(openerElement(surface, last), opened));
      return;
    }
    // Enter must bring up the same surface discovery recorded, or nothing is judged under its key.
    await verifyReplayed(page, surface);
    await waitForStable(page);
    // A shortcut opens from wherever focus was; when that was the page body, returning there is right.
    await judgeFocusAfterEscape(ctx, { fromBody: last.action === "shortcut" });
  } finally {
    await context.close();
  }
}
