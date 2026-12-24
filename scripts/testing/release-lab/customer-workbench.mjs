import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  activityLogLines,
  assertCustomerShapeModelActivation,
  assertNpmRuntimeAdmission,
  completedToolRoundTripEvidence,
} from "../../lib/customer-shape-evidence.mjs";
import {
  CUSTOMER_SHAPE_MODEL,
  CUSTOMER_SHAPE_RECOVERY_MODEL,
} from "../../lib/customer-shape-litellm-twin.mjs";
import {
  beforeLabRequestDeadline,
  openApiSession,
  selectLabCheckout,
  stopUnfinishedRun,
} from "../coding-workbench-lab/lab-common.mjs";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import { requestRunStart, watchRunWithCleanup } from "../coding-workbench-lab/wb-run.mjs";
import {
  addFinishedProject,
  addMavenProject,
  addWrapperProject,
  CODING_TASK,
  codingTaskPlan,
  codingTaskVerdict,
  heldEditPlan,
  offeredToolsPlan,
  runMavenWithoutKeiko,
  singleCheckDefect,
  singleCheckPlan,
  withoutPaths,
  WRAPPERS,
} from "./customer-coding-task.mjs";
import { editStoppedHalfway, isLost } from "./customer-halfway-edit.mjs";
import { editHinderedFiles, editWithoutHardLinks } from "./customer-held-files.mjs";
import { catchChanged, holdOpen } from "./windows-file-identity.mjs";
import { withMemoryPressure } from "./customer-memory.mjs";

export const SUPERVISED = { id: "supervised-coding", label: "Supervised workspace" };
const MODE = SUPERVISED;
export const ASK_FIRST = { id: "governed-assist", label: "Ask for approval" };
export const FULL_ACCESS = { id: "autonomous-delivery", label: "Full access" };
export const RUNS = "/api/coding-workbench/runtime/runs";
const RUN_BUDGET_MS = 180_000;
// A printed answer must not cost a case its own time.
const REPORT_BUDGET_MS = 60_000;

export async function until(observe, durationMs, failure) {
  const end = Date.now() + durationMs;
  do {
    const value = await observe();
    if (value) return value;
    await sleep(250);
  } while (Date.now() < end);
  throw new Error(failure);
}

// Longer than any step of Keiko; each case has its own limit.
const ANSWER_MS = 600_000;

export async function pairCustomerProduct({ port, pairingSecret }) {
  const session = await beforeLabRequestDeadline(Date.now() + 15_000, (options) =>
    openApiSession(
      `http://127.0.0.1:${port}`,
      { KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: pairingSecret },
      options,
    ),
  );
  // Only a request with a limit opens a connection of its own. Without one a poll of a busy server
  // meets a connection that the server is closing, and that reads like a defect of the product.
  const request = (method, path, body, options) =>
    session.request(method, path, body, { timeoutMs: ANSWER_MS, ...options });
  return { ...session, request };
}

export async function activateCustomerModel(session, modelId = CUSTOMER_SHAPE_MODEL, probes) {
  const activated = await session.request("POST", "/api/gateway/readiness", {
    modelId,
    ...(probes === undefined ? {} : { options: { probes } }),
  });
  await assertCustomerShapeModelActivation(activated.status, modelId, () => activated.json);
}

export async function startWorkbench(
  session,
  repository,
  taskIntent,
  model = CUSTOMER_SHAPE_MODEL,
  mode = MODE,
) {
  return requestRunStart(session, {
    repository: realpathSync(repository),
    text: taskIntent,
    mode,
    model,
  });
}

export function admitted(result) {
  const snapshot = result.json.snapshot ?? result.json;
  if (result.status >= 300 || typeof snapshot.runId !== "string") {
    const code = result.json.error?.code ?? "no error code";
    throw new Error(`the Workbench did not admit its run (HTTP ${result.status}, ${code})`);
  }
  return snapshot;
}

export async function observeRun(session, runId) {
  const result = await session.request("GET", `${RUNS}/${runId}`);
  const snapshot = result.json.snapshot ?? result.json;
  if (result.status !== 200 || snapshot.runId !== runId) {
    throw new Error("the installed Workbench did not return the named run");
  }
  return snapshot;
}

export async function watchRun(session, runId, approve = "none", budgetMs = RUN_BUDGET_MS) {
  const snapshot = await watchRunWithCleanup(session, runId, {
    approve,
    deadline: Date.now() + budgetMs,
  });
  // The closed code tells a refused sandbox from a refused program; without it both read "failed".
  if (snapshot?.failureCode !== undefined) {
    process.stdout.write(`run ended as ${snapshot.state}: ${snapshot.failureCode}\n`);
  }
  return snapshot;
}

