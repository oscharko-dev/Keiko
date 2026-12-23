// Accessibility lab (#4958): finds every surface a person can reach by using the interface. From the
// empty workspace it presses the controls the interface offers as openers, breadth first, each probe
// in a fresh page, and keeps the path that reached every new window, dialog or tab view. It never
// presses a confirm, submit or send control, and it skips destructive and global actions, with two
// documented exceptions: a dialog's "Open …" button (it opens the window the dialog prepares) and
// any control or menu entry that ends in "…", whatever its verb (by convention it opens a dialog
// first, which is measured and then closed with Escape, never confirmed).
/* global document, window */
import { createHash } from "node:crypto";
import { A11Y_SURFACES } from "../../../tests/e2e/support/a11y-surfaces.ts";
import { installPageLibrary } from "./page-lib.mjs";
import {
  ROOT_SELECTOR,
  openShell,
  openSurface,
  performStep,
  waitForStable,
  windowType,
} from "./surface.mjs";

export { windowType };

const MAX_DEPTH = 3;
const FIXTURE_ITEMS = Object.freeze(["Lab chat", "README.md"]);
// English verbs also match their plural or third person ("Updates", "Removes"); German stems take
// any ending.
const DENY =
  /\b(?:(?:delete|remove|reset|sign ?out|log ?out|stop|cancel|update|uninstall|discard|clear|revoke|deactivate|send|submit|confirm|start|run|install|repair|restart|disconnect|quit|exit|archive|forget)s?|löschen|entfernen|zurücksetzen|abmelden|stopp\w*|abbrechen|aktualisier\w*|deinstallier\w*|verwerfen|leeren|widerrufen|deaktivier\w*|senden|bestätigen|starten|ausführen|installier\w*|reparier\w*|neu starten|trennen|beenden|archivier\w*|vergessen)\b/iu;
// `\b` only knows ASCII word characters, so the German verb is anchored on whitespace instead.
const OPEN_ACTION = /^open\b|(?:^|\s)öffnen$/iu;
const ELLIPSIS = /(?:…|\.\.\.)$/u;
const VALUE_ROLES = new Set([
  "combobox",
  "textbox",
  "searchbox",
  "spinbutton",
  "slider",
  "checkbox",
  "radio",
  "switch",
  "option",
]);
const ENTRY_ROLES = new Set(["button", "link", "treeitem", "row", "gridcell"]);
const CONTEXT_ROLES = new Set(["treeitem", "row"]);

const SNAPSHOT_LINE = /^- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?/u;

/** Role and name of one element as Playwright's ARIA snapshot gives them. */
export function parseSnapshotLine(snapshot) {
  const match = SNAPSHOT_LINE.exec(snapshot.split("\n")[0] ?? "");
  if (match === null) return undefined;
  return { role: match[1], name: match[2] === undefined ? "" : JSON.parse(`"${match[2]}"`) };
}

function startsWithFixture(name) {
  return FIXTURE_ITEMS.some((item) => name === item || name.startsWith(`${item} `));
}

const OPEN_SURFACE = Object.freeze({ action: "click", opens: "surface" });
const DENIED = Object.freeze({ skip: "destructive, global or starting action" });
const IN_DIALOG = Object.freeze({
  skip: "inside a dialog only its Open … button and popups are pressed",
});

function isOpener(candidate, ellipsis) {
  return candidate.hasPopup || candidate.expandedFalse || ellipsis;
}

/** A destructive, global or starting opener or navigation entry; an ellipsis only opens a confirmation. */
function isDenied(candidate, opener, ellipsis) {
  return !ellipsis && (opener || candidate.inPrimaryNav) && DENY.test(candidate.name);
}

/** In a menu only an entry that opens something further: an ellipsis or a popup. */
function classifyMenuItem(candidate, ellipsis) {
  return ellipsis || candidate.hasPopup ? OPEN_SURFACE : undefined;
}

/**
 * In a dialog only its "Open …" button and popups; never a confirm, submit or send. Other openers
 * there ("…" buttons, disclosures, tabs) are listed as skipped.
 */
