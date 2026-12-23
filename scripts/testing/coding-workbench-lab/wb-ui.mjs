#!/usr/bin/env node
// Drives one Coding Workbench run through the real UI in headless Chromium, so the Workbench's own
// editor bridge applies edits exactly as for a human operator. The driver pairs the browser with
// the dev server, selects the lab repository, chooses the model and the Run authority, starts the
// task, then polls the run and, as the --approve policy says, answers permissions, the change
// review of Ask for approval and the package-script trust pause for you. The driver acts as the
// operator, so it is fail-closed: the approval policy and the lab repository are always named, and
// the repository must be a lab copy.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import { chromium } from "@playwright/test";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { workspaceStorageArgs } from "../../lib/workspace-storage-fixture.mjs";
import {
  OWN_CONNECTION,
  OWN_CONNECTION_CSRF_HEADERS,
  TERMINAL_STATES,
  approvalPolicyLine,
  browserBaseUrl,
  describeSnapshot,
  exitCodeForState,
  errorMessage,
  formatTaskList,
  gateActions,
  labBaseUrl,
  labRepositoryPath,
  log,
  mintPairing,
  minutesToMs,
  parseApprove,
  permissionAnswer,
  parseCli,
  resolveTaskInput,
  runMain,
  selectLabCheckout,
  stopUnfinishedRun,
  watchOrStop,
  UsageError,
} from "./lab-common.mjs";

const USAGE = [
  "usage: node wb-ui.mjs (--task-id <id> | --task <text>) --approve all|none|ask",
  "                      (--repo <path> | KEIKO_LAB_REPO) [--mode <label|id>] [--model <id>]",
  "                      [--timeout-min 40] [--branch main] [--base-url <origin>] [--shots <dir>]",
  "                      [--text-out <file>] [--jira-pod <name>] [--headed] [--list-tasks]",
  "                      [--await-wake <minutes>] [--schedule-control pause-delete]",
  "",
  "  --approve    required, no default: all approves every permission ask once, applies the change",
  "               reviews of Ask for approval and allows package scripts; none denies the asks and",
  "               rejects the change reviews; ask leaves all of it to a person (use it with --headed)",
  "  --repo       required unless KEIKO_LAB_REPO is set: the lab repository, a copy of",
  "               tests/fixtures/coding-workbench-lab/ledger-lab; a checkout whose package.json does",
  "               not name ledger-lab is refused",
  "  --mode       Ask for approval | Supervised workspace | Full access; default: the task's mode",
  "  --shots      directory for one screenshot per run state change",
  "  --text-out   file for the final Workbench text (the answer, so it stays outside the repo)",
  "  --jira-pod   the name of a ready Jira Pod the run may use; default: Jira: none",
  "  --await-wake after the run, wait up to this many minutes for Keiko to start the task's",
  "               scheduled continuation run, follow it to its end and report its schedules",
  "  --schedule-control pause-delete: after the run, pause the task's first schedule in the",
  "               Workbench, check that no wake starts for two minutes, then delete it",
  "",
  "Environment: KEIKO_LAB_REPO (the repository, unless --repo), KEIKO_LAB_BASE_URL (default",
  "http://127.0.0.1:1983), KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET (required). A Chromium build",
  "for Playwright must be installed: npx playwright install chromium.",
  "Exit code: 0 succeeded, 1 another terminal state, 3 timed out, 2 usage.",
].join("\n");

const OPTIONS = {
  task: { type: "string" },
  "task-id": { type: "string" },
  repo: { type: "string" },
  mode: { type: "string" },
  model: { type: "string", default: "gemma-4-31b-it" },
  approve: { type: "string" },
  "timeout-min": { type: "string", default: "40" },
  branch: { type: "string", default: "main" },
  "base-url": { type: "string" },
  shots: { type: "string" },
  "text-out": { type: "string" },
  "jira-pod": { type: "string" },
  headed: { type: "boolean" },
  "list-tasks": { type: "boolean" },
  "await-wake": { type: "string" },
  "schedule-control": { type: "string" },
};
export const WORKBENCH = 'section[aria-label="Coding Workbench"][data-state]';
const VIEWPORT = { width: 1600, height: 1300 };
const SETTLE_MS = 1500;
const POLL_MS = 3000;
const UI_TIMEOUT_MS = 60_000;