export async function selectRepository(session, repository) {
  await selectLabCheckout(
    (path, body) => session.request("POST", path, body),
    realpathSync(repository),
    "main",
  );
}

const REQUESTED_BY = "studio-operator";

async function postWorkspace(session, path, body) {
  const answer = await session.request("POST", path, body);
  if (answer.status >= 300) throw new Error(`${path} answered HTTP ${answer.status}`);
  return answer.json;
}

/** Makes a worktree the one in use, also again after a restart. */
function activateWorktree(session, workspaceId) {
  const body = { workspaceId, requestedBy: REQUESTED_BY, acquireLock: false };
  return postWorkspace(session, "/api/task-workspaces/active", body);
}

/** Work in a checkout of its own, as the window sets it up; answers the folder of that checkout. */
export async function selectWorktree(session, repository) {
  const root = realpathSync(repository);
  const requestedBy = REQUESTED_BY;
  const post = (path, body) => postWorkspace(session, path, body);
  await post("/api/projects", { path: root });
  const { instance } = await post("/api/task-workspaces", {
    ...{ root, taskId: "customer-lab-task", baseBranch: "main", requestedBy },
  });
  await post("/api/task-workspaces/reconciliation", { root });
  await activateWorktree(session, instance.workspaceId);
  return instance;
}

/**
 * Keiko's own clean-up of a worktree whose folder is gone: it finds it missing, gives it up and
 * removes its entry. Answers how many worktrees it still knows for the project.
 */
export async function cleanUpWorktree(session, root) {
  const entries = async () =>
    (await postWorkspace(session, "/api/task-workspaces/reconciliation", { root })).report.entries;
  const [{ workspaceId }] = await entries();
  const step = (name, body) =>
    postWorkspace(session, `/api/task-workspaces/${workspaceId}/${name}`, {
      ...{ requestedBy: REQUESTED_BY, operatorApproved: true },
      ...body,
    });
  await step("repair", { strategy: "abandon-and-cleanup" });
  await step("cleanup", { mode: "request" });
  await step("cleanup", { mode: "complete" });
  return (await entries()).length;
}

function runLine(context, runId, op, fields) {
  return activityLogLines(context.stateDir).some(
    (line) =>
      line.op === op &&
      line.correlationId === runId &&
      Object.entries(fields).every(([key, value]) => (line[key] ?? line.extra?.[key]) === value),
  );
}

export async function prepareWorkbench(context) {
  const session = await pairCustomerProduct(context);
  await activateCustomerModel(session);
  await selectRepository(session, context.repository);
  return session;
}

export const SIMPLE_TASK = "Reply briefly without using a tool or changing any file.";

/** The raw answer, for a caller that measures when the window accepts a message again. */
export function requestSimpleRun(session, repository) {
  return startWorkbench(session, repository, SIMPLE_TASK);
}

export async function startSimpleRun(session, repository) {
  return admitted(await requestSimpleRun(session, repository));
}

const MISSING_PROGRAM_REASONS = Object.freeze({
  "helper-missing": "payload-missing",
  "reader-missing": "secure-read-helper-missing",
});

/** Up to npm 1.7.2 an installation that lost one of its programs has no Coding runtime at all. */
export function refusedWithoutProgram({ status, json }, lines, condition) {
  const reason = MISSING_PROGRAM_REASONS[condition];
  return (
    reason !== undefined &&
    status >= 300 &&
    ["CODING_RUNTIME_RUNTIME_UNAVAILABLE", "CODING_RUNTIME_UNAVAILABLE"].includes(
      json.error?.code,
    ) &&
    // The answer alone also covers a shutdown or a refused reservation; the server names the cause.
    lines.some(
      (line) =>
        line.op === "coding-runtime.dev-lane.refused" &&
        (line.reason ?? line.extra?.reason) === reason,
    )
  );
}

/** The states without the sandbox that differ in nothing but the rules for script files. */
const SCRIPT_STATES = ["script-rules", "helper-missing"];

export const scriptJudge = (condition, judgeScripts) =>
  SCRIPT_STATES.includes(condition) ? judgeScripts : () => [];

