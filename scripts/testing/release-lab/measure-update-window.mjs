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
// another account, where Keiko can only say why nothing starts. `worktree-then-own-folder` asks the
// server for the person's own folder without their choice, right after work in the worktree.
// `folder-list-blocked` and `folder-list-slow` open an ordinary folder in a new window whose list of
// projects does not arrive, or only after the person asked for a worktree;
// `folder-list-blocked-unlocked` is the same with a release that does not lock the place yet.
// `worktree-history-local` opens an earlier task of the person's own folder from Coding History,
// after the window last worked in a worktree: that is no choice of a place, so Keiko has to ask.
// `worktree-history-local-unasked` is that with a release that does not ask yet.
// In the `worktree-linked` ways Keiko knows the project only through a link to its folder. The older
// release starts nothing there, so the person only chose a worktree. `worktree-linked-saved-window`
// opens the same window again after the update; in the others the person opens the project in a new
// browser: in `worktree-linked-new-window` the worktree is still there, `worktree-linked-gone`
// deletes it, and in `worktree-linked-cleaned` Keiko also removed its entry.
// `local-goes-on` never leaves the person's own folder: a new task, a restart of Keiko and a new
// browser must not ask anything.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import { useFolderWindow } from "./folder-window.mjs";
import {
  chooseWorktree,
  openFromHistory,
  PlaceQuestion,
  runInWindow,
  startInWorktree,
  startNewTask,
} from "./customer-window.mjs";
import {
  activateCustomerModel,
  cleanUpWorktree,
  FULL_ACCESS,
  selectRepository,
  selectWorktree,
  SIMPLE_TASK,
} from "./customer-workbench.mjs";
import { ownWork } from "./own-folder.mjs";
import { attempt, installedServer, installRelease, npm } from "./update-install.mjs";
import {
  folderVerdict,
  goesOnVerdict,
  ownFolderVerdict,
  placeOf,
  savedWindow,
  windowVerdict,
} from "./update-verdict.mjs";

