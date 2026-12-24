// The Workbench as a person has it: its window in a real browser. In Ask for approval the window
// itself applies a change after the person has seen it, so a task over the interface alone cannot
// change any file in that mode.
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import {
  mintPairing,
  OWN_CONNECTION_CSRF_HEADERS,
  TERMINAL_STATES,
} from "../coding-workbench-lab/lab-common.mjs";
import { withoutPaths } from "./customer-coding-task.mjs";

/** One picture per state of the run, where the job wants to keep them. */
function pictureFolder(name) {
  const { KEIKO_CUSTOMER_PICTURES: parent } = process.env;
  if (!parent) return undefined;
  const folder = join(parent, name);
  mkdirSync(folder, { recursive: true });
  return folder;
}

/** Takes pictures of the page where the job wants to keep them, and none otherwise. */
function camera(page, name) {
  const shots = pictureFolder(name);
  const picture = async (file) => {
    if (shots !== undefined) await page.screenshot({ path: join(shots, file) });
  };
  return { shots, picture };
}

const VIEWPORT = { width: 1600, height: 1300 };

/**
 * Opens the window on a project, prepares the place of work through the same signed-in browser and
 * runs one task to its end. The person approves what they are asked and applies every change; `text`
 * is what the window shows them at the end, `notice` what became of the notice about the run's guard
 * and `buttons` whether they saw each button they needed without scrolling. `disturb` starts
 * once the window shows the place of work, and the window is loaded again after it. `afterwards` works
 * on in the window that is still open. `kept` is the storage of the same person's browser from an
 * earlier call: the window opens as they left it, and its answer carries the storage onwards. `first`
 * is what the person does in the window before they give it the task.
 */
export async function runInWindow(
  product,
  {
    name,
    repository,
    prepare,
    task,
    budgetMs,
    viewport = VIEWPORT,
    disturb,
    first,
    afterwards,
    kept,
  },
) {
  const { browser, workbench } = await openBrowser();
  let settle = async () => undefined;
  try {
    const { context, page } = await personIn(browser, product, { viewport, storageState: kept });
    const { shots, picture } = camera(page, name);
    const bound = placesBound(page);
    await signIn(page, workbench, product, kept ? undefined : repository);
    await prepare(pageSession(page));
    const window = await openPlace(page, workbench, disturb);
    await first?.(window, workbench);
    const buttons = [];
    const look = async (seen) => {
      buttons.push(seen);
      await picture(`button-${String(buttons.length)}.png`);
    };
    const placed = { ...task, inSelectedPlace: true, look };
    const runId = await workbench
      .startRun(page, window, placed)
      .catch((error) => explainRefusedStart(window, error, picture, bound));
    settle = () => stopped(pageSession(page), runId);
    const deadline = Date.now() + budgetMs;
    const watch = { approve: "all", deadline, shots, look };
    const snapshot = await workbench.watchRun(page, runId, watch);
    // What is still on its way into the window belongs to what the person sees at the end.
    await sleep(2_500);
    await picture("at-the-end.png");
    const text = await window.innerText().catch(() => "");
    const notice = await closeNotice(window);
    // Keiko remembers the close, so a picture that fails must not lose it here.
    if (notice.closable) await picture("notice-closed.png").catch(() => undefined);
    await afterwards?.(window, picture, workbench);
    return { runId, snapshot, text, notice, buttons, kept: await context.storageState() };
  } finally {
    // A run that is still going would refuse the next task, which then looks like Keiko's defect.
    await settle().catch(() => undefined);
    await browser.close();
  }
}

/** Pairs a browser that has never been here and opens the Workbench as Keiko offers it. */
async function openFirstWorkbench(page, workbench, { pairingSecret }) {
  const { fragment } = await mintPairing({
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: pairingSecret,
  });
  const path = "/api/coding-workbench/app-session/pair";
  const paired = page.waitForResponse((answer) => new URL(answer.url()).pathname === path);
  // A failed visit must surface as itself, not as this wait rejecting later.
  paired.catch(() => undefined);
  await page.goto(`/${fragment}`);
  if (!(await paired).ok()) throw new Error("the lab browser was not paired");
  await page.goto("/");
  const entry = page.getByRole("button", { name: /Coding Workbench/u }).first();
  await entry.waitFor({ timeout: PLACE_MS });
  await sleep(PLACE_SAVED_MS);
  const window = page.locator(workbench.WORKBENCH).last();
  if ((await window.count()) === 0) await entry.click();
  await window.waitFor({ timeout: PLACE_MS });
  return window;
}