/** `judgeScripts` comes from the caller, because the module that has it builds on this one. */
export async function qualifyWorkbenchBoundary(context, judgeScripts) {
  const session = await prepareWorkbench(context);
  const firstModelRequest = context.twin.requests.length;
  const seatbelt = context.profile === "macos-seatbelt";
  if (seatbelt)
    context.twin.planSingleWorkspaceDiscovery(join(realpathSync(context.repository), "README.md"));
  const task = seatbelt ? "Find README.md with a read-only tool and report back." : SIMPLE_TASK;
  const answer = await startWorkbench(session, context.repository, task);
  if (refusedWithoutProgram(answer, activityLogLines(context.stateDir), context.condition)) {
    return "runtime-unavailable";
  }
  const started = admitted(answer);
  const finished = await watchRun(session, started.runId);
  if (context.profile === "windows-application-control") {
    const judged = scriptJudge(context.condition, judgeScripts);
    return qualifyWindowsBoundary(context, session, finished, judged);
  }
  return qualifySeatbeltBoundary(context, session, finished, firstModelRequest);
}

/** The read-only task and the coding task each need their own Seatbelt evidence. */
async function qualifySeatbeltBoundary(context, session, finished, firstModelRequest) {
  const toolRoundTrip = completedToolRoundTripEvidence(context.twin.requests, firstModelRequest);
  if (!toolRoundTrip) {
    throw new Error("the installed Seatbelt run did not complete its workspace discovery");
  }
  const coding = await completeCodingTask(context, session);
  context.stop();
  // A refused step may also end its run as failed; its own verdict says more than the evidence.
  if (coding.verdict !== "task-completed") return coding.verdict;
  for (const runId of [finished?.runId, coding.runId]) {
    assertNpmRuntimeAdmission(activityLogLines(context.stateDir), `macos-${process.arch}`, runId);
    const confined = runLine(context, runId, "runtime.confinement.spawned", {
      backend: "seatbelt",
      profile: "keiko-native",
      egressDisposition: "loopback-only",
    });
    if (!confined) throw new Error("the installed Workbench has no run-bound Seatbelt evidence");
  }
  return "seatbelt";
}

function assertWindowsIsolation(context, runId) {
  if (typeof runId !== "string" || !/^[a-zA-Z0-9_-]+$/u.test(runId)) {
    throw new Error("the Windows run has no valid evidence identity");
  }
  const manifest = JSON.parse(
    readFileSync(join(context.stateDir, "evidence", "coding-workbench", `${runId}.json`), "utf8"),
  );
  const attestations = manifest.sandboxAttestations ?? [];
  if (
    manifest.run?.runId !== runId ||
    attestations.length === 0 ||
    attestations.some(({ isolation }) => isolation !== "process-guard-unavailable")
  )
    throw new Error("the Windows runtime evidence did not mark its unavailable process guard");
  if (!runLine(context, runId, "runtime.process-guard.unguarded-reap", { outcome: "proven" })) {
    throw new Error("the Windows fallback did not record successful process cleanup");
  }
}

/**
 * The known npm 1.7.2 defect and nothing else: Windows refuses the start probe of the supervisor, the
 * refusal escapes the probe itself, and the run ends before any fallback was recorded.
 */
export function endedAtRefusedSupervisor(lines, runId) {
  const own = lines.filter(({ correlationId }) => correlationId === runId);
  return (
    !own.some(({ op }) => op === "runtime.process-guard.unavailable") &&
    own.some((line) => {
      const frames = line.frames ?? line.extra?.frames;
      return (
        line.op === "runtime.confinement.failed" &&
        line.errorKind === "internal" &&
        Array.isArray(frames) &&
        frames.some((frame) => /(?:^|\/)windowsUnguardedRuntime\.js:/u.test(frame))
      );
    })
  );
}

function assertUnguardedRun(context, runId) {
  // A missing helper is no refusal by Windows, so that case fixes no reason.
  const reason = context.condition === "helper-missing" ? {} : { reason: "spawn-refused" };
  if (!runLine(context, runId, "runtime.process-guard.unavailable", reason)) {
    throw new Error("the successful Windows run did not report process guard unavailable");
  }
  if (runLine(context, runId, "runtime.confinement.spawned", {})) {
    throw new Error("the Windows fallback reported contradictory sandbox evidence");
  }
  assertWindowsIsolation(context, runId);
}

function assertGuardedRun(context, runId) {
  if (
    !runLine(context, runId, "runtime.confinement.spawned", {}) ||
    runLine(context, runId, "runtime.process-guard.unavailable", {})
  )
    throw new Error("a run with allowed programs did not use its process guard");
}

