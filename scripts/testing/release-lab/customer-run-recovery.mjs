// A run that breaks in the middle (#4931): the model gives a useless answer, or a program of the run
// ends. The person works on in the same window, after a recovery where Keiko asks for one: it has to
// accept their next message, and the changes have to stay. A mistake of the model alone must never
// ask for a recovery, because it leaves no doubt about what was written.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { CUSTOMER_SHAPE_MODEL, MODEL_FAULTS } from "../../lib/customer-shape-litellm-twin.mjs";
import { TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import {
  addCodingProject,
  CHANGED_FILES,
  closedCode,
  LINES,
  oneMoreLine,
  runTests,
  severalChanges,
  toolCall,
  withoutPaths,
} from "./customer-coding-task.mjs";
import { firstLocalDefect, LOCAL_WAYS, runFirstLocal } from "./customer-first-local.mjs";
import { programFacts, RunProcesses, watchProcesses } from "./customer-processes.mjs";
import { createProject, runWay } from "./customer-replaced-programs.mjs";
import {
  comeBack,
  openFromHistory,
  startInWorktree,
  startNewTask,
  WORKTREE_SHOWN,
} from "./customer-window.mjs";
import { FULL_ACCESS, prepareWorkbench, until } from "./customer-workbench.mjs";
import { holdOpen } from "./windows-file-identity.mjs";
import { reportTimeline } from "./customer-product.mjs";
import { activationFacts, runStarts, startsDefect, START_WAYS } from "./customer-starts.mjs";
import { SURROUNDINGS } from "./customer-surroundings.mjs";
import { alive, endOrphans, processTable, startOrphans } from "./windows-stale-parent.mjs";

const HELPER = "keiko-runtime-supervisor.exe";
const RUNTIME = "opencode.exe";
const PROJECT = "broken-run";
const TASK = "Repair the sum in src/sum.js, add its test and a report, then run the tests.";
const NEXT = "Reply briefly without using a tool or changing any file.";
const RUN_MS = 240_000;
const ANSWER_MS = 40_000;
const NEXT_RUN_MS = 180_000;
// As long as a person keeps trying before they do something else.
const RETRY_MS = 60_000;
const BUTTON_MS = 15_000;
// A protected machine may take most of a minute before a run has started.
const START_MS = 90_000;
const POLL_MS = 3_000;
// What still ends by itself after Keiko stopped has ended by then.
const STOPPED_MS = 10_000;
// Later than this Keiko does not end by itself any more.
const WENT_ON_MS = 20_000;
const PLACE_MS = 20_000;
// Until the window shows how a run ended.
const SHOWN_MS = 5_000;
// Leaves another program the time to open a file of the run before the model's next answer.
const HOLD_MS = 8_000;
// How many runs may pass until Windows gave one of them such a number.
const BESIDE_RUNS = 12;
// More often than Keiko or its runtime asks again for one step.
const LASTING = 12;

const SAID = "I will run the tests now.";
const FOREIGN = { name: "bash", arguments: { command: "npm test", description: "Runs the tests" } };
const FOREIGN_TOOLS = Object.freeze({
  "text-then-foreign-tool": { ...toolCall(FOREIGN), text: SAID },
  "foreign-tool": toolCall(FOREIGN),
  // An offered tool without one of its required arguments.
  "text-then-wrong-argument": {
    ...toolCall({
      name: "keiko_repository_search",
      arguments: {
        mode: "literal",
        query: "sum",
        includeGlobs: [],
        excludeGlobs: [],
        maxResults: 5,
      },
    }),
    text: SAID,
  },
});
const STATUS_FAULTS = ["rate-limited", "server-error", "bad-gateway", "context-too-long"];
const ANSWER_FAULTS = MODEL_FAULTS.filter((fault) => !STATUS_FAULTS.includes(fault));

/** Every mistake once and lasting; `place` is the step of the task the model makes it at. */
const mistakes = (place, steps) =>
  Object.entries(steps).flatMap(([name, step]) =>
    [1, LASTING].map((times) => ({
      name: `${name}-${place}-${times === 1 ? "once" : "lasting"}`,
      place,
      mistake: { ...step, times },
    })),
  );
const faults = (place, names) =>
  mistakes(place, Object.fromEntries(names.map((fault) => [fault, { fault }])));

const broken = (name, ends, tries, more = {}) => ({ name, ends, tries, ...more });

const AGAIN = "break-again";
export const MORE = "change-again";
const RELEASE = "after-release";
const FIRST_TASK = "first-task-from-history";
const REBOOT = "as-after-a-reboot";
/** A way whose file stays held while the person goes on. */
const held = (name, tries, more = {}) => ({ name, holds: true, untilStep: true, tries, ...more });

/** Nobody has to confirm anything, and every one of these messages runs. The second
 * window also opens the task that broke, and with it the same folder. */
const free = (name, more) => ({
  ...{ name, asksNothing: true, all: true },
  tries: ["same-window", "second-window", FIRST_TASK, "restart"],
  ...more,
});

const finished = (name, more = {}) => ({
  ...{ name, finishes: true, tries: [MORE, MORE, MORE] },
  ...more,
});
/** The person gives one changing task after the other; none may end with a recovery. */
const FINISHED = Object.freeze([
  finished("quiet"),
  finished("no-changes", { changes: false, tries: ["same-window"] }),
  finished("unchecked", { check: false }),
  // The first message changes nothing; the further ones write only into a document.
  finished("documents", { changes: false, check: false }),
  ...Object.keys(SURROUNDINGS).map((name) => finished(name, { beside: name })),
]);

/**
 * What one machine measures. `ends` is the process that is ended while the model answers after the
 * changes: the outermost one of the run or only the runtime. `tries` is what the person does one
 * after the other until a message runs; the first of them, or the one `judged` names, has to work. `unconfirmed` leaves the
 * recovery open. `holds` keeps a file of the runtime's own folder open from the start of the run until
 * the person confirmed, as a file scanner does: others may read and write it, but not remove it.
 * `several` holds more than one file, `forMs` keeps them after the end of the run, and
 * `untilStep` lets go only at the step `after-release`.
 */
export const BREAKS = Object.freeze({
  tools: mistakes("changes", FOREIGN_TOOLS),
  "status-first": faults("first", STATUS_FAULTS),
  "status-changes": faults("changes", STATUS_FAULTS),
  "status-check": faults("check", STATUS_FAULTS),
  "answers-first": faults("first", ANSWER_FAULTS),
  "answers-changes": faults("changes", ANSWER_FAULTS),
  "answers-check": faults("check", ANSWER_FAULTS),
  leave: [
    broken("killed-new-worktree", "outermost", ["same-window", "new-worktree"]),
    broken("killed-restart-new-worktree", "outermost", ["restart", "new-worktree"]),
    broken("killed-second-window", "outermost", [
      ...["same-window", "second-window", "second-window-new-worktree"],
    ]),
    broken("unconfirmed-second-window", "outermost", ["second-window", "confirm-in-first"], {
      unconfirmed: true,
      // Until the person confirmed it in the first window, Keiko may well refuse the second one.
      judged: "confirm-in-first",
    }),
  ],
  killed: [
    broken("killed", "outermost", ["same-window", "restart"]),
    broken("runtime-killed", "runtime", ["same-window", "restart"]),
    broken("killed-twice", "outermost", ["break-again", "same-window", "restart"]),
    broken("killed-new-task", "outermost", ["new-task", "restart"]),
    broken("killed-history", "outermost", ["history", "restart"]),
    { name: "finished", tries: ["same-window", "restart"] },
  ],
  // What people reported: after a run that broke off, the person just goes on, wherever they do it.
  "recovery-reported": [
    free("free-after-killed", { ends: "outermost" }),
    free("free-after-runtime-killed", { ends: "runtime" }),
    free("free-after-held", { holds: true, untilStep: true }),
  ],
  held: [
    {
      ...mistakes("changes", {
        "text-then-foreign-tool": FOREIGN_TOOLS["text-then-foreign-tool"],
      })[0],
      name: "held-after-mistake",
      holds: true,
    },
    { name: "held-finished", holds: true },
    { name: "held-new-worktree", holds: true, tries: ["same-window", "new-worktree"] },
  ],
  // Where the end of a run takes longer than usual: what one finished run and several unconfirmed
  // ones in different windows leave a person to do, also after they stopped and started Keiko.
  "slow-ends": [
    finished("slow-end", {
      tries: ["same-window", "restart", "confirm-all", "restart", REBOOT],
    }),
    finished("slow-end-documents", {
      ...{ changes: false, check: false },
      tries: [MORE, "same-window", "restart"],
    }),
    finished("slow-end-several-windows", {
      unconfirmed: true,
      judged: "confirm-in-first",
      tries: [
        ...["second-window-new-worktree", "restart", "confirm-in-first", "restart"],
        ...["confirm-all", "restart", "new-worktree"],
      ],
    }),
  ],
  // What helps a person: another task, a stop and a start, or only a restart of the computer. Every
  // step is tried, also after one that helped, because the next task may end the same way.
  "stop-start": [
    finished("stop-start", { all: true, tries: [MORE, "restart", MORE, REBOOT, MORE, "restart"] }),
    finished("stop-start-documents", {
      ...{ all: true, check: false },
      tries: ["restart", REBOOT, MORE],
    }),
    finished("stop-start-question", {
      ...{ all: true, changes: false, check: false },
      tries: ["restart", REBOOT, "same-window"],
    }),
  ],
  // As many tasks as a person gives on a long day, then a stop and a start: nothing may stay behind.
  "in-a-row-scanned": [
    finished("in-a-row", { tries: [...Array.from({ length: 19 }, () => MORE), "restart"] }),
  ],
  // Runs that change files and end as planned, on a computer on which other programs work as well.
  surroundings: FINISHED,
  "surroundings-scanned": FINISHED,
  // No break at all, but the first place in which a person gets stuck.
  "first-local": LOCAL_WAYS,
  // The same without the project behind a link, which `first-local` measures.
  "first-local-reported": LOCAL_WAYS.filter(({ local }) => local.place !== "through-a-link"),
  // Programs of the person that were there before the run, while the numbers of processes come back.
  "other-programs": [{ name: "other-programs", others: true }],
  // No run at all: a stop and a start, again and again, also beside many programs of the person.
  "starts-scanned": START_WAYS,
  "held-longer": [
    { name: "held-several", holds: true, several: true },
    // Longer than Keiko tries again to remove the folder of a run.
    { name: "held-long", holds: true, several: true, forMs: 90_000 },
    held("held-at-next-message", ["same-window", RELEASE, "restart"]),
    held("held-over-restart", ["restart", RELEASE]),
    { name: "held-twice", holds: true, tries: [AGAIN, "same-window", "restart"] },
    held("held-unconfirmed-restart", ["restart", "confirm-in-first", RELEASE], {
      unconfirmed: true,
      judged: "confirm-in-first",
    }),
  ],
});

/** Programs that came after `before` and do not belong to the lab, by name. */
export function newPrograms(before, table, lab = process.pid) {
  const known = new Set(before.map(({ pid, created }) => `${String(pid)} ${String(created)}`));
  const parents = new Map(table.map(({ pid, parent }) => [pid, parent]));
  const isLab = (pid, depth = 0) =>
    pid === lab || (depth < 20 && parents.has(pid) && isLab(parents.get(pid), depth + 1));
  return table
    .filter(({ pid, created }) => !known.has(`${String(pid)} ${String(created)}`) && !isLab(pid))
    .map(({ name }) => name.toLowerCase());
}

/** The model's part of the task: the changes, then the tests, with its mistake at the named place. */
export function brokenPlan(root, way, beforeLastAnswer = () => undefined) {
  const { place, mistake } = way;
  const changes = () => toolCall(severalChanges(root));
  const steps = way.changes === false ? [] : [changes];
  if (way.changes !== false && way.check !== false) steps.push(() => toolCall(runTests()));
  if (mistake !== undefined)
    steps.splice(["first", "changes", "check"].indexOf(place), 0, () => mistake);
  let step = 0;
  return {
    next: () => {
      if (step === steps.length) return undefined;
      step += 1;
      if (step === steps.length) beforeLastAnswer();
      return steps[step - 1]();
    },
  };
}

function recoveryAsked(
  { ends, holds, unconfirmed, asksNothing },
  { state, stoppedAs = state, confirmed },
) {
  if (stoppedAs !== "recovery-required") return undefined;
  if (ends === undefined && !holds) return "recovery-without-a-reason";
  if (unconfirmed || asksNothing || confirmed === "confirmed") return undefined;
  return `recovery-${confirmed ?? "not-offered"}`;
}

/** Whether an earlier run held the message back, even if a later press went through. An action of
 * Keiko itself that still works in the folder may do so for a moment. */
const heldBack = ({ outcome, why } = {}) =>
  (outcome === "refused" && why !== "action-finishing") ||
  ["another-run-active", "recovery-required"].includes(why);

/** The person goes on at once: no confirmation is asked for, and no message is held back. */
function notFree({ asksNothing }, { confirmed, answers }) {
  if (!asksNothing) return undefined;
  const asked = [confirmed, ...answers.map((answer) => answer.confirmed)];
  if (asked.some((said) => ["confirmed", "not-accepted"].includes(said)))
    return "recovery-still-asked";
  const stuck = answers.find(({ outcome }) => outcome !== "ended");
  if (stuck) return `${stuck.step}-${stuck.outcome}`;
  const later = answers.find(({ refusedFirst }) => heldBack(refusedFirst));
  return later && `${later.step}-first-held-back`;
}

/** Keiko names a check that failed or did not run at the end; that is no broken run. */
const endedAsPlanned = ({ state, failureCode }) =>
  state === "succeeded" || (state === "failed" && /^verification-/u.test(failureCode ?? ""));

/** Nothing broke the run, so it ends by itself and says how its task went. */
function endDefect({ finishes }, facts) {
  if (!finishes || (facts.stoppedAs === undefined && endedAsPlanned(facts))) return undefined;
  return `run-${facts.stoppedAs ?? facts.failureCode ?? facts.state}`;
}

/** After "keiko stop" neither Keiko nor a program of its runs may go on. */
function stopDefect(answers) {
  if (answers.some(({ serverWentOn, stop }) => serverWentOn || (stop && stop.code !== 0)))
    return "keiko-did-not-stop";
  if (answers.some(({ start }) => start && start.code !== 0)) return "keiko-did-not-start";
  const left = answers.some(({ leftAfterStop = [] }) => leftAfterStop.length > 0);
  return left ? "programs-outlived-the-stop" : undefined;
}

/** Every further task that changes a file ends as the first one did, and in the same window. */
function furtherChangeDefect(answers) {
  const bad = answers.find(
    ({ step, outcome, wrote }) => step === MORE && !(outcome === "ended" && wrote),
  );
  if (bad === undefined) return undefined;
  if (bad.outcome === "ended") return "change-not-made";
  return bad.state === "recovery-required"
    ? "recovery-without-a-reason"
    : `further-task-${bad.outcome}`;
}

/** A second task that Keiko refused is a finding; one that ran without its break proves nothing. */
function secondBreakDefect(answers) {
  const again = answers.find(({ step }) => step === AGAIN);
  if (again === undefined || again.ended !== undefined) return undefined;
  return again.runId === undefined ? `second-task-${again.outcome}` : "not-measured";
}

/** The person has to get on by the step the way is judged at, which is their first one. */
function nextMessageDefect({ judged }, answers) {
  // The tasks that change a file are judged one by one.
  const tried = answers.filter(({ step }) => ![AGAIN, MORE].includes(step));
  if (tried.length === 0 && answers.some(({ step }) => step === MORE)) return undefined;
  const at = tried.findIndex(({ step }) => step === judged);
  const until = tried.slice(0, Math.max(at, 0) + 1);
  if (until.some(({ outcome }) => outcome === "ended")) return undefined;
  return `next-message-${until.at(-1)?.outcome ?? "not-tried"}`;
}

/** One bad answer of the model is no reason to end a task; only a text that is too long can be. */
function oneMistakeEndedTheRun({ mistake, holds }, { state }) {
  const single = mistake?.times === 1 && mistake.fault !== "context-too-long" && !holds;
  return single && state !== "succeeded" ? "one-mistake-ended-the-run" : undefined;
}

/** Programs that Keiko did not start go on, whatever numbers the processes of a run get. */
function otherProgramsDefect({ others }, { met, lost, answers, leftLater = [] }) {
  if (!others) return undefined;
  if (lost > 0) return "other-program-ended";
  if (answers.some(({ outcome }) => outcome !== "ended")) return "a-message-did-not-run";
  if (leftLater.length > 0) return "programs-went-on";
  return stopDefect(answers) ?? (met > 0 ? undefined : "not-measured");
}

/** Keiko knows how a finished run went, whatever another program still holds. */
function heldFileChangedTheResult({ holds, mistake }, { state, failureCode }) {
  if (!holds || mistake !== undefined || state === "succeeded") return undefined;
  if (state === "recovery-required") return "held-file-became-recovery";
  // Without the helper nobody agreed to run the project's tests, which Keiko says at the end.
  return failureCode === "verification-not-evidenced" ? undefined : "held-file-ended-the-run";
}

function changesDefect(way, facts) {
  if (facts.stoppedAs === "not-stopped") return "run-not-stopped";
  if (!facts.broke) return "not-measured";
  if (!facts.changed && way.place !== "first" && way.changes !== false) return "changes-not-made";
  return facts.kept ? undefined : "changes-lost";
}

/** In this order: what comes first explains more than what follows from it. */
const JUDGEMENTS = [
  changesDefect,
  otherProgramsDefect,
  (_way, { answers }) => stopDefect(answers),
  notFree,
  recoveryAsked,
  endDefect,
  (_way, { answers }) => furtherChangeDefect(answers),
  (_way, { answers }) => secondBreakDefect(answers),
  (way, { answers }) => nextMessageDefect(way, answers),
  heldFileChangedTheResult,
  oneMistakeEndedTheRun,
];

/** Why a way did not let the person work on, or `undefined`. */
export function recoveryDefect(way, facts) {
  for (const judge of JUDGEMENTS) {
    const defect = judge(way, facts);
    if (defect !== undefined) return defect;
  }
  return undefined;
}

/** Where the window sends a message: a new run, or the next message of one. */
export const RUN_PATH = /^\/api\/coding-workbench\/runtime\/runs(?:\/[^/]+\/follow-up)?$/u;
const SEND = /^(?:Start coding run|Send follow-up)$/u;
const shortly = (error) => withoutPaths(error.message.split("\n")[0]).slice(0, 200);

const LOCKED_BY = Object.freeze({
  "another-run-active": "Another coding run is already active",
  "model-not-activated": "is not activated yet in this session",
  "recovery-required": "Recovery required",
});

/** What the window says while it lets nobody send, because these are defects of their own. */
export const lockedBy = (told) =>
  Object.keys(LOCKED_BY).find((word) => told.includes(LOCKED_BY[word])) ?? "unnamed";

/** One try of the person: they write the message and press the button. */
async function pressSend(window) {
  // The composer is the last field of the window; a change that waits for its delivery has another.
  await window.locator("textarea").last().fill(NEXT, { timeout: BUTTON_MS });
  const send = window.getByRole("button", { name: SEND }).first();
  if (!(await send.isVisible())) return { outcome: "without-a-button" };
  if ((await send.getAttribute("aria-disabled")) === "true" || !(await send.isEnabled()))
    return { outcome: "locked", lockedBy: lockedBy(await window.innerText()) };
  const isAnswer = (response) =>
    response.request().method() === "POST" && RUN_PATH.test(new URL(response.url()).pathname);
  const answered = window
    .page()
    .waitForResponse(isAnswer, { timeout: START_MS })
    .catch(() => undefined);
  await send.click({ timeout: BUTTON_MS });
  return startAnswer(await answered);
}

async function startAnswer(response) {
  if (response === undefined) return { outcome: "unanswered" };
  const body = (await response.json().catch(() => undefined)) ?? {};
  const { runId } = body.snapshot ?? body;
  if (response.ok() && runId !== undefined) return { outcome: "started", runId };
  // `slotHold` names what holds the message back; older versions answer with a code alone.
  const code = body.slotHold ?? body.error?.code ?? String(response.status());
  return { outcome: "refused", code: closedCode(code) };
}

/** Why the first press was not taken. A window that still loads is no reason of its own. */
const firstTry = ({ outcome, code, lockedBy: locked, reason }) => ({
  outcome,
  why: code ?? locked ?? reason,
});

/** The next message, tried again as a person does, and then watched to its end. */
async function sendNext(window, workbench) {
  const from = Date.now();
  let tries = 0;
  let answer;
  let refusedFirst;
  do {
    if (tries > 0) await sleep(POLL_MS);
    tries += 1;
    answer = await pressSend(window).catch((error) => ({
      outcome: "broke",
      reason: shortly(error),
    }));
    if (tries === 1 && answer.outcome !== "started") refusedFirst = firstTry(answer);
    // A message on its way must not be sent twice.
  } while (!["started", "unanswered"].includes(answer.outcome) && Date.now() - from < RETRY_MS);
  const facts = {
    ...answer,
    tries,
    refusedFirst,
    seconds: Math.round((Date.now() - from) / 1_000),
  };
  if (answer.outcome !== "started") return facts;
  const deadline = Date.now() + NEXT_RUN_MS;
  const ended = await workbench.watchRun(window.page(), answer.runId, { approve: "all", deadline });
  const { state, failureCode } = ended;
  const outcome = state === "succeeded" ? "ended" : `ended-${state ?? "unread"}`;
  return { ...facts, outcome, state, failureCode };
}

const ACKNOWLEDGE = { name: "Acknowledge recovery", exact: true };

/** The person confirms the recovery, where the window asks for it. */
export async function confirm(window) {
  const button = window.getByRole("button", ACKNOWLEDGE).first();
  if (!(await button.isVisible())) return undefined;
  try {
    // By the keyboard, because a second window may lie over the button.
    await button.press("Enter", { timeout: BUTTON_MS });
    await button.waitFor({ state: "hidden", timeout: 2 * BUTTON_MS });
    return "confirmed";
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return "not-accepted";
  }
}

/** What the window says about a run whose end Keiko could not prove, or `undefined`. */
async function noteOf(window) {
  const note = window.getByTestId("coding-run-note").first();
  if (!(await note.isVisible())) return undefined;
  return withoutPaths(await note.innerText().catch(() => "gone while it was read"))
    .replaceAll("\n", " | ")
    .slice(0, 300);
}

const reportOffered = async (window) =>
  (await window.getByRole("button", { name: /\breport\b/iu }).count()) > 0;

/** A run that is still going when nobody waits any longer; the person stops it. */
async function stopRun(window) {
  const isOver = async () => TERMINAL_STATES.includes(await window.getAttribute("data-state"));
  try {
    const stop = window.getByRole("button", { name: "Stop run", exact: true }).first();
    await stop.click({ timeout: BUTTON_MS });
    await until(isOver, RETRY_MS, "the run did not stop");
    return await window.getAttribute("data-state");
  } catch (error) {
    process.stdout.write(`the person could not stop the run: ${shortly(error)}\n`);
    return "not-stopped";
  }
}

/** The lab's own chooser on one of several windows; the open list belongs to the page. */
const chooserOf = (window) => ({
  getByRole: (role, options) =>
    (role === "combobox" ? window : window.page()).getByRole(role, options),
  keyboard: window.page().keyboard,
});

/** The person's other window has no project yet, so they choose theirs there too. */
async function secondWindow(window, workbench, repository) {
  const page = window.page();
  const windows = page.locator(workbench.WORKBENCH);
  if ((await windows.count()) === 1) {
    const another = page.getByRole("button", { name: "Open another Workbench" }).last();
    await another.click({ timeout: BUTTON_MS });
    await until(async () => (await windows.count()) === 2, PLACE_MS, "no second window opened");
    await sleep(PLACE_MS);
  }
  const second = windows.last();
  const chooser = chooserOf(second);
  await workbench.chooseOption(chooser, "Repository", repository, { waitMs: PLACE_MS });
  await sleep(PLACE_MS);
  await workbench.chooseOption(chooser, "Coding model", CUSTOMER_SHAPE_MODEL, { waitMs: RUN_MS });
  await workbench.chooseOption(chooser, "Run authority", FULL_ACCESS.label);
  return second;
}

/** The database and the files the runtime keeps next to it. */
const besides = (database) =>
  readdirSync(dirname(database), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(basename(database)))
    .map((entry) => join(dirname(database), entry.name));

/** What a command of Keiko answered on the console, as a person reads it. */
export function command(run) {
  // An address may carry what signs the browser in.
  const words = (text) =>
    withoutPaths(String(text ?? "").replaceAll(/(https?:\/\/[^\s#?]+)\S*/gu, "$1"))
      .trim()
      .replaceAll(/\r?\n/gu, " | ");
  const from = Date.now();
  const seconds = () => Math.round((Date.now() - from) / 1_000);
  try {
    const said = words(run()).slice(-1_000);
    return { code: 0, seconds: seconds(), said };
  } catch (error) {
    const said = words(`${error.stdout ?? ""}\n${error.stderr ?? ""}`) || shortly(error);
    const code = error.status ?? error.code ?? "failed";
    return { code, seconds: seconds(), said: said.slice(-1_000) };
  }
}

/** A program that ended meanwhile is what this wants. */
function endQuietly(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

/** One product of its own per way, so that no way inherits a held run, and its processes. */
export class Bench {
  constructor(context, table) {
    this.context = context;
    this.table = table;
    this.held = new Set();
    this.runs = [];
  }

  observe(table) {
    this.table = table;
    this.processes?.observe(table, Date.now());
  }

  /** From here on every new process below the server belongs to the next run; an earlier wait ends. */
  begin() {
    this.processes = new RunProcesses(this.serverPid(), this.table);
    this.runs.push(this.processes);
  }

  /** Ends a wait for the current run, so that none outlives its way and meets the next one. */
  cancel() {
    this.processes = undefined;
  }

  /** Whether the current run asked its model and waits; `false` once another run began. */
  async modelWaits() {
    const { twin } = this.context;
    const { processes } = this;
    const from = twin.requests.length;
    const isOver = () => this.processes !== processes;
    await until(
      () => isOver() || twin.requests.slice(from).some(({ delayed }) => delayed),
      RUN_MS,
      "the run never asked its model as planned",
    );
    return !isOver();
  }

  /** Ends the process of the run that the way names, once the model has its last question. */
  async breakRun(ends) {
    if (!(await this.modelWaits())) return undefined;
    const victim =
      (ends === "runtime" ? undefined : this.outermost(HELPER)) ?? this.outermost(RUNTIME);
    this.processes.freeze();
    if (victim === undefined) return undefined;
    process.kill(victim.pid, "SIGKILL");
    return victim.name.toLowerCase();
  }

  /** A confined run has two supervisors, of which the older one started the other. */
  outermost(name) {
    const [oldest] = this.processes
      .live(this.table)
      .filter((entry) => entry.name.toLowerCase() === name)
      .toSorted((left, right) => (BigInt(left.created) < BigInt(right.created) ? -1 : 1));
    return oldest;
  }

  /** Another program opens the runtime's database of this run, or also the files beside it. */
  async holdRun(several = false) {
    if (!(await this.modelWaits())) return undefined;
    const { stateDir } = this.context;
    const found = readdirSync(stateDir, { recursive: true })
      .filter((file) => file.includes(join("coding-runtime", "opencode")))
      .filter((file) => basename(file) === "opencode.db" && !this.held.has(file));
    if (found.length !== 1) throw new Error(`expected one runtime database, found ${found.length}`);
    this.held.add(found[0]);
    const database = join(stateDir, found[0]);
    const files = several ? besides(database) : [database];
    if (several && files.length < 2)
      throw new Error("the runtime keeps no file beside its database");
    const tried = await Promise.allSettled(files.map((file) => holdOpen(file, "ReadWrite")));
    const holders = tried.flatMap(({ value }) => value ?? []);
    const release = async () => {
      const kept = await Promise.all(holders.map((holder) => holder.release()));
      return kept.length === files.length && kept.every(Boolean);
    };
    if (holders.length === files.length) return { release };
    await release();
    throw tried.find(({ reason }) => reason !== undefined).reason;
  }

  /**
   * Runtimes whose number once belonged to a parent of the others. Only the runtime itself lives from
   * the start of a run to its end; Keiko may never have listed a short program below it.
   */
  metNumbers(others) {
    return [...(this.processes?.known.values() ?? [])].filter(
      ({ name, pid }) => others.has(pid) && name.toLowerCase() === RUNTIME,
    );
  }

  left() {
    return (this.processes?.live(this.table) ?? []).map(({ name }) => name.toLowerCase());
  }

  /** The same for every run of this Keiko, not only for its last one. */
  leftOfAll() {
    return this.allLeft().map(({ name }) => name.toLowerCase());
  }

  /** What each program that is left does and whose child it is; never the reason for a lost way. */
  leftFacts() {
    try {
      return programFacts(this.allLeft(), this.table);
    } catch (error) {
      return [{ unread: shortly(error) }];
    }
  }

  allLeft() {
    return [...new Set(this.runs.flatMap((run) => run.live(this.table)))];
  }

  serverPid() {
    const file = join(this.context.stateDir, "ui.pid");
    return existsSync(file) ? Number(readFileSync(file, "utf8").split(/\r?\n/u)[0]) : undefined;
  }

  /** As the person stops and starts Keiko: which programs, or Keiko itself, outlived the stop. */
  async restart() {
    this.server ??= this.table.find((entry) => entry.pid === this.serverPid());
    const { server } = this;
    const stop = command(() => this.context.stop(true));
    await sleep(STOPPED_MS);
    const facts = {
      ...{ stop, leftAfterStop: this.leftOfAll() },
      serverWentOn: server !== undefined && alive(this.table, server),
      newAfterStop: newPrograms(this.baseline, this.table),
    };
    if (facts.serverWentOn) {
      await sleep(WENT_ON_MS);
      facts.serverWentOnLater = alive(this.table, server);
    }
    // The person starts Keiko again whatever the stop said.
    const start = command(() => this.context.start(true));
    if (start.code === 0) this.server = undefined;
    this.begin();
    return { ...facts, start };
  }

  /** Ends Keiko and what is left of its runs, as only a restart of the computer does for a person. */
  async endAll() {
    this.server ??= this.table.find((entry) => entry.pid === this.serverPid());
    const all = [this.server, ...this.allLeft()].filter((entry) => entry !== undefined);
    const ended = all.filter((entry) => alive(this.table, entry));
    for (const { pid } of ended) endQuietly(pid);
    const isOver = () => !ended.some((entry) => alive(this.table, entry));
    const over = await until(isOver, RETRY_MS, "they went on").then(() => true, shortly);
    const start = command(() => this.context.start(true));
    if (start.code === 0) this.server = undefined;
    this.begin();
    return { endedByHand: ended.map(({ name }) => name.toLowerCase()), over, start };
  }

  /** One more message whose run breaks as the task did, also confirmed by the person. */
  async breakAgain(window, workbench, { ends, holds }) {
    const { twin } = this.context;
    this.begin();
    twin.delayAcceptedStreamingBy(holds ? HOLD_MS : ANSWER_MS);
    const breaks = holds ? this.holdRun() : this.breakRun(ends);
    breaks.catch(() => undefined);
    try {
      const answer = await sendNext(window, workbench);
      if (answer.runId === undefined) return answer;
      await sleep(SHOWN_MS);
      // A break that did not happen leaves the way unmeasured; it is no finding.
      const done = await breaks.catch(() => undefined);
      const confirmed = await confirm(window);
      const ended = holds ? (await done?.release()) === true || undefined : done;
      return { ...answer, ended, confirmed };
    } finally {
      twin.delayAcceptedStreamingBy(0);
      // Ends a wait, which would otherwise end the process of the next run, and lets go of a file.
      this.cancel();
      await (await breaks.catch(() => undefined))?.release?.();
      this.begin();
    }
  }
}

/** One more task that changes a file, given in the same window after the run before it. */
async function changeAgain(bench, way, window, workbench) {
  const { twin } = bench.context;
  const note = `One more line at ${String(Date.now())}.\n`;
  const steps = [() => toolCall(oneMoreLine(bench.root, note))];
  if (way.check !== false) steps.push(() => toolCall(runTests()));
  bench.begin();
  twin.planToolSequence({ next: () => steps.shift()?.() });
  try {
    const answer = await sendNext(window, workbench);
    const file = join(bench.root, LINES);
    const wrote = existsSync(file) && readFileSync(file, "utf8").includes(note);
    return { ...answer, outcome: endedAsPlanned(answer) ? "ended" : answer.outcome, wrote };
  } finally {
    twin.planToolSequence({ next: () => undefined });
  }
}

/** Keeps what the commands answered, also where the window breaks afterwards. */
const noted = (facts, known) => Object.assign(known, facts);

/** A Keiko that did not start leaves the person with the page they still have. */
const shownAfter = async ({ start }, window, { context }) =>
  start.code === 0 ? await comeBack(window, context) : window;

/** What the person does before the next message; answers the window they go on in. */
const STEPS = {
  "same-window": async (_bench, window) => ({ window }),
  "new-task": async (_bench, window) => {
    await startNewTask(window);
    return { window };
  },
  history: async (_bench, window) => {
    await openFromHistory(window);
    return { window };
  },
  [FIRST_TASK]: async (_bench, window) => {
    await openFromHistory(window, { oldest: true });
    // The second window's own task never says this, so the right one is open.
    await window.getByText(TASK).first().waitFor({ timeout: BUTTON_MS });
    return { window };
  },
  [RELEASE]: async (bench, window) => ({ window, released: await bench.release() }),
  "new-worktree": async (_bench, window, workbench) => {
    await startInWorktree(window, workbench);
    return { window };
  },
  restart: async (bench, window, _workbench, known = {}) => {
    const facts = noted(await bench.restart(), known);
    return { window: await shownAfter(facts, window, bench), ...facts };
  },
  [REBOOT]: async (bench, window, _workbench, known) => {
    const facts = noted(await bench.endAll(), known);
    return { window: await shownAfter(facts, window, bench), ...facts };
  },
  "second-window": async (_bench, window, workbench) => ({
    window: await secondWindow(window, workbench, PROJECT),
  }),
  "confirm-in-first": async (_bench, window, workbench) => {
    const confirmed = await confirm(window.page().locator(workbench.WORKBENCH).first());
    return { window, confirmed };
  },
  // Every window that asks for it, as a person does who looks for a way out.
  "confirm-all": async (_bench, window, workbench) => {
    await sleep(SHOWN_MS);
    const windows = await window.page().locator(workbench.WORKBENCH).all();
    const confirmed = [];
    for (const each of windows) confirmed.push((await confirm(each)) ?? "not-asked");
    return { window, confirmed: confirmed.join(" ") };
  },
  "second-window-new-worktree": async (_bench, window, workbench) => {
    const second = await secondWindow(window, workbench, PROJECT);
    await workbench.chooseOption(chooserOf(second), "Work in", WORKTREE_SHOWN);
    await sleep(PLACE_MS);
    return { window: second };
  },
};

async function tryStep(bench, way, step, { window, workbench, known }) {
  if (step === AGAIN) {
    // Only a restart frees a window that refuses everything, and the second break needs a start.
    const answer = await bench.breakAgain(window, workbench, way);
    if (answer.runId !== undefined) return { ...answer, window };
    const { window: again, ...facts } = await STEPS.restart(bench, window, workbench, known);
    return { ...facts, ...(await bench.breakAgain(again, workbench, way)), window: again };
  }
  if (step === MORE) return { ...(await changeAgain(bench, way, window, workbench)), window };
  const { window: current, ...facts } = await STEPS[step](bench, window, workbench, known);
  return { ...facts, ...(await sendNext(current, workbench)), window: current };
}

/** What the person does once the run is over, one step after the other until a message runs. */
async function afterTheRun(bench, way, { window, picture, workbench, holding, others }) {
  const facts = { reportOffered: await reportOffered(window), note: await noteOf(window) };
  if (!TERMINAL_STATES.includes(await window.getAttribute("data-state")))
    facts.stoppedAs = await stopRun(window);
  await sleep(way.forMs ?? 0);
  if (!way.unconfirmed) facts.confirmed = await confirm(window);
  bench.release = async () => (await holding)?.release();
  if (way.holds && !way.untilStep) facts.held = await bench.release();
  await picture("confirmed.png");
  await bench.tell?.("after the first task");
  facts.leftAfterRun = bench.left();
  if (way.others) Object.assign(facts, await workBeside(bench, { window, workbench, others }));
  else facts.answers = await goOn(bench, way, { window, picture, workbench });
  if (way.untilStep) facts.held = await bench.release();
  await way.leaves?.(window);
  return facts;
}

/** Messages until a process of a run had the number of an ended parent of another program. */
async function workBeside(bench, { window, workbench, others }) {
  const leftFirst = bench.leftFacts();
  process.stdout.write(`left after the first run: ${JSON.stringify(leftFirst)}\n`);
  const met = () => bench.metNumbers(others).length;
  let count = met();
  const answers = [];
  // A person confirms every recovery that is asked for; only then a locked window is a finding.
  const send = async () => {
    const answer = { step: "same-window", ...(await sendNext(window, workbench)) };
    if (answer.outcome !== "ended") answer.confirmed = await confirmLater(window);
    answers.push(answer);
  };
  while (count === 0 && answers.length < BESIDE_RUNS) {
    bench.begin();
    await send();
    count = met();
  }
  // The first run may already have met one, and the person's next message has to run all the same.
  if (answers.length === 0) await send();
  const told = withoutPaths(await window.innerText().catch(() => "")).replaceAll("\n", " | ");
  process.stdout.write(`window beside other programs: ${told.slice(-1_500)}\n`);
  // Keiko ends what is left of a run at the end of it, so the others are counted after that.
  bench.processes.freeze();
  // A program that goes on is a finding of its own, and the stop has to be measured beside it.
  await until(() => bench.leftOfAll().length === 0, RETRY_MS, "they went on").catch(shortly);
  await sleep(POLL_MS);
  const leftLater = bench.leftFacts();
  const known = {};
  const restarted = await tryStep(bench, {}, "restart", { window, workbench, known }).catch(
    (error) => ({ ...known, outcome: "broke", reason: shortly(error) }),
  );
  answers.push({ step: "restart", ...restarted, window: undefined });
  // After the stop as well, because it ends programs too.
  const table = processTable();
  const lost = [...others.values()].filter((other) => !alive(table, other)).length;
  return { answers, met: count, lost, others: others.size, leftFirst, leftLater };
}

async function confirmLater(window) {
  await sleep(SHOWN_MS);
  return confirm(window).catch(shortly);
}

/** Whether the person got on and needs no further step. */
const helped = (way, step, { outcome }) =>
  !way.all && outcome === "ended" && ![AGAIN, MORE].includes(step);

/** What the person tries one after the other, until a message of theirs ran. */
export async function goOn(bench, way, { window, picture, workbench }) {
  const answers = [];
  let current = window;
  let missed = false;
  for (const step of way.tries ?? ["same-window", "restart"]) {
    // One of these tasks that did not end is a finding; the others would only cost the time.
    if (!way.all && step === MORE && missed) continue;
    const known = {};
    const around = { window: current, workbench, known };
    const answer = await tryStep(bench, way, step, around).catch((error) => ({
      ...{ ...known, outcome: "broke", reason: shortly(error), window: current },
    }));
    current = answer.window;
    if (way.all) answer.confirmed = await confirmLater(current);
    answers.push({ step, ...answer, window: undefined });
    missed ||= answer.outcome !== "ended";
    await picture(`${step}.png`);
    await bench.tell?.(step);
    if (helped(way, step, answer)) break;
    const told = withoutPaths(await current.innerText().catch(() => "")).replaceAll("\n", " | ");
    process.stdout.write(`window ${way.name} ${step}: ${told.slice(-1_500)}\n`);
  }
  return answers;
}

const changesOf = (root) =>
  CHANGED_FILES.map((file) => {
    const path = join(root, file);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  });

export async function runBrokenWay(bench, session, way) {
  const others = way.others ? await startOrphans() : undefined;
  try {
    return await breakRunOf(bench, session, way, others);
  } finally {
    if (others !== undefined) endOthers(others);
  }
}

async function startAgainAndAgain({ context }, way) {
  const others = way.others
    ? await startOrphans(way.others === true ? undefined : way.others)
    : undefined;
  try {
    const facts = await runStarts(context, way, command);
    return { ...facts, others: others?.size ?? 0 };
  } finally {
    if (others !== undefined) endOthers(others);
  }
}

/** Runs the way in its own manner and says what is wrong with it. */
async function measured(bench, way) {
  if (way.starts !== undefined) {
    const facts = await startAgainAndAgain(bench, way);
    return { facts, defect: startsDefect(facts, way) };
  }
  bench.context.start();
  if (way.local !== undefined) {
    const facts = await runFirstLocal(bench.context, way);
    return { facts, defect: firstLocalDefect(facts) };
  }
  const facts = await runBrokenWay(bench, await prepareWorkbench(bench.context), way);
  facts.failureCode = failureCodeOf(bench.context, facts);
  return { facts, defect: recoveryDefect(way, facts) };
}

/** A lab program that goes on must not cost the result of its way. */
function endOthers(others) {
  try {
    endOrphans(others, processTable());
  } catch (error) {
    process.stdout.write(`the other programs were not ended: ${shortly(error)}\n`);
  }
}

/** What breaks or hinders the run of a way from its start on, and what takes all of it back. */
async function hindrances(bench, way, repository) {
  const { twin } = bench.context;
  bench.root = undefined;
  if (way.holds) twin.delayAcceptedStreamingBy(HOLD_MS);
  bench.begin();
  const folders = () => [repository, bench.root].filter((folder) => folder !== undefined);
  const besideEnds = await SURROUNDINGS[way.beside]?.start?.(bench.context, folders);
  const holding = way.holds ? bench.holdRun(way.several) : undefined;
  holding?.catch(() => undefined);
  const breaks = way.ends === undefined ? Promise.resolve() : bench.breakRun(way.ends);
  breaks.catch(() => undefined);
  const undo = async () => {
    twin.delayAcceptedStreamingBy(0);
    bench.cancel();
    const tookPart = (await besideEnds?.()) ?? true;
    // Also after a way that broke, so that no later one meets a held file.
    await (await holding?.catch(() => undefined))?.release();
    return tookPart;
  };
  return { holding, breaks, undo };
}

/** Whether the run really met what its way is about. */
const metItsBreak = (way, { ended, mistakesMade, held, tookPart }) =>
  (way.ends === undefined || ended !== undefined) &&
  (way.mistake === undefined || mistakesMade > 0) &&
  (!way.holds || held === true) &&
  tookPart;

async function breakRunOf(bench, session, way, others) {
  const { context } = bench;
  const { twin } = context;
  const repository = createProject(context, PROJECT, addCodingProject);
  SURROUNDINGS[way.beside]?.addFiles?.(repository);
  const { holding, breaks, undo } = await hindrances(bench, way, repository);
  const from = twin.requests.length;
  const beforeLastAnswer = () => way.ends && twin.delayAcceptedStreamingBy(ANSWER_MS);
  let changes = [];
  let asked;
  let facts;
  let tookPart;
  const place = { worktree: true, mode: FULL_ACCESS, inWindow: true };
  const run = await runWay(context, session, place, {
    ...{ repository, text: TASK, budgetMs: RUN_MS },
    plan: (folder) => {
      bench.root = folder;
      return brokenPlan(folder, way, beforeLastAnswer);
    },
    afterwards: async (window, picture, workbench) => {
      asked = twin.requests.slice(from);
      twin.delayAcceptedStreamingBy(0);
      twin.planToolSequence({ next: () => undefined });
      changes = changesOf(bench.root);
      facts = await afterTheRun(bench, way, { window, picture, workbench, holding, others });
    },
  }).finally(async () => {
    tookPart = await undo();
  });
  const ended = await breaks;
  const { runId, state, told } = run;
  const mistakesMade = asked.filter(({ mistake }) => mistake).length;
  return {
    ...{ runId, state, told, ended, mistakesMade },
    broke: metItsBreak(way, { ended, mistakesMade, held: facts.held, tookPart }),
    changed: changes.every((text) => text !== undefined),
    kept: changesOf(bench.root).every((text, index) => text === changes[index]),
    ...facts,
  };
}

const RECORDED =
  /^(?:runtime\.|coding-runtime\.(?:run|operation|reap|start|turn|lifecycle)|gateway\.)/u;
const FIELDS = [
  "outcome",
  "stage",
  "reason",
  "state",
  "code",
  "failureCode",
  "recoveryCause",
  "status",
  "attempt",
  "durationMs",
  "verificationGap",
];

/** What Keiko recorded about one run and about every refused start: names, closed words, numbers. */
export function recordedFacts(lines, runId) {
  const recorded = [];
  for (const line of lines) {
    const all = { ...line, ...line.extra };
    const refusedStart = /^stage=start-scope:/u.test(all.code ?? "");
    if (!refusedStart && !(line.correlationId === runId && RECORDED.test(line.op))) continue;
    const fields = FIELDS.filter((name) => all[name] !== undefined);
    const words = fields.map((name) => `${name}=${withoutPaths(String(all[name]))}`);
    const at = /T(\d{2}:\d{2}:\d{2})/u.exec(String(line.ts ?? ""))?.[1];
    const parts = [line.op, ...words, ...(at === undefined ? [] : [`at=${at}`])];
    recorded.push(parts.join(" ").slice(0, 300));
  }
  return recorded;
}

const failureCodeOf = ({ stateDir }, { runId }) =>
  activityLogLines(stateDir)
    .map((line) => ({ ...line, ...line.extra }))
    .find((line) => line.op === "coding-runtime.run.settled" && line.correlationId === runId)
    ?.failureCode;

async function measureWay(bench, way) {
  const from = Date.now();
  let facts;
  let defect;
  try {
    bench.baseline = bench.table;
    ({ facts, defect } = await measured(bench, way));
  } catch (error) {
    facts = { reason: shortly(error) };
    defect = "not-measured";
  } finally {
    bench.cancel();
    stopQuietly(bench.context);
  }
  const seconds = Math.round((Date.now() - from) / 1_000);
  process.stdout.write(`${JSON.stringify({ way: way.name, defect, seconds, ...facts })}\n`);
  // Why a case never came to its run, or a change was refused, stands only in the log of its Keiko.
  if (defect === "not-measured" || defect === "change-not-made")
    reportTimeline(bench.context.stateDir);
  for (const line of activationLines(bench.context))
    process.stdout.write(`${way.name} model ${line}\n`);
  const further = (facts.answers ?? []).filter(({ state }) => state !== "succeeded");
  // A run that goes on keeps its number for every later message.
  const runs = new Set([facts, ...further].flatMap(({ runId }) => runId ?? []));
  for (const runId of runs) {
    process.stdout.write(`recorded of ${runId}\n`);
    for (const line of recordedLines(bench.context, { runId })) process.stdout.write(`  ${line}\n`);
  }
  return defect;
}

/** One way that cannot be cleaned up must not cost the results of the others. */
function stopQuietly(context) {
  try {
    context.stop();
  } catch (error) {
    process.stdout.write(`Keiko did not stop after this way: ${shortly(error)}\n`);
  }
}

function recordedLines({ stateDir }, { runId }) {
  try {
    return recordedFacts(activityLogLines(stateDir), runId).slice(-40);
  } catch (error) {
    return [`the Activity Log was not readable: ${shortly(error)}`];
  }
}

/** What every start of Keiko recorded about the activated model, in the order of the log. */
function activationLines({ stateDir }) {
  try {
    return activationFacts(activityLogLines(stateDir));
  } catch (error) {
    return [`the Activity Log was not readable: ${shortly(error)}`];
  }
}

/** `another(name)` sets up the same installed package once more, with a state and project of its own. */
export async function qualifyRunRecovery(context) {
  const { KEIKO_CUSTOMER_BREAKS: group } = process.env;
  if (!Object.hasOwn(BREAKS, group)) throw new Error("unknown group of broken runs");
  context.stop();
  let bench;
  let table = [];
  const watcher = watchProcesses(
    (seen) => {
      table = seen;
      bench?.observe(seen);
    },
    () => process.stdout.write("the process table was not readable any more\n"),
  );
  const defects = [];
  try {
    await until(() => table.length > 0, BUTTON_MS, "the process table stayed unreadable");
    // Reading every program again and again is work of its own, and starts are measured by time.
    if (BREAKS[group].every(({ starts }) => starts !== undefined)) watcher.close();
    for (const [index, way] of BREAKS[group].entries()) {
      // A short folder, because Windows limits the length of a path.
      bench = new Bench(
        await context.another(`w${String(index)}${SURROUNDINGS[way.beside]?.folder ?? ""}`),
        table,
      );
      const defect = await measureWay(bench, way);
      if (defect !== undefined) defects.push({ way: way.name, defect });
      // The model's late answer to a broken run must not meet the next one.
      if (way.ends !== undefined) await sleep(ANSWER_MS);
    }
  } finally {
    watcher.close();
  }
  process.stdout.write(`${JSON.stringify({ defects })}\n`);
  if (defects.some(({ defect }) => defect !== "not-measured")) return "stuck-after-a-break";
  return defects.length === 0 ? "works-on-after-a-break" : "not-measured";
}
