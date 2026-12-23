#!/usr/bin/env node
// Measures what becomes of a Workbench window that an installed release saved, once the next version
// opens it (#4931): the older release is installed with npm and used in a real browser, then the
// next one is installed over it and the same browser opens the same window again. The person's own
// folder is compared byte for byte.
//
//   node scripts/testing/release-lab/measure-update-window.mjs <from> <to> <way> <result.json>
//
// <to> is a version or the path of a packed archive. Ways: `worktree` and `local` (the place the
// person worked in before the update, which has to stay), `worktree-gone` (the worktree is deleted
// during the update, so Keiko has to ask), `worktree-gone-unasked` (the same with a release that
// does not ask yet, which proves that the measurement sees it), `worktree-chosen` (the person chose
// a worktree and started nothing), `worktree-history` (the person worked in it and opened the task
// again from Coding History), and `worktree-chosen-gone` and `worktree-history-gone` (those are
// deleted as well). Keiko starts in a folder of the account that is no Git repository, as from a
// home folder; `-in-repository` starts it in a repository of the account, `-in-foreign` in one of
// another account, where Keiko can only say why nothing starts.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CUSTOMER_SHAPE_MODEL,
  startCustomerShapeLiteLlmTwin,
} from "../../lib/customer-shape-litellm-twin.mjs";
import {
  addCodingProject,
  CODING_TASK,
  codingTaskPlan,
  codingTaskVerdict,
  SOURCE,
  withoutPaths,
} from "./customer-coding-task.mjs";
import { reportTimeline } from "./customer-product.mjs";
import { chooseWorktree, openFromHistory, PlaceQuestion, runInWindow } from "./customer-window.mjs";
import {
  activateCustomerModel,
  FULL_ACCESS,
  selectRepository,
  selectWorktree,
  SIMPLE_TASK,
} from "./customer-workbench.mjs";
import { ownWork } from "./own-folder.mjs";
import { attempt, installedServer, installRelease, npm } from "./update-install.mjs";
import { placeOf, savedWindow, windowVerdict } from "./update-verdict.mjs";

const TASK_MS = 480_000;
/** What the window says about a repository that Git does not open for this account. */
const FOREIGN_FOLDER = /belongs to another account/u;
const WAYS = {
  worktree: { place: "worktree", expected: ["kept-working"] },
  local: { place: "local", expected: ["kept-working"] },
  "worktree-gone": { place: "worktree", gone: true, expected: ["asked"] },
  "worktree-gone-unasked": {
    place: "worktree",
    gone: true,
    expected: ["not-asked-local", "own-folder-changed"],
  },
  "worktree-chosen": { place: "worktree", chosen: true, expected: ["kept-working"] },
  "worktree-chosen-gone": {
    ...{ place: "worktree", chosen: true, gone: true, mayContinue: true },
    expected: ["kept-working", "asked"],
  },
  "worktree-chosen-gone-in-repository": {
    ...{ place: "worktree", chosen: true, gone: true, mayContinue: true, startIn: "repository" },
    expected: ["kept-working", "asked"],
  },
  "worktree-chosen-gone-in-foreign": {
    ...{ place: "worktree", chosen: true, gone: true, startIn: "foreign" },
    expected: ["told-why"],
  },
  "worktree-history": { place: "worktree", history: true, expected: ["kept-working"] },
  "worktree-history-gone": { place: "worktree", history: true, gone: true, expected: ["asked"] },
};

/** Selects the place of work as the window does and answers the folder the task works in. */
async function choosePlace(session, repository, place) {
  if (place === "worktree") return (await selectWorktree(session, repository)).managedWorktreePath;
  await selectRepository(session, repository);
  return repository;
}

/** The newest worktree of the project that still exists, or the project itself. */
function folderInUse(repository) {
  const listed = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repository,
    encoding: "utf8",
  });
  const folders = [...listed.matchAll(/^worktree (.+)$/gmu)].map(([, folder]) => folder);
  return realpathSync(folders.filter((folder) => existsSync(folder)).at(-1));
}

const SIMPLE_RUN = { text: SIMPLE_TASK, model: CUSTOMER_SHAPE_MODEL, mode: FULL_ACCESS };

async function useChosenWorktree(server, { history = false }) {
  const { repository } = server;
  const prepare = (session) => selectRepository(session, repository);
  const chosen = await chooseWorktree(server, { repository, prepare, ownRepository: history });
  if (!history) return { root: folderInUse(repository), kept: chosen };
  // Asked before the click, because opening the task may change it.
  let placeBefore;
  const shown = await runInWindow(server, {
    ...{ name: "before-the-update", repository, task: SIMPLE_RUN, budgetMs: TASK_MS },
    prepare: () => undefined,
    kept: chosen,
    afterwards: async (window) => {
      placeBefore = await placeInUse(await server.pair());
      await openFromHistory(window);
    },
  });
  const taskBefore = shown.snapshot.state;
  return { root: folderInUse(repository), taskBefore, placeBefore, kept: shown.kept };
}