/** The second run in the same window does real work; the first only proves that a run can start. */
async function qualifyWindowsBoundary(context, session, first, judgeScripts) {
  let task;
  const further = [];
  try {
    if (first?.state === "succeeded") task = await completeCodingTask(context, session);
    if (task?.verdict === "task-completed") further.push(...(await judgeScripts(context, session)));
  } finally {
    if (context.condition === "programs-allowed") {
      further.push(await offeredShell(context, session));
      further.push(await runSingleChecks(context, session));
      // Last, because it restarts Keiko.
      further.push(await editHindered(context, session));
    }
  }
  context.stop();
  return windowsTaskVerdict(context, windowsBoundaryVerdict(context, first), task, further);
}

function windowsTaskVerdict(context, boundary, task, further) {
  if (task === undefined) return boundary;
  if (boundary === "process-guard-active") assertGuardedRun(context, task.runId);
  else assertWindowsIsolation(context, task.runId);
  if (task.verdict !== "task-completed") return task.verdict;
  // A lost text of the person outweighs every other finding of a candidate that can do its work.
  return further.find(isLost) ?? further.find((defect) => defect !== undefined) ?? boundary;
}

/** Why Keiko refused an edit of this run, by its own log. */
export function refusedEditReason(lines, runId) {
  const refused = lines.findLast(
    (line) => line.op === "coding-runtime.edit.refused" && line.correlationId === runId,
  );
  return refused?.reasonCode ?? refused?.extra?.reasonCode;
}

async function runPlanned(context, session, repository, intent, plan) {
  context.twin.planToolSequence(plan);
  const started = admitted(await startWorkbench(session, repository, intent));
  const watched = onlyExpectedApprovals(session, plan);
  const run = (await watchRun(watched, started.runId, "all", REPORT_BUDGET_MS))?.state;
  return { run, refusal: refusedEditReason(activityLogLines(context.stateDir), started.runId) };
}

async function runHeldEdit(context, session, repository, beforeEdit) {
  let over = false;
  const answered = () => over || plan.outcome !== undefined;
  const plan = heldEditPlan(repository, () => beforeEdit?.(answered));
  try {
    const { run } = await runPlanned(context, session, repository, "Change the sum.", plan);
    return { run, outcome: plan.outcome };
  } finally {
    // A run that ended without an answer must not leave the wait for Keiko's first touch behind.
    over = true;
  }
}

/** Edits files that something hinders. One state restarts Keiko, so the session changes. */
async function editHindered(context, session) {
  let current = session;
  let worktree;
  const bench = {
    select: (repository) => selectRepository(current, repository),
    local: async (repository) => {
      await selectRepository(current, repository);
      return repository;
    },
    worktree: async (repository) => {
      worktree ??= await selectWorktree(current, repository);
      await activateWorktree(current, worktree.workspaceId);
      return worktree.managedWorktreePath;
    },
    ...{ catchChanged, holdOpen, wait: sleep },
    run: (repository, intent, plan) => runPlanned(context, current, repository, intent, plan),
    edit: (repository, beforeEdit) => runHeldEdit(context, current, repository, beforeEdit),
    restart: async (meanwhile, atOnce = false) => {
      if (atOnce) await killKeiko(context);
      else context.stop();
      await meanwhile();
      context.start();
      current = await pairCustomerProduct(context);
      if (atOnce) await confirmInterruptedRun(current);
    },
  };
  await editWithoutHardLinks(bench, process.env.KEIKO_CUSTOMER_PLAIN_DRIVE);
  const parent = dirname(context.repository);
  const halfway = await editStoppedHalfway(bench, parent);
  const hindered = await editHinderedFiles(bench, parent);
  return isLost(halfway) ? halfway : (hindered ?? halfway);
}

/**
 * Projects that are only tested, each in a folder with a space in its name, as below a person's
 * folder with two names. Answers the first defect; what Keiko told its model is printed for each.
 */
async function runSingleChecks(context, session) {
  const defects = [await runSingleCheck(context, session, "npm check", addFinishedProject)];
  const own = await ownMavenWorks(context);
  const maven = await runSingleCheck(context, session, "maven check", addMavenProject, true);
  if (own) defects.push(maven);
  else process.stdout.write("maven check: not judged, the person's own Maven failed\n");
  for (const [name, wrapper] of Object.entries(WRAPPERS)) {
    const add = (root) => addWrapperProject(root, wrapper);
    defects.push(await runSingleCheck(context, session, `${name} wrapper`, add));
  }
  return defects.find((defect) => defect !== undefined);
}

