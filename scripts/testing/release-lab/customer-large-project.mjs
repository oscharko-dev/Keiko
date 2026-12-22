// How long the first tasks take in a very large project (#4931). With its process guard Keiko gives
// the sandbox rights on the whole project before the coding runtime starts, and Windows then visits
// every file. Times from the start of the guard until the runtime exists are read from the process
// table; a task that Keiko gave up on has no such time and says how it ended instead.
//
//   node customer-large-project.mjs FILES npm VERSION
//   node customer-large-project.mjs FILES tarball PATH SHA256
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CUSTOMER_SHAPE_MODEL,
  startCustomerShapeLiteLlmTwin,
} from "../../lib/customer-shape-litellm-twin.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import { TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { addFinishedProject, singleCheckDefect, singleCheckPlan } from "./customer-coding-task.mjs";
import { installFrom } from "./customer-package.mjs";
import { livedMs, RunProcesses, watchProcesses } from "./customer-processes.mjs";
import { reportTimeline, setupProduct } from "./customer-product.mjs";
import {
  admitted,
  FULL_ACCESS,
  observeRun,
  pairCustomerProduct,
  prepareWorkbench,
  RUNS,
  selectRepository,
  startWorkbench,
  until,
} from "./customer-workbench.mjs";

const GUARD = "keiko-runtime-supervisor.exe";
const RUNTIME = "opencode.exe";
const FILES_PER_PACKAGE = 50;
// Longer than any limit of Keiko itself, so the lab never cuts a measurement off.
const TASK_MS = 600_000;
const STOP_MS = 120_000;
// A guard this old is at work on the project and not about to start the runtime.
const PREPARING_MS = 1_000;

/** As package managers leave it: many small folders, and Git does not look into any of them. */
export function addInstalledPackages(root, files) {
  writeFileSync(join(root, ".git", "info", "exclude"), "node_modules/\n");
  for (let index = 0; index < files; index += 1) {
    const folder = join(root, "node_modules", `package-${Math.floor(index / FILES_PER_PACKAGE)}`);
    if (index % FILES_PER_PACKAGE === 0) mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, `file-${index % FILES_PER_PACKAGE}.js`),
      `export const at = ${index};\n`,
    );
  }
}

/** What keeps a task from counting as one that a person could work with, or as measured at all. */
export function largeTaskDefect({ state, guarded, check, guardToRuntimeMs }) {
  if (state !== "succeeded") return `task-${state ?? "without-an-end"}`;
  if (!guarded) return "without-the-process-guard";
  if (check !== undefined) return `check-${check}`;
  return guardToRuntimeMs === undefined ? "guard-time-not-measured" : undefined;
}

/** A person stops the task while the guard still prepares the project; the stop has to end it. */
export function earlyStopDefect({ guardSeen, runtimeSeen, status, state, runtimeStarted }) {
  if (!guardSeen || runtimeSeen || status === undefined) return "stop-not-measured";
  if (status >= 300) return "stop-refused";
  if (state !== "cancelled") return `stop-ended-${state ?? "never"}`;
  return runtimeStarted ? "runtime-started-after-the-stop" : undefined;
}

/** The process table of the machine, and the processes of the task that runs now. */
class Table {
  constructor(context) {
    this.context = context;
    this.rows = [];
  }

  read(rows, at) {
    const server = this.serverPid();
    if (!rows.some(({ pid }) => pid === server)) return; // A failed query, never an empty machine.
    this.server = server;
    this.rows = rows;
    this.at = at;
    this.task?.observe(rows, at);
  }

  serverPid() {
    try {
      const file = join(this.context.stateDir, "ui.pid");
      return Number(readFileSync(file, "utf8").split(/\r?\n/u)[0]);
    } catch {
      return undefined; // Keiko is being restarted.
    }
  }

  /** Forgets the server before a restart, so that nothing is followed below its old number. */
  async ready() {
    this.task = undefined;
    this.rows = [];
    await until(() => this.rows.length > 0, 60_000, "the process table stayed unreadable");
  }

  follow() {
    this.task = new RunProcesses(this.server, this.rows);
    return this.task;
  }
}

const requestTests = (session, { repository }) =>
  startWorkbench(session, repository, "Run the tests.", CUSTOMER_SHAPE_MODEL, FULL_ACCESS);

const requestStop = (session, runId) =>
  session.request("POST", `${RUNS}/${runId}/stop`, { requestId: runId });

/** Follows a task to its end, and notes how long Keiko once took to say how it stands. */
async function ended(session, runId, budgetMs) {
  const seen = { last: undefined, slowestAnswerMs: 0, failure: undefined };
  const isOver = async () => {
    const asked = Date.now();
    seen.last = await observeRun(session, runId);
    seen.slowestAnswerMs = Math.max(seen.slowestAnswerMs, Date.now() - asked);
    return TERMINAL_STATES.includes(seen.last.state);
  };
  try {
    await until(isOver, budgetMs, "the task did not end");
  } catch (error) {
    seen.failure = `${error.message} ${error.cause?.code ?? ""}`.trim().slice(0, 200);
  }
  return seen;
}

function report(name, facts, defect) {
  process.stdout.write(`large project ${JSON.stringify({ task: name, ...facts, defect })}\n`);
  return defect;
}

const secondsSince = (began) => Math.round((Date.now() - began) / 1_000);

