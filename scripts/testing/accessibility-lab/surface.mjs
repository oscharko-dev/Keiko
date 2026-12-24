// Accessibility lab (#4958): opens a surface the way a person reached it. Every opening starts in a
// fresh, paired browser context (workspace windows live in browser storage, so nothing leaks from
// one surface to the next), seeds language and theme through the app's own storage keys and replays
// the stored path step by step. The element the last step brought up is marked as the surface root.
/* global document, window, URL, requestAnimationFrame */
import { pairBrowserPage } from "../../../tests/e2e/support/browser-pairing.ts";
import { installPageLibrary } from "./page-lib.mjs";

const ROOT_ATTRIBUTE = "data-a11y-lab-root";
export const ROOT_SELECTOR = `[${ROOT_ATTRIBUTE}="current"]`;
const SURFACE_SELECTOR = '.window, [role="dialog"], [role="alertdialog"], dialog[open]';
const MENU_SELECTOR = '[role="menu"], [role="listbox"]:not([aria-hidden="true"])';
const OPEN_TIMEOUT_MS = 8_000;
const PALETTE_SHORTCUT = "ControlOrMeta+Shift+P";

/** The startup notice appears only for a newer release, which a hermetic run never reports. */
const UPDATE_AVAILABLE = {
  updateAvailable: true,
  status: "update-available",
  availabilityState: "update-available",
  registryStatus: "ok",
  targetVersion: "999.0.0",
  userActionRequired: true,
  manualUpdateRequired: false,
  blockers: [],
  severity: "normal",
};

export class ReplayError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReplayError";
  }
}

/**
 * A context made with `browser.newContext()` does not inherit the configuration's `use` timeouts,
 * and the bench's test has no overall timeout, so every action gets its own bound here: an element
 * that disappeared fails one step instead of waiting for ever.
 */