/** Java below Program Files can be shared with every sandbox, so there Keiko may not leave it out. */
const managedJava = () => {
  const [home, programs] = [process.env.JAVA_HOME, process.env.ProgramFiles];
  if (home === undefined || programs === undefined) return false;
  return home.toLowerCase().startsWith(`${programs.toLowerCase()}\\`);
};

/** In a copy of its own, so it cannot change what Keiko's step finds in the project. */
export async function ownMavenWorks(context) {
  try {
    const copy = join(dirname(context.repository), "maven-without-keiko");
    createRepository(copy, "https://code.example.invalid/team/maven-without-keiko.git");
    addMavenProject(copy);
    return await runMavenWithoutKeiko(copy);
  } catch (error) {
    process.stdout.write(`maven without Keiko: not measured, ${error.name}\n`);
    return false;
  }
}

async function runSingleCheck(context, session, label, addProject, mayLackJava = false) {
  const name = label.replace(" ", "-");
  const plan = singleCheckPlan(label);
  try {
    const repository = join(dirname(context.repository), label);
    createRepository(repository, `https://code.example.invalid/team/${name}.git`);
    addProject(repository);
    await selectRepository(session, repository);
    context.twin.planToolSequence(plan);
    const started = admitted(await startWorkbench(session, repository, "Run the tests."));
    const person = trustWhenAsked(session, realpathSync(repository));
    const watched = onlyExpectedApprovals(person.session, plan);
    const finished = await watchRun(watched, started.runId, "all");
    process.stdout.write(`${label}: run ${finished?.state}\n`);
  } catch (error) {
    const reason = withoutPaths(`${error.name} ${error.code ?? ""} ${error.message}`).slice(0, 200);
    process.stdout.write(`${label}: ${reason}\n`);
  }
  const defect = singleCheckDefect(plan.answer, mayLackJava && !managedJava());
  process.stdout.write(`${label}: ${defect ?? "as expected"}\n`);
  return defect === undefined ? undefined : `${name}-${defect}`;
}

/**
 * Full access allows the most, so a shell that it does not offer is offered nowhere. The sentences
 * that still name a shell are printed for a person to judge.
 */
async function offeredShell(context, session) {
  const plan = offeredToolsPlan();
  try {
    await selectRepository(session, context.repository);
    context.twin.planToolSequence(plan);
    const started = await startWorkbench(
      ...[session, context.repository, "Say what you can do."],
      ...[CUSTOMER_SHAPE_MODEL, FULL_ACCESS],
    );
    await watchRun(session, admitted(started).runId, "none", REPORT_BUDGET_MS);
  } catch (error) {
    process.stdout.write(`full access: ${withoutPaths(error.message).slice(0, 200)}\n`);
  }
  if (plan.offered === undefined) return "full-access-not-measured";
  process.stdout.write(`full access offers: ${[...plan.offered].sort().join(" ")}\n`);
  for (const text of plan.shellTexts)
    process.stdout.write(`names a shell: ${withoutPaths(text).slice(0, 300)}\n`);
  return plan.offered.has("shell") ? "shell-offered" : undefined;
}

/** Windows without a sandbox must offer Keiko's governed tools only. No step at all offered none. */
function assertOfferedTools({ results, tools }, expected) {
  if (results.length > 0 && tools !== expected) throw new Error(`the run offered ${tools} tools`);
}

async function trustProject(session, projectId) {
  const trust = await session.request("POST", "/api/editor/verification/trust", { projectId });
  if (trust.status >= 300) {
    throw new Error(`the package-script decision was refused (HTTP ${trust.status})`);
  }
}

/**
 * The person at the window: allows the project's own scripts when the run stops for that question,
 * and never before. So the task also proves that Keiko asks. A changed package.json ends the
 * decision, so every new stop is answered, but one stop only once. A stop that follows between two
 * readings shows only in the revision of the run.
 */
export function trustWhenAsked(session, projectId) {
  let asked = false;
  let answered;
  const request = async (method, path, ...rest) => {
    const answer = await session.request(method, path, ...rest);
    const snapshot = answer.json?.snapshot ?? answer.json;
    if (method !== "GET" || snapshot?.state === undefined) return answer;
    const stop =
      snapshot.state === "paused" && snapshot.pauseReason === "workspace-script-trust"
        ? `stopped at ${snapshot.revision}`
        : undefined;
    const isNew = stop !== undefined && stop !== answered;
    answered = stop;
    if (isNew) {
      asked = true;
      process.stdout.write("the run asked a person before it runs the project's scripts\n");
      await trustProject(session, projectId);
    }
    return answer;
  };
  return {
    asked: () => asked,
    session: Object.create(session, { request: { value: request } }),
  };
}