function classifyInDialog(candidate, ellipsis) {
  if (candidate.role === "button" && OPEN_ACTION.test(candidate.name)) return OPEN_SURFACE;
  if (candidate.hasPopup) return OPEN_SURFACE;
  return ellipsis || candidate.expandedFalse || candidate.role === "tab" ? IN_DIALOG : undefined;
}

/** In a menu or a dialog; a popup entry with a destructive or global name is not pressed here either. */
function classifyNested(candidate, ellipsis) {
  if (candidate.hasPopup && isDenied(candidate, true, ellipsis)) return DENIED;
  return candidate.inMenu
    ? classifyMenuItem(candidate, ellipsis)
    : classifyInDialog(candidate, ellipsis);
}

/** In a window or view: unselected tabs, openers and the fixture items' entries and menus. */
function classifyInWindow(candidate, parentKind, opener) {
  const { role, name } = candidate;
  // In a tab view the unselected tabs are the window's own, which the window already follows.
  if (role === "tab" && !candidate.selected && parentKind === "window") {
    return { action: "click", opens: "view" };
  }
  if (opener) return OPEN_SURFACE;
  if (!startsWithFixture(name)) return undefined;
  if (CONTEXT_ROLES.has(role)) return { action: "context", opens: "menu" };
  return ENTRY_ROLES.has(role) && !DENY.test(name) ? OPEN_SURFACE : undefined;
}

/**
 * Decides whether discovery presses a control. Returns the step kind, or a skip with the reason a
 * person reads in the inventory, or undefined for a control that is no opener at all.
 * @param {{ role: string, name: string, hasPopup: boolean, expandedFalse: boolean, inPrimaryNav: boolean, selected: boolean, inMenu: boolean }} candidate
 * @param {"shell" | "window" | "view" | "dialog"} parentKind
 */
export function classifyCandidate(candidate, parentKind) {
  if (VALUE_ROLES.has(candidate.role) || candidate.name === "") return undefined;
  const ellipsis = ELLIPSIS.test(candidate.name);
  if (candidate.inMenu || parentKind === "dialog") return classifyNested(candidate, ellipsis);
  const opener = isOpener(candidate, ellipsis);
  if (isDenied(candidate, opener, ellipsis)) return DENIED;
  if (parentKind === "shell") return candidate.inPrimaryNav || opener ? OPEN_SURFACE : undefined;
  return classifyInWindow(candidate, parentKind, opener);
}

function shortHash(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 10);
}

/** The language-neutral key of a newly reached surface. */
export function surfaceKey(parent, opened) {
  if (opened.kind === "window") {
    return `window:${windowType(opened.windowId)}${opened.fromItem ? "@item" : ""}`;
  }
  if (opened.kind === "view") return `${parent.key}#tab${String(opened.ordinal)}`;
  return `${parent.key}>dialog:${shortHash(`${opened.opener}|${opened.classes.join(".")}`)}`;
}

/** The display name of a surface: its accessible name without the window state suffix. */
export function displayName(rawName) {
  return String(rawName ?? "")
    .replace(/\s+—\s+(?:selected|ausgewählt)$/iu, "")
    .trim();
}

/** Collects the controls of the current root (and of an open menu) with their Playwright names. */
async function listCandidates(page, { menu = false } = {}) {
  await installPageLibrary(page);
  const count = await page.evaluate(
    ({ rootSelector, inMenu }) => {
      const scope = inMenu
        ? [...document.querySelectorAll('[role="menu"]')]
            .filter((element) => window.__a11yLab.isVisible(element))
            .at(-1)
        : document.querySelector(rootSelector);
      if (scope === undefined || scope === null) return 0;
      const nodes = [
        ...scope.querySelectorAll(
          'button, a[href], [role="button"], [role="link"], [role="tab"], [role="treeitem"], [role="row"], [role="menuitem"], [role="gridcell"]',
        ),
      ].filter(
        (element) =>
          window.__a11yLab.isVisible(element) &&
          !element.matches(":disabled") &&
          element.getAttribute("aria-disabled") !== "true",
      );
      nodes.forEach((element, index) => element.setAttribute("data-a11y-lab-cand", String(index)));
      return nodes.length;
    },
    { rootSelector: ROOT_SELECTOR, inMenu: menu },
  );
  const candidates = [];
  for (let index = 0; index < count; index += 1) {
    const candidate = await readCandidate(page, index, menu);
    if (candidate !== undefined) candidates.push(candidate);
  }
  return withOpenerOrdinals(candidates);
}

