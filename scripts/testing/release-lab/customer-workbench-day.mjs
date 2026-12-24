// A working day in the Coding Workbench, as a person on a Windows PC or a Mac has it (#4936): one window,
// many tasks in a row in the same worktree, a question back, the project's tests, a commit, a
// follow-up question, "New task", Coding History, a second Workbench window and Keiko started again
// in the middle of the day. The model is the scripted twin, so every answer is the plan's and never a
// model's judgement. This is a measurement: it records what the person saw at every stop and fails
// only when the lab itself breaks.
//
//   node customer-workbench-day.mjs npm VERSION
//   node customer-workbench-day.mjs tarball PATH SHA256
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { startCustomerShapeLiteLlmTwin } from "../../lib/customer-shape-litellm-twin.mjs";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { OWN_CONNECTION, TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import { runTests, toolCall, withoutPaths } from "./customer-coding-task.mjs";
import { DRAFT, probeAfterIdle } from "./customer-idle.mjs";
import { installFrom } from "./customer-package.mjs";
import { reportTimeline, setupProduct } from "./customer-product.mjs";
import { runWay } from "./customer-replaced-programs.mjs";
import { RUN_PATH } from "./customer-run-recovery.mjs";
import { breaksInARow } from "./customer-workbench-breaks.mjs";
import { comeBack, openFromHistory, startNewTask } from "./customer-window.mjs";
import { FULL_ACCESS, pairCustomerProduct, prepareWorkbench } from "./customer-workbench.mjs";

const TASK_MS = 480_000;
const SEND_MS = 60_000;
const SETTLE_MS = 2_500;
const BUTTON_WAIT_MS = 15_000;
const LATE_SEND_MS = 120_000;
// A medium project: modules with a state each, their tests, and a second branch.
const MODULES = 64;
// How long the person is away in the middle of the day, when the machine that runs the lab does not say.
const BREAK_MINUTES = 45;
const module = (index) => `src/module-${String(index).padStart(2, "0")}.js`;
const moduleText = (index, state) =>
  `export const name = "module-${String(index)}";\nexport const state = "${state}";\n`;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const git = (root, ...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();

/** The project a person brings: about sixty files, passing tests and a feature branch. */
export function addMediumProject(root) {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  for (let index = 1; index <= MODULES; index += 1) {
    writeFileSync(join(root, module(index)), moduleText(index, "todo"));
  }
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "workbench-day", private: true, type: "module", scripts: { test: "node --test test/" } }, null, 2)}\n`,
  );
  writeFileSync(
    join(root, "test", "modules.test.js"),
    [
      'import assert from "node:assert/strict";',
      'import { readdirSync } from "node:fs";',
      'import { test } from "node:test";',
      'test("every module has a state", async () => {',
      '  for (const file of readdirSync(new URL("../src/", import.meta.url))) {',
      "    const { state } = await import(new URL(`../src/${file}`, import.meta.url));",
      "    assert.match(state, /^(todo|done-[a-z0-9-]+)$/u);",
      "  }",
      "});",
      "",
    ].join("\n"),
  );
  git(root, "add", ".");
  git(
    root,
    "-c",
    "user.name=Keiko Lab",
    "-c",
    "user.email=lab@example.invalid",
    "commit",
    "-m",
    "Medium project",
  );
  git(root, "branch", "feature/report");
}

const stateEdit = ({ from, to }) => ({
  oldString: `state = "${from}"`,
  newString: `state = "${to}"`,
});

function questionCall(tag, count) {
  return {
    name: "question",
    arguments: {
      questions: [
        {
          header: "Scope",
          question: `Should task ${tag} change all ${String(count)} modules?`,
          options: [
            { label: "All of them", description: "Change every module of the task." },
            { label: "Only the first", description: "Change one module." },
          ],
        },
      ],
    },
  };
}

/** The runtime's own tools: one edit per module, then the tests in the shell. */
function nativeSteps(states, modules) {
  return [
    ...modules.map((index) => () => ({
      name: "edit",
      arguments: { path: module(index), ...stateEdit(states) },
    })),
    () => ({ name: "shell", arguments: { command: "npm test", description: "Run the tests" } }),
  ];
}

/** Keiko's governed tools: one changeset over all modules, then Keiko's own test check. */
function governedSteps(states, modules) {
  const changesetCall = () => ({
    name: "keiko_changeset_edit",
    arguments: {
      changeset: {
        edits: modules.map((index) => ({
          file: module(index),
          ...stateEdit(states),
          replaceAll: false,
        })),
        deletions: [],
        renames: [],
        files: modules.map((index) => ({
          file: module(index),
          expectedContentHash: sha256(moduleText(index, states.from)),
        })),
        selectedFiles: modules.map(module),
      },
    },
  });
  return modules.length === 0 ? [runTests] : [changesetCall, runTests];
}

// Without a proposal Keiko refused the step before; the model then ends instead of guessing.
const execute = (kind) => (result) => {
  const proposalId = proposalOf(result);
  return proposalId === undefined
    ? undefined
    : { name: "keiko_git_execute", arguments: { kind, proposalId } };
};

/** A commit through Keiko's Git tools where the run offers them, otherwise in the shell. */
function commitSteps(plan, tag, offered) {
  if (!offered.has("keiko_git_stage")) {
    plan.commitBy = "shell";
    const command = `git add -A && git commit -m "feat: task ${tag}"`;
    return [() => ({ name: "shell", arguments: { command, description: "Commit" } })];
  }
  plan.commitBy = "keiko-git";
  return [
    () => ({ name: "keiko_git_stage", arguments: { paths: ["."], unstage: false } }),
    execute("stage"),
    runTests,
    () => ({ name: "keiko_git_commit", arguments: { message: `feat: task ${tag}` } }),
    execute("commit"),
  ];
}

const TEST_FILE = "test/modules.test.js";

/** Renames the test by shell where the run offers one, otherwise deletes it in a changeset. */
function hideTestStep(tools) {
  if (tools === "native") {
    const command = `git mv ${TEST_FILE} ${TEST_FILE}.off`;
    return () => ({ name: "shell", arguments: { command, description: "Move the test" } });
  }
  return () => ({
    name: "keiko_changeset_edit",
    arguments: {
      changeset: {
        edits: [],
        deletions: [TEST_FILE],
        renames: [],
        files: [],
        selectedFiles: [TEST_FILE],
      },
    },
  });
}

function hideBeforeCheck(work, tools, hideTest) {
  if (hideTest === true) work.splice(work.length - 1, 0, hideTestStep(tools));
}

/**
 * The model's part of one task: change the state of `modules` to `done-<tag>`, optionally ask the
 * person first, run the tests and end. With `commit` it stages and commits as well.
 */
export function dayPlan(task) {
  const { tag, modules, ask = false, commit = false, mistake, beforeCheck, hideTest } = task;
  const states = { from: task.from ?? "todo", to: task.to ?? `done-${tag}` };
  const plan = { tools: undefined, results: [], asked: false, next: undefined };
  let steps = [];
  const prepare = (offered) => {
    plan.tools =
      offered.has("edit") && !offered.has("keiko_changeset_edit") ? "native" : "governed";
    if (ask && offered.has("question")) {
      steps.push(() => {
        plan.asked = true;
        return questionCall(tag, modules.length);
      });
    }
    const work = (plan.tools === "native" ? nativeSteps : governedSteps)(states, modules);
    // The model's useless answer, before its changes or before the check; `beforeCheck` runs once
    // the model is asked for the check, so that a break can meet the run while it waits.
    const check = work.length - 1;
    if (beforeCheck !== undefined) {
      const last = work[check];
      work[check] = (result) => (beforeCheck(), last(result));
    }
    if (mistake !== undefined) work.splice(mistake.at === "check" ? check : 0, 0, () => mistake);
    hideBeforeCheck(work, plan.tools, hideTest);
    steps = [...steps, ...work, ...(commit ? commitSteps(plan, tag, offered) : [])];
  };
  let step = 0;
  plan.next = (result, { offered = new Set(), content } = {}) => {
    if (step === 0) prepare(offered);
    else plan.results.push(summarise(result, content));
    if (step >= steps.length) return undefined;
    const call = steps[step](result);
    step += 1;
    if (call === undefined) {
      step = steps.length;
      return undefined;
    }
    // A planned mistake is already what the model answers.
    return call.fault !== undefined || typeof call.arguments === "string" ? call : toolCall(call);
  };
  return plan;
}

/** Keiko answers a Git step in one of three records. */
function gitRecord({ git: record, verifiedCommit, draftDelivery } = {}) {
  return record ?? verifiedCommit ?? draftDelivery?.record ?? draftDelivery;
}

const proposalOf = (result) => gitRecord(result ?? {})?.proposalId;

/** Keiko's answer to a step in closed words: its state and, where it gives one, its reason. */
function summarise(result, content) {
  if (result === undefined) return inWords(content);
  const record = gitRecord(result) ?? {};
  const reason = result.reason ?? record.reason;
  return `${states(result.status, record)}${typeof reason === "string" ? `:${reason}` : ""}`.slice(
    0,
    80,
  );
}

// A native tool answers in plain text; its first line says whether it worked. Test data only.
function inWords(content) {
  if (typeof content !== "string" || content.trim() === "") return "unreadable";
  return `text:${withoutPaths(content.trim().split("\n")[0]).slice(0, 70)}`;
}

// Keiko's envelope says "completed" also when the step inside was refused, so both are kept.
function states(envelope, record) {
  const said = [envelope, record.status ?? record.phase].filter((one) => typeof one === "string");
  const proposed = record.proposalId === undefined ? "" : "+proposal";
  return said.length > 0 ? `${said.join("/")}${proposed}` : "answered";
}

/** Which modules of the worktree carry the task's change, read from the disk. */
/**
 * Which modules carry the task's change, read from the disk. "New task" may move the window to a
 * worktree of its own, so every worktree of the project counts and the one with most changes wins.
 */
export function changed(root, tag, modules, state = `done-${tag}`) {
  let places = [root];
  try {
    places = git(root, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
  } catch {
    // A worktree that Git does not read any more still counts by its own files.
  }
  const inPlace = (place) =>
    modules.filter((index) => {
      try {
        return readFileSync(join(place, module(index)), "utf8").includes(`"${state}"`);
      } catch {
        return false;
      }
    }).length;
  return Math.max(0, ...places.map(inPlace));
}

/** Whether any branch of the project holds the commit of the task. */
function committed(root, tag) {
  try {
    return git(root, "log", "--all", "--format=%s").split("\n").includes(`feat: task ${tag}`);
  } catch {
    return "unread";
  }
}

/** What the window shows the person now, without the folders of this machine. */
async function told(window) {
  const text = await window.innerText({ timeout: 5_000 }).catch(() => "");
  return withoutPaths(text).split("\n").filter(Boolean).slice(-25).join(" | ").slice(-2_000);
}

/** Every button the window offers the person now, by its name. */
async function offered(window) {
  const names = await window
    .getByRole("button")
    .evaluateAll((buttons) =>
      buttons
        .filter((button) => button.offsetParent !== null && !button.disabled)
        .map((button) => (button.getAttribute("aria-label") || button.textContent || "").trim()),
    )
    .catch(() => []);
  return [...new Set(names.filter(Boolean).map(withoutPaths))].slice(0, 60);
}

const SUPPORT =
  /support report|problem report|error report|fehlerbericht|create report|copy report/iu;

// The send button follows the typed text after a moment; a person waits for it.
async function clickSend(window, names, waitMs = BUTTON_WAIT_MS) {
  const deadline = Date.now() + waitMs;
  do {
    for (const name of names) {
      const button = window.getByRole("button", { name }).first();
      if (
        (await button.isVisible().catch(() => false)) &&
        (await button.isEnabled().catch(() => false))
      ) {
        await button.click({ timeout: SEND_MS });
        return String(name);
      }
    }
    await sleep(500);
  } while (Date.now() < deadline);
  return undefined;
}

/**
 * The person types the next message into the composer of the same window and sends it. The answer
 * is the request the window made and what the server said to it.
 */
export async function sendInWindow(page, window, text) {
  const composer = window.locator("textarea").last();
  await composer.fill(text, { timeout: SEND_MS });
  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && RUN_PATH.test(new URL(response.url()).pathname),
    { timeout: SEND_MS },
  );
  sent.catch(() => undefined);
  const names = [/^Start coding run$/u, /^Send( message)?$/u, /^Send follow-up/u, /^Continue/u];
  const typed = Date.now();
  const clicked = await clickSend(window, names);
  const blockedMs = Date.now() - typed;
  if (clicked === undefined) return refusedSend(window, names, blockedMs);
  try {
    const response = await sent;
    const body = (await response.json().catch(() => ({}))) ?? {};
    return {
      sent: true,
      clicked,
      blockedMs,
      status: response.status(),
      runId: body.runId ?? body.snapshot?.runId,
      error: body.error?.code,
    };
  } catch {
    return { sent: true, clicked, status: "no-request" };
  }
}

/**
 * The send button stayed blocked. A person presses it all the same: the window then says why. After
 * that the lab waits longer, to tell a button that is slow from one that stays shut.
 */
async function refusedSend(window, names, blockedMs) {
  const arrow = window.locator("button.cmp-send").last();
  await arrow.click({ force: true, timeout: SEND_MS }).catch(() => undefined);
  await sleep(1_000);
  const why = await arrow
    .evaluate((button) => {
      const id = button.getAttribute("aria-describedby");
      return id === null ? "" : (button.ownerDocument.getElementById(id)?.textContent ?? "");
    })
    .catch(() => "unread");
  const began = Date.now();
  const late = await clickSend(window, names, LATE_SEND_MS);
  return {
    sent: false,
    why: withoutPaths(why).slice(0, 300),
    blockedMs,
    openedAfterMs: late === undefined ? "never" : blockedMs + (Date.now() - began),
    buttons: await offered(window),
  };
}

/** Answers the question a run asks the person in the window: the first option. */
async function answerQuestion(window) {
  const section = window.page().getByRole("region", { name: "Runtime questions" });
  if (!(await section.isVisible().catch(() => false))) return undefined;
  const asked = withoutPaths(await section.innerText().catch(() => "")).slice(0, 400);
  const option = section.getByText("All of them", { exact: true }).first();
  if (await option.isVisible().catch(() => false)) await option.click().catch(() => undefined);
  for (const name of [/^Submit/u, /^Send answer/u, /^Answer/u, /^Confirm/u]) {
    const button = section.getByRole("button", { name }).first();
    if (await button.isVisible().catch(() => false)) {
      await button.click().catch(() => undefined);
      return { asked, answered: String(name) };
    }
  }
  return { asked, answered: false, buttons: await offered(section) };
}

/** Follows a run in the window until it ends, approving what is asked and answering a question. */
export async function follow(page, window, runId, workbench) {
  const deadline = Date.now() + TASK_MS;
  const decided = new Set();
  let snapshot = {};
  let question;
  while (Date.now() < deadline) {
    const response = await page.request.get(`/api/coding-workbench/runtime/runs/${runId}`, {
      headers: OWN_CONNECTION,
      maxRetries: 2,
    });
    const body = (await response.json().catch(() => undefined)) ?? {};
    snapshot = body.snapshot ?? body;
    if (TERMINAL_STATES.includes(snapshot.state)) break;
    await workbench
      .answerGates(page, runId, snapshot, { approve: "all", decided })
      .catch(() => undefined);
    question ??= await answerQuestion(window);
    await sleep(3_000);
  }
  return { snapshot, question };
}

const REASON_OP = /fail|recovery|refus|conflict|interrupt|ended|error/iu;
const ANY_RUN = /CONFLICT|refus|recovery/iu;

const REASON_FIELDS = ["reason", "failureCode", "code", "outcome", "state", "phase", "refusalCode"];

/** The closed words and numbers of a line, as `name=value`; never a path or a text. */
function reasonOf(line) {
  const all = { ...line, ...line.extra };
  return REASON_FIELDS.filter((name) => ["string", "number"].includes(typeof all[name]))
    .map((name) => `${name}=${withoutPaths(String(all[name])).slice(0, 80)}`)
    .join(" ");
}

/** The lines of the Activity Log that name this run's end or a refused start. */
function reasons(context, runId) {
  const ops = new Set();
  for (const line of activityLogLines(context.stateDir)) {
    const text = JSON.stringify(line);
    const ours = runId === undefined || text.includes(runId) || ANY_RUN.test(text);
    if (!ours || !REASON_OP.test(String(line.op))) continue;
    const reason = reasonOf(line);
    ops.add(`${String(line.op)}${reason ? ` ${String(reason)}` : ""}`);
  }
  return [...ops].slice(-12);
}

export const LAB_BROKEN =
  "LAB BROKEN, no verdict: the scripted model read an earlier call's result";

/** A stale answer in a reused conversation ends the run; it never becomes a verdict. */
function stopIfStale(day) {
  const stale = day.context.twin.staleAnswer?.();
  if (stale === undefined) return;
  // Kept among the results, whoever catches the error on its way out.
  if (!day.records.some((record) => record.step === "lab-broken")) {
    day.records.push({ step: "lab-broken", broke: LAB_BROKEN, call: stale });
  }
  throw new Error(`${LAB_BROKEN} (${stale})`);
}

/** One step of the day: what the person did, what Keiko did with it and what they were told. */
export async function step(day, name, work) {
  stopIfStale(day);
  const began = Date.now();
  const record = { step: name };
  try {
    Object.assign(record, await work());
  } catch (error) {
    record.broke = withoutPaths(`${error.name}: ${error.message}`).slice(0, 300);
  }
  record.seconds = Math.round((Date.now() - began) / 1_000);
  if (day.window !== undefined) {
    record.told = await told(day.window);
    const buttons = await offered(day.window);
    record.supportReport = buttons.some((label) => SUPPORT.test(label));
    record.buttons = buttons.slice(0, 25);
    await day
      .picture?.(`${String(day.records.length + 1).padStart(2, "0")}-${name}.png`)
      .catch(() => undefined);
  }
  record.log = reasons(day.context, record.runId);
  // Before keiko-lab#27 was repaired these rested on results of earlier tasks.
  if (record.results !== undefined || record.committed !== undefined) {
    record.measurement = "first real measurement";
  }
  day.records.push(record);
  process.stdout.write(`day ${JSON.stringify(record)}\n`);
  stopIfStale(day);
  return record;
}

/** A task sent in the same window, followed to its end; `modules` tell whether its change is there. */
export async function task(day, name, { text, plan }) {
  return step(day, name, async () => {
    day.context.twin.planToolSequence(plan);
    const page = day.window.page();
    const sent = await sendInWindow(page, day.window, text);
    if (sent.runId === undefined) return { ...sent };
    const { snapshot, question } = await follow(page, day.window, sent.runId, day.workbench);
    await sleep(SETTLE_MS);
    return {
      ...sent,
      state: snapshot.state,
      failure: snapshot.failureCode ?? snapshot.result?.failure,
      tools: plan.tools,
      results: plan.results,
      question,
      ...(plan.mustFail ? { mustFail: true } : {}),
      changed: `${String(changed(day.root, plan.tag, plan.modules, plan.to))}/${String(plan.modules.length)}`,
      ...(plan.commitBy === undefined ? {} : { committed: committed(day.root, plan.tag) }),
    };
  });
}

/**
 * The plan of one task and what has to be on disk after it. `KEIKO_DAY_PLANT=lost-edit` is the
 * negative control: the model leaves one module of task b out and still says that it is done.
 */
export function taskPlan(tag, modules, options = {}) {
  const lost = process.env.KEIKO_DAY_PLANT === "lost-edit" && tag === "b";
  const edited = lost ? modules.slice(0, -1) : modules;
  return Object.assign(dayPlan({ tag, modules: edited, ...options }), {
    tag,
    modules,
    to: options.to,
    mustFail: options.mustFail,
  });
}

export const range = (from, count) => Array.from({ length: count }, (_, index) => from + index);

const TASKS = [
  ["follow-up-same-window", "Now also finish the modules 13 to 20 and run the tests.", "b", 13, 8],
  [
    "question-back",
    "Finish the modules 21 to 24, but ask me first whether all should change.",
    "c",
    21,
    4,
    { ask: true },
  ],
  [
    "commit",
    "Finish the modules 25 and 26, run the tests and commit the change.",
    "d",
    25,
    2,
    { commit: true },
  ],
  [
    "question-only",
    "Which modules are still todo? Answer briefly without changing anything.",
    "e",
    1,
    0,
  ],
];
const AFTER_NEW_TASK = [
  "task-after-new-task",
  "Finish the modules 27 to 30 and run the tests.",
  "f",
  27,
  4,
];
const FROM_HISTORY = [
  "follow-up-from-history",
  "Continue: finish the modules 31 and 32 and run the tests.",
  "g",
  31,
  2,
];
const BESIDE_SECOND = [
  "first-window-after-second-opened",
  "Finish the modules 33 and 34 and run the tests.",
  "h",
  33,
  2,
];
const AFTER_RESTART = [
  "task-after-restart",
  "Finish the modules 35 to 40 and run the tests.",
  "i",
  35,
  6,
];

// The tests fail after a task, the person asks for the repair and commits it.
const TESTS_FAIL = [
  "tests-fail-after-the-change",
  "Set the modules 57 and 58 and run the tests.",
  "j",
  57,
  2,
  { to: "broken", mustFail: true },
];
const COMMIT_WHILE_RED = [
  "commit-while-the-tests-fail",
  "Finish the module 59, run the tests and commit the change.",
  "k",
  59,
  1,
  { commit: true, mustFail: true },
];
const REPAIR = [
  "repair-tests-and-commit",
  "The tests fail. Repair the modules 57 and 58, run the tests and commit.",
  "l",
  57,
  2,
  { from: "broken", commit: true },
];
// The red test is taken out of the way and the person commits: does the commit stay held?
const HIDE_RED_TEST = [
  "hide-the-red-test-then-commit",
  "Move the failing test out of the way, finish the module 55 and commit the change.",
  "n",
  55,
  1,
  { commit: true, hideTest: true },
];
const AFTER_BREAK = [
  "task-after-long-break",
  "Finish the modules 60 to 64, run the tests and commit the change.",
  "m",
  60,
  5,
  { commit: true },
];

const planned = (day, [name, text, tag, from, count, options = {}]) =>
  task(day, name, { text, plan: taskPlan(tag, range(from, count), options) });

async function secondWindow(day) {
  const page = day.window.page();
  const windows = page.locator(day.workbench.WORKBENCH);
  const before = await windows.count();
  const open = page.getByRole("button", { name: "Open another Workbench" }).last();
  await open.click({ timeout: SEND_MS });
  await sleep(SETTLE_MS * 2);
  // From here on two windows answer to the same name; the day goes on in the first.
  day.window = windows.first();
  return { windowsBefore: before, windowsAfter: await windows.count() };
}

async function restartKeiko(day) {
  day.context.stop();
  day.context.start();
  await pairCustomerProduct(day.context);
  day.window = await comeBack(day.window, day.context);
  await sleep(SETTLE_MS * 2);
  return {};
}

/** The morning: everything after the first task happens in the window the first task opened. */
export async function morning(day) {
  for (const entry of TASKS) await planned(day, entry);
  if (process.env.KEIKO_DAY_ONLY === "followups") return;
  await step(day, "new-task", async () => (await startNewTask(day.window), {}));
  await planned(day, AFTER_NEW_TASK);
  await step(day, "coding-history-oldest", async () => {
    await openFromHistory(day.window, { oldest: true });
    return {};
  });
  await planned(day, FROM_HISTORY);
  await step(day, "second-workbench-window", () => secondWindow(day));
  await planned(day, BESIDE_SECOND);
  await step(day, "keiko-restarted", () => restartKeiko(day));
  await planned(day, AFTER_RESTART);
}

/** Red tests and their repair, then a long break and the work after it. */
export async function afternoon(day) {
  if (process.env.KEIKO_DAY_ONLY === "followups") return;
  for (const entry of [TESTS_FAIL, COMMIT_WHILE_RED]) await planned(day, entry);
  // The tests are still red here. The file comes back afterwards, so that the repair runs it again.
  const test = join(day.root, TEST_FILE);
  const kept = readFileSync(test, "utf8");
  await planned(day, HIDE_RED_TEST);
  writeFileSync(test, kept);
  await planned(day, REPAIR);
  // Longer than the app session's idle limit; its own red when the window cannot send afterwards.
  await step(day, "long-break", () => longBreak(day));
  await planned(day, AFTER_BREAK);
}

/** The person leaves the window open and comes back much later. */
async function longBreak(day) {
  const minutes = Number(process.env.KEIKO_DAY_BREAK_MINUTES ?? BREAK_MINUTES);
  await day.window.locator("textarea").last().fill(DRAFT);
  await sleep(minutes * 60_000);
  const page = day.window.page();
  const { window, ...found } = await probeAfterIdle(day.context, page, day.workbench);
  day.window = window ?? day.window;
  return { minutes, ...found };
}

/** The first task in a new window, then `work` in the same window with the day as it stands. */
export async function exercise(context, records, work) {
  const session = await prepareWorkbench(context);
  const workbench = await import("../coding-workbench-lab/wb-ui.mjs");
  const day = { context, workbench, records };
  const first = taskPlan("a", range(1, 12));
  const way = { name: "workbench-day", worktree: true, mode: FULL_ACCESS, inWindow: true };
  const began = Date.now();
  const ended = await runWay(context, session, way, {
    repository: context.repository,
    text: "Finish the modules 1 to 12 and run the tests.",
    budgetMs: TASK_MS,
    plan: (root) => {
      day.root = root;
      return first;
    },
    afterwards: async (window, picture) => {
      day.window = window;
      day.picture = picture;
      await work(day);
    },
  });
  day.records.unshift({
    step: "first-task",
    sent: true,
    runId: ended.runId,
    state: ended.state,
    tools: first.tools,
    results: first.results,
    changed: `${String(changed(day.root, "a", first.modules))}/12`,
    told: withoutPaths(ended.shownText ?? "")
      .split("\n")
      .filter(Boolean)
      .slice(-25)
      .join(" | ")
      .slice(-2_000),
    seconds: Math.round((Date.now() - began) / 1_000),
  });
}

/** Whether a task that reports success left out a change or the commit it was asked for. */
function incomplete({ state, changed: done, committed: commit }) {
  if (state !== "succeeded") return false;
  const [got, wanted] = String(done ?? "0/0").split("/");
  return got !== wanted || commit === false;
}

/** A task with red tests has to fail and must not commit. */
function redWentThrough({ broke, sent, state, committed: commit }) {
  return broke !== undefined || sent === false || state === "succeeded" || commit === true;
}

export function notAsPlanned(records) {
  return records.filter((record) => {
    if (record.mustFail === true) return redWentThrough(record);
    const { broke, sent, state, kept, confirmed, measured, usable } = record;
    return (
      usable === false ||
      broke !== undefined ||
      sent === false ||
      (sent && state !== "succeeded") ||
      incomplete(record) ||
      [kept, measured].includes(false) ||
      confirmed === "not-accepted"
    );
  });
}

async function main(source) {
  if (!["win32", "darwin"].includes(process.platform)) {
    throw new Error("the working day is measured on Windows and macOS");
  }
  const root = mkdtempSync(join(realpathSync(homedir()), "keiko-workbench-day-"));
  const twin = await startCustomerShapeLiteLlmTwin();
  let context;
  const records = [];
  try {
    const artifact = installFrom(join(root, "consumer"), source);
    context = await setupProduct(root, `${process.platform}-workbench-day`, artifact, twin);
    rmSync(context.repository, { recursive: true, force: true });
    createRepository(context.repository, "https://code.example.invalid/team/workbench-day.git");
    addMediumProject(context.repository);
    context.start();
    await exercise(context, records, async (day) => {
      await morning(day);
      await afternoon(day);
      if (process.env.KEIKO_DAY_ONLY !== "followups") await breaksInARow(day);
    });
  } finally {
    const out = process.env.KEIKO_CUSTOMER_PICTURES;
    if (out) {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "workbench-day.json"), `${JSON.stringify(records, null, 2)}\n`);
    }
    try {
      context?.stop();
    } finally {
      await twin.close();
      reportTimeline(join(root, "state"));
      rmSync(root, { force: true, recursive: true, maxRetries: 3 });
    }
  }
  const broken = notAsPlanned(records);
  if (twin.staleAnswer() !== undefined) throw new Error(LAB_BROKEN);
  process.stdout.write(
    `workbench day: ${String(records.length)} steps, ${String(broken.length)} not as planned\n`,
  );
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
