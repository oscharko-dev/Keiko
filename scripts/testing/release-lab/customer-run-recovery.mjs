// A run that breaks in the middle (#4931): the model gives a useless answer, or a program of the run
// ends. The person confirms the recovery where Keiko asks for it and works on in the same window: it
// has to accept their next message, and the changes have to stay. A mistake of the model alone must
// never ask for a recovery, because it leaves no doubt about what was written.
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
  runTests,
  severalChanges,
  toolCall,
  withoutPaths,
} from "./customer-coding-task.mjs";
import { RunProcesses, watchProcesses } from "./customer-processes.mjs";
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
import { alive, endOrphans, processTable, startOrphans } from "./windows-stale-parent.mjs";

const HELPER = "keiko-runtime-supervisor.exe";
const RUNTIME = "opencode.exe";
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
const RELEASE = "after-release";
/** A way whose file stays held while the person goes on. */
const held = (name, tries, more = {}) => ({ name, holds: true, untilStep: true, tries, ...more });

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
  // Programs of the person that were there before the run, while the numbers of processes come back.
  "other-programs": [{ name: "other-programs", others: true }],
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

/** The model's part of the task: the changes, then the tests, with its mistake at the named place. */
export function brokenPlan(root, { place, mistake }, beforeLastAnswer = () => undefined) {
  const changes = () => toolCall(severalChanges(root));
  const steps = [changes, () => toolCall(runTests())];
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

function recoveryAsked({ ends, holds, unconfirmed }, { state, stoppedAs = state, confirmed }) {
  if (stoppedAs !== "recovery-required") return undefined;
  if (ends === undefined && !holds) return "recovery-without-a-reason";
  if (unconfirmed || confirmed === "confirmed") return undefined;
  return `recovery-${confirmed ?? "not-offered"}`;
}

/** A second task that Keiko refused is a finding; one that ran without its break proves nothing. */
function secondBreakDefect(answers) {
  const again = answers.find(({ step }) => step === AGAIN);
  if (again === undefined || again.ended !== undefined) return undefined;
  return again.runId === undefined ? `second-task-${again.outcome}` : "not-measured";
}

/** The person has to get on by the step the way is judged at, which is their first one. */
function nextMessageDefect({ judged }, answers) {
  const tried = answers.filter(({ step }) => step !== AGAIN);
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
function otherProgramsDefect({ others }, { met, lost, answers }) {
  if (!others) return undefined;
  if (lost > 0) return "other-program-ended";
  if (answers.some(({ outcome }) => outcome !== "ended")) return "a-message-did-not-run";
  return met > 0 ? undefined : "not-measured";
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
  if (!facts.changed && way.place !== "first") return "changes-not-made";
  return facts.kept ? undefined : "changes-lost";
}

/** Why a way did not let the person work on, or `undefined`. */
export function recoveryDefect(way, facts) {
  return (
    changesDefect(way, facts) ??
    otherProgramsDefect(way, facts) ??
    recoveryAsked(way, facts) ??
    secondBreakDefect(facts.answers) ??
    nextMessageDefect(way, facts.answers) ??
    heldFileChangedTheResult(way, facts) ??
    oneMistakeEndedTheRun(way, facts)
  );
}

/** Where the window sends a message: a new run, or the next message of one. */
export const RUN_PATH = /^\/api\/coding-workbench\/runtime\/runs(?:\/[^/]+\/follow-up)?$/u;
const SEND = /^(?:Start coding run|Send follow-up)$/u;
const shortly = (error) => withoutPaths(error.message.split("\n")[0]).slice(0, 200);

/** One try of the person: they write the message and press the button. */
async function pressSend(window) {
  // The composer is the last field of the window; a change that waits for its delivery has another.
  await window.locator("textarea").last().fill(NEXT, { timeout: BUTTON_MS });
  const send = window.getByRole("button", { name: SEND }).first();
  if (!(await send.isVisible())) return { outcome: "without-a-button" };
  if ((await send.getAttribute("aria-disabled")) === "true" || !(await send.isEnabled()))
    return { outcome: "locked" };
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
  return { outcome: "refused", code: closedCode(body.error?.code ?? String(response.status())) };
}

/** The next message, tried again as a person does, and then watched to its end. */
async function sendNext(window, workbench) {
  const from = Date.now();
  let tries = 0;
  let answer;
  do {
    if (tries > 0) await sleep(POLL_MS);
    tries += 1;
    answer = await pressSend(window).catch((error) => ({
      outcome: "broke",
      reason: shortly(error),
    }));
    // A message on its way must not be sent twice.
  } while (!["started", "unanswered"].includes(answer.outcome) && Date.now() - from < RETRY_MS);
  const facts = { ...answer, tries, seconds: Math.round((Date.now() - from) / 1_000) };
  if (answer.outcome !== "started") return facts;
  const deadline = Date.now() + NEXT_RUN_MS;
  const ended = await workbench.watchRun(window.page(), answer.runId, { approve: "all", deadline });
  const { state, failureCode } = ended;
  const outcome = state === "succeeded" ? "ended" : `ended-${state ?? "unread"}`;
  return { ...facts, outcome, state, failureCode };
}

const ACKNOWLEDGE = { name: "Acknowledge recovery", exact: true };

/** The person confirms the recovery, where the window asks for it. */
async function confirm(window) {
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

async function secondWindow(window, workbench) {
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
  await workbench.chooseOption(chooser, "Coding model", CUSTOMER_SHAPE_MODEL, { waitMs: RUN_MS });
  await workbench.chooseOption(chooser, "Run authority", FULL_ACCESS.label);
  return second;
}

/** The database and the files the runtime keeps next to it. */
const besides = (database) =>
  readdirSync(dirname(database), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(basename(database)))
    .map((entry) => join(dirname(database), entry.name));

/** One product of its own per way, so that no way inherits a held run, and its processes. */
class Bench {
  constructor(context, table) {
    this.context = context;
    this.table = table;
    this.held = new Set();
  }

  observe(table) {
    this.table = table;
    this.processes?.observe(table, Date.now());
  }

  /** From here on every new process below the server belongs to the next run; an earlier wait ends. */
  begin() {
    const file = join(this.context.stateDir, "ui.pid");
    const pid = Number(readFileSync(file, "utf8").split(/\r?\n/u)[0]);
    this.processes = new RunProcesses(pid, this.table);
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

  /** As the person stops and starts Keiko; answers which programs of the run outlived the stop. */
  async restart() {
    this.context.stop();
    await sleep(POLL_MS);
    const left = this.left();
    this.context.start();
    return left;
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
  [RELEASE]: async (bench, window) => ({ window, released: await bench.release() }),
  "new-worktree": async (_bench, window, workbench) => {
    await startInWorktree(window, workbench);
    return { window };
  },
  restart: async (bench, window) => {
    const leftAfterStop = await bench.restart();
    return { window: await comeBack(window, bench.context), leftAfterStop };
  },
  "second-window": async (_bench, window, workbench) => ({
    window: await secondWindow(window, workbench),
  }),
  "confirm-in-first": async (_bench, window, workbench) => {
    const confirmed = await confirm(window.page().locator(workbench.WORKBENCH).first());
    return { window, confirmed };
  },
  "second-window-new-worktree": async (_bench, window, workbench) => {
    const second = await secondWindow(window, workbench);
    await workbench.chooseOption(chooserOf(second), "Work in", WORKTREE_SHOWN);
    await sleep(PLACE_MS);
    return { window: second };
  },
};

async function tryStep(bench, way, step, { window, workbench }) {
  if (step === AGAIN) {
    // Only a restart frees a window that refuses everything, and the second break needs a start.
    const answer = await bench.breakAgain(window, workbench, way);
    if (answer.runId !== undefined) return { ...answer, window };
    const { window: again } = await STEPS.restart(bench, window);
    return { ...(await bench.breakAgain(again, workbench, way)), window: again };
  }
  const { window: current, ...facts } = await STEPS[step](bench, window, workbench);
  return { ...facts, ...(await sendNext(current, workbench)), window: current };
}

/** What the person does once the run is over, one step after the other until a message runs. */
async function afterTheRun(bench, way, { window, picture, workbench, holding, others }) {
  const facts = { reportOffered: await reportOffered(window) };
  if (!TERMINAL_STATES.includes(await window.getAttribute("data-state")))
    facts.stoppedAs = await stopRun(window);
  await sleep(way.forMs ?? 0);
  if (!way.unconfirmed) facts.confirmed = await confirm(window);
  bench.release = async () => (await holding)?.release();
  if (way.holds && !way.untilStep) facts.held = await bench.release();
  await picture("confirmed.png");
  facts.leftAfterRun = bench.left();
  if (way.others) Object.assign(facts, await workBeside(bench, { window, workbench, others }));
  else facts.answers = await goOn(bench, way, { window, picture, workbench });
  if (way.untilStep) facts.held = await bench.release();
  return facts;
}

/** Messages until a process of a run had the number of an ended parent of another program. */
async function workBeside(bench, { window, workbench, others }) {
  const met = () => bench.metNumbers(others).length;
  let count = met();
  const answers = [];
  while (count === 0 && answers.length < BESIDE_RUNS) {
    bench.begin();
    answers.push({ step: "same-window", ...(await sendNext(window, workbench)) });
    count = met();
  }
  // The first run may already have met one, and the person's next message has to run all the same.
  if (answers.length === 0)
    answers.push({ step: "same-window", ...(await sendNext(window, workbench)) });
  // Keiko ends what is left of a run at the end of it, so the others are counted after that.
  bench.processes.freeze();
  await until(() => bench.left().length === 0, RETRY_MS, "programs of the run went on");
  await sleep(POLL_MS);
  const table = processTable();
  const lost = [...others.values()].filter((other) => !alive(table, other)).length;
  return { answers, met: count, lost, others: others.size };
}

/** What the person tries one after the other, until a message of theirs ran. */
async function goOn(bench, way, { window, picture, workbench }) {
  const answers = [];
  let current = window;
  for (const step of way.tries ?? ["same-window", "restart"]) {
    const answer = await tryStep(bench, way, step, { window: current, workbench }).catch(
      (error) => ({ outcome: "broke", reason: shortly(error), window: current }),
    );
    current = answer.window;
    answers.push({ step, ...answer, window: undefined });
    await picture(`${step}.png`);
    if (answer.outcome === "ended" && step !== AGAIN) break;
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

async function runBrokenWay(bench, session, way) {
  const others = way.others ? await startOrphans() : undefined;
  try {
    return await breakRunOf(bench, session, way, others);
  } finally {
    if (others !== undefined) endOthers(others);
  }
}

/** A lab program that goes on must not cost the result of its way. */
function endOthers(others) {
  try {
    endOrphans(others, processTable());
  } catch (error) {
    process.stdout.write(`the other programs were not ended: ${shortly(error)}\n`);
  }
}

async function breakRunOf(bench, session, way, others) {
  const { context } = bench;
  const { twin } = context;
  const repository = createProject(context, "broken-run", addCodingProject);
  const from = twin.requests.length;
  const beforeLastAnswer = () => way.ends && twin.delayAcceptedStreamingBy(ANSWER_MS);
  if (way.holds) twin.delayAcceptedStreamingBy(HOLD_MS);
  bench.begin();
  const holding = way.holds ? bench.holdRun(way.several) : undefined;
  holding?.catch(() => undefined);
  const breaks = way.ends === undefined ? Promise.resolve() : bench.breakRun(way.ends);
  breaks.catch(() => undefined);
  let root;
  let changes = [];
  let asked;
  let facts;
  const place = { worktree: true, mode: FULL_ACCESS, inWindow: true };
  const run = await runWay(context, session, place, {
    ...{ repository, text: TASK, budgetMs: RUN_MS },
    plan: (folder) => {
      root = folder;
      return brokenPlan(folder, way, beforeLastAnswer);
    },
    afterwards: async (window, picture, workbench) => {
      asked = twin.requests.slice(from);
      twin.delayAcceptedStreamingBy(0);
      twin.planToolSequence({ next: () => undefined });
      changes = changesOf(root);
      facts = await afterTheRun(bench, way, { window, picture, workbench, holding, others });
    },
  }).finally(async () => {
    twin.delayAcceptedStreamingBy(0);
    bench.cancel();
    // Also after a way that broke, so that no later one meets a held file.
    await (await holding?.catch(() => undefined))?.release();
  });
  const ended = await breaks;
  const { runId, state, told } = run;
  const mistakesMade = asked.filter(({ mistake }) => mistake).length;
  return {
    ...{ runId, state, told, ended, mistakesMade },
    broke:
      (way.ends === undefined || ended !== undefined) &&
      (way.mistake === undefined || mistakesMade > 0) &&
      (!way.holds || facts.held === true),
    changed: changes.every((text) => text !== undefined),
    kept: changesOf(root).every((text, index) => text === changes[index]),
    ...facts,
  };
}

const RECORDED = /^(?:runtime\.|coding-runtime\.(?:run|operation|reap|start|turn)|gateway\.)/u;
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
    recorded.push([line.op, ...words].join(" ").slice(0, 300));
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
    bench.context.start();
    facts = await runBrokenWay(bench, await prepareWorkbench(bench.context), way);
    facts.failureCode = failureCodeOf(bench.context, facts);
    defect = recoveryDefect(way, facts);
  } catch (error) {
    facts = { reason: shortly(error) };
    defect = "not-measured";
  } finally {
    bench.cancel();
    stopQuietly(bench.context);
  }
  const seconds = Math.round((Date.now() - from) / 1_000);
  process.stdout.write(`${JSON.stringify({ way: way.name, defect, seconds, ...facts })}\n`);
  for (const line of recordedLines(bench.context, facts)) process.stdout.write(`  ${line}\n`);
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
    for (const [index, way] of BREAKS[group].entries()) {
      // A short folder, because Windows limits the length of a path.
      bench = new Bench(await context.another(`w${String(index)}`), table);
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