/**
 * Opens the Workbench window bound to the lab repository, as the desktop would restore it. The
 * window keeps the canonical path, as Keiko registers a project: an alias such as macOS's `/var`
 * for `/private/var` never matches the canonical root of the task workspace bound to it (#4271).
 */
export async function seedWorkbenchWindow(
  page,
  repo,
  { ownRepository = true, asRegistered = false } = {},
) {
  // A project that was registered through a link keeps the link as its path, in the window too.
  const root = asRegistered ? repo : realpathSync(repo);
  await page.addInitScript(
    ({ argument: { root, w, h, cfg }, storageKeys }) => {
      // This runs on every load. A person who loads the page again finds the window as they left it.
      if (globalThis.sessionStorage.getItem("keiko-lab-seeded") === root) return;
      globalThis.sessionStorage.setItem("keiko-lab-seeded", root);
      const windowState = {
        id: "lab-workbench",
        type: "coding",
        x: 20,
        y: 20,
        w,
        h,
        z: 10,
        zoom: 1,
        cfg,
        max: false,
      };
      globalThis.localStorage.setItem(storageKeys.workspace, JSON.stringify([windowState]));
    },
    await workspaceStorageArgs(onOwnConnection(page), {
      ...{ root, ...windowSize(page) },
      // Without a repository of its own the window follows the project that is in use.
      cfg: ownRepository ? { repositoryPath: root } : {},
    }),
  );
}

/** The page as the shared storage reader sees it: that reader names no headers of its own. */
function onOwnConnection(page) {
  const request = { get: (url) => page.request.get(url, { headers: OWN_CONNECTION }) };
  return { request };
}

/** On a small screen the window fits into the room beside Keiko's own bars. */
function windowSize(page) {
  const { width, height } = page.viewportSize() ?? VIEWPORT;
  return { w: Math.min(1400, width - 160), h: Math.min(1000, height - 150) };
}

/**
 * Pairs the page with the launcher fragment and opens the Workbench on the lab copy. Keiko names its
 * data store only to a paired browser (#4673), so pairing comes before the window. Without a lab copy
 * the browser opens the window it kept.
 */
export async function openPairedWorkbench(page, fragment, repo, options) {
  const paired = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/coding-workbench/app-session/pair",
    { timeout: UI_TIMEOUT_MS },
  );
  // A failed visit must surface as itself, not as this wait rejecting later.
  paired.catch(() => undefined);
  await page.goto(`/${fragment}`);
  if (!(await paired).ok()) throw new Error("the lab browser was not paired");
  if (repo !== undefined) await seedWorkbenchWindow(page, repo, options);
  await page.goto("/");
  return waitForWorkbench(page);
}

export async function waitForWorkbench(page) {
  // A person may have opened further Workbenches; the first one is the window of the lab.
  const workbench = page.locator(WORKBENCH).first();
  await workbench.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
  await sleep(SETTLE_MS);
  return workbench;
}

/** Registers the lab copy and selects it as the dev server's workspace; a refusal throws before any run. */
export function selectCheckout(page, repo, branch) {
  return selectLabCheckout(
    async (path, data) => {
      const response = await page.request.post(path, {
        headers: OWN_CONNECTION_CSRF_HEADERS,
        data,
      });
      return { status: response.status(), json: await response.json().catch(() => undefined) };
    },
    repo,
    branch,
  );
}

/** Reloads the page so the Workbench opens on the repository the dev server just selected. */
export async function reopenWorkbench(page) {
  await page.reload();
  return waitForWorkbench(page);
}

// A model under a background readiness re-probe is briefly not offered; a human waits for it to
// return. Readiness re-probes a stale observation on a cadence of about two minutes (AC3 lab,
// 2026-10-31: T2, T31 and the Jira run missed it by seconds), so the model select waits up to
// five. Every other select (authority, Jira Pod) has nothing to wait for and refuses at once.
export const MODEL_READINESS_WAIT_MS = 300_000;

