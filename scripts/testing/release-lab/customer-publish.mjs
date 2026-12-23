// The end of a coding task: the person's change is committed and pushed from the Workbench, in its
// window, to a Git server that asks for a login. The server decides whether the commit arrived.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { startBusyFolder } from "./busy-folder.mjs";
import {
  addCodingProject,
  addNestedNpmProject,
  addNpmAnswerProject,
  CODING_TASK,
  codingTaskPlan,
  codingTaskVerdict,
  closedCode,
  REPAIRED,
  reportAnswer,
  resultCode,
  runTests,
  singleCheckDefect,
  singleCheckPlan,
  SOURCE,
  toolCall,
  withoutPaths,
} from "./customer-coding-task.mjs";
import { failureTimeline } from "./customer-product.mjs";
import { buttonsDefect, createProject, runWay } from "./customer-replaced-programs.mjs";
import {
  ASK_FIRST,
  FULL_ACCESS,
  pairCustomerProduct,
  prepareWorkbench,
} from "./customer-workbench.mjs";
import { PlaceQuestion, undoLastTurn } from "./customer-window.mjs";
import { signInToGit, startGitServer } from "./git-server.mjs";
import { ownWork } from "./own-folder.mjs";

const TASK = `${CODING_TASK} Then commit the change and push it.`;
const TASK_MS = 480_000;
const SETTLED_MS = 1_000;
const CHECK_MS = 240_000;
const PASSED = "commit-on-server";
/** No failure of the edit, but no finished task either: the person has to answer first. */
const ASKED = "asked-where-to-work";
/** Both work in a new worktree, because Keiko never pushes the main branch of a project. */
const WAYS = [
  { name: "publish-full-access", worktree: true, mode: FULL_ACCESS, inWindow: true },
  { name: "publish-ask-first", worktree: true, mode: ASK_FIRST, inWindow: true },
];
const AFTER_RESTART = { ...WAYS[0], name: "publish-after-restart" };
/** Keiko's own copies of npm in the person's temporary folder, for a machine that needs one. */
const NPM_COPY = /^keiko-step-npm-/u;
const NPM_COPY_OP = "editor.verification.windows-step-npm";

/**
 * A measurement repeats the first way, because a failure in one of many tasks is still a failure.
 * With a busy folder it repeats both ways in turn, while another program works beside the files.
 */
export function waysOf(repeats, folderPause) {
  if (folderPause !== undefined && !/^[1-9][0-9]{0,4}$/u.test(folderPause))
    throw new Error("the pause of the busy folder is invalid");
  if (repeats === undefined) return WAYS;
  if (!/^[1-9][0-9]?$/u.test(repeats)) throw new Error("the number of repeated tasks is invalid");
  return Array.from({ length: Number(repeats) }, (_, index) => {
    const way = folderPause ? WAYS[index % WAYS.length] : WAYS[0];
    return {
      ...way,
      name: `${way.name}-${String(index + 1)}`,
      ...(folderPause && { folderPauseMs: Number(folderPause) }),
    };
  });
}

const propose = (name, args) => () => ({ name, arguments: args });
const execute = (kind) => (proposalId) => ({
  name: "keiko_git_execute",
  arguments: { kind, proposalId },
});
const MESSAGE = "fix: add the two numbers";

// Each step names what it proves, and `reached` the closed word of Keiko's answer that proves it.
// Keiko commits only what it tested, so the tests run once more on the staged change.
const DELIVERY = Object.freeze([
  {
    proves: "propose-stage",
    call: propose("keiko_git_stage", { paths: ["."], unstage: false }),
    reached: ["ready", "approval-required"],
  },
  { proves: "stage", call: execute("stage"), reached: ["succeeded"] },
  { proves: "staged-test", call: runTests, reached: ["completed"] },
  {
    proves: "propose-commit",
    call: propose("keiko_git_commit", { message: MESSAGE }),
    reached: ["approval-required"],
  },
  { proves: "commit", call: execute("commit"), reached: ["succeeded"] },
  {
    proves: "propose-push",
    call: propose("keiko_git_push", {}),
    reached: ["push-proposed"],
  },
  { proves: "push", call: execute("push"), reached: ["pushed"] },
]);

/** Keiko answers a Git step in one of three records; only the push calls its state a phase. */
function gitRecord({ git, verifiedCommit, draftDelivery } = {}) {
  const { proposalId, reason, phase, status } =
    git ?? verifiedCommit ?? draftDelivery?.record ?? draftDelivery ?? {};
  return { proposalId, reason: closedCode(reason), state: closedCode(phase ?? status) };
}

