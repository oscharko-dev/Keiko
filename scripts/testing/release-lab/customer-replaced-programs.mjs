// A machine whose protection starts its own message program in place of one of ours, or refuses the
// start. Measured per phase: how long a person waits, and how often each of our programs was tried,
// because every try can put one more window in front of that person.
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { CUSTOMER_SHAPE_MODEL } from "../../lib/customer-shape-litellm-twin.mjs";
import { TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import {
  addCodingProject,
  CODING_TASK,
  codingTaskPlan,
  codingTaskVerdict,
  searchDefect,
  searchPlan,
  singleCheckPlan,
  withoutPaths,
} from "./customer-coding-task.mjs";
import { watchProcesses } from "./customer-processes.mjs";
import {
  admitted,
  ASK_FIRST,
  FULL_ACCESS,
  observeRun,
  pairCustomerProduct,
  prepareWorkbench,
  reportEditPath,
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
    answer = { broke: withoutPaths(`${error.name} ${error.message}`).slice(0, 300) };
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

/** Where a person lets a task work, and how much it may do on its own. */
const WAYS = [
  { name: "local-supervised" },
  { name: "worktree-supervised", worktree: true },
  { name: "local-full-access", mode: FULL_ACCESS },
  { name: "worktree-full-access", worktree: true, mode: FULL_ACCESS },
];

async function prepareWay(context, session, { name, worktree }) {
  const repository = join(dirname(context.repository), `task-${name}`);
  createRepository(repository, `https://code.example.invalid/team/${name}.git`);
  addCodingProject(repository);
  if (!worktree) {
    await selectRepository(session, repository);
    return realpathSync(repository);
  }
  return realpathSync((await selectWorktree(session, repository)).managedWorktreePath);
}

async function codingTask(context, session, way) {
  const root = await prepareWay(context, session, way);
  const plan = codingTaskPlan(root);
  context.twin.planToolSequence(plan);
  const person = trustWhenAsked(session, root);
  try {
    const started = admitted(
      await startWorkbench(session, root, CODING_TASK, CUSTOMER_SHAPE_MODEL, way.mode),
    );
    const { state, told } = await finish(session, started.runId, CODING_TASK_MS, {
      watched: person.session,
    });
    reportEditPath(context, started.runId);
    return { state, told, verdict: codingTaskVerdict(plan.results, root) };
  } finally {
    process.stdout.write(`${plan.tools} tools: ${[...plan.offered].sort().join(" ")}\n`);
    for (const result of plan.results) process.stdout.write(`${JSON.stringify(result)}\n`);
  }
}

/** Without an answer nobody was asked, or the run ended before; that proves no refusal. */
export function refusedApprovalDefect(answer) {
  if (answer === undefined) return "refused-approval-not-measured";
  return answer.status === "completed" ? "ran-after-a-refused-approval" : undefined;
}

/** In Ask for approval a person says no to the project's tests; they must not run then. */
async function refusedApproval(context, session) {
  const repository = await prepareWay(context, session, { name: "refused-approval" });
  const plan = singleCheckPlan("refused approval");
  context.twin.planToolSequence(plan);
  const { runId } = admitted(
    await startWorkbench(session, repository, "Run the tests.", CUSTOMER_SHAPE_MODEL, ASK_FIRST),
  );
  const { told } = await finish(session, runId, FIRST_TASK_MS, { approve: "none" });
  return { told, defect: refusedApprovalDefect(plan.answer) };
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

export async function qualifyReplacedPrograms(context) {
  const watched = watchProcesses(noteRuntimes, () =>
    process.stdout.write("the process table was not readable any more\n"),
  );
  try {
    return await exerciseReplacedPrograms(context);
  } finally {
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
  const refused = await phase("refused-approval", () => refusedApproval(context, session));
  const found = await phase("search", () => search(context, session));
  await phase("restart", async () => {
    context.stop();
    context.start();
    session = await pairCustomerProduct(context);
  });
  const later = await phase("task-after-restart", () => simple(context, session));
  return replacedVerdict({ first, second, coding, refused, found, later });
}

const taskDefect = (name, answer) =>
  answer?.state === "succeeded" ? undefined : `${name}-${answer?.state ?? "broke"}`;

function codingDefect(way, answer) {
  if (answer?.verdict === undefined) return `${way}-broke`;
  if (answer.verdict !== "task-completed") return `${way}-${answer.verdict}`;
  return taskDefect(way, answer);
}

/** The first thing a person could not do; `works-without-programs` when everything worked. */
export function replacedVerdict({ first, second, coding, refused, found, later }) {
  const defects = [
    taskDefect("first-task", first),
    taskDefect("second-task", second),
    ...WAYS.map(({ name }, index) => codingDefect(name, coding[index])),
    refused?.told === undefined ? "refused-approval-broke" : refused.defect,
    found?.told === undefined ? "search-broke" : found.defect,
    taskDefect("later-task", later),
  ];
  return defects.find((defect) => defect !== undefined) ?? "works-without-programs";
}