const CHOOSE_DEFAULTS = { waitMs: 0, retryMs: 3000, now: Date.now, settleMs: 2000, pollMs: 100 };

export async function chooseOption(page, comboName, optionLabel, options = {}) {
  const { waitMs, retryMs, now, ...settle } = { ...CHOOSE_DEFAULTS, ...options };
  const deadline = now() + waitMs;
  for (;;) {
    try {
      await chooseOptionOnce(page, comboName, optionLabel, settle);
      return;
    } catch (error) {
      if (now() >= deadline || !String(error?.message).includes("no option is labelled"))
        throw error;
      await page.keyboard.press("Escape");
      await sleep(retryMs);
    }
  }
}

// Opening the model select re-reads the gateway catalog, and the picker is deliberately empty until
// that read lands (useChatSession `clearSessionModelsForPendingRefresh`, pinned by #3625/#3642), so
// a human sees the list a moment after the menu opens. The driver reads it once it holds options and
// two reads `pollMs` apart agree (AC3 lab 2026-10-31, T17: reading 10 ms after every opening saw the
// empty list 79 times in a row while the catalog listed Gemma).
async function settledOptionCount(options, { settleMs, pollMs }) {
  const deadline = Date.now() + settleMs;
  let previous = -1;
  for (;;) {
    const count = await options.count();
    if ((count > 0 && count === previous) || Date.now() >= deadline) return count;
    previous = count;
    await sleep(pollMs);
  }
}

async function chooseOptionOnce(page, comboName, optionLabel, settle) {
  await page.getByRole("combobox", { name: comboName }).click();
  // An option's accessible name is its label followed directly by its description, so the label
  // element is compared on its own and only an exact label is chosen: an offered near-match (a
  // longer Jira Pod name) never stands in for the requested one, and the run is not started.
  const options = page.getByRole("option");
  const labels = await Promise.all(
    Array.from({ length: await settledOptionCount(options, settle) }, (_, index) =>
      options.nth(index).locator(".ksel-option-label").allTextContents(),
    ),
  );
  const index = labels.findIndex((texts) => texts.length === 1 && texts[0].trim() === optionLabel);
  if (index < 0) throw new Error(`${comboName}: no option is labelled "${optionLabel}"`);
  await options.nth(index).click();
}

// The Connectors menu replaced the "Jira Pod for this run" select (owner decision 2026-11-02): one
// switch per Pod. The run is bound to the Pod whose switch is on, so a Pod that is not listed, or a
// switch that does not turn on, stops the lab before the run starts instead of running without Jira.
export async function switchJiraPodOn(page, podName) {
  await page.locator('button[aria-label^="Connectors"]').last().click();
  const panel = page.locator("section[aria-label=Connectors]");
  const toggle = panel
    .locator(
      `xpath=.//*[normalize-space(text())=${JSON.stringify(podName)}]/ancestor::*[.//*[@role="switch"]][1]//*[@role="switch"]`,
    )
    .first();
  if ((await toggle.count()) === 0) {
    throw new Error(`Connectors: no Jira Pod is named "${podName}"`);
  }
  if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
  if ((await toggle.getAttribute("aria-checked")) !== "true") {
    throw new Error(`Connectors: the Jira Pod "${podName}" did not switch on`);
  }
  await page.keyboard.press("Escape");
}

async function leaveLastTask(page) {
  const newTask = page.getByRole("button", { name: "New task", exact: true });
  if (await newTask.isVisible().catch(() => false)) {
    await newTask.click();
    await sleep(1000);
  }
}

/**
 * "New task" in a worktree makes the task a worktree of its own. `inSelectedPlace` therefore leaves
 * that button alone, for a caller that opened a fresh window on the worktree it wants to work in.
 */
