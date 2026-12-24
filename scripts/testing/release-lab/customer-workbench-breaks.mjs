// The afternoon of the working day (#4936): one break after the other in the same worktree, as a
// person meets them. The model answers uselessly or slowly, a program of the run ends, the browser
// closes and Keiko starts again, each in the middle of a task. After each break the person confirms
// where Keiko asks and works on: first in the same window, then in a second window on the same
// branch, and last after a restart of Keiko. Every change has to stay on disk.
//
// Not measured here: a machine that sleeps and wakes, and one that runs out of memory. A hosted
// runner can do neither, so the record names them as not measured instead of passing over them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { CUSTOMER_SHAPE_MODEL } from "../../lib/customer-shape-litellm-twin.mjs";
import { RunProcesses, watchProcesses } from "./customer-processes.mjs";
import { comeBack, openFromHistory } from "./customer-window.mjs";
import { FULL_ACCESS, until } from "./customer-workbench.mjs";
import {
  changed,
  follow,
  range,
  sendInWindow,
  step,
  task,
  taskPlan,
} from "./customer-workbench-day.mjs";

const HELPER = "keiko-runtime-supervisor.exe";
const RUNTIME = process.platform === "win32" ? "opencode.exe" : "opencode";
// Longer than the lab needs to end a program while the model is asked.
const ANSWER_MS = 40_000;
// Slower than a person likes, faster than any limit of Keiko's.
const SLOW_MS = 90_000;
const WAIT_MS = 240_000;
const BUTTON_MS = 15_000;
const PLACE_MS = 20_000;
const POLL_MS = 3_000;
// More often than Keiko or its runtime asks again for one step.
const LASTING = 12;

/**
 * The breaks of the afternoon, in the order a person meets them: the model's first. `fault` is the
 * model's answer and `at` where it comes, `ends` the program that ends while the model is asked.
 */
export const AFTERNOON = Object.freeze([
  {
    name: "gateway-error-lasting",
    mistake: { fault: "bad-gateway", times: LASTING, at: "changes" },
  },
  { name: "rate-limited-once", mistake: { fault: "rate-limited", times: 1, at: "changes" } },
  { name: "answer-cut-at-check", mistake: { fault: "cut-stream", times: 1, at: "check" } },
  {
    name: "connection-lost-lasting",
    mistake: { fault: "lost-connection", times: LASTING, at: "check" },
  },
  {
    name: "context-too-long",
    mistake: { fault: "context-too-long", times: LASTING, at: "changes" },
  },
  { name: "model-slow", slowMs: SLOW_MS },
  { name: "runtime-ended", ends: RUNTIME },
  { name: "supervisor-ended", ends: HELPER },
  { name: "browser-closed", ends: "browser" },
  { name: "keiko-restarted-mid-run", ends: "keiko" },
]);
const NOT_HERE = ["sleep-and-wake", "memory-short"];

/** The processes of the machine, read every few seconds while the afternoon lasts. */
class Machine {
  constructor(context) {
    this.context = context;
    this.table = [];
    this.watcher = watchProcesses(
      (seen) => {
        this.table = seen;
        this.run?.observe(seen, Date.now());
      },
      () => process.stdout.write("the process table was not readable any more\n"),
    );
  }

  /** From here on every new process below Keiko's server belongs to the next run. */
  begin() {
    const pid = Number(
      readFileSync(join(this.context.stateDir, "ui.pid"), "utf8").split(/\r?\n/u)[0],
    );
    this.run = new RunProcesses(pid, this.table);
  }

  /** The oldest live process of the run by that name: a confined run has two supervisors. */
  oldest(name) {
    const [first] = (this.run?.live(this.table) ?? [])
      .filter((entry) => entry.name.toLowerCase() === name)
      .toSorted((left, right) => (BigInt(left.created) < BigInt(right.created) ? -1 : 1));
    return first;
  }

  end(name) {
    const victim = this.oldest(name);
    this.run?.freeze();
    if (victim === undefined) return undefined;
    process.kill(victim.pid, "SIGKILL");
    return name;
  }

  close() {
    this.watcher.close();
  }
}

/** Whether the run asked its model since `from` and the twin holds the answer back. */
const modelWaits = (twin, from) => twin.requests.slice(from).some(({ delayed }) => delayed);

const ACKNOWLEDGE = { name: "Acknowledge recovery", exact: true };

/** The person confirms the recovery where the window asks for it. */
async function confirm(window) {
  const button = window.getByRole("button", ACKNOWLEDGE).first();
  if (!(await button.isVisible().catch(() => false))) return "not-asked";
  try {
    await button.press("Enter", { timeout: BUTTON_MS });
    await button.waitFor({ state: "hidden", timeout: 2 * BUTTON_MS });
    return "confirmed";
  } catch {
    return "not-accepted";
  }
}

/** The lab's chooser on one of several windows; the open list belongs to the page. */
const chooserOf = (window) => ({
  getByRole: (role, options) =>
    (role === "combobox" ? window : window.page()).getByRole(role, options),
  keyboard: window.page().keyboard,
});

/** A second Workbench window that opens the same task, and so the same branch, from the history. */
async function secondWindow(day) {
  const page = day.window.page();
  const windows = page.locator(day.workbench.WORKBENCH);
  if ((await windows.count()) < 2) {
    await page
      .getByRole("button", { name: "Open another Workbench" })
      .last()
      .click({ timeout: BUTTON_MS });
    await until(async () => (await windows.count()) >= 2, PLACE_MS, "no second window opened");
    await sleep(PLACE_MS);
  }
  const second = windows.last();
  const chooser = chooserOf(second);
  await day.workbench.chooseOption(chooser, "Coding model", CUSTOMER_SHAPE_MODEL, {
    waitMs: WAIT_MS,
  });
  await day.workbench.chooseOption(chooser, "Run authority", FULL_ACCESS.label);
  await openFromHistory(second);
  return second;
}