const TASK_MS = 480_000;
const LOCAL = "/api/task-workspaces/local";
const LINK = "linked-project";
/** What the window says about a repository that Git does not open for this account. */
const FOREIGN_FOLDER = /belongs to another account/u;
const LINKED = {
  ...{ place: "worktree", linked: true, chosen: true, asks: true, newWindow: true },
  expected: ["asked"],
};
const WAYS = {
  worktree: { place: "worktree", expected: ["kept-working"] },
  local: { place: "local", expected: ["kept-working"] },
  "local-goes-on": { place: "local", goesOn: true, expected: ["goes-on"] },
  "worktree-linked-new-window": LINKED,
  "worktree-linked-saved-window": {
    ...{ ...LINKED, newWindow: false, mayContinue: true },
    expected: ["kept-working", "asked"],
  },
  "worktree-history-local": {
    ...{ place: "worktree", localBefore: true, asks: true },
    expected: ["asked"],
  },
  "worktree-history-local-unasked": {
    ...{ place: "worktree", localBefore: true, asks: true },
    expected: ["not-asked-local", "own-folder-changed"],
  },
  "worktree-linked-gone": { ...LINKED, gone: true },
  "worktree-linked-cleaned": { ...LINKED, gone: true, cleaned: true },
  "worktree-then-own-folder": {
    ...{ place: "worktree", askServer: true },
    expected: ["own-folder-by-choice-only"],
  },
  "folder-list-blocked": { folder: "blocked", expected: ["place-locked"] },
  "folder-list-slow": { folder: "slow", expected: ["place-locked"] },
  "folder-list-blocked-unlocked": { folder: "blocked", expected: ["own-folder-bound"] },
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
async function choosePlace(session, repository, { place }) {
  if (place === "worktree") {
    return (await selectWorktree(session, repository)).managedWorktreePath;
  }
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

/** Registers the project under the link alone, which is then the only name Keiko knows. */
async function registerLinked(session, repository) {
  const { status } = await session.request("POST", "/api/projects", { path: repository });
  if (status !== 201) throw new Error(`the linked project was answered with HTTP ${status}`);
}

async function useLinkedWorktree(server) {
  const { repository } = server;
  await registerLinked(await server.pair(), repository);
  const prepare = () => undefined;
  const kept = await chooseWorktree(server, { repository, prepare, ownRepository: true });
  const placeBefore = await placeInUse(await server.pair());
  return { root: folderInUse(repository), placeBefore, kept };
}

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

/** An earlier task of the same window that worked in the person's own folder and changed nothing. */
async function runLocalTask(server) {
  const { repository } = server;
  const shown = await runInWindow(server, {
    ...{ name: "local-before-the-update", repository, task: SIMPLE_RUN, budgetMs: TASK_MS },
    prepare: (session) => selectRepository(session, repository),
  });
  if (shown.snapshot.state !== "succeeded") throw new Error("the earlier task did not succeed");
  return shown;
}

/** After a task in their own folder the person starts a new one and asks for a worktree in the window. */
async function useWorktreeAfterLocal(server) {
  const { repository } = server;
  const { kept } = await runLocalTask(server);
  const shown = await runInWindow(server, {
    ...{ name: "before-the-update", repository, task: SIMPLE_RUN, budgetMs: TASK_MS, kept },
    prepare: () => undefined,
    first: startInWorktree,
  });
  return {
    ...{ root: folderInUse(repository), taskBefore: shown.snapshot.state, kept: shown.kept },
    placeBefore: await placeInUse(await server.pair()),
  };
}

async function useWindow(server, way) {
  if (way.linked) return useLinkedWorktree(server);
  if (way.chosen || way.history) return useChosenWorktree(server, way);
  if (way.localBefore) return useWorktreeAfterLocal(server);
  let root;
  const shown = await runInWindow(server, {
    name: "before-the-update",
    repository: server.repository,
    prepare: async (session) => {
      root = await choosePlace(session, server.repository, way);
    },
    task: SIMPLE_RUN,
    budgetMs: TASK_MS,
  });
  const placeBefore = await placeInUse(await server.pair());
  return { root, taskBefore: shown.snapshot.state, placeBefore, kept: shown.kept };
}

/** The person opens the window they left and gives it a task that changes a file. */
async function workOn(server, { kept }, { localBefore, newWindow }) {
  // Only once the run asks its model it is certain in which folder it works.
  let root;
  let plan;
  const next = (...request) => {
    root ??= folderInUse(server.repository);
    plan ??= codingTaskPlan(root);
    return plan.next(...request);
  };
  try {
    const { snapshot, text, ...left } = await runInWindow(server, {
      name: "after-the-update",
      repository: server.repository,
      prepare: () => server.twin.planToolSequence({ next }),
      task: { text: CODING_TASK, model: CUSTOMER_SHAPE_MODEL, mode: FULL_ACCESS },
      budgetMs: TASK_MS,
      kept: newWindow ? undefined : kept,
      first: localBefore ? (window) => openFromHistory(window, { oldest: true }) : undefined,
    });
    process.stdout.write(`window: ${withoutPaths(text).replaceAll("\n", " | ").slice(-1_500)}\n`);
    const task = plan ? codingTaskVerdict(plan.results, root) : "model-not-asked";
    return { asked: false, state: snapshot.state, task, left: left.kept };
  } catch (error) {
    if (error instanceof PlaceQuestion) return { asked: true, bound: error.bound };
    const reason = withoutPaths(error.message).slice(0, 300);
    const toldWhy = FOREIGN_FOLDER.test(error.told);
    return { asked: false, task: "broke", reason, toldWhy, bound: error.bound };
  }
}

/** The person's next tasks in their own folder: the same window, after a restart, a new browser. */
async function goOn(server, left) {
  const steps = [];
  const step = async (name, how) => {
    const { repository } = server;
    const run = { name, repository, task: SIMPLE_RUN, budgetMs: TASK_MS, prepare: () => undefined };
    try {
      const { snapshot, kept } = await runInWindow(server, { ...run, ...how });
      const place = await placeInUse(await server.pair());
      steps.push({ name, asked: false, state: snapshot.state, place });
      return kept;
    } catch (error) {
      const reason = withoutPaths(error.message).slice(0, 300);
      steps.push({ name, asked: error instanceof PlaceQuestion, reason });
      return how.kept;
    }
  };
  const newest = await step("new-task", { kept: left, first: startNewTask });
  server.stop();
  server.start();
  await step("after-a-restart", { kept: newest });
  await step("new-browser", {});
  return steps;
}

async function placeInUse(session) {
  const { status, json } = await session.request("GET", "/api/task-workspaces/active");
  if (status !== 200) return "unreadable";
  return placeOf(json);
}

/** The person's own folder, asked for without their choice and then with it. */
async function askForOwnFolder(server) {
  const session = await server.pair();
  const body = { root: server.repository, branch: "main", requestedBy: "studio-operator" };
  const ask = async (choice) => {
    const { status, json } = await session.request("POST", LOCAL, { ...body, ...choice });
    return { status, code: json.error?.code, place: await placeInUse(session) };
  };
  return { unasked: await ask({}), chosen: await ask({ placeChosen: true }) };
}

/** An archive has to bring another version, a published release its own. */
const isInstalled = ({ exit, installed }, from, to) =>
  exit === 0 &&
  VERSION.test(installed) &&
  (to.endsWith(".tgz") ? installed !== from : installed === to);

/** Opening a task from Coding History makes the older release forget where the window worked. */
function isReady({ chosen, history, localBefore }, start) {
  if (chosen) return start.saved?.place === "worktree";
  if (start.taskBefore !== "succeeded") return false;
  if (localBefore) return start.worktreeBefore && start.placeBefore === "worktree";
  return !history || (start.worktreeBefore && isForgotten(start.saved));
}

/** The window kept the link as the project's path, and Keiko's clean-up left no entry behind. */
const isLinkedReady = ({ cleaned }, { followsLink, placeBefore, entries }) =>
  followsLink && placeBefore === "worktree" && (!cleaned || entries === 0);

const isForgotten = (saved) => saved?.place === "not-saved" && !saved.pinned;

async function serverFor({ startIn = "folder", linked }, modules, twin) {
  const server = await installedServer(modules, twin, {
    startIn: startIn === "foreign" ? undefined : startIn,
  });
  return linked ? linkedProject(server) : server;
}

/** The person's project under a second name, the only one Keiko gets to know. */
function linkedProject(server) {
  const repository = join(dirname(server.repository), LINK);
  symlinkSync(server.repository, repository, "junction");
  return { ...server, repository, asRegistered: true };
}

/** The worktree disappears; answers how many entries Keiko's own clean-up left, if it ran. */
async function loseWorktree(server, { gone, cleaned }, root) {
  if (!cleaned) server.stop();
  if (gone) deleteWorktree(server, root);
  if (!cleaned) return undefined;
  const entries = await cleanUpWorktree(await server.pair(), server.repository);
  server.stop();
  return entries;
}

function deleteWorktree({ repository }, root) {
  if (realpathSync(root) === realpathSync(repository)) throw new Error("no worktree was made");
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

/** The new release alone, on a folder no earlier window knew. */
async function measureFolder(server, { from, to, modules, way }) {
  const update = await installRelease(modules, to);
  server.start();
  await activateCustomerModel(await server.pair());
  const { text, ...seen } = await useFolderWindow(server, { slow: way.folder === "slow" });
  process.stdout.write(`window: ${withoutPaths(text).replaceAll("\n", " | ").slice(-1_500)}\n`);
  const facts = { update, updated: isInstalled(update, from, to), ...seen };
  return { ...facts, verdict: folderVerdict(facts) };
}

async function measure({ from, to, way }) {
  const modules = (await npm(["root", "--global"])).stdout.trim();
  const first = await installRelease(modules, from);
  if (first.installed !== from) throw new Error("the first installation failed");
  const twin = await startCustomerShapeLiteLlmTwin();
  const server = await serverFor(way, modules, twin);
  try {
    if (way.folder) return await measureFolder(server, { from, to, modules, way });
    addCodingProject(server.repository);
    server.start();
    await activateCustomerModel(await server.pair());
    // In Local the task itself changes the person's folder, as they asked it to.
    const compare = way.place === "worktree" ? ownWork(server.repository, SOURCE) : undefined;
    const before = await useWindow(server, way);
    const entries = await loseWorktree(server, way, before.root);
    const update = await installRelease(modules, to);
    server.start();
    const { left, ...after } = await workOn(server, before, way);
    const saved = savedWindow(before.kept);
    const worktreeBefore = before.root !== server.repository;
    const followsLink = JSON.stringify(before.kept).includes(LINK);
    const { taskBefore, placeBefore } = before;
    const start = { taskBefore, placeBefore, worktreeBefore, saved, followsLink, entries };
    const facts = {
      ...start,
      update,
      ready: isReady(way, start) && (!way.linked || isLinkedReady(way, start)),
      updated: isInstalled(update, from, to),
      ...after,
      own: compare?.(),
      place: await placeInUse(await server.pair()),
    };
    const verdict = windowVerdict(way, facts);
    if (verdict !== "kept-working") return { ...facts, verdict };
    return { ...facts, verdict, ...(await continueWith(server, way, left)) };
  } finally {
    process.stderr.write(`final stop: ${attempt(server.stop)}\n`);
    reportTimeline(server.stateDir);
    await twin.close();
  }
}

/** What some ways ask of Keiko once the window kept working. */
async function continueWith(server, { askServer, goesOn }, left) {
  if (askServer) {
    const serverAnswers = await askForOwnFolder(server);
    return { serverAnswers, verdict: ownFolderVerdict(serverAnswers) };
  }
  if (!goesOn) return {};
  const steps = await goOn(server, left);
  return { steps, verdict: goesOnVerdict(steps) };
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