export async function boundContext(context) {
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(60_000);
  await context.route("**/*", (route) => guardRequest(route));
  return context;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOCAL_SCHEMES = new Set(["file:", "data:", "blob:", "about:"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const DESTRUCTIVE_PATH = /\/(?:delete|remove|trash|forget|revoke|deleted-[a-z]+)(?:[/?]|$)/iu;
// The dev server opens the operating system's own file picker on this request: a window on the
// person's desktop, outside the headless browser. The bench reports the picker as unsupported.
const NATIVE_DIALOG_PATH = "/api/native-file-dialog/";
const NO_NATIVE_DIALOG = Object.freeze({ supported: false, modes: [] });
const blocked = { external: 0, destructive: new Map() };

/**
 * What the bench lets a page send: everything local, nothing beyond loopback (the bench stays
 * hermetic even when a surface links out) and nothing that deletes, so a confirmation that took
 * Enter by mistake still deletes nothing. Pure, unit tested.
 */
export function requestVerdict(url, method) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "external";
  }
  if (LOCAL_SCHEMES.has(parsed.protocol)) return "allow";
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return "external";
  if (parsed.pathname === `${NATIVE_DIALOG_PATH}capability`) return "no-native-dialog";
  if (parsed.pathname.startsWith(NATIVE_DIALOG_PATH)) return "native-dialog";
  const upper = method.toUpperCase();
  if (upper === "DELETE") return "destructive";
  if (!SAFE_METHODS.has(upper) && DESTRUCTIVE_PATH.test(parsed.pathname)) return "destructive";
  return "allow";
}

async function guardRequest(route) {
  const request = route.request();
  const verdict = requestVerdict(request.url(), request.method());
  if (verdict === "allow") return route.fallback();
  if (verdict === "no-native-dialog") return route.fulfill({ json: NO_NATIVE_DIALOG });
  if (verdict === "external") blocked.external += 1;
  else {
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    blocked.destructive.set(key, (blocked.destructive.get(key) ?? 0) + 1);
  }
  return route.abort("blockedbyclient");
}

/** The requests the guard stopped so far, sorted, for the raw file. */
export function blockedRequests() {
  const destructive = [...blocked.destructive]
    .map(([key, count]) => {
      const [method, path] = key.split(" ");
      return { method, path, count };
    })
    .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return { external: blocked.external, destructive };
}

function labOrigin(lab) {
  return `http://localhost:${String(lab.ports.ui)}`;
}

/** Marks every surface and menu that is open now, so the next step can tell new ones apart. */
async function markSeen(page) {
  await page.evaluate((selector) => {
    for (const element of document.querySelectorAll(selector))
      element.setAttribute("data-a11y-lab-seen", "1");
  }, `${SURFACE_SELECTOR}, ${MENU_SELECTOR}`);
}

/**
 * Waits for what a step brings up. A new surface becomes the root (a dialog wins over a window when
 * both appear, as a launcher dialog does over the workspace) and answers "window" or "dialog"; a new
 * menu answers "menu". `expect` is "surface", "menu" or "any".
 */
async function awaitOutcome(page, expect, timeoutMs = OPEN_TIMEOUT_MS) {
  const handle = await page
    .waitForFunction(
      ({ surfaces, menus, attribute, wanted }) => {
        const fresh = (selector) =>
          [...document.querySelectorAll(selector)].filter(
            (element) =>
              element.getAttribute("data-a11y-lab-seen") !== "1" &&
              window.__a11yLab.isVisible(element),
          );
        const opened = wanted === "menu" ? [] : fresh(surfaces);
        if (opened.length > 0) {
          const root =
            opened.filter((element) => !element.classList.contains("window")).at(-1) ??
            opened.at(-1);
          for (const element of document.querySelectorAll(`[${attribute}]`))
            element.removeAttribute(attribute);
          root.setAttribute(attribute, "current");
          return root.classList.contains("window") ? "window" : "dialog";
        }
        return wanted !== "surface" && fresh(menus).length > 0 ? "menu" : false;
      },
      {
        surfaces: SURFACE_SELECTOR,
        menus: MENU_SELECTOR,
        attribute: ROOT_ATTRIBUTE,
        wanted: expect,
      },
      { timeout: timeoutMs, polling: 100 },
    )
    .catch(() => undefined);
  return handle === undefined ? undefined : handle.jsonValue();
}

/** Marks the window that holds the current focus target or the given element as the root. */
async function claimEnclosingWindow(locator) {
  await locator.evaluate((element, attribute) => {
    for (const marked of document.querySelectorAll(`[${attribute}]`))
      marked.removeAttribute(attribute);
    (element.closest(".window") ?? document.body).setAttribute(attribute, "current");
  }, ROOT_ATTRIBUTE);
}

function stepLocator(page, step) {
  const scope = step.scope === "page" ? page.locator("body") : page.locator(ROOT_SELECTOR);
  return scope.getByRole(step.role, { name: step.name, exact: true }).nth(step.nth ?? 0);
}

/**
 * The product's own palette shortcut, retried: a chord that arrives before the shell attached its
 * listener is dropped without a trace. The palette is a toggle, so a press happens only while no
 * new surface is open.
 */
async function pressShortcut(page) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await page.keyboard.press(PALETTE_SHORTCUT);
    const kind = await awaitOutcome(page, "surface", 2_000);
    if (kind !== undefined) return kind;
  }
  return undefined;
}

/**
 * Focuses the opener and presses Enter; answers whether the key went to the opener. A key goes to
 * whatever holds the focus, which in a dialog can be its default button. So it is pressed only when the
 * opener took the focus and kept it for two frames (a focus trap may take it back), and a guard in the
 * page swallows it when the focus moves away even after that.
 */
async function pressEnterOn(page, locator) {
  // One look-up for all of it: an opener that changes its name on focus is not found a second time.
  const focused = await locator.evaluate(
    async (element) => {
      element.focus();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (element !== document.activeElement) return false;
      window.__a11yLabStrayKey = false;
      const guard = (event) => {
        if (event.target === element) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        window.__a11yLabStrayKey = true;
      };
      window.addEventListener("keydown", guard, { capture: true, once: true });
      return true;
    },
    undefined,
    { timeout: OPEN_TIMEOUT_MS },
  );
  if (!focused) return false;
  await page.keyboard.press("Enter");
  return !(await page.evaluate(() => window.__a11yLabStrayKey === true));
}

