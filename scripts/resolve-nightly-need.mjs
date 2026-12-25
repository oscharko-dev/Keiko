#!/usr/bin/env node
// Whether a scheduled run has anything new to measure (#4858): not when this workflow's last finished
// run on `dev` was green for this very commit and none is still open. Anything else runs: another
// commit, a red, cancelled or missing last run, an open one, an answer that cannot be read, a repeated
// attempt.
//
//   node scripts/resolve-nightly-need.mjs <workflow file>

import { appendFileSync } from "node:fs";

import { startedDirectly } from "./lib/started-directly.mjs";

// Only these start the workflow on `dev` itself; a pull request's run measures another commit.
const DEV_EVENTS = new Set(["schedule", "workflow_dispatch"]);
const PAGE_SIZE = 50;

/** True only when the last run on `dev` succeeded on `sha` and no run there is still open. */
export function alreadyProven({ runs, sha, runId, attempt }) {
  if (attempt !== "1" || !Array.isArray(runs)) return false;
  const others = runs.filter(
    (run) => String(run?.id) !== runId && run?.head_branch === "dev" && DEV_EVENTS.has(run.event),
  );
  // A run still in flight may end red, and a skip started now would sort after it and hide it.
  if (others.some((run) => run.status !== "completed")) return false;
  const newestFirst = others.toSorted(
    (a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at),
  );
  const [last] = newestFirst;
  return last?.conclusion === "success" && last.head_sha === sha;
}

async function runsOf(workflow, env, request) {
  const path = `actions/workflows/${workflow}/runs?branch=dev&per_page=${String(PAGE_SIZE)}`;
  const url = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/${path}`;
  const ask = (authorization) =>
    request(url, {
      headers: { accept: "application/vnd.github+json", ...authorization },
      signal: globalThis.AbortSignal.timeout(30_000),
    });
  // The job's token may not be allowed to list runs; a public repository answers without one.
  let response = await ask({ authorization: `Bearer ${env.GITHUB_TOKEN}` });
  if (response.status === 401 || response.status === 403) response = await ask({});
  if (!response.ok) throw new Error(`GitHub answered ${String(response.status)}`);
  return (await response.json()).workflow_runs;
}

function lineFor(proven, workflow, env) {
  if (proven) {
    return `${env.GITHUB_SHA} passed the last run of ${workflow}; nothing new to measure.`;
  }
  if (env.GITHUB_RUN_ATTEMPT !== "1") return `This is a repeated attempt of ${workflow}; it runs.`;
  return `${workflow} has no settled green run of this commit; it runs.`;
}

/** The answer for this run; an unreadable list of runs means there is something to measure. */
export async function needOf(workflow, env, request = globalThis.fetch) {
  try {
    const runs = await runsOf(workflow, env, request);
    const proven = alreadyProven({
      runs,
      sha: env.GITHUB_SHA,
      runId: env.GITHUB_RUN_ID,
      attempt: env.GITHUB_RUN_ATTEMPT,
    });
    return { proven, line: lineFor(proven, workflow, env) };
  } catch (error) {
    return {
      proven: false,
      line: `The last run of ${workflow} could not be read (${error.message}); it runs.`,
    };
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [workflow] = argv;
  if (!/^[a-z0-9-]+\.yml$/u.test(workflow ?? "")) {
    console.error(
      "resolve-nightly-need: name the workflow file, such as macos-native-boundary.yml",
    );
    return 2;
  }
  const { proven, line } = await needOf(workflow, env);
  console.log(line);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `proven=${String(proven)}\n`);
  return 0;
}

if (startedDirectly(import.meta.url)) process.exitCode = await main();