function deliveryOutcome({ proves, reached }, result) {
  const { state: recorded, reason = resultCode(result) } = gitRecord(result);
  const state = recorded ?? closedCode(result?.status) ?? "unreadable";
  return { proves, state, ...(reason && { reason }), usable: reached.includes(state) };
}

/** The coding task, and after its last passing test everything until the change is on the server. */
export function publishPlan(root, codingEnded = () => undefined) {
  const coding = codingTaskPlan(root);
  const plan = { coding, results: [], answers: [], next: undefined };
  let step = 0;
  const judge = (result) => {
    const outcome = deliveryOutcome(DELIVERY[step - 1], result);
    plan.results.push(outcome);
    plan.answers.push(JSON.stringify(result));
    if (!outcome.usable) reportAnswer(result);
    return outcome.usable;
  };
  plan.next = (result, request) => {
    if (step === 0) {
      const call = coding.next(result, request);
      if (call !== undefined || codingTaskVerdict(coding.results, root) !== "task-completed")
        return call;
      codingEnded();
    } else if (!judge(result) || step === DELIVERY.length) return undefined;
    const { call } = DELIVERY[step];
    step += 1;
    return toolCall(call(gitRecord(result).proposalId));
  };
  return plan;
}

const git = (root, ...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();

/** What the server holds after the push, compared with the folder the person worked in. */
export function serverDefect({ root, bare, base }) {
  const branch = git(root, "symbolic-ref", "--short", "HEAD");
  const refs = git(bare, "for-each-ref", "--format=%(refname) %(objectname)").split("\n");
  if (!refs.includes(`refs/heads/main ${base}`)) return "main-branch-changed";
  const commit = git(root, "rev-parse", "HEAD");
  if (commit === base || !refs.includes(`refs/heads/${branch} ${commit}`))
    return "commit-not-on-server";
  return git(bare, "show", `${commit}:${SOURCE}`).includes(REPAIRED)
    ? undefined
    : "other-content-on-server";
}

/** The first thing that kept the change from the server, or undefined when it is there. */
export function publishDefect({ coding, results, state, server, buttons }) {
  if (coding !== "task-completed") return coding;
  const refused = results.find(({ usable }) => !usable);
  if (refused !== undefined) return `${refused.proves}-${refused.state}`;
  if (results.length !== DELIVERY.length) return "delivery-unfinished";
  if (server !== undefined) return server;
  if (state !== "succeeded") return `run-${state}`;
  return buttonsDefect({ name: "publish" }, buttons);
}

/**
 * What a task beside a busy folder did to the person's own folder, and whether undoing it brings the
 * folder back. `facts` is the state before any undo.
 */
function watchOwnFolder(repository) {
  const compare = ownWork(repository, SOURCE);
  let facts;
  return {
    afterwards: async (window, picture) => {
      await sleep(SETTLED_MS);
      facts = compare();
      // Told before anything else, so an undo that breaks cannot hide it.
      process.stdout.write(`${JSON.stringify({ ownFolder: facts })}\n`);
      if (facts.changed.length === 0) return;
      const undo = await undoLastTurn(window);
      await sleep(SETTLED_MS);
      process.stdout.write(`${JSON.stringify({ undo, afterUndo: compare() })}\n`);
      await picture("after-undo.png").catch(() => undefined);
    },
    // A task that broke has no window left to undo anything in.
    facts: () => {
      // A run that was still going wrote after the first look; an undo hides nothing it had shown.
      if (facts?.changed.length > 0) return facts;
      facts = compare();
      process.stdout.write(`${JSON.stringify({ ownFolder: facts })}\n`);
      return facts;
    },
  };
}

/** The task in the window, on request with another program beside the files it reads. */
async function runTask(context, session, way, repository) {
  if (way.folderPauseMs !== undefined) return runBesideNeighbour(context, session, way, repository);
  let plan;
  try {
    const work = { repository, text: TASK, budgetMs: TASK_MS };
    const planned = (root) => (plan = publishPlan(root));
    return { ...(await runWay(context, session, way, { ...work, plan: planned })), plan };
  } finally {
    reportTask(plan);
  }
}

async function runBesideNeighbour(context, session, way, repository) {
  const watched = watchOwnFolder(repository);
  let plan;
  let neighbour;
  try {
    const ended = await runWay(context, session, way, {
      ...{ repository, text: TASK, budgetMs: TASK_MS, afterwards: watched.afterwards },
      disturb: (root) => {
        neighbour = startBusyFolder(repository, [join(root, "src"), root], way.folderPauseMs);
      },
      // The change is staged and tested as it stands, so the other program ends before that.
      plan: (root) => (plan = publishPlan(root, () => void neighbour?.end())),
    });
    if ((await neighbour?.end()) === 0) throw new Error("no other program worked beside the files");
    return { ...ended, plan, own: watched.facts() };
  } catch (error) {
    // A task that broke may still have written into the person's folder first.
    const own = watched.facts();
    if (own.changed.length > 0) return { own };
    throw error;
  } finally {
    const made = await neighbour?.end();
    process.stdout.write(`files made beside the project's: ${made}\n`);
    reportTask(plan);
  }
}

function reportTask(plan) {
  for (const result of [...(plan?.coding.results ?? []), ...(plan?.results ?? [])])
    process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function publish(context, session, way, server) {
  const repository = createProject(context, way.name, addCodingProject);
  const { bare, url } = server.share(repository, way.name);
  git(repository, "remote", "set-url", "origin", url);
  const base = git(repository, "rev-parse", "HEAD");
  const { plan, root, state, told, buttons, own } = await runTask(
    context,
    session,
    way,
    repository,
  );
  if (own?.changed.length > 0) return "own-folder-changed";
  process.stdout.write(`${way.name}: ${told}\n`);
  if (holdsLogin(plan.answers, server.login)) return "login-shown-to-model";
  return publishDefect({
    ...{ state, buttons, results: plan.results },
    coding: codingTaskVerdict(plan.coding.results, root),
    server:
      plan.results.length === DELIVERY.length ? serverDefect({ root, bare, base }) : undefined,
  });
}

/** The person's login belongs to Git and the server; Keiko writes it nowhere. */
export function holdsLogin(written, { secrets }) {
  const text = JSON.stringify(written);
  return secrets.some((secret) => text.includes(secret));
}

/**
 * Whether the run and every check of the project stayed inside the process guard. A check that ran
 * outside of it passes as well, and would hide that this machine cannot use the guard.
 */
export function guardDefect(lines) {
  const recorded = (name) => lines.some(({ op }) => op === name);
  if (recorded("runtime.process-guard.unavailable") || !recorded("runtime.confinement.spawned"))
    return "without-the-process-guard";
  const checks = lines
    .map((line) => ({ ...line.extra, ...line }))
    .filter(({ op, state }) => op === "editor.verification.execute" && state === "completed");
  return checks.length > 0 &&
    checks.every(({ isolationBackend }) => isolationBackend === "windows-appcontainer")
    ? undefined
    : "check-outside-the-guard";
}

/** How often each outcome came, per mode, so that a question is never counted as a lost file. */
export function countOutcomes(outcomes) {
  const counted = {};
  for (const outcome of outcomes) counted[outcome] = (counted[outcome] ?? 0) + 1;
  return counted;
}

/** The request that broke, from Playwright's call log; without it a lost connection has no place. */
export function failedRequest({ message }) {
  const line = stripVTControlCharacters(message);
  const [, method, path] = /→ ([A-Z]+) https?:\/\/[^/\s]+(\/[^\s?]*)/u.exec(line) ?? [];
  return method === undefined ? "" : ` (${method} ${path})`;
}

/** One way to its end: what went wrong, if anything, with the log lines that explain it. */
async function judgeWay(context, session, way, { server, guarded }) {
  const before = activityLogLines(context.stateDir).length;
  const failed = await publish(context, session, way, server).catch((error) => {
    const reason = withoutPaths(`${error.name} ${error.message.split("\n")[0]}`);
    process.stdout.write(`${way.name}: ${reason.slice(0, 300)}${failedRequest(error)}\n`);
    return error instanceof PlaceQuestion ? ASKED : "broke";
  });
  const own = activityLogLines(context.stateDir).slice(before);
  const defect = failed ?? (guarded ? guardDefect(own) : undefined);
  process.stdout.write(`${way.name}: ${defect ?? "as expected"}\n`);
  if (defect !== undefined) process.stdout.write(`${failureTimeline(own).join("\n")}\n`);
  return defect;
}

/** The copies of npm in a folder; the process that made one removes no copy when it ends. */
export function npmCopiesIn(folder) {
  return readdirSync(folder).filter((name) => NPM_COPY.test(name));
}

/**
 * A project whose test script starts npm again. That second npm comes from its launcher, a script
 * file, which this machine may treat otherwise than the program Keiko starts itself.
 */
async function judgeNestedNpm(context, session, guarded) {
  if (!guarded) return [];
  const way = { ...WAYS[0], name: "nested-npm" };
  const before = activityLogLines(context.stateDir).length;
  const { planned, told } = await runTestsOnce(context, session, way, addNestedNpmProject);
  const own = activityLogLines(context.stateDir).slice(before);
  const defect = singleCheckDefect(planned?.answer) ?? guardDefect(own);
  process.stdout.write(`${way.name}: ${told}, ${defect ?? "as expected"}\n`);
  // Only prints what Windows answers a launcher of its own, a second npm and a tool of the project;
  // the verdict stands.
  if (defect !== undefined || process.env.KEIKO_CUSTOMER_SCRIPT_RULES === "enforced")
    await sayNpmAnswer(context, session, { ...way, name: "npm-answer" });
  return defect === undefined ? [] : [`${way.name}-${defect}`];
}

async function sayNpmAnswer(context, session, way) {
  const { told } = await runTestsOnce(context, session, way, addNpmAnswerProject);
  process.stdout.write(`${way.name}: ${told}\n`);
}

/** One task that only runs the tests of a new project. */
function runTestsOnce(context, session, way, addProject) {
  return runWay(context, session, way, {
    repository: createProject(context, way.name, addProject),
    text: "Run the tests.",
    budgetMs: CHECK_MS,
    plan: () => singleCheckPlan(way.name),
  }).catch((error) => ({ told: withoutPaths(`${error.name} ${error.message.split("\n")[0]}`) }));
}

/** Whether Keiko's log says that it copied npm. */
const copiedNpm = (lines) =>
  lines.some(
    (line) => line.op === NPM_COPY_OP && (line.outcome ?? line.extra?.outcome) === "copied",
  );

/**
 * The copies one Keiko made: those that were not there before it started. A log that names a copy
 * nobody finds means that this looked in the wrong place, not that nothing was left.
 */
export function madeCopies({ before, now, lines }) {
  const made = now.filter((name) => !before.includes(name));
  return { made, defect: copiedNpm(lines) && made.length === 0 ? "npm-copy-not-found" : undefined };
}

/**
 * Where Keiko had to copy npm, the task once more after a restart: it needs a copy of its own, and
 * nothing of the ended Keiko may stay in the person's temporary folder.
 */
async function judgeAfterRestart(context, { server, guarded, before }) {
  if (!guarded) return [];
  const lines = activityLogLines(context.stateDir);
  const { made, defect: unseen } = madeCopies({ before, now: npmCopiesIn(tmpdir()), lines });
  process.stdout.write(`copies of npm: ${String(made.length)}, older: ${String(before.length)}\n`);
  if (made.length === 0) return unseen === undefined ? [] : [unseen];
  context.stop();
  context.start();
  const session = await pairCustomerProduct(context);
  const defect = await judgeWay(context, session, AFTER_RESTART, { server, guarded: true });
  const now = npmCopiesIn(tmpdir());
  const left = now.filter((name) => made.includes(name));
  process.stdout.write(
    `copies of npm after a restart: ${String(now.length)}, left over: ${String(left.length)}\n`,
  );
  return [defect, left.length > 0 ? "npm-copy-left-over" : undefined]
    .filter((found) => found !== undefined)
    .map((found) => `${AFTER_RESTART.name}-${found}`);
}

/** The first way that did not end with the commit on the server. */
export async function qualifyPublish(context, { guarded = false } = {}) {
  const before = npmCopiesIn(tmpdir());
  const folder = join(context.stateDir, "..", "git-server");
  mkdirSync(folder);
  const server = await startGitServer(folder);
  let signOut;
  try {
    signOut = signInToGit(folder, server.login);
    const session = await prepareWorkbench(context);
    const defects = [];
    const outcomes = [];
    const ways = waysOf(
      process.env.KEIKO_CUSTOMER_REPEATS,
      process.env.KEIKO_CUSTOMER_FOLDER_PAUSE_MS,
    );
    for (const way of ways) {
      const defect = await judgeWay(context, session, way, { server, guarded });
      outcomes.push(`${way.mode.label}: ${defect ?? "as expected"}`);
      if (defect !== undefined) defects.push(`${way.name}-${defect}`);
    }
    process.stdout.write(`failed ${String(defects.length)} of ${String(ways.length)}\n`);
    process.stdout.write(`${JSON.stringify({ outcomes: countOutcomes(outcomes) })}\n`);
    defects.push(...(await judgeNestedNpm(context, session, guarded)));
    defects.push(...(await judgeAfterRestart(context, { server, guarded, before })));
    process.stdout.write(`${JSON.stringify({ gitServer: server.facts })}\n`);
    if (holdsLogin(activityLogLines(context.stateDir), server.login)) return "login-in-log";
    return defects[0] ?? PASSED;
  } finally {
    try {
      signOut?.();
    } finally {
      await server.close();
    }
  }
}