/** A task that did not end has no state, whatever it said last; one that did not start "broke". */
function endFacts({ last, failure, slowestAnswerMs, state }) {
  return {
    state: failure === undefined ? last.state : state,
    failure: failure ?? last.failureCode,
    slowestAnswerMs,
    guarded: last !== undefined && last.processGuardUnavailable !== true,
  };
}

/** One task that only runs the project's tests, which pass; measured from the message to its end. */
async function measuredTask({ context, table, session }, name, repository = context.repository) {
  const plan = singleCheckPlan(name);
  context.twin.planToolSequence(plan);
  const processes = table.follow();
  const began = Date.now();
  let seen;
  try {
    const { runId } = admitted(await requestTests(session, { repository }));
    seen = await ended(session, runId, TASK_MS);
    // A task that never ends would refuse the next one, which then looks like another defect.
    if (seen.failure !== undefined) {
      await requestStop(session, runId);
      await ended(session, runId, STOP_MS);
    }
  } catch (error) {
    seen = { failure: error.message.slice(0, 200), state: "broke" };
  }
  const facts = {
    ...endFacts(seen),
    seconds: secondsSince(began),
    guardToRuntimeMs: processes.startedAfterMs(GUARD, RUNTIME),
    check: singleCheckDefect(plan.answer),
  };
  return report(name, facts, largeTaskDefect(facts));
}

/** The run that the window shows as its present one, also while its start has not answered yet. */
async function presentRun(session) {
  const { json } = await session.request("GET", "/api/coding-workbench/runtime/status");
  const { runId, state } = json.snapshot ?? json;
  return runId === undefined || TERMINAL_STATES.includes(state) ? undefined : runId;
}

/** A run that is left over would refuse the next task, which then looks like another defect. */
async function releaseWindow(session) {
  const runId = await presentRun(session);
  if (runId === undefined) return;
  await requestStop(session, runId);
  await ended(session, runId, STOP_MS);
}

async function stoppedEarly({ context, table, session }, name, repository) {
  context.twin.planToolSequence(singleCheckPlan(name));
  const processes = table.follow();
  const started = requestTests(session, { repository }).catch(() => undefined);
  const facts = { guardSeen: false, runtimeSeen: false };
  try {
    let runId;
    await until(
      async () => {
        const guard = processes.named(table.rows, GUARD);
        facts.guardSeen = guard !== undefined && livedMs(guard, table.at) > PREPARING_MS;
        runId = await presentRun(session);
        return facts.guardSeen && runId !== undefined;
      },
      60_000,
      "the guard did not start",
    );
    facts.runtimeSeen = processes.named(table.rows, RUNTIME) !== undefined;
    const began = Date.now();
    facts.status = (await requestStop(session, runId)).status;
    const { last, failure } = await ended(session, runId, TASK_MS);
    facts.state = failure === undefined ? last.state : undefined;
    facts.failure = failure;
    facts.secondsToEnd = secondsSince(began);
  } catch (error) {
    facts.failure = error.message.slice(0, 200);
    await releaseWindow(session).catch(() => undefined);
  }
  await started;
  facts.runtimeStarted = [...processes.known.values()].some(
    ({ name: program }) => program.toLowerCase() === RUNTIME,
  );
  return report(name, facts, earlyStopDefect(facts));
}

/** The guard prepares a project only once, so the stop needs one that it has not seen. */
async function exercise(context, table, unseen) {
  const lab = { context, table, session: await prepareWorkbench(context) };
  await table.ready();
  const defects = [await measuredTask(lab, "first task"), await measuredTask(lab, "second task")];
  await selectRepository(lab.session, unseen);
  defects.push(
    await stoppedEarly(lab, "stopped while the guard prepares", unseen),
    await measuredTask(lab, "task after the stop", unseen),
  );
  context.stop();
  context.start();
  lab.session = await pairCustomerProduct(context);
  await selectRepository(lab.session, context.repository);
  await table.ready();
  defects.push(await measuredTask(lab, "task after a restart"));
  return defects.filter((defect) => defect !== undefined);
}

async function main([count, ...source]) {
  const files = Number(count);
  if (process.platform !== "win32" || !Number.isInteger(files) || files < 1) {
    throw new Error("usage: customer-large-project.mjs FILES SOURCE");
  }
  const root = mkdtempSync(join(realpathSync(homedir()), "keiko-large-project-"));
  const twin = await startCustomerShapeLiteLlmTwin();
  let context;
  let watcher;
  try {
    const artifact = installFrom(join(root, "consumer"), source);
    context = await setupProduct(root, "windows-large-project", artifact, twin);
    const unseen = join(root, "unseen");
    createRepository(unseen, "https://code.example.invalid/team/unseen.git");
    for (const project of [context.repository, unseen]) {
      addFinishedProject(project);
      const began = Date.now();
      addInstalledPackages(project, files);
      process.stdout.write(`${files} files written in ${secondsSince(began)} s\n`);
    }
    context.start();
    const table = new Table(context);
    watcher = watchProcesses(
      (rows, at) => table.read(rows, at),
      () => process.stdout.write("the process table was not readable any more\n"),
    );
    const defects = await exercise(context, table, unseen);
    if (defects.length > 0) throw new Error(`the large project fails: ${defects.join(", ")}`);
  } finally {
    watcher?.close();
    try {
      context?.stop();
    } finally {
      await twin.close();
      reportTimeline(join(root, "state"));
      rmSync(root, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