/** Performs the step on its control; answers false when a keyboard step could not press it. */
async function act(page, step, locator, keyboard) {
  if (step.action === "context") {
    await locator.click({ button: "right", timeout: OPEN_TIMEOUT_MS });
  } else if (keyboard) {
    return pressEnterOn(page, locator);
  } else {
    await locator.click({ timeout: OPEN_TIMEOUT_MS });
  }
  return true;
}

/**
 * Performs one path step and answers what it brought up ("window", "dialog", "menu", "view"), or
 * undefined. `keyboard` opens with Enter on the focused opener instead of a click (focus return) and
 * answers "unfocused" when the opener does not take or keep the focus;
 * `timeoutMs` shortens the wait while discovery probes controls that may open nothing.
 */
export async function performStep(
  page,
  step,
  { keyboard = false, timeoutMs = OPEN_TIMEOUT_MS } = {},
) {
  await installPageLibrary(page);
  await markSeen(page);
  if (step.action === "shortcut") return pressShortcut(page);
  const locator = stepLocator(page, step);
  if (!(await act(page, step, locator, keyboard))) return "unfocused";
  if (step.opens === "view") {
    await claimEnclosingWindow(locator);
    return "view";
  }
  return awaitOutcome(page, step.opens, timeoutMs);
}

/** Waits until the surface stops changing: animations done and its element count steady. */
export async function waitForStable(page, rootSelector = ROOT_SELECTOR) {
  await installPageLibrary(page);
  await page.evaluate(() => window.__a11yLab.settle());
  // Fresh state every call: a count left steady by the last call would end this wait at its first
  // poll, before a re-render after a resize has committed.
  await page.evaluate(() => {
    window.__a11yLabStable = { size: -2, same: 0 };
  });
  await page
    .waitForFunction(
      (selector) => {
        const root = document.querySelector(selector);
        const size = root === null ? -1 : root.querySelectorAll("*").length;
        const state = window.__a11yLabStable;
        window.__a11yLabStable =
          size === state.size ? { size, same: state.same + 1 } : { size, same: 0 };
        return window.__a11yLabStable.same >= 4;
      },
      rootSelector,
      { timeout: 10_000, polling: 150 },
    )
    .catch(() => undefined);
  await page.evaluate(() => window.__a11yLab.settle());
}

async function seedPage(page, { lang, theme }) {
  await page.addInitScript(
    ({ locale, colour }) => {
      window.localStorage.setItem("keiko.locale", locale);
      window.localStorage.setItem("keiko.theme", colour);
    },
    { locale: lang, colour: theme },
  );
}

async function routeUpdateNotice(page) {
  await page.route("**/api/update/preflight", async (route) => {
    const response = await route.fetch();
    const report = await response.json();
    await route.fulfill({ response, json: { ...report, ...UPDATE_AVAILABLE } });
  });
}

/** A fresh, paired page on the empty workspace in the given language and theme. */
export async function openShell(
  browser,
  lab,
  { lang, theme, reducedMotion = "no-preference", updateNotice = false },
) {
  const origin = labOrigin(lab);
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1280, height: 1024 },
    deviceScaleFactor: 1,
    reducedMotion,
    serviceWorkers: "block",
    locale: lang === "de" ? "de-DE" : "en-US",
  });
  try {
    await boundContext(context);
    const page = await context.newPage();
    await pairBrowserPage(page, lab.secret, origin);
    await seedPage(page, { lang, theme });
    if (updateNotice) await routeUpdateNotice(page);
    await page.goto("/");
    await page.locator("header.header").waitFor({ timeout: 60_000 });
    await claimBody(page);
    await waitForStable(page, "body");
    return { context, page };
  } catch (error) {
    // A shell that did not come up must not keep a page polling the server for the rest of the run.
    await context.close();
    throw error;
  }
}

/**
 * Opens a surface: a fresh shell, then every step of its path. `stopBeforeLast` leaves the page one
 * step short, for a caller that drives the last step itself. Throws ReplayError when a step does not bring up what it brought up during
 * discovery.
 */