/** Every governed check of the project runs its scripts, on this machine or in the sandbox. */
export function assertScriptsTrusted({ results, tools }, asked) {
  if (tools !== "governed") return;
  const ran = results.some(
    ({ proves, usable, via }) =>
      /(?:-test|checks-alone)$/u.test(proves) && usable && via !== "shell",
  );
  if (ran && !asked) throw new Error("the project's scripts ran although no person was asked");
}

async function completeCodingTask(context, session) {
  const root = realpathSync(context.repository);
  const expectedTools = context.profile === "macos-seatbelt" ? "native" : "governed";
  // The sandboxed shell of a Mac runs a script like any other command and asks about the command.
  if (expectedTools === "native") await trustProject(session, root);
  const person = trustWhenAsked(session, root);
  const plan = codingTaskPlan(root);
  context.twin.planToolSequence(plan);
  const started = admitted(await startWorkbench(session, context.repository, CODING_TASK));
  let finished;
  try {
    finished = await watchRun(onlyExpectedApprovals(person.session, plan), started.runId, "all");
  } finally {
    process.stdout.write(`tools offered: ${[...plan.offered].sort().join(" ")}\n`);
    for (const result of plan.results) process.stdout.write(`${JSON.stringify(result)}\n`);
  }
  assertOfferedTools(plan, expectedTools);
  assertScriptsTrusted(plan, person.asked());
  const verdict = codingTaskVerdict(plan.results, root);
  process.stdout.write(`coding task: ${verdict}, run ${finished?.state}, ${plan.tools} tools\n`);
  reportEditPath(context, started.runId);
  if (verdict === "task-completed" && finished?.state !== "succeeded") {
    throw new Error("the finished coding task did not end as a successful run");
  }
  return { runId: started.runId, verdict };
}

/** Approves what the plan expects a person to be asked; any other question fails the case. */
export function onlyExpectedApprovals(session, plan) {
  const request = (method, path, ...rest) => {
    if (method === "POST" && path.endsWith("/approvals") && !plan.mayAsk()) {
      throw new Error("Keiko asked a person before a governed step of the coding task");
    }
    return session.request(method, path, ...rest);
  };
  return Object.create(session, { request: { value: request } });
}

const EDIT_OPS = new Set([
  "coding-runtime.edit.refused",
  "coding-runtime.editor-mutation.settled",
  "coding-runtime.editor-review.decided",
]);

/** Whether the run's edits went through Keiko's own edit path, from what the server recorded. */
export function reportEditPath(context, runId) {
  const lines = activityLogLines(context.stateDir).filter(
    ({ op, correlationId }) => correlationId === runId && EDIT_OPS.has(op),
  );
  const paths = new Set(lines.map((line) => line.executionPath ?? line.extra?.executionPath));
  paths.delete(undefined);
  process.stdout.write(
    `server-side edit records: ${lines.length}${paths.size > 0 ? ` (${[...paths].join(", ")})` : ""}\n`,
  );
}

/** The run's end and its own log lines, by closed fields only: the job log is public. */
export function unclosedOutcome(lines, finished) {
  const own = lines
    .filter(
      ({ correlationId }) => finished?.runId !== undefined && correlationId === finished.runId,
    )
    .map((line) =>
      [line.op, line.errorKind ?? line.extra?.errorKind, line.reason ?? line.extra?.reason]
        .filter((field) => field !== undefined)
        .join(":"),
    );
  return `unclosed outcome: state ${finished?.state ?? "none"}, failure ${finished?.failureCode ?? "none"}, run lines ${own.join(" ") || "none"}`;
}

function windowsBoundaryVerdict(context, finished) {
  const runId = finished?.runId;
  if (finished?.state === "succeeded") {
    assertNpmRuntimeAdmission(activityLogLines(context.stateDir), "windows-x64", runId);
    if (["programs-allowed", "reader-missing"].includes(context.condition)) {
      assertGuardedRun(context, runId);
      return "process-guard-active";
    }
    assertUnguardedRun(context, runId);
    return "process-guard-unavailable";
  }
  // The controlling Windows job also requires the OS denial for this exact supervisor name.
  if (
    finished?.state === "failed" &&
    endedAtRefusedSupervisor(activityLogLines(context.stateDir), runId)
  )
    return "supervisor-blocked";
  // Names what the run did instead; the machine and its log are gone once the job ends.
  process.stdout.write(`${unclosedOutcome(activityLogLines(context.stateDir), finished)}\n`);
  throw new Error("the Windows run did not expose a closed application-control outcome");
}