async function useWindow(server, way) {
  const { place } = way;
  if (way.chosen || way.history) return useChosenWorktree(server, way);
  let root;
  const shown = await runInWindow(server, {
    name: "before-the-update",
    repository: server.repository,
    prepare: async (session) => {
      root = await choosePlace(session, server.repository, place);
    },
    task: SIMPLE_RUN,
    budgetMs: TASK_MS,
  });
  return { root, taskBefore: shown.snapshot.state, kept: shown.kept };
}

/** The person opens the window they left and gives it a task that changes a file. */
async function workOn(server, { kept }) {
  // Only once the run asks its model it is certain in which folder it works.
  let root;
  let plan;
  const next = (...request) => {
    root ??= folderInUse(server.repository);
    plan ??= codingTaskPlan(root);
    return plan.next(...request);
  };
  try {
    const { snapshot, text } = await runInWindow(server, {
      name: "after-the-update",
      repository: server.repository,
      prepare: () => server.twin.planToolSequence({ next }),
      task: { text: CODING_TASK, model: CUSTOMER_SHAPE_MODEL, mode: FULL_ACCESS },
      budgetMs: TASK_MS,
      kept,
    });
    process.stdout.write(`window: ${withoutPaths(text).replaceAll("\n", " | ").slice(-1_500)}\n`);
    const task = plan ? codingTaskVerdict(plan.results, root) : "model-not-asked";
    return { asked: false, state: snapshot.state, task };
  } catch (error) {
    if (error instanceof PlaceQuestion) return { asked: true };
    const reason = withoutPaths(error.message).slice(0, 300);
    return { asked: false, task: "broke", reason, toldWhy: FOREIGN_FOLDER.test(error.told) };
  }
}

async function placeInUse(session) {
  const { status, json } = await session.request("GET", "/api/task-workspaces/active");
  if (status !== 200) return "unreadable";
  return placeOf(json);
}

/** An archive has to bring another version, a published release its own. */
const isInstalled = ({ exit, installed }, from, to) =>
  exit === 0 &&
  VERSION.test(installed) &&
  (to.endsWith(".tgz") ? installed !== from : installed === to);

/** Opening a task from Coding History makes the older release forget where the window worked. */
function isReady({ chosen, history }, { taskBefore, worktreeBefore, saved }) {
  if (chosen) return saved?.place === "worktree";
  const forgotten = saved?.place === "not-saved" && !saved.pinned;
  return taskBefore === "succeeded" && (!history || (worktreeBefore && forgotten));
}

function deleteWorktree({ repository }, root) {
  if (root === repository) throw new Error("no worktree was made");
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

async function measure({ from, to, way }) {
  const modules = (await npm(["root", "--global"])).stdout.trim();
  const first = await installRelease(modules, from);
  if (first.installed !== from) throw new Error("the first installation failed");
  const twin = await startCustomerShapeLiteLlmTwin();
  const server = await installedServer(modules, twin, {
    startIn: way.startIn === "foreign" ? undefined : (way.startIn ?? "folder"),
  });
  try {
    addCodingProject(server.repository);
    server.start();
    await activateCustomerModel(await server.pair());
    // In Local the task itself changes the person's folder, as they asked it to.
    const compare = way.place === "worktree" ? ownWork(server.repository, SOURCE) : undefined;
    const before = await useWindow(server, way);
    server.stop();
    if (way.gone) deleteWorktree(server, before.root);
    const update = await installRelease(modules, to);
    server.start();
    const after = await workOn(server, before);
    const saved = savedWindow(before.kept);
    const worktreeBefore = before.root !== server.repository;
    const { taskBefore, placeBefore } = before;
    const start = { taskBefore, placeBefore, worktreeBefore, saved };
    const facts = {
      ...start,
      update,
      ready: isReady(way, start),
      updated: isInstalled(update, from, to),
      ...after,
      own: compare?.(),
      place: await placeInUse(await server.pair()),
    };
    return { ...facts, verdict: windowVerdict(way, facts) };
  } finally {
    process.stderr.write(`final stop: ${attempt(server.stop)}\n`);
    reportTimeline(server.stateDir);
    await twin.close();
  }
}

const VERSION = /^\d+\.\d+\.\d+$/u;
const [from, to, name, output] = process.argv.slice(2);
if (!VERSION.test(from ?? "") || !to || !Object.hasOwn(WAYS, name ?? "") || !output)
  throw new Error(`usage: measure-update-window.mjs FROM TO ${Object.keys(WAYS).join("|")} RESULT`);
const release = to.endsWith(".tgz") ? resolve(to) : to;
const result = { way: name, from, ...(await measure({ from, to: release, way: WAYS[name] })) };
const text = `${JSON.stringify(result, null, 2)}\n`;
writeFileSync(output, text);
process.stdout.write(text);
if (!WAYS[name].expected.includes(result.verdict)) process.exitCode = 1;