export async function startRun(page, workbench, task) {
  const { model, mode, text, jiraPod, inSelectedPlace = false, look } = task;
  if (!inSelectedPlace) await leaveLastTask(page);
  await chooseOption(page, "Coding model", model, { waitMs: MODEL_READINESS_WAIT_MS });
  await chooseOption(page, "Run authority", mode.label);
  if (jiraPod !== undefined) await switchJiraPodOn(page, jiraPod);
  const composer = workbench.locator("textarea").first();
  await composer.fill(text);
  if ((await composer.inputValue()) !== text) {
    throw new Error("the composer holds a different text than the task; not starting (finding F6)");
  }
  const isStart = (response) =>
    response.url().endsWith("/api/coding-workbench/runtime/runs") &&
    response.request().method() === "POST";
  const started = page.waitForResponse(isStart, { timeout: UI_TIMEOUT_MS });
  // A failed click must surface as itself, not as this wait rejecting once the browser closes.
  started.catch(() => undefined);
  try {
    const start = page.getByRole("button", { name: "Start coding run" });
    await look?.({ button: "Start coding run", inSight: await inSight(start) });
    await start.click();
  } catch (error) {
    // Keep what the human would have seen: why the Workbench did not offer the start.
    log("start refused by the Workbench; its text follows");
    console.log(
      (await workbench.innerText({ timeout: TEXT_TIMEOUT_MS }).catch(() => "")).slice(0, 4000),
    );
    throw error;
  }
  const response = await started;
  const body = await response.json().catch(() => ({}));
  const runId = body.runId ?? body.snapshot?.runId;
  log("started", response.status(), runId, "mode", mode.label, "model", model);
  if (!runId) throw new Error(`the run did not start: ${JSON.stringify(body).slice(0, 500)}`);
  return runId;
}

// A diagnostic read never waits on a Workbench that is gone: Playwright's own default is no limit.
const TEXT_TIMEOUT_MS = 5_000;
// A click that cannot be made ends the run with an error, never with a wait without limit.
const CLICK_TIMEOUT_MS = 30_000;

/** A window that is being replaced shows nothing; a name that Playwright cannot read is a mistake here. */
function nothingVisible(error) {
  if (error?.message?.includes("parsing selector")) throw error;
  return false;
}

/** Runs in the page: whether the whole button is on the screen and nothing covers it. */
export function isWhollyVisible(button) {
  const { left, top, right, bottom } = button.getBoundingClientRect();
  if (left < 0 || top < 0 || right > globalThis.innerWidth || bottom > globalThis.innerHeight) {
    return false;
  }
  const [x, y] = [(left + right) / 2, (top + bottom) / 2];
  const points = [
    ...[
      [left + 4, y],
      [right - 4, y],
    ],
    ...[
      [x, top + 4],
      [x, bottom - 4],
      [x, y],
    ],
  ];
  return points.every(([px, py]) =>
    button.contains(globalThis.document.elementFromPoint(px, py) ?? null),
  );
}

const SIGHT_MS = 2_000;
// The window may learn of a question later than this driver does, on a busy machine by seconds.
const QUESTION_MS = 15_000;