/** One marked control: its role and name from the snapshot, and the facts discovery decides on. */
async function readCandidate(page, index, menu) {
  const element = page.locator(`[data-a11y-lab-cand="${String(index)}"]`);
  // A control whose snapshot cannot be read is listed as skipped, never silently dropped.
  const snapshot = await element.ariaSnapshot().catch(() => null);
  if (snapshot === null) return { index, role: "", name: "", unreadable: true, signature: "" };
  const parsed = parseSnapshotLine(snapshot);
  if (parsed === undefined) return undefined;
  const facts = await element.evaluate((node) => {
    const describe = window.__a11yLab.describe(node);
    const popup = node.getAttribute("aria-haspopup");
    return {
      hasPopup: popup !== null && popup !== "false",
      expandedFalse: node.getAttribute("aria-expanded") === "false",
      inPrimaryNav: node.closest("nav") !== null && node.closest(".window") === null,
      selected: node.getAttribute("aria-selected") === "true",
      signature: `${describe.role}:${describe.classes.join(".")}:${describe.anchor}`,
      tabOrdinal: [
        ...(node.closest('[role="tablist"]')?.querySelectorAll('[role="tab"]') ?? []),
      ].indexOf(node),
    };
  });
  return { index, ...parsed, ...facts, inMenu: menu };
}

/**
 * Gives every candidate a language-neutral opener id: its role, stable classes and anchor, plus its
 * position among the candidates that share them (a menu's "Rename…" and "Delete…" look alike).
 */
export function withOpenerOrdinals(candidates) {
  const seen = new Map();
  return candidates.map((candidate) => {
    const ordinal = seen.get(candidate.signature) ?? 0;
    seen.set(candidate.signature, ordinal + 1);
    return { ...candidate, opener: `${candidate.signature}:${String(ordinal)}` };
  });
}

/** Index of the marked candidate among the elements its role and name select, for replay. */
async function nthOf(page, candidate, scope) {
  const base = scope === "page" ? page.locator("body") : page.locator(ROOT_SELECTOR);
  const options = candidate.name === "" ? {} : { name: candidate.name, exact: true };
  const marks = await base
    .getByRole(candidate.role, options)
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-a11y-lab-cand")));
  return marks.indexOf(String(candidate.index));
}

async function describeRoot(page, kind) {
  return page.evaluate(
    ({ rootSelector, rootKind }) => {
      const root = document.querySelector(rootSelector);
      const describe = window.__a11yLab.describe(root);
      return {
        kind: rootKind,
        windowId: root.getAttribute("data-window-id"),
        name: describe.label,
        classes: describe.classes,
        emptyState: root.querySelector('[class*="empty" i]') !== null,
      };
    },
    { rootSelector: ROOT_SELECTOR, rootKind: kind },
  );
}

function firstLine(error) {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 160);
}

async function htmlState(page) {
  return page.evaluate(() =>
    [...document.documentElement.attributes]
      .map((attribute) => `${attribute.name}=${attribute.value}`)
      .sort()
      .join(" "),
  );
}

const PROBE_TIMEOUT_MS = 2_500;
const UNPLACED = "its role and name do not find it again for replay";
const UNREADABLE = "its accessible role and name could not be read";
const UNREADABLE_NAME = "(unreadable control)";
const SUBMENU = "opens a submenu; discovery follows one menu level";
const OPTIONS =
  "entries of a list (such as palette commands) are choices; discovery does not select them";
// A popup or an ellipsis promises a surface, so its probe waits as long as a replay does.
const SLOW_PROBE_TIMEOUT_MS = 8_000;