/**
 * A person's first task in Keiko: a browser without any storage, the Workbench from the bar on the
 * left, their project from the list, and nothing else changed. The answer also says what "Work in"
 * showed before the start. A start that is refused is an answer too, with what the window told.
 */
export async function startAsNewcomer(product, { name, folder, task, budgetMs }) {
  const { browser, workbench } = await openBrowser();
  let settle = async () => undefined;
  try {
    const { page } = await personIn(browser, product, { viewport: VIEWPORT });
    const { shots, picture } = camera(page, name);
    const window = await openFirstWorkbench(page, workbench, product);
    await workbench.chooseOption(page, "Repository", basename(folder), { waitMs: PLACE_MS });
    await sleep(CHOSEN_MS);
    const place = await window.getByRole("combobox", { name: "Work in" }).innerText();
    await picture("chosen.png");
    const tell = async () => withoutPaths(await window.innerText().catch(() => ""));
    let runId;
    try {
      runId = await workbench.startRun(page, window, { ...task, inSelectedPlace: true });
    } catch (error) {
      await picture("not-started.png");
      const refused = withoutPaths(error.message.split("\n")[0]);
      // Keiko refused when it keeps its button closed for a written task or says why; anything else
      // is the lab's.
      const written = await window
        .locator("textarea")
        .first()
        .inputValue()
        .catch(() => "");
      const start = window.getByRole("button", { name: "Start coding run" });
      const isOpen = await start.isEnabled({ timeout: NOTICE_MS }).catch(() => undefined);
      const isClosed = isOpen === false && written === task.text;
      const says = error.message.startsWith("the run did not start");
      return { place, refused, shownRefused: says || isClosed, text: await tell() };
    }
    settle = () => stopped(pageSession(page), runId);
    const watch = { approve: "all", deadline: Date.now() + budgetMs, shots };
    const { state, failureCode } = await workbench.watchRun(page, runId, watch);
    await sleep(2_500);
    await picture("at-the-end.png");
    return { place, runId, state, failureCode, text: await tell() };
  } finally {
    await settle().catch(() => undefined);
    await browser.close();
  }
}

/** What the window told the person instead of starting, or that it asks them for the place of work. */
async function explainRefusedStart(window, error, picture, bound) {
  await picture("start-refused.png");
  const told = await window.innerText().catch(() => "");
  process.stdout.write(`window: ${withoutPaths(told).replaceAll("\n", " | ").slice(-1_500)}\n`);
  if (await window.getByTestId("coding-worktree-lost").isVisible()) throw new PlaceQuestion(bound);
  throw Object.assign(error, { told, bound });
}

async function openBrowser() {
  // Only here, because a measurement without a window needs neither of them.
  const { chromium } = await import("@playwright/test");
  const workbench = await import("../coding-workbench-lab/wb-ui.mjs");
  // Windows brings Edge, and its publisher signed it, so an application policy lets it start.
  const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  return { browser, workbench };
}

async function personIn(browser, { port }, settings) {
  const baseURL = `http://localhost:${String(port)}`;
  const context = await browser.newContext({ locale: "en-US", baseURL, ...settings });
  // Since 1.8.1 is out, an older Keiko lays "Update available" over Send (keiko-lab #47, known). The
  // request gets no answer, so that the card does not come; KEIKO_LAB_UPDATE_CARD=1 keeps it.
  if (process.env.KEIKO_LAB_UPDATE_CARD !== "1") {
    await context.route("**/api/update/preflight*", () => undefined);
  }
  return { context, page: await context.newPage() };
}

/**
 * The person chooses a new worktree, starts nothing and leaves. The answer is their browser's
 * storage. With `ownRepository` they picked the project in the window before; otherwise the window
 * follows the project in use.
 */