export async function openSurface(browser, lab, surface, options) {
  const opened = await openShell(browser, lab, {
    ...options,
    updateNotice: surface.special === "update-notice",
  });
  return replayPath(opened, surface, options);
}

async function replaySteps(page, surface, options) {
  const steps = options.stopBeforeLast ? surface.path.slice(0, -1) : surface.path;
  for (const [index, step] of steps.entries()) {
    const outcome = await performStep(page, step);
    if (outcome === undefined) {
      throw new ReplayError(`step ${String(index + 1)} of ${surface.key} did not open its surface`);
    }
    await waitForStable(page);
  }
}

/** Replays a surface's path on a page that shows its starting point; closes the context on failure. */
export async function replayPath({ context, page }, surface, options = {}) {
  try {
    await replaySteps(page, surface, options);
    if (surface.special === "update-notice") await claimUpdateNotice(page);
    else if (!options.stopBeforeLast) await verifyReplayed(page, surface);
    return { context, page };
  } catch (error) {
    await context.close();
    if (error instanceof ReplayError) throw error;
    throw new ReplayError(
      `${surface.key}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    );
  }
}

/**
 * A window type without its instance id: window types are camelCase names without "-" or ":"
 * (`WindowType` in keiko-ui), a second or generated instance adds an id after the first of them.
 */
export function windowType(windowId) {
  return String(windowId ?? "").split(/[-:]/u)[0];
}

/** What the current root is: its kind ("window" or "dialog") and, for a window, its type. */
async function currentRoot(page) {
  return page.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (root === null) return null;
    return {
      kind: root.classList.contains("window") ? "window" : "dialog",
      windowId: root.getAttribute("data-window-id"),
      classes: window.__a11yLab.describe(root).classes,
    };
  }, ROOT_SELECTOR);
}

/**
 * Whether the replayed root is the surface discovery recorded. Pure, unit tested. A dialog must
 * carry one of the stable classes discovery saw, so an error dialog is not measured in its place.
 */
export function sameSurface(root, surface) {
  if (root === null) return false;
  if (surface.kind === "dialog") {
    const recorded = surface.classes ?? [];
    return (
      root.kind === "dialog" &&
      (recorded.length === 0 || recorded.some((name) => root.classes.includes(name)))
    );
  }
  return (
    root.kind === "window" &&
    (!surface.windowType || windowType(root.windowId) === surface.windowType)
  );
}

/**
 * A replayed path must bring up the surface discovery recorded. Anything else is a bench error,
 * never a measurement of the wrong surface.
 */
export async function verifyReplayed(page, surface) {
  if (!["window", "dialog", "view"].includes(surface.kind)) return;
  const root = await currentRoot(page);
  if (!sameSurface(root, surface)) {
    const found = root === null ? "nothing" : `${root.kind} ${windowType(root.windowId)}`;
    throw new ReplayError(`${surface.key} came back as ${found}`);
  }
}

/** Marks the document body as the root, for the shell and for the negative-control pages. */
export async function claimBody(page) {
  await installPageLibrary(page);
  await page.evaluate((attribute) => {
    for (const element of document.querySelectorAll(`[${attribute}]`))
      element.removeAttribute(attribute);
    document.body.setAttribute(attribute, "current");
  }, ROOT_ATTRIBUTE);
}

/**
 * After a reload the root mark is gone: waits for the page to come up again and marks its root (the
 * update notice, the shell's body or a control page's body).
 */
export async function reclaimRoot(page, surface) {
  if (surface.special === "update-notice") {
    await claimUpdateNotice(page);
    return;
  }
  if (surface.file === undefined) {
    await page.locator("header.header").waitFor({ timeout: OPEN_TIMEOUT_MS });
  }
  await claimBody(page);
}

async function claimUpdateNotice(page) {
  const notice = page.locator(".update-notice");
  await notice.waitFor({ timeout: OPEN_TIMEOUT_MS });
  await notice.evaluate((element, attribute) => {
    document.body.removeAttribute(attribute);
    element.setAttribute(attribute, "current");
  }, ROOT_ATTRIBUTE);
  await waitForStable(page);
}