/** Popups, ellipsis entries, rail entries and fixture entries may load a window's code first. */
function probeTimeout(candidate) {
  return candidate.hasPopup ||
    candidate.inPrimaryNav ||
    ELLIPSIS.test(candidate.name) ||
    startsWithFixture(candidate.name)
    ? SLOW_PROBE_TIMEOUT_MS
    : PROBE_TIMEOUT_MS;
}

/** A probe that opened nothing, could not press or only changed a preference, as a skip. */
function skipOf(parent, control, result, timeoutMs) {
  const reasons = {
    nothing: `opened nothing within ${String(timeoutMs / 1000)} s`,
    preference: "changes a preference",
    failed: result.reason,
  };
  const reason = reasons[result.outcome];
  return reason === undefined ? undefined : { parent: parent.key, control, reason };
}

async function openParent(ctx, parent) {
  return parent.path.length === 0
    ? openShell(ctx.browser, ctx.lab, ctx.options)
    : openSurface(ctx.browser, ctx.lab, parent, ctx.options);
}

/**
 * Presses one candidate in a fresh page on its parent surface and reports what appeared. A control
 * that opened nothing but changed the document's own attributes (theme, contrast) is a preference:
 * it is pressed once more to restore it and listed as skipped.
 */
async function probe(ctx, parent, step, timeoutMs = PROBE_TIMEOUT_MS) {
  const { context, page } = await openParent(ctx, parent);
  try {
    const before = await htmlState(page);
    let outcome;
    try {
      outcome = await performStep(page, step, { timeoutMs });
    } catch (error) {
      // The control could not be pressed (gone, covered, disabled): listed, never silently dropped.
      return { outcome: "failed", reason: `could not be pressed: ${firstLine(error)}` };
    }
    if (outcome === undefined) {
      const changed = (await htmlState(page)) !== before;
      if (changed)
        await performStep(page, step, { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => undefined);
      return { outcome: changed ? "preference" : "nothing" };
    }
    await waitForStable(page);
    if (outcome === "menu") {
      const items = await listCandidates(page, { menu: true });
      for (const item of items) if (!item.unreadable) item.nth = await nthOf(page, item, "page");
      return { outcome, items };
    }
    return { outcome, root: await describeRoot(page, outcome) };
  } finally {
    await context.close();
  }
}

/** The step that presses a candidate; a click may open a surface or a menu until the probe knows. */
function candidateStep(candidate, verdict, scope) {
  return {
    action: verdict.action,
    opens: verdict.opens === "surface" ? "any" : verdict.opens,
    scope,
    role: candidate.role,
    name: candidate.name,
    nth: candidate.nth,
    fromItem: startsWithFixture(candidate.name),
  };
}

function settledStep(step, outcome) {
  return { ...step, opens: outcome === "menu" ? "menu" : outcome === "view" ? "view" : "surface" };
}

function newSurface(parent, step, root, candidate) {
  const opened = {
    kind: root.kind,
    windowId: root.windowId,
    classes: root.classes,
    opener: candidate.opener,
    ordinal: candidate.tabOrdinal,
    fromItem: step.fromItem || parent.path.some((entry) => entry.fromItem),
  };
  const kind = root.kind === "view" ? "view" : root.kind;
  return {
    key: surfaceKey(parent, opened),
    kind,
    windowType: kind === "window" ? windowType(root.windowId) : parent.windowType,
    name: kind === "view" ? `${parent.name} › ${candidate.name}` : displayName(root.name),
    parent: parent.key,
    depth: parent.depth + 1,
    path: [...parent.path, step],
    emptyState: root.emptyState,
    classes: root.classes,
  };
}

/** Follows the entries of a menu a candidate opened: only those that open a further surface. */
async function expandMenu(ctx, parent, menuStep, items) {
  const viaMenu = { ...parent, path: [...parent.path, menuStep] };
  for (const item of items) {
    if (item.unreadable) {
      ctx.skipped.push({ parent: parent.key, control: UNREADABLE_NAME, reason: UNREADABLE });
      continue;
    }
    const verdict = classifyCandidate(item, parent.kind);
    if (verdict === undefined) continue;
    if (verdict.skip !== undefined) {
      ctx.skipped.push({ parent: parent.key, control: item.name, reason: verdict.skip });
      continue;
    }
    if (item.nth < 0) {
      ctx.skipped.push({ parent: parent.key, control: item.name, reason: UNPLACED });
      continue;
    }
    const itemStep = candidateStep(item, verdict, "page");
    const timeoutMs = probeTimeout(item);
    const result = await probe(ctx, viaMenu, itemStep, timeoutMs);
    const skip = skipOf(parent, item.name, result, timeoutMs);
    if (skip !== undefined) ctx.skipped.push(skip);
    if (result.outcome === "menu") {
      ctx.skipped.push({ parent: parent.key, control: item.name, reason: SUBMENU });
    }
    if (result.root !== undefined)
      ctx.add(newSurface(viaMenu, settledStep(itemStep, result.outcome), result.root, item));
  }
}

async function expandCandidate(ctx, parent, candidate, verdict) {
  const step = candidateStep(candidate, verdict, "root");
  const timeoutMs = probeTimeout(candidate);
  const result = await probe(ctx, parent, step, timeoutMs);
  const skip = skipOf(parent, candidate.name, result, timeoutMs);
  if (skip !== undefined) ctx.skipped.push(skip);
  if (result.outcome === "menu")
    await expandMenu(ctx, parent, settledStep(step, "menu"), result.items);
  if (result.root !== undefined)
    ctx.add(newSurface(parent, settledStep(step, result.outcome), result.root, candidate));
}

async function candidatesOf(ctx, parent) {
  const { context, page } = await openParent(ctx, parent);
  try {
    const candidates = await listCandidates(page);
    for (const candidate of candidates) {
      if (!candidate.unreadable) candidate.nth = await nthOf(page, candidate, "root");
    }
    const options = await page.evaluate(
      (selector) =>
        document.querySelector(selector)?.querySelectorAll('option, [role="option"]').length ?? 0,
      ROOT_SELECTOR,
    );
    return { candidates, options };
  } finally {
    await context.close();
  }
}

/** The starting points every discovery has: the empty workspace and the command palette. */
const SHELL = Object.freeze({
  key: "shell",
  kind: "shell",
  windowType: null,
  name: "Workspace shell",
  parent: null,
  depth: 0,
  path: [],
  emptyState: true,
});
const PALETTE = Object.freeze({
  key: "palette",
  kind: "dialog",
  windowType: null,
  name: "Command palette",
  parent: "shell",
  depth: 1,
  path: [{ action: "shortcut", opens: "surface", scope: "page", role: "", name: "", nth: 0 }],
  emptyState: false,
});
/** The startup update notice cannot be reached by pressing controls; the lab routes it in. */
const UPDATE_NOTICE = Object.freeze({
  key: "update-notice",
  kind: "notice",
  special: "update-notice",
  windowType: null,
  name: "Startup update notice",
  parent: "shell",
  depth: 1,
  path: [],
  emptyState: false,
});

async function expandParent(ctx, parent) {
  const { candidates, options } = await candidatesOf(ctx, parent);
  // List entries (the command palette's commands) are choices, never pressed: say so in the report.
  if (options > 0) {
    ctx.skipped.push({
      parent: parent.key,
      control: `${String(options)} list entries`,
      reason: OPTIONS,
    });
  }
  console.log(
    `accessibility-lab: discover ${ctx.options.lang} ${parent.key}: ${String(candidates.length)} controls, ${String(ctx.surfaces.size)} surfaces so far`,
  );
  for (const candidate of candidates) {
    if (candidate.unreadable) {
      ctx.skipped.push({ parent: parent.key, control: UNREADABLE_NAME, reason: UNREADABLE });
      continue;
    }
    const verdict = classifyCandidate(candidate, parent.kind);
    if (verdict === undefined) continue;
    if (verdict.skip !== undefined) {
      ctx.skipped.push({ parent: parent.key, control: candidate.name, reason: verdict.skip });
      continue;
    }
    if (candidate.nth < 0) {
      ctx.skipped.push({ parent: parent.key, control: candidate.name, reason: UNPLACED });
      continue;
    }
    try {
      await expandCandidate(ctx, parent, candidate, verdict);
    } catch (error) {
      // A parent that could not be replayed for this probe is a bench error that names the surface;
      // discovery goes on with the next control.
      ctx.errors.push({ surface: parent.key, measurement: "discover", message: firstLine(error) });
    }
  }
}

/**
 * Discovers the surfaces of one language.
 * @returns {Promise<{ surfaces: object[], skipped: object[], errors: object[] }>}
 */
export async function discover(browser, lab, lang) {
  const surfaces = new Map([SHELL, PALETTE].map((surface) => [surface.key, surface]));
  const queue = [SHELL, PALETTE];
  const ctx = {
    browser,
    lab,
    options: { lang, theme: "dark" },
    skipped: [],
    errors: [],
    surfaces,
    add(surface) {
      if (surfaces.has(surface.key)) return;
      console.log(`accessibility-lab: discover ${lang} found ${surface.key}`);
      surfaces.set(surface.key, surface);
      queue.push(surface);
    },
  };
  while (queue.length > 0) {
    const parent = queue.shift();
    if (parent.depth >= MAX_DEPTH) continue;
    try {
      await expandParent(ctx, parent);
    } catch (error) {
      ctx.errors.push({ surface: parent.key, measurement: "discover", message: firstLine(error) });
    }
  }
  return {
    surfaces: [...surfaces.values(), UPDATE_NOTICE],
    skipped: ctx.skipped,
    errors: ctx.errors,
  };
}

/** Joins the two languages by surface key; a surface reached in one language only is reported. */
export function matchLanguages(byLanguage) {
  const keys = new Set(
    Object.values(byLanguage).flatMap((entry) => entry.surfaces.map((surface) => surface.key)),
  );
  const surfaces = [];
  const oneLanguage = [];
  for (const key of [...keys].sort()) {
    const paths = {};
    let base;
    for (const [lang, entry] of Object.entries(byLanguage)) {
      const surface = entry.surfaces.find((item) => item.key === key);
      if (surface === undefined) continue;
      paths[lang] = surface;
      if (base === undefined || lang === "en") base = surface;
    }
    const languages = Object.keys(paths).sort();
    if (languages.length < Object.keys(byLanguage).length) oneLanguage.push({ key, languages });
    surfaces.push({ ...base, languages, byLanguage: paths });
  }
  return { surfaces, oneLanguage };
}

/** Which contract surface of the smoke matches a discovered surface. */
const CONTRACT_MATCHERS = {
  launcher: (surface) => surface.key === "shell",
  "chat-window": (surface) => surface.kind === "window" && surface.windowType === "chat",
  "command-palette": (surface) => surface.key === "palette",
  "coding-workbench": (surface) => surface.kind === "window" && surface.windowType === "coding",
  editor: (surface) => surface.kind === "window" && surface.windowType === "editor",
  "git-window": (surface) => surface.kind === "window" && surface.windowType === "governedGit",
  "delete-confirm": (surface) =>
    surface.kind === "dialog" &&
    surface.windowType === "files" &&
    /^delete\b/iu.test(surface.byLanguage?.en?.name ?? surface.name),
  "update-notice": (surface) => surface.key === "update-notice",
};

/**
 * The coverage minimum: every surface the axe smoke contract lists must have been found. A
 * contract surface without a matcher is missing too, so a new contract entry cannot pass unseen.
 */
export function checkCoverage(surfaces, contract = A11Y_SURFACES) {
  const rows = contract.map((entry) => {
    const matcher = CONTRACT_MATCHERS[entry.id];
    const match = matcher === undefined ? undefined : surfaces.find(matcher);
    return { id: entry.id, label: entry.label, surface: match?.key ?? null };
  });
  return { rows, missing: rows.filter((row) => row.surface === null).map((row) => row.id) };
}