export async function chooseWorktree(product, { repository, prepare, ownRepository }) {
  const { browser, workbench } = await openBrowser();
  try {
    const { context, page } = await personIn(browser, product, { viewport: VIEWPORT });
    await signIn(page, workbench, product, repository, { ownRepository });
    await prepare(pageSession(page));
    await workbench.reopenWorkbench(page);
    await workbench.chooseOption(page, "Work in", WORKTREE_SHOWN);
    await sleep(CHOSEN_MS);
    return await context.storageState();
  } finally {
    await browser.close();
  }
}

/**
 * The person's browser on one folder in a new Workbench window. `watch` sees the page before Keiko
 * loads in it; `work` does what the person does there.
 */
export async function withPersonsWindow(product, folder, { watch, work }) {
  const { browser, workbench } = await openBrowser();
  try {
    const { page } = await personIn(browser, product, { viewport: VIEWPORT });
    const watched = await watch(page);
    await signIn(page, workbench, product, folder);
    const window = page.locator(workbench.WORKBENCH);
    const { picture } = camera(page, "folder-window");
    return await work({ window, workbench, picture, watched });
  } finally {
    await browser.close();
  }
}

/** The person opens their newest or oldest task again from Coding History, as they come back to it. */
export async function openFromHistory(window, { oldest = false } = {}) {
  // The header and the frame of the window may both offer it.
  const open = window.getByRole("button", { name: HISTORY, exact: true }).first();
  await open.click({ timeout: NOTICE_MS });
  // The list lies inside a window that may carry the same name. Its task brings the Workbench back
  // to the front.
  const history = window.page().getByRole("region", { name: HISTORY, exact: true }).last();
  const tasks = history.getByRole("listitem");
  // With a single task the oldest is the one the window shows already, which proves nothing.
  await tasks.nth(oldest ? 1 : 0).waitFor({ timeout: PLACE_MS });
  const task = (oldest ? tasks.last() : tasks.first()).getByRole("button").first();
  process.stdout.write(`opened: ${withoutPaths(await task.innerText()).slice(0, 200)}\n`);
  await task.click({ timeout: PLACE_MS });
  await sleep(PLACE_SAVED_MS);
}

/** The person's browser after a restart of the computer; `kept` is its storage from before. */
export async function openAgain(product, { name, kept, work }) {
  const { browser, workbench } = await openBrowser();
  try {
    const { page } = await personIn(browser, product, { viewport: VIEWPORT, storageState: kept });
    await signIn(page, workbench, product);
    const { picture } = camera(page, name);
    return await work({ window: page.locator(workbench.WORKBENCH).first(), workbench, picture });
  } finally {
    await browser.close();
  }
}

/** The person's browser on the same window after Keiko was started again. */
export async function comeBack(window, product) {
  const page = window.page();
  const workbench = await import("../coding-workbench-lab/wb-ui.mjs");
  await signIn(page, workbench, product);
  return page.locator(workbench.WORKBENCH).first();
}

/** The person leaves the task in the window for a new one and changes nothing about its place. */
export async function startNewTask(window) {
  await window.getByRole("button", { name: "New task", exact: true }).click({ timeout: PLACE_MS });
  await sleep(CHOSEN_MS);
}

/** The person leaves the task in the window and asks for a worktree for the next one. */
export async function startInWorktree(window, workbench) {
  await startNewTask(window);
  await workbench.chooseOption(window.page(), "Work in", WORKTREE_SHOWN);
  await sleep(CHOSEN_MS);
}

/**
 * Without a project the browser opens the window it kept. A product whose project Keiko knows through
 * a link says so with `asRegistered`.
 */
async function signIn(page, workbench, product, repository, { ownRepository } = {}) {
  const { pairingSecret, asRegistered } = product;
  const { fragment } = await mintPairing({
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: pairingSecret,
  });
  await workbench.openPairedWorkbench(page, fragment, repository, {
    ...{ ownRepository, asRegistered },
  });
}

/** The window lets nothing start until the person says where to work. */
export class PlaceQuestion extends Error {
  name = "PlaceQuestion";
  message = "the window asks where to work";

  constructor(bound) {
    super();
    this.bound = bound;
  }
}

