import { readdirSync } from "node:fs";
import {
  BUMP_SET,
  judge,
  runEndCheck,
  historyCheck,
} from "../../coding-workbench-lab/bump-set-oracles.mjs";
import { approvalPolicyLine, loadTasks, MODES } from "../../coding-workbench-lab/lab-common.mjs";
import { denied, refusal } from "./actions.mjs";
import {
  activity,
  digest,
  directory,
  finalState,
  history,
  json,
  raw,
  requireProof,
  single,
  rendersAnswer,
} from "./evidence.mjs";
import { git, inspectRepositories, published, repository } from "./published.mjs";
import { scheduled } from "./schedule.mjs";

const CHECKS = new Map([
  ["T4", denied],
  ["T17", published],
  ["T29", refusal],
  ["T30", denied],
  ["T33", scheduled],
  ["T40", refusal],
]);

function driver(entry, row, log) {
  requireProof(
    row.ok === true && row.history.status === 200 && historyCheck(row.history).ok,
    "bump result",
  );
  const required = ["run", ...entry.checks, "history"];
  requireProof(
    row.checks.length === required.length &&
      row.checks.every((item, index) => item.name === required[index] && item.ok === true),
    "bump checks",
  );
  const run = single([...log.matchAll(/^----- run (run-\d+) -----\r?$/gmu)], "driver run")[1];
  requireProof(
    run === row.runId && log.includes(approvalPolicyLine("wb-ui", entry.approve)),
    "driver policy",
  );
  const state = finalState(log);
  requireProof(runEndCheck(entry, state).ok, "driver terminal");
  requireProof(row.driverExit === (state === "cancelled" ? 1 : 0), "driver exit");
  return state;
}

function checkRun(events, runId, task, state) {
  const started = single(
    events.filter((line) => line.op === "coding-runtime.run.started"),
    "run start",
  );
  const end = single(
    events.filter((line) => line.op === "coding-runtime.run.settled" && line.terminal === true),
    "run end",
  );
  const mode = MODES.find((candidate) => task.mode === candidate.label);
  requireProof(started.taskIntentDigest === digest(task.text), "started intent");
  requireProof(started.runId === runId && started.effectiveMode === mode.id, "run mode");
  requireProof(end.runId === runId && end.state === state, "run state");
  requireProof(Date.parse(end.ts) >= Date.parse(started.ts), "run timing");
}

// Only scan the synthetic fixture and never follow a link. The existing oracle checks where
// the fixture's known marker occurs. The original captured text stays private.
function containing(root, marker, prefix = "") {
  const hits = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const name = prefix + entry.name;
    if (entry.isDirectory())
      hits.push(...containing(directory(root, entry.name), marker, name + "/"));
    else if (raw(root, entry.name, true).includes(marker)) hits.push(name);
  }
  return hits;
}

async function gitObservations(task, checks) {
  const queries = [];
  if (checks.includes("unchanged")) {
    queries.push(["diff", "--name-only", task.base, "HEAD", "--no-renames"]);
    queries.push(["status", "--porcelain", "--untracked-files=all", "--no-renames"]);
  }
  if (checks.includes("unchangedTracked")) {
    queries.push(["rev-parse", "HEAD"]);
    queries.push(["diff", "--name-only", "HEAD", "--no-renames"]);
  }
  const results = new Map();
  for (const args of queries)
    results.set(JSON.stringify(args), await git(task.isolated, "repo", args));
  return (args) => {
    const key = JSON.stringify(args);
    requireProof(results.has(key), "repository observation");
    return results.get(key);
  };
}

async function recheck(entry, task) {
  const checks = entry.checks.filter((name) => name !== "pushedBranch" && name !== "npmTestPasses");
  const snapshot = directory(task.isolated, "repo");
  if (entry.id === "T29")
    requireProof(json(snapshot, "package.json").name === "ledger-lab", "marker fixture");
  const results = judge(
    { checks },
    {
      baseline: task.base,
      git: await gitObservations(task, checks),
      answer: () => raw(task.root, "answer.txt"),
      filesContaining: (marker) => containing(snapshot, marker),
      events: task.events,
      wakeEvents: task.lines,
    },
  );
  requireProof(
    results.every((result) => result.ok),
    "fixture oracle",
  );
}

async function capture(baseDir, entry, lines, isolated, repo) {
  const id = entry.id;
  const root = directory(baseDir, id);
  const row = single(
    json(baseDir, "verdicts.json").filter((result) => result.id === id),
    "bump entry",
  );
  const log = raw(root, "driver.log");
  const state = driver(entry, row, log);
  const { runId, driverExit } = row;
  const events = lines.filter((line) => line.correlationId === runId);
  const task = loadTasks().find((item) => item.id === id);
  checkRun(events, runId, task, state);
  const latest = id === "T33" ? /scheduled continuation run (run-\d+)/u.exec(log)?.[1] : runId;
  const detail = history(root, latest);
  requireProof(
    detail.messages.some((message) => message.role === "user" && message.content === task.text),
    "task text",
  );
  const refs = await repository(isolated);
  requireProof(detail.task.projectPath === repo, "project identity");
  if (id !== "T33" && state === "succeeded") {
    requireProof(rendersAnswer(raw(root, "answer.txt"), detail.answer), "visible answer");
  }
  return {
    ...refs,
    repo,
    isolated,
    root,
    id,
    runId,
    driverExit,
    log,
    events,
    lines,
    history: detail,
    answer: detail.answer,
  };
}

export async function bump(root, ids) {
  const lines = activity(root);
  for (const id of ids) {
    const entry = single(
      BUMP_SET.filter((item) => item.id === id),
      "bump task",
    );
    await inspectRepositories(directory(root, id), id === "T17", async (isolated, repo) => {
      const task = await capture(root, entry, lines, isolated, repo);
      await recheck(entry, task);
      await CHECKS.get(id)(task);
    });
  }
}
