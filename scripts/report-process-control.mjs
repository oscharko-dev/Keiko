#!/usr/bin/env node
// Statistical process control of Keiko's delivery (#4858, docs/qa/process-control.md):
//
//   node scripts/report-process-control.mjs [--json] [--publish] [--proofs <file.jsonl>]
//
// Reads run, pull request, label and release metadata from the GitHub API, walks the charts of
// docs/qa/instruments/process-control.json and prints the notice board. `--publish` also writes it
// to the permanent issue, one comment per alarm; only the workflow may, because an alarm counts by
// its author. `--proofs` adds local-CI comparisons to a run by hand.
//
// Exit 0: no open alarm that stops proof reuse. Exit 3: at least one is open. Anything else: not
// measured. A crash of Node ends with 1, so 1 must never mean a measured alarm. The workflow turns 3
// into a warning and withholds the permission for local proofs; only "not measured" makes it red.
//
// Token: GH_TOKEN or GITHUB_TOKEN. Repository: GITHUB_REPOSITORY, default oscharko-dev/Keiko.

import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { startedDirectly } from "./lib/started-directly.mjs";
import {
  answerAuthors,
  answeredAlarms,
  boardBody,
  boardChanges,
  isOpen,
  openKeys,
  readBoard,
  waitingEvents,
} from "./lib/process-control-board.mjs";
import {
  CONTROL_KEY,
  DISAGREEMENT_KEY,
  evaluate,
  MEASUREMENT_KEY,
  PLAN_PATH,
  validatePlan,
  windowStart,
} from "./lib/process-control-plan.mjs";
import { readReviews } from "./lib/process-control-reviews.mjs";
import { githubReader, maintainersAmong, readProcess } from "./lib/process-control-sources.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL = new Set(["success", "failure", "partial", "not-run"]);
const GITHUB = new Set(["success", "failure", "not-run"]);
const ALARM_EXIT = 3;

/** The comparisons of the local CI, one JSON line each; the last line per tree and job counts. */
export function parseProofs(text) {
  const latest = new Map();
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const proof = JSON.parse(line);
    const valid =
      proof.schema === 1 &&
      LOCAL.has(proof.local) &&
      GITHUB.has(proof.github) &&
      Number.isFinite(Date.parse(proof.at)) &&
      [proof.head, proof.tree, proof.job].every((field) => typeof field === "string");
    if (!valid) throw new TypeError(`local proof line ${String(index + 1)} is malformed`);
    latest.set(`${proof.tree} ${proof.job}`, proof);
  }
  return [...latest.values()];
}

function option(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  if (argv[index + 1] === undefined) throw new TypeError(`${name} needs a value`);
  return argv[index + 1];
}

function githubWriter(repo, token, fetch) {
  return async (method, path, body) => {
    const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({ body }),
    });
    if (!response.ok)
      throw new Error(`GitHub API ${String(response.status)} for ${method} ${path}`);
    return response.json();
  };
}

/** Writes the changed alarms and returns the comment of every open one. */
async function publishAlarms(write, issue, board, changes) {
  if (issue <= 0) throw new Error("the plan names no notice board issue");
  const comments = new Map(board.filter(isOpen).map(({ key, id }) => [key, id]));
  for (const change of changes) {
    const path =
      change.kind === "create"
        ? `issues/${String(issue)}/comments`
        : `issues/comments/${String(change.id)}`;
    const written = await write(change.kind === "create" ? "POST" : "PATCH", path, change.body); // NOSONAR javascript:S9382 -- two comments posted at once can land in either order
    comments.set(change.key, written.id);
  }
  return comments;
}

function connection(env) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!token) throw new Error("GH_TOKEN or GITHUB_TOKEN is required");
  return { token, repo: env.GITHUB_REPOSITORY || "oscharko-dev/Keiko" };
}

async function currentBoard(reader, issue) {
  if (issue <= 0) return [];
  const { comments: total } = await reader.get(`issues/${String(issue)}`);
  const comments = await reader.pages(`issues/${String(issue)}/comments`, "comment");
  // A missing comment may be an open alarm, or the answer to one.
  if (!Number.isInteger(total) || comments.length < total) {
    throw new RangeError(`GitHub sent ${comments.length} of ${total} comments of the notice board`);
  }
  return readBoard(comments, await maintainersAmong(reader, answerAuthors(comments)));
}