/** Whether a person sees the whole button without scrolling; one that still moves gets a moment. */
async function inSight(button) {
  const deadline = Date.now() + SIGHT_MS;
  for (;;) {
    if (await button.evaluate(isWhollyVisible, undefined, { timeout: TEXT_TIMEOUT_MS }))
      return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

/** `look` hears of every button before the click, because the click itself scrolls to the button. */
async function clickIfVisible(locator, label, look) {
  if (!(await locator.isVisible().catch(nothingVisible))) return false;
  const button = await locator.textContent();
  await look?.({ button, inSight: await inSight(locator) });
  log(label, button);
  await locator.click({ timeout: CLICK_TIMEOUT_MS });
  return true;
}

async function decidePermission(page, runId, snapshot, { decision, look }) {
  const name = decision === "approved" ? /^(Approve|Allow|Apply)/u : /^(Deny|Reject)/u;
  const button = page.getByRole("button", { name }).first();
  if (look !== undefined) {
    await button.waitFor({ state: "visible", timeout: QUESTION_MS }).catch(nothingVisible);
  }
  if (await clickIfVisible(button, "approval via UI:", look)) return;
  await look?.({ button: "none for the approval", inSight: false });
  const response = await page.request.post(
    `/api/coding-workbench/runtime/runs/${runId}/approvals`,
    {
      headers: OWN_CONNECTION_CSRF_HEADERS,
      data: permissionAnswer(snapshot, decision),
    },
  );
  log("approval via API:", decision, response.status());
}

/**
 * The change review of Ask for approval: the run stays `running` while an edit waits in the
 * Workbench's change review, so the panel, not the run snapshot, is the signal. A decided review
 * disables its buttons until it settles, so one review is never decided twice.
 */
async function decideChangeReview(page, approve, look) {
  const panel = page.locator('section[aria-labelledby="changeset-review-title"]');
  if (!(await panel.isVisible().catch(() => false))) return;
  const name = approve === "all" ? "Apply change" : "Reject change";
  const button = panel.getByRole("button", { name, exact: true });
  if (!(await button.isEnabled().catch(() => false))) return;
  await look?.({ button: name, inSight: await inSight(button) });
  log("change review via UI:", name);
  await button.click();
}

/**
 * What the window calls the package-script trust decision; a test compares it with the product. A
 * text and no pattern: Playwright cannot read a pattern with a single apostrophe in it.
 */
export const SCRIPT_TRUST_BUTTON = "Trust this repository's build files";

/**
 * The operator gates of a run, answered as the approval policy says (see gateActions): the
 * package-script trust pause, a permission request and the change review of Ask for approval.
 * `ask` touches none of them. `look` hears before each click whether a person saw the button.
 */
export async function answerGates(page, runId, snapshot, { approve, decided, look }) {
  for (const action of gateActions(snapshot, approve, decided)) {
    if (action.kind === "allow-package-scripts") {
      const allow = page.getByRole("button", { name: SCRIPT_TRUST_BUTTON, exact: true }).first();
      // The window locks the button while it is still finding out; the next look asks again.
      if (await allow.isEnabled({ timeout: TEXT_TIMEOUT_MS }).catch(nothingVisible)) {
        await clickIfVisible(allow, "script trust via UI:", look);
      }
    } else {
      await decidePermission(page, runId, snapshot, { decision: action.decision, look });
    }
  }
  if (snapshot.state === "running" && approve !== "ask") {
    await decideChangeReview(page, approve, look);
  }
}

/**
 * A question the model asked through OpenCode's question tool: recorded with its text, then
 * declined so the run ends on the model's own answer. Standalone `opencode run` offers no question
 * tool, so a declined question is the closest equivalent of a human who does not reply.
 */
async function declineQuestion(page) {
  const section = page.getByRole("region", { name: "Runtime questions" });
  const reject = section.getByRole("button", { name: "Reject question", exact: true }).first();
  // isVisible answers at once; isEnabled waits for a missing button up to the action timeout,
  // which delayed every approval of a run without a question by ~20 s.
  if (!(await reject.isVisible().catch(() => false))) return;
  if (!(await reject.isEnabled().catch(() => false))) return;
  log("question asked via UI; its text follows, then the driver declines it");
  console.log(
    (await section.innerText({ timeout: TEXT_TIMEOUT_MS }).catch(() => "")).slice(0, 2000),
  );
  await reject.click();
}

export async function watchRun(page, runId, { approve, deadline, shots, look }) {
  let last = "";
  let shotCount = 0;
  let snapshot = {};
  const decided = new Set();
  while (Date.now() < deadline) {
    const response = await page.request.get(`/api/coding-workbench/runtime/runs/${runId}`, {
      headers: OWN_CONNECTION,
      maxRetries: 2,
    });
    const body = (await response.json().catch(() => ({}))) ?? {};
    snapshot = body.snapshot ?? body;
    const line = describeSnapshot(snapshot);
    if (line !== last) {
      log(line);
      last = line;
      if (shots) {
        shotCount += 1;
        const file = `${String(shotCount).padStart(2, "0")}-${snapshot.state}.png`;
        await page.screenshot({ path: join(shots, file) });
      }
    }
    if (TERMINAL_STATES.includes(snapshot.state)) break;
    await answerGates(page, runId, snapshot, { approve, decided, look });
    if (approve !== "ask") await declineQuestion(page);
    await sleep(POLL_MS);
  }
  return snapshot;
}

async function reportRun(page, workbench, runId, snapshot, { shots, textOut, approve }) {
  await sleep(2500);
  const text = await workbench.innerText();
  if (textOut) writeFileSync(textOut, text, { mode: 0o600 });
  const summary = { state: snapshot.state, result: snapshot.result?.status };
  log(
    "final",
    JSON.stringify({ ...summary, failure: snapshot.failure ?? snapshot.result?.failure }).slice(
      0,
      500,
    ),
  );
  const tail = text.split("\n").filter(Boolean).slice(-40).join("\n");
  console.log(`----- workbench tail -----\n${tail}`);
  log(approvalPolicyLine("wb-ui", approve));
  console.log(`----- run ${runId} -----`);
  if (shots) await page.screenshot({ path: join(shots, "zz-final.png"), fullPage: true });
}

/**
 * One run on a paired page: select the lab repository, start the task, follow the run until it
 * ends and report it. A refused checkout throws before the Workbench is touched, so no run starts.
 */
export async function operateRun(page, options) {
  const { repo, branch, shots, textOut, approve, timeoutMs, task, schedules } = options;
  log(approvalPolicyLine("wb-ui", approve));
  await selectCheckout(page, repo, branch);
  const workbench = await reopenWorkbench(page);
  const runId = await startRun(page, workbench, task);
  const post = async (path, data) => ({
    status: (
      await page.request.post(path, { headers: OWN_CONNECTION_CSRF_HEADERS, data })
    ).status(),
  });
  const snapshot = await watchOrStop(
    () => watchRun(page, runId, { approve, deadline: Date.now() + timeoutMs, shots }),
    post,
    runId,
  );
  await stopUnfinishedRun(post, runId, snapshot);
  await reportRun(page, workbench, runId, snapshot, { shots, textOut, approve });
  const code = exitCodeForState(snapshot.state);
  if (code !== 0 || schedules === undefined) return code;
  return followSchedules(page, workbench, snapshot, { ...schedules, approve, shots });
}

/** The task's schedules as the Workbench's own route lists them (never their prompt). */
export async function readSchedules(page, taskId) {
  const response = await page.request.get(
    `/api/coding-workbench/runtime/schedules?taskId=${encodeURIComponent(taskId)}`,
    { headers: OWN_CONNECTION },
  );
  const body = (await response.json().catch(() => ({}))) ?? {};
  if (response.status() !== 200) throw new Error(`schedules: HTTP ${String(response.status())}`);
  return Array.isArray(body.schedules) ? body.schedules : [];
}

/** One line per schedule: status, cadence, run count and wait, the way the lab report reads it. */
export function describeSchedules(schedules) {
  if (schedules.length === 0) return "schedules: none";
  return `schedules: ${schedules
    .map((s) =>
      [s.status, s.cadence, `runs=${String(s.runCount)}`, s.wait].filter(Boolean).join(" "),
    )
    .join("; ")}`;
}

const WAKE_POLL_MS = 5000;
const PAUSED_WATCH_MS = 150_000;

/** Waits for the run Keiko starts for the task, other than `previousRunId`; null at the deadline. */
async function nextRunOfTask(page, taskId, previousRunId, deadline) {
  while (Date.now() < deadline) {
    const response = await page.request.get("/api/coding-workbench/runtime/status", {
      headers: OWN_CONNECTION,
    });
    const status = (await response.json().catch(() => ({}))) ?? {};
    if (status.runId && status.runId !== previousRunId && status.conversationId === taskId)
      return status.runId;
    await sleep(WAKE_POLL_MS);
  }
  return null;
}

/**
 * After a run that scheduled a continuation (T33 to T36): reads the task's schedules, and either
 * waits for Keiko's scheduled wake run and follows it, or pauses the schedule in the Workbench,
 * checks that nothing wakes, and deletes it.
 */
async function followSchedules(page, workbench, snapshot, options) {
  const taskId = snapshot.conversationId;
  if (!taskId) throw new Error("the run carries no task id; its schedules cannot be read");
  const schedules = await readSchedules(page, taskId);
  log(describeSchedules(schedules));
  if (schedules.length === 0) return 1;
  if (options.control === "pause-delete") return pauseAndDelete(page, workbench, snapshot, taskId);
  const wakeRunId = await nextRunOfTask(
    page,
    taskId,
    snapshot.runId,
    Date.now() + options.awaitWakeMs,
  );
  if (wakeRunId === null) {
    log(
      "no scheduled continuation run started in time;",
      describeSchedules(await readSchedules(page, taskId)),
    );
    return 3;
  }
  log("scheduled continuation run", wakeRunId);
  const wake = await watchRun(page, wakeRunId, {
    approve: options.approve,
    deadline: Date.now() + options.awaitWakeMs,
    shots: options.shots,
  });
  log("wake", describeSnapshot(wake), "mode", wake.effectiveMode ?? wake.requestedMode);
  log(describeSchedules(await readSchedules(page, taskId)));
  const text = await workbench.innerText({ timeout: TEXT_TIMEOUT_MS }).catch(() => "");
  log("history marks the scheduled continuation:", text.includes("Scheduled continuation"));
  return exitCodeForState(wake.state);
}

async function scheduleButton(workbench, name) {
  const region = workbench.getByRole("region", { name: "Scheduled continuations" });
  const button = region.getByRole("button", { name, exact: true }).first();
  await button.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
  return button;
}

async function pauseAndDelete(page, workbench, snapshot, taskId) {
  await (await scheduleButton(workbench, "Pause")).click();
  await sleep(SETTLE_MS);
  log("after Pause:", describeSchedules(await readSchedules(page, taskId)));
  const woke = await nextRunOfTask(page, taskId, snapshot.runId, Date.now() + PAUSED_WATCH_MS);
  log("a paused schedule woke the task:", woke !== null);
  await (await scheduleButton(workbench, "Delete")).click();
  await sleep(SETTLE_MS);
  const left = await readSchedules(page, taskId);
  log("after Delete:", describeSchedules(left));
  return woke === null && left.length === 0 ? 0 : 1;
}

/** `--await-wake` and `--schedule-control` as the run options take them; absent when neither. */
export function scheduleOptions(values) {
  const control = values["schedule-control"];
  if (control !== undefined && control !== "pause-delete")
    throw new UsageError("--schedule-control takes pause-delete");
  const awaitWake = values["await-wake"];
  if (awaitWake === undefined && control === undefined) return undefined;
  return {
    awaitWakeMs: minutesToMs(awaitWake ?? "10"),
    ...(control === undefined ? {} : { control }),
  };
}

async function driveRun(browser, options) {
  const context = await browser.newContext({ viewport: VIEWPORT, baseURL: options.base });
  const page = await context.newPage();
  page.on("pageerror", (error) => log("pageerror", errorMessage(error).slice(0, 200)));
  const { fragment } = await mintPairing();
  await openPairedWorkbench(page, fragment, options.repo);
  return operateRun(page, options);
}

async function main() {
  const cli = parseCli({ usage: USAGE, options: OPTIONS });
  if (cli.help) return 0;
  if (cli.values["list-tasks"]) {
    console.log(formatTaskList());
    return 0;
  }
  const { text, mode } = resolveTaskInput(cli.values);
  const approve = parseApprove(cli.values.approve);
  const options = {
    repo: labRepositoryPath(cli.values.repo),
    base: browserBaseUrl(labBaseUrl(cli.values["base-url"])),
    branch: cli.values.branch,
    shots: cli.values.shots,
    textOut: cli.values["text-out"],
    approve,
    timeoutMs: minutesToMs(cli.values["timeout-min"]),
    task: { text, mode, model: cli.values.model, jiraPod: cli.values["jira-pod"] },
    schedules: scheduleOptions(cli.values),
  };
  if (options.shots) mkdirSync(options.shots, { recursive: true });
  const browser = await chromium.launch({ headless: cli.values.headed !== true });
  try {
    return await driveRun(browser, options);
  } finally {
    await browser.close();
  }
}

if (isMainModule(import.meta.url)) runMain(main);