/** The person's browser closed in the middle of the task; they open Keiko again. */
async function reopenBrowser(day) {
  const old = day.window.page();
  const page = await old.context().newPage();
  await old.close();
  const window = await comeBack({ page: () => page }, day.context);
  await openFromHistory(window);
  return window;
}

async function restartKeiko(day) {
  day.context.stop();
  await sleep(POLL_MS);
  const left = day.machine.run?.live(day.machine.table).map(({ name }) => name.toLowerCase()) ?? [];
  day.context.start();
  day.window = await comeBack(day.window, day.context);
  return left;
}

/** The task that breaks, sent in the window, with the break made while the model is asked. */
async function brokenTask(day, brk, tag, modules) {
  const { twin } = day.context;
  try {
    return await breakTask(day, brk, tag, modules);
  } finally {
    // Also after a break that failed, so that the next one meets a model without a delay.
    twin.delayAcceptedStreamingBy(0);
    twin.planToolSequence({ next: () => undefined });
  }
}

async function breakTask(day, brk, tag, modules) {
  const { twin } = day.context;
  const from = twin.requests.length;
  const hold = brk.ends !== undefined;
  const plan = taskPlan(tag, modules, {
    mistake: brk.mistake,
    beforeCheck: hold ? () => twin.delayAcceptedStreamingBy(ANSWER_MS) : undefined,
  });
  if (brk.slowMs) twin.delayAcceptedStreamingBy(brk.slowMs);
  twin.planToolSequence(plan);
  day.machine.begin();
  const page = day.window.page();
  const text = `Finish the module ${String(modules[0])} and run the tests.`;
  const sent = await sendInWindow(page, day.window, text);
  const facts = { ...sent, plan };
  if (sent.runId === undefined) return facts;
  if (hold) {
    await until(
      () => modelWaits(twin, from),
      WAIT_MS,
      "the run never asked its model for the check",
    );
    facts.ended = await endIt(day, brk.ends);
  }
  // A run whose browser closed goes on; one whose Keiko started again has to say how it ended.
  const { snapshot } = await follow(day.window.page(), day.window, sent.runId, day.workbench);
  Object.assign(facts, { state: snapshot.state, failure: snapshot.failureCode });
  if (hold && facts.ended === undefined) facts.measured = false;
  if (brk.mistake && !twin.requests.slice(from).some(({ mistake }) => mistake))
    facts.measured = false;
  return facts;
}

async function endIt(day, ends) {
  if (ends === "browser") {
    day.window = await reopenBrowser(day);
    return "browser";
  }
  if (ends === "keiko") {
    const left = await restartKeiko(day);
    return `keiko${left.length > 0 ? ` (left: ${left.join(", ")})` : ""}`;
  }
  return day.machine.end(ends);
}

/** What the person does after a break, one after the other until a message runs. */
const TRIES = [
  ["same-window", async () => undefined],
  [
    "second-window-same-branch",
    async (day) => {
      day.window = await secondWindow(day);
    },
  ],
  [
    "after-restart",
    async (day) => {
      await restartKeiko(day);
    },
  ],
];

/** One break of the afternoon and the person's way back to work. */
async function oneBreak(day, brk, index) {
  // The morning ended at module 40; each break has a module of its own.
  const first = 41 + index;
  const tag = `x${String(index)}`;
  const broken = await step(day, `break-${brk.name}`, async () => {
    const facts = await brokenTask(day, brk, tag, [first]);
    const { plan, ...shown } = facts;
    return {
      ...shown,
      tools: plan.tools,
      results: plan.results,
      changed: `${String(changed(day.root, tag, [first]))}/1`,
      confirmed: await confirm(day.window),
    };
  });
  const before = changed(day.root, tag, [first]);
  for (const [name, prepare] of TRIES) {
    const record = await step(day, `after-${brk.name}-${name}`, async () => {
      await prepare(day);
      const confirmed = await confirm(day.window);
      const next = await nextMessage(day, `${tag}n${name.length}`);
      return { confirmed, ...next, kept: changed(day.root, tag, [first]) === before };
    });
    if (record.state === "succeeded") break;
  }
  return broken;
}

/** The next message after a break: the project's tests, nothing changed. */
async function nextMessage(day, tag) {
  const plan = taskPlan(tag, []);
  day.context.twin.planToolSequence(plan);
  const sent = await sendInWindow(
    day.window.page(),
    day.window,
    "Reply briefly and run the tests.",
  );
  if (sent.runId === undefined) return sent;
  const { snapshot } = await follow(day.window.page(), day.window, sent.runId, day.workbench);
  return { ...sent, state: snapshot.state, failure: snapshot.failureCode };
}

/** The afternoon: every break in the same worktree as the morning's tasks. */
export async function breaksInARow(day) {
  day.machine = new Machine(day.context);
  try {
    await until(
      () => day.machine.table.length > 0,
      BUTTON_MS,
      "the process table stayed unreadable",
    );
    for (const [index, brk] of AFTERNOON.entries()) {
      // Only Windows has the helper; elsewhere there is nothing to end.
      if (brk.ends === HELPER && process.platform !== "win32") {
        day.records.push({ step: `break-${brk.name}`, outsideThisLab: true });
      } else await oneBreak(day, brk, index);
    }
  } finally {
    day.machine.close();
  }
  for (const name of NOT_HERE) day.records.push({ step: `break-${name}`, outsideThisLab: true });
  // A last task after all of it, as the person ends the day.
  await task(day, "evening-task", {
    text: "Finish the modules 51 to 56 and run the tests.",
    plan: taskPlan("z", range(51, 6)),
  });
}