async function crashInterruptedRun(context, session) {
  context.twin.delayAcceptedStreamingBy(20_000);
  const from = context.twin.requests.length;
  const started = admitted(await startWorkbench(session, context.repository, SIMPLE_TASK));
  await until(
    async () => {
      const current = await observeRun(session, started.runId);
      return (
        current.state === "running" &&
        context.twin.requests.slice(from).some((entry) => entry.delayed)
      );
    },
    60_000,
    "the interrupted run never reached an active model turn",
  );
  await killKeiko(context);
  context.twin.delayAcceptedStreamingBy(0);
  context.start();
  return started;
}

/** The server ends as in a power cut: at once, without any cleaning up. */
async function killKeiko(context) {
  // This fresh, private state directory belongs to just the installed CLI just launched here.
  const [pidText, launchId] = readFileSync(join(context.stateDir, "ui.pid"), "utf8").split(
    /\r?\n/u,
  );
  const pid = Number(pidText);
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    pid === process.pid ||
    !/^[a-f0-9]{32}$/u.test(launchId)
  ) {
    throw new Error("the installed app did not publish its owned process identity");
  }
  process.kill(pid, "SIGKILL");
  await until(
    async () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        return true;
      }
    },
    15_000,
    "the interrupted app did not exit",
  );
}

/** What a person does after an interruption: they see the interrupted run and confirm it. */
async function confirmInterruptedRun(session) {
  const { json } = await session.request("GET", "/api/coding-workbench/runtime/status");
  const { state, runId } = json.snapshot ?? json;
  if (state !== "recovery-required") return;
  const body = { requestId: runId, acknowledged: true };
  const answer = await session.request("POST", `${RUNS}/${runId}/recovery-ack`, body);
  process.stdout.write(`interrupted run confirmed: HTTP ${answer.status}\n`);
}

export async function qualifyRecovery(context) {
  const session = await prepareWorkbench(context);
  const baseline = admitted(await startWorkbench(session, context.repository, SIMPLE_TASK));
  if ((await watchRun(session, baseline.runId))?.state !== "succeeded") {
    throw new Error("the pre-interruption Workbench run did not succeed");
  }
  const interrupted = await crashInterruptedRun(context, session);
  const resumed = await pairCustomerProduct(context);
  const retained = await observeRun(resumed, interrupted.runId);
  if (retained.state !== "recovery-required" || typeof retained.conversationId !== "string") {
    throw new Error("missing recovered interruption");
  }
  const acknowledgement = await resumed.request("POST", `${RUNS}/${retained.runId}/recovery-ack`, {
    requestId: retained.runId,
    acknowledged: true,
  });
  const held = await observeRun(resumed, retained.runId);
  if (
    acknowledgement.status >= 300 ||
    held.state !== "recovery-required" ||
    held.recoveryAcknowledged !== true
  ) {
    throw new Error("the recovery acknowledgement did not preserve the interrupted run");
  }
  return qualifySuccessor(context, resumed, held);
}

function recoveryWithheldReadiness(context, correlationId) {
  return (
    typeof correlationId === "string" &&
    runLine(context, correlationId, "gateway.readiness.automatic.withheld", { reason: "live-run" })
  );
}

function profilePath(check, modelId) {
  return `/api/coding-sidecar/gateway/profile?check=${check}&modelId=${encodeURIComponent(modelId)}`;
}

function recoveryProfilePath(check) {
  return profilePath(check, CUSTOMER_SHAPE_RECOVERY_MODEL);
}

/** Whether the Workbench may use the chosen model, asked without testing the model itself. */
export function modelProfile(session) {
  return session.request("GET", profilePath("use", CUSTOMER_SHAPE_MODEL));
}

