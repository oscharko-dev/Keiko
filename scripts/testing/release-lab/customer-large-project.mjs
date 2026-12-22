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
import { TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { addFinishedProject, singleCheckDefect, singleCheckPlan } from "./customer-coding-task.mjs";
import { installFrom } from "./customer-package.mjs";
import { RunProcesses, watchProcesses } from "./customer-processes.mjs";
import { reportTimeline, setupProduct } from "./customer-product.mjs";
import {
  admitted,
  FULL_ACCESS,
  observeRun,
  pairCustomerProduct,
  prepareWorkbench,
  startWorkbench,
  until,
} from "./customer-workbench.mjs";

const GUARD = "keiko-runtime-supervisor.exe";
const RUNTIME = "opencode.exe";
const FILES_PER_PACKAGE = 50;
// Longer than any limit of Keiko itself, so the lab never cuts a measurement off.
const TASK_MS = 600_000;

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

/** What keeps a task from counting as one that a person could work with. */
export function largeTaskDefect({ state, guarded, check }) {
  if (state !== "succeeded") return `task-${state ?? "without-an-end"}`;
  if (!guarded) return "without-the-process-guard";
  return check === undefined ? undefined : `check-${check}`;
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

  follow() {
    this.task = new RunProcesses(this.server, this.rows);
    return this.task;
  }
}

async function ended(session, runId, task) {
  let last;
  await until(
    async () => {
      last = await observeRun(session, runId);
      return TERMINAL_STATES.includes(last.state);
    },
    TASK_MS,
    `the ${task} did not end`,
  ).catch(() => undefined);
  return last;
}

/** One task that only runs the project's tests, which pass; measured from the message to its end. */
async function measuredTask({ context, table, name }, session) {
  const plan = singleCheckPlan(name);
  context.twin.planToolSequence(plan);
  const processes = table.follow();
  const began = Date.now();
  const facts = { task: name };
  try {
    const { runId } = admitted(
      await startWorkbench(
        session,
        context.repository,
        "Run the tests.",
        CUSTOMER_SHAPE_MODEL,
        FULL_ACCESS,
      ),
    );
    const last = await ended(session, runId, name);
    facts.state = last?.state;
    facts.failure = last?.failureCode;
    facts.guarded = last?.processGuardUnavailable !== true;
  } catch (error) {
    facts.state = "not-admitted";
    facts.failure = error.message.slice(0, 200);
  }
  facts.seconds = Math.round((Date.now() - began) / 1_000);
  facts.guardToRuntimeMs = processes.startedAfterMs(GUARD, RUNTIME);
  facts.check = singleCheckDefect(plan.answer);
  facts.defect = largeTaskDefect(facts);
  process.stdout.write(`large project ${JSON.stringify(facts)}\n`);
  return facts.defect;
}

async function exercise(context, table) {
  let session = await prepareWorkbench(context);
  await until(() => table.rows.length > 0, 30_000, "the process table stayed unreadable");
  const run = (name) => measuredTask({ context, table, name }, session);
  const defects = [await run("first task"), await run("second task")];
  context.stop();
  context.start();
  session = await pairCustomerProduct(context);
  defects.push(await run("task after a restart"));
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
    addFinishedProject(context.repository);
    const began = Date.now();
    addInstalledPackages(context.repository, files);
    process.stdout.write(
      `${files} files written in ${Math.round((Date.now() - began) / 1_000)} s\n`,
    );
    context.start();
    const table = new Table(context);
    watcher = watchProcesses(
      (rows, at) => table.read(rows, at),
      () => process.stdout.write("the process table was not readable any more\n"),
    );
    const defects = await exercise(context, table);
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
