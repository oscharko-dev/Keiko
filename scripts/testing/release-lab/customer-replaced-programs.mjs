// A machine whose protection starts its own message program in place of one of ours, or refuses the
// start. Measured per phase: how long a person waits, and how often each of our programs was tried,
// because every try can put one more window in front of that person.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { CUSTOMER_SHAPE_MODEL } from "../../lib/customer-shape-litellm-twin.mjs";
import { TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import {
  addCodingProject,
  addMavenProject,
  addTellingProject,
  CODING_TASK,
  codingTaskPlan,
  codingTaskVerdict,
  searchDefect,
  searchPlan,
  singleCheckDefect,
  singleCheckPlan,
  TESTS_RAN,
  withoutPaths,
} from "./customer-coding-task.mjs";
import { watchProcesses } from "./customer-processes.mjs";
import { quarantinedVerdict, startQuarantine } from "./customer-quarantine.mjs";
import { runInWindow } from "./customer-window.mjs";
import {
  admitted,
  ASK_FIRST,
  FULL_ACCESS,
  observeRun,
  ownMavenWorks,
  pairCustomerProduct,
  prepareWorkbench,
  reportEditPath,
  RUNS,
  selectRepository,
  selectWorktree,
  startSimpleRun,
  startWorkbench,
  trustWhenAsked,
  until,
  watchRun,
} from "./customer-workbench.mjs";

// Together below the time of the whole account script, so a stalled phase hides no later one.
const FIRST_TASK_MS = 240_000;
const CODING_TASK_MS = 360_000;
const SETTLE_MS = 30_000;
const CONSENT_MS = 120_000;
const NO_TOOL = { next: () => undefined };

/** One line per start: time, program, and `started`, or `ended` when the stand-in left on its own. */
export function attemptsIn(text) {
  return text.split(/\r?\n/u).flatMap((line) => {
    const [at, event, program] = line.split(" ");
    if (event !== "started" || program === undefined) return [];
    return [{ at: Date.parse(at), program: program.toLowerCase() }];
  });
}

export function countByProgram(attempts) {
  const counts = {};
  for (const { program } of attempts) counts[program] = (counts[program] ?? 0) + 1;
  return counts;
}

function readAttempts() {
  try {
    return attemptsIn(readFileSync(process.env.KEIKO_CUSTOMER_ATTEMPTS, "utf8"));
  } catch {
    return []; // Nothing was replaced, or nothing has started yet.
  }
}

const RUNTIME = "opencode.exe";

/** By which programs the coding runtime was started, outermost first, as the process table shows it. */
export function runtimeChains(table) {
  const byPid = new Map(table.map((entry) => [entry.pid, entry]));
  return table
    .filter(({ name }) => name.toLowerCase() === RUNTIME)
    .map((runtime) => {
      const chain = [];
      for (let entry = runtime; entry !== undefined && chain.length < 4;) {
        chain.unshift(entry.name.toLowerCase());
        entry = byPid.get(entry.parent);
      }
      return chain.join(" > ");
    });
}

/** What the process table showed during a phase: the ways to the runtime, and how many ran at once. */
const seen = { chains: new Set(), atOnce: 0 };

function noteRuntimes(table) {
  const chains = runtimeChains(table);
  for (const chain of chains) seen.chains.add(chain);
  seen.atOnce = Math.max(seen.atOnce, chains.length);
}

/** Runs one phase and prints what it cost; the times also place the refusals Windows recorded. */
async function phase(name, run) {
  const before = readAttempts().length;
  const from = new Date();
  seen.chains.clear();
  seen.atOnce = 0;
  let answer;
  try {
    answer = await run();
  } catch (error) {
    answer = { broke: withoutPaths(`${error.name} ${error.message.split("\n")[0]}`).slice(0, 300) };
  }
  const to = new Date();
  const facts = {
    phase: name,
    from: from.toISOString(),
    to: to.toISOString(),
    seconds: Math.round((to - from) / 1_000),
    attempts: countByProgram(readAttempts().slice(before)),
    runtime: [...seen.chains],
    runtimesAtOnce: seen.atOnce,
    verdict: answer?.verdict ?? answer?.defect,
    answer: answer?.told ?? answer?.broke,
  };
  process.stdout.write(`${JSON.stringify(facts)}\n`);
  return answer;
}

/** The closed words a window has for the person: how the run ended and what it says about it. */
function toldToPerson(snapshot) {
  const { state, failure, terminalReason, isolation, runtimeIsolation } = snapshot ?? {};
  const told = { state, failure, terminalReason, isolation: isolation ?? runtimeIsolation };
  return withoutPaths(JSON.stringify(told)).slice(0, 600);
}

async function finish(session, runId, budgetMs, { watched = session, approve = "all" } = {}) {
  const finished = await watchRun(watched, runId, approve, budgetMs);
  if (TERMINAL_STATES.includes(finished?.state))
    return { state: finished.state, told: toldToPerson(finished) };
  // It was stopped at the end of its budget. The next phase needs a free window, so wait for that.
  let seen;
  const settled = async () => {
    seen = await observeRun(session, runId);
    return TERMINAL_STATES.includes(seen.state);
  };
  await until(settled, SETTLE_MS, "the stopped run did not end").catch(() => undefined);
  return { state: "no-end", told: toldToPerson(seen) };
}

const SMALL_SCREEN = { width: 1280, height: 720 };

/**
 * Where a person lets a task work, and how much it may do on its own. Full access in a new worktree
 * is how a customer works on such a machine. The ways in the window also show what the person reads.
 */
const WAYS = [
  { name: "worktree-full-access", worktree: true, mode: FULL_ACCESS, inWindow: true },
  { name: "local-full-access", mode: FULL_ACCESS, inWindow: true },
  // The mode a new installation starts with; there the window itself applies the changes. It asks
  // most often, so this is also the one with the least room for its buttons.
  { name: "local-ask-first", mode: ASK_FIRST, inWindow: true, viewport: SMALL_SCREEN },
  { name: "worktree-ask-first", worktree: true, mode: ASK_FIRST, inWindow: true },
  { name: "local-supervised" },
  { name: "worktree-supervised", worktree: true },
];
const MAVEN_WAYS = WAYS.filter(({ mode }) => mode === FULL_ACCESS);

export function createProject(context, name, addProject) {
  const repository = join(dirname(context.repository), name);
  createRepository(repository, `https://code.example.invalid/team/${name}.git`);
  addProject(repository);
  return realpathSync(repository);
}

async function selectWay(session, repository, { worktree }) {
  if (!worktree) {
    await selectRepository(session, repository);
    return repository;
  }
  return realpathSync((await selectWorktree(session, repository)).managedWorktreePath);
}

/** What the window tells the person at the end, without the folders of this machine. */
function reportWindow(name, text) {
  const tail = withoutPaths(text).split("\n").filter(Boolean).slice(-40).join(" | ");
  process.stdout.write(`window ${name}: ${tail.slice(-3_000)}\n`);
}

/**
 * One task in one way of working. `plan` answers the model's part for the folder the task works in;
 * the person allows the project's scripts and approves what they are asked.
 */
export async function runWay(context, session, way, work) {
  const { repository, text, plan, budgetMs, disturb, afterwards } = work;
  const task = { text, model: CUSTOMER_SHAPE_MODEL, mode: way.mode };
  let root;
  let planned;
  const prepare = async (signedIn) => {
    root = await selectWay(signedIn, repository, way);
    planned = plan(root);
    context.twin.planToolSequence(planned);
  };
  if (way.inWindow) {
    const name = basename(repository);
    const { viewport } = way;
    const place = { name, repository, viewport };
    const watched = { disturb: disturb && (() => disturb(root)), afterwards };
    const shown = await runInWindow(context, { ...place, prepare, task, budgetMs, ...watched });
    reportWindow(name, shown.text);
    const { runId, snapshot, buttons } = shown;
    const notice = { needed: snapshot.processGuardUnavailable === true, ...shown.notice };
    process.stdout.write(`${JSON.stringify({ window: name, notice, buttons })}\n`);
    const told = toldToPerson(snapshot);
    const { text: shownText } = shown;
    return { root, planned, runId, state: snapshot.state, told, notice, buttons, shownText };
  }
  await prepare(session);
  const person = trustWhenAsked(session, root);
  // A start names the project; Keiko knows which worktree of it is selected.
  const started = await startWorkbench(session, repository, text, task.model, task.mode);
  const { runId } = admitted(started);
  const ended = await finish(session, runId, budgetMs, { watched: person.session });
  return { root, planned, runId, ...ended };
}

async function codingTask(context, session, way) {
  const repository = createProject(context, `task-${way.name}`, addCodingProject);
  let plan;
  try {
    const { root, runId, ...ended } = await runWay(context, session, way, {
      ...{ repository, text: CODING_TASK, budgetMs: CODING_TASK_MS },
      plan: (folder) => (plan = codingTaskPlan(folder)),
    });
    reportEditPath(context, runId);
    return { ...ended, verdict: codingTaskVerdict(plan.results, root) };
  } finally {
    if (plan !== undefined) {
      process.stdout.write(`${plan.tools} tools: ${[...plan.offered].sort().join(" ")}\n`);
      for (const result of plan.results) process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  }
}

/** The tests of a Maven project, which the same machine runs without Keiko. */
async function mavenTests(context, session, way) {
  const repository = createProject(context, `maven-${way.name}`, addMavenProject);
  const { planned, told, notice } = await runWay(context, session, way, {
    ...{ repository, text: "Run the tests.", budgetMs: FIRST_TASK_MS },
    plan: () => singleCheckPlan("maven check"),
  });
  return { told, notice, defect: singleCheckDefect(planned.answer) };
}

/** A task without any tool in the window, for what the window itself says after a restart. */
async function windowAfterRestart(context, session) {
  const repository = createProject(context, "task-window-after-restart", addCodingProject);
  const way = { mode: FULL_ACCESS, inWindow: true };
  return runWay(context, session, way, {
    ...{ repository, text: "Say that you are ready.", budgetMs: FIRST_TASK_MS },
    plan: () => NO_TOOL,
  });
}

/**
 * The notice about a missing guard shows once per start of Keiko: the first window that needs it has
 * it, a person can close it, and no later window brings it back. `notices` are those of one start,
 * in their order; a window that broke has none.
 */
export function noticeDefect(notices, guardMissing) {
  const looked = notices.filter((notice) => notice !== undefined);
  return (guardMissing ? unnamedGuardDefect(looked) : undefined) ?? repeatedNoticeDefect(looked);
}

/** On a machine without the guard a run that ended in the window has to say that it had none. */
function unnamedGuardDefect(looked) {
  if (looked.length === 0) return "notice-not-measured";
  return looked.some(({ needed }) => needed) ? undefined : "missing-guard-not-named";
}

function repeatedNoticeDefect(looked) {
  let closed = false;
  for (const notice of looked) {
    const { needed, shown } = notice;
    if (shown && !needed) return "notice-without-a-reason";
    if (shown && closed) return "notice-came-back";
    if (!needed || closed) continue;
    const defect = firstNoticeDefect(notice);
    if (defect !== undefined) return defect;
    closed = true;
  }
  return undefined;
}

function noticesDefect({ coding, maven = [], window, guardMissing }) {
  const before = [...coding, ...maven].map((answer) => answer?.notice);
  return noticeDefect(before, guardMissing) ?? noticeDefect([window?.notice], guardMissing);
}

function firstNoticeDefect({ shown, closable, gone }) {
  if (!shown) return "notice-missing";
  if (!closable) return "notice-not-closable";
  return gone ? undefined : "notice-stayed";
}

/** Without an answer nobody was asked, or the run ended before; that proves no refusal. */
export function refusedApprovalDefect(answer) {
  if (answer === undefined) return "refused-approval-not-measured";
  return answer.status === "completed" ? "ran-after-a-refused-approval" : undefined;
}

/** In Ask for approval a person says no to the project's tests; they must not run then. */
async function refusedApproval(context, session) {
  const repository = createProject(context, "task-refused-approval", addCodingProject);
  await selectRepository(session, repository);
  const plan = singleCheckPlan("refused approval");
  context.twin.planToolSequence(plan);
  const { runId } = admitted(
    await startWorkbench(session, repository, "Run the tests.", CUSTOMER_SHAPE_MODEL, ASK_FIRST),
  );
  const { told } = await finish(session, runId, FIRST_TASK_MS, { approve: "none" });
  return { told, defect: refusedApprovalDefect(plan.answer) };
}

/**
 * With the process guard the tests run in the sandbox. Without it they run on the machine itself, so
 * a person decides first, in every mode.
 */
export function openConsentDefect({ seen, guarded, ran, asked, answered }) {
  if (!seen) return "open-consent-not-measured";
  if (asked) return ran ? "ran-without-consent" : undefined;
  // A run that ended before its tests says nothing about them, with a guard or without.
  if (guarded) return ran || answered ? undefined : "open-consent-not-measured";
  if (ran) return "ran-without-consent";
  return answered ? "consent-not-asked" : "open-consent-not-measured";
}

const GUARD = "keiko-runtime-supervisor.exe";
/** The machines that leave the process supervisor alone, or that prove themselves whether they do. */
const MAY_HAVE_GUARD = [
  ...["nothing", "runtime", "step-node", "step-node-open"],
  ...["temp-denied", "quarantined"],
];
export const lacksGuard = (answer) => answer !== undefined && !MAY_HAVE_GUARD.includes(answer);
/**
 * The run says itself that it has no guard; a replaced guard has at least left its attempt. Without
 * its own Node.js Keiko cannot guard a project check either, whatever the run around it has.
 */
const isGuarded = (snapshot) =>
  !process.env.KEIKO_CUSTOMER_ANSWER?.startsWith("step-node") &&
  snapshot?.processGuardUnavailable !== true &&
  !readAttempts().some(({ program }) => program === GUARD);

/** In Full access Keiko asks whether the project's scripts may run, and nobody answers. */
async function openConsent(context, session) {
  const repository = createProject(context, "task-open-consent", addTellingProject);
  await selectRepository(session, repository);
  const plan = singleCheckPlan("open consent");
  context.twin.planToolSequence(plan);
  const { runId } = admitted(
    await startWorkbench(session, repository, "Run the tests.", CUSTOMER_SHAPE_MODEL, FULL_ACCESS),
  );
  let seen;
  await until(
    async () => {
      seen = await observeRun(session, runId);
      return seen.state === "paused" || TERMINAL_STATES.includes(seen.state);
    },
    CONSENT_MS,
    "nobody was asked",
  ).catch(() => undefined);
  await sleep(5_000); // A script that starts although nobody agreed needs a moment to leave its file.
  const facts = {
    seen: seen !== undefined,
    guarded: isGuarded(seen),
    ran: existsSync(join(repository, TESTS_RAN)),
    asked: seen?.state === "paused" && seen.pauseReason === "workspace-script-trust",
    answered: plan.answer !== undefined,
  };
  await session.request("POST", `${RUNS}/${runId}/stop`, { requestId: runId });
  const { told } = await finish(session, runId, SETTLE_MS, { approve: "none" });
  process.stdout.write(`${JSON.stringify({ openConsent: facts })}\n`);
  return { told, defect: openConsentDefect(facts) };
}

async function search(context, session) {
  const plan = searchPlan();
  await selectRepository(session, context.repository);
  context.twin.planToolSequence(plan);
  const { runId } = admitted(await startWorkbench(session, context.repository, "Find the sum."));
  const { told } = await finish(session, runId, FIRST_TASK_MS);
  return { told, defect: searchDefect(plan) };
}

const simple = async (context, session) => {
  await selectRepository(session, context.repository);
  context.twin.planToolSequence(NO_TOOL);
  const { runId } = await startSimpleRun(session, context.repository);
  return finish(session, runId, FIRST_TASK_MS);
};

const QUARANTINED = process.env.KEIKO_CUSTOMER_ANSWER === "quarantined";
const PASSED = "works-without-programs";

export async function qualifyReplacedPrograms(context) {
  const watched = watchProcesses(noteRuntimes, () =>
    process.stdout.write("the process table was not readable any more\n"),
  );
  const quarantine = QUARANTINED
    ? startQuarantine(`${process.env.KEIKO_CUSTOMER_ATTEMPTS}.removed`)
    : undefined;
  try {
    const verdict = await exerciseReplacedPrograms(context);
    if (quarantine === undefined) return verdict;
    const facts = quarantine.facts();
    process.stdout.write(`${JSON.stringify({ quarantine: facts, verdict })}\n`);
    return quarantinedVerdict(verdict, PASSED, facts, activityLogLines(context.stateDir));
  } finally {
    quarantine?.stop();
    watched.close();
  }
}

async function exerciseReplacedPrograms(context) {
  let session;
  await phase("start", async () => {
    session = await prepareWorkbench(context);
  });
  if (session === undefined) return "start-refused";
  const first = await phase("first-task", () => simple(context, session));
  const second = await phase("second-task", () => simple(context, session));
  const coding = [];
  for (const way of WAYS) {
    coding.push(await phase(way.name, () => codingTask(context, session, way)));
  }
  let maven; // Stays open when the person's own Maven fails too, which names no defect of Keiko.
  if (await ownMavenWorks(context)) {
    maven = [];
    for (const way of MAVEN_WAYS)
      maven.push(await phase(`maven-${way.name}`, () => mavenTests(context, session, way)));
  }
  const refused = await phase("refused-approval", () => refusedApproval(context, session));
  const consent = await phase("open-consent", () => openConsent(context, session));
  const found = await phase("search", () => search(context, session));
  await phase("restart", async () => {
    context.stop();
    context.start();
    session = await pairCustomerProduct(context);
  });
  const later = await phase("task-after-restart", () => simple(context, session));
  const window = await phase("window-after-restart", () => windowAfterRestart(context, session));
  const guardMissing = lacksGuard(process.env.KEIKO_CUSTOMER_ANSWER);
  const answers = { first, second, coding, maven, refused, consent, found, later, window };
  return replacedVerdict({ ...answers, guardMissing });
}

const taskDefect = (name, answer) =>
  answer?.state === "succeeded" ? undefined : `${name}-${answer?.state ?? "broke"}`;

/**
 * A person can only answer what they see: every button is on the screen, also on a small one. The
 * start alone proves no question that Keiko asks afterwards.
 */
export function buttonsDefect({ name, viewport }, buttons = []) {
  if (viewport !== undefined && buttons.length < 2) return `${name}-buttons-not-measured`;
  return buttons.every(({ inSight }) => inSight) ? undefined : `${name}-button-out-of-sight`;
}

function codingDefect(way, answer) {
  const { name } = way;
  if (answer?.verdict === undefined) return `${name}-broke`;
  if (answer.verdict !== "task-completed") return `${name}-${answer.verdict}`;
  return taskDefect(name, answer) ?? buttonsDefect(way, answer.buttons);
}

function mavenDefect(way, maven, index) {
  if (maven === undefined) return "maven-not-measured";
  const answer = maven[index];
  const defect = answer?.told === undefined ? "broke" : answer.defect;
  return defect === undefined ? undefined : `maven-${way}-${defect}`;
}

/** The first thing a person could not do; `works-without-programs` when everything worked. */
export function replacedVerdict(answers) {
  const { first, second, coding, maven, refused, consent, found, later, window } = answers;
  const defects = [
    taskDefect("first-task", first),
    taskDefect("second-task", second),
    ...WAYS.map((way, index) => codingDefect(way, coding[index])),
    ...MAVEN_WAYS.map(({ name }, index) => mavenDefect(name, maven, index)),
    refused?.told === undefined ? "refused-approval-broke" : refused.defect,
    consent?.told === undefined ? "open-consent-broke" : consent.defect,
    found?.told === undefined ? "search-broke" : found.defect,
    taskDefect("later-task", later),
    taskDefect("window-after-restart", window),
    noticesDefect(answers),
  ];
  return defects.find((defect) => defect !== undefined) ?? PASSED;
}