const PLACES = "/api/task-workspaces/";
const PLACE_KINDS = ["local", "folder", "active"];

/**
 * Where the window itself made Keiko work, by the requests the server accepted: `own-folder`, or
 * `worktree` for one Keiko knew already. An answer nobody could read stays `unread`, which excuses
 * nothing. Requests of the lab do not count.
 */
export function placesBound(page) {
  const bound = [];
  page.on("response", async (response) => {
    const { pathname } = new URL(response.url());
    const kind = PLACE_KINDS.find((name) => pathname === `${PLACES}${name}`);
    if (kind === undefined || response.request().method() !== "POST" || !response.ok()) return;
    bound.push(kind === "active" ? await activated(response) : "own-folder");
  });
  return bound;
}

async function activated(response) {
  const answer = await response.json().catch(() => undefined);
  if (answer?.instance === undefined) return "unread";
  return answer.instance.executionLocation === "local" ? "own-folder" : "worktree";
}

const HISTORY = "Coding History";
export const WORKTREE_SHOWN = "New local worktree";
const PLACE_MS = 30_000;
const PLACE_SAVED_MS = 3_000;
// Keiko sets the worktree up right after the choice.
const CHOSEN_MS = 20_000;
const NOTICE_MS = 5_000;
const UNDO_MS = 60_000;

/** The person takes the last turn back; the answer is what the window made of it. */
export async function undoLastTurn(window) {
  const undo = window.getByRole("button", { name: "Undo last turn", exact: true });
  if (!(await undo.isVisible())) return "not-offered";
  try {
    await undo.click({ timeout: NOTICE_MS });
    await window
      .getByRole("button", { name: "Confirm undo", exact: true })
      .click({ timeout: NOTICE_MS });
    await window.getByText("The last turn is undone").first().waitFor({ timeout: UNDO_MS });
    return "undone";
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return "not-undone";
  }
}

/**
 * The notice that a run works without its process guard: a person reads it and closes it. `gone` is
 * whether it then left the window.
 */
async function closeNotice(window) {
  const notice = window.getByTestId("coding-runtime-process-guard").first();
  if (!(await notice.isVisible())) return { shown: false, closable: false, gone: false };
  const close = notice.getByRole("button", { name: "Close notice", exact: true });
  if (!(await close.isVisible())) return { shown: true, closable: false, gone: false };
  try {
    await close.click({ timeout: NOTICE_MS });
    await notice.waitFor({ state: "hidden", timeout: NOTICE_MS });
    return { shown: true, closable: true, gone: true };
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return { shown: true, closable: true, gone: false };
  }
}

/** The window on the selected place of work, and after `disturb` once more, as a person reloads it. */
async function openPlace(page, workbench, disturb) {
  const window = await workbench.reopenWorkbench(page);
  if (disturb === undefined) return window;
  await window.getByText(WORKTREE_SHOWN).first().waitFor({ timeout: PLACE_MS });
  // The window keeps where it works, and saves that a moment later.
  await sleep(PLACE_SAVED_MS);
  disturb();
  return workbench.reopenWorkbench(page);
}

async function stopped(session, runId) {
  const { json } = await session.request("GET", "/api/coding-workbench/runtime/status");
  if (TERMINAL_STATES.includes((json.snapshot ?? json).state)) return;
  await session.request("POST", `/api/coding-workbench/runtime/runs/${runId}/stop`, {
    requestId: runId,
  });
  for (let poll = 0; poll < 60; poll += 1) {
    const current = await session.request("GET", "/api/coding-workbench/runtime/status");
    if (TERMINAL_STATES.includes((current.json.snapshot ?? current.json).state)) return;
    await sleep(1_000);
  }
}

/** The requests of the lab, sent with the sign-in of the open window. */
function pageSession(page) {
  return {
    request: async (method, path, body) => {
      const repeat = method === "GET" ? { maxRetries: 2 } : {};
      const options = { method, headers: OWN_CONNECTION_CSRF_HEADERS, data: body, ...repeat };
      const answer = await page.request.fetch(path, options);
      return { status: answer.status(), json: (await answer.json().catch(() => ({}))) ?? {} };
    },
  };
}