async function startRecoveryReadiness(context, session) {
  await activateCustomerModel(session, CUSTOMER_SHAPE_RECOVERY_MODEL, ["chat"]);
  const held = context.twin.holdNextModelRequest(CUSTOMER_SHAPE_RECOVERY_MODEL);
  // Save a real gateway timeout change while the initial model proof is in flight.
  // This invalidates its generation while retaining the model's activated connection.
  const profileRead = session.request("GET", recoveryProfilePath("1")).catch(() => undefined);
  try {
    await until(held.entered, 10_000, "the successor Workbench did not start its model proof");
    const timeoutMs = 31_000;
    const updated = await session.request("POST", "/api/gateway/setup", {
      preserveExisting: true,
      timeoutMs,
    });
    if (
      updated.status !== 200 ||
      updated.json.ok !== true ||
      !updated.json.config?.providers?.some(
        (provider) =>
          provider.modelId === CUSTOMER_SHAPE_RECOVERY_MODEL && provider.timeoutMs === timeoutMs,
      )
    )
      throw new Error("the concurrent configuration update failed");
  } finally {
    held.release();
    await profileRead;
  }
  const profile = await profileRead;
  if (profile?.status !== 200 || typeof profile.correlationId !== "string") {
    throw new Error("the successor Workbench profile read failed");
  }
  return profile.correlationId;
}

async function qualifySuccessor(context, session, retained) {
  const checkId = await startRecoveryReadiness(context, session);
  const ready = await until(
    async () => {
      if (recoveryWithheldReadiness(context, checkId)) return { withheld: true };
      const profile = await session.request("GET", recoveryProfilePath("use"));
      if (profile.status === 200 && profile.json.status === "available") return { withheld: false };
      return undefined;
    },
    45_000,
    "the successor model proof did not settle",
  );
  if (ready.withheld) {
    context.stop();
    return "successor-refused";
  }
  const result = await startWorkbench(
    session,
    context.repository,
    "Complete a new synthetic task.",
    CUSTOMER_SHAPE_RECOVERY_MODEL,
  );
  const successor = admitted(result);
  if (successor.runId === retained.runId) {
    throw new Error("the successor did not start a distinct Workbench task");
  }
  const finished = await watchRun(session, successor.runId);
  if (
    finished?.state !== "succeeded" ||
    typeof finished.conversationId !== "string" ||
    finished.conversationId === retained.conversationId
  ) {
    throw new Error("the independent Workbench successor did not succeed");
  }
  context.stop();
  assertNpmRuntimeAdmission(
    activityLogLines(context.stateDir),
    `macos-${process.arch}`,
    successor.runId,
  );
  if (
    !runLine(context, retained.runId, "coding-runtime.run.recovery-pending", {
      origin: "interrupted",
    })
  ) {
    throw new Error("the interrupted run lacks startup recovery evidence");
  }
  return "successor-succeeded";
}

export async function qualifySmallMachine(context) {
  const session = await prepareWorkbench(context);
  const baseline = admitted(await startWorkbench(session, context.repository, SIMPLE_TASK));
  if ((await watchRun(session, baseline.runId))?.state !== "succeeded") {
    throw new Error("the unconstrained memory control did not succeed");
  }
  const { verdict, runId } = await withMemoryPressure(async (assertPressure) => {
    const started = admitted(await startWorkbench(session, context.repository, SIMPLE_TASK));
    const verdict = await observeMemoryAdmission(session, started.runId, assertPressure);
    return { verdict, runId: started.runId };
  });
  context.stop();
  if (verdict === "low-memory-succeeded") {
    assertNpmRuntimeAdmission(activityLogLines(context.stateDir), "windows-x64", runId);
    if (!runLine(context, runId, "coding-runtime.host-memory-admission", { state: "admitted" })) {
      throw new Error("the memory run has no production admission evidence");
    }
  } else if (
    !runLine(context, runId, "coding-runtime.host-memory-admission", {
      state: "queued",
      reason: "memory-pressure",
    })
  ) {
    throw new Error("the memory run has no production pressure-wait evidence");
  }
  return verdict;
}

async function observeMemoryAdmission(session, runId, assertPressure) {
  let waiting = 0;
  try {
    return await until(
      async () => {
        const current = await observeRun(session, runId);
        assertPressure();
        waiting = current.startupMemoryWait === "memory-pressure" ? waiting + 1 : 0;
        if (waiting >= 12) return "memory-admission-wait";
        if (current.state === "succeeded") return "low-memory-succeeded";
        if (["failed", "cancelled", "recovery-required"].includes(current.state)) {
          throw new Error("the memory run ended without an admission verdict");
        }
        return undefined;
      },
      RUN_BUDGET_MS,
      "missing Workbench memory admission outcome",
    );
  } finally {
    await stopUnfinishedRun(
      (path, body) => session.request("POST", path, body),
      runId,
      await observeRun(session, runId),
    );
  }
}