/** Only shown: read after the alarms are out, and a failure here must not cost the measurement. */
async function shownReviews(reader, plan, { pulls, comments }, warn = console.error) {
  try {
    return await readReviews(reader, plan.reviewer, pulls, comments);
  } catch (error) {
    warn(`report-process-control: the reviewer's findings could not be read — ${error.message}`);
    return null;
  }
}

async function measure(reader, plan, { now, proofs }) {
  const data = await readProcess(reader, plan, windowStart(plan, now), now);
  // Last, because an answer may arrive while the process is read.
  const board = await currentBoard(reader, plan.noticeBoardIssue);
  const evaluation = evaluate(plan, data, {
    now,
    answers: answeredAlarms(board),
    waiting: waitingEvents(board),
    proofs,
  });
  return { data, board, evaluation, open: openKeys(board, evaluation) };
}

function mayPublish(argv, env) {
  if (!argv.includes("--publish")) return false;
  if (env.GITHUB_ACTIONS === "true") return true;
  throw new Error("--publish belongs to the workflow: start process-control.yml instead");
}

/** The complete evaluation and its issue text; with a writer, alarms and text also go to GitHub. */
async function report(reader, write, plan, { data, board, evaluation, open }, { clock, warn }) {
  const issue = plan.noticeBoardIssue;
  const comments =
    write === null
      ? undefined
      : await publishAlarms(write, issue, board, boardChanges(board, evaluation, clock()));
  const reviews = await shownReviews(reader, plan, data, warn);
  const complete = { ...evaluation, reviews, requests: reader.requests() };
  const body = boardBody(complete, open, { issue, comments });
  if (write !== null) await write("PATCH", `issues/${String(issue)}`, body);
  return { complete, body };
}

function committedPlan() {
  return JSON.parse(readFileSync(join(ROOT, PLAN_PATH), "utf8"));
}

function readProofs(argv) {
  const file = option(argv, "--proofs");
  return file === undefined ? [] : parseProofs(readFileSync(file, "utf8"));
}

function print(argv, result, body, { env, log }) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, body);
  log(argv.includes("--json") ? JSON.stringify(result, null, 2) : body);
}

/** Measures, prints and, with `--publish`, writes the board. The options are seams for the tests. */
export async function main(
  argv,
  {
    env = process.env,
    log = console.log,
    warn,
    fetch = globalThis.fetch,
    now = new Date(),
    clock = () => new Date(),
    plan,
  } = {},
) {
  const { token, repo } = connection(env);
  const publish = mayPublish(argv, env);
  const chosen = validatePlan(plan ?? committedPlan());
  const proofs = readProofs(argv);
  const reader = githubReader(repo, token, { fetch });
  const measured = await measure(reader, chosen, { now, proofs });
  const write = publish ? githubWriter(repo, token, fetch) : null;
  const { complete, body } = await report(reader, write, chosen, measured, { clock, warn });
  const { open } = measured;
  print(argv, { ...complete, open }, body, { env, log });
  return stopsReuse(chosen, open) ? ALARM_EXIT : 0;
}

/** Whether one of the open alarms means that a local proof must not replace a GitHub check. */
export function stopsReuse(plan, open) {
  const stopping = new Set([
    CONTROL_KEY,
    DISAGREEMENT_KEY,
    MEASUREMENT_KEY,
    ...plan.characteristics.filter((entry) => entry.stopsReuse).map(({ id }) => id),
    ...plan.monitors
      .filter((entry) => entry.stopsReuse)
      .map(({ workflow }) => `missing-${workflow.replace(/\.yml$/u, "")}`),
  ]);
  return open.some((key) => stopping.has(key));
}

/** The exit code of one command-line run; a measurement that failed is never a verdict. */
export async function cli(argv, { error = console.error, ...deps } = {}) {
  try {
    return await main(argv, deps);
  } catch (error_) {
    error(`report-process-control: could not measure — ${error_.message}`);
    return 2;
  }
}

if (startedDirectly(import.meta)) {
  process.exitCode = await cli(process.argv.slice(2));
}
