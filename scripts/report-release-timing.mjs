#!/usr/bin/env node
// Reports how long this release took from the merge to npm serving it, phase by phase, as the last
// step of the publish job (.github/workflows/release.yml). `release:publish` ends only once the
// registry serves the version, so the end of the measurement is the moment this script runs.
//
// It decides nothing: the package is already published when it runs, and the step may fail without
// failing the release.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readFound } from "./lib/github-api.mjs";
import { spawnHostExecutable } from "./lib/host-command.mjs";
import { runReleaseAutomationCli } from "./lib/release-automation-cli.mjs";

const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const RUN_ID = /^[1-9]\d*$/u;

function requireMatch(value, pattern, label) {
  if (!pattern.test(String(value))) throw new Error(`${label} is missing or malformed`);
  return value;
}

/** Whole minutes between two ordered moments; an unreadable or reversed pair is no measurement. */
function minutes(from, to, phase) {
  const elapsed = Date.parse(to) - Date.parse(from);
  if (Number.isNaN(elapsed) || elapsed < 0)
    throw new Error(`the phase "${phase}" has no usable start and end`);
  return Math.round(elapsed / 60_000);
}

/**
 * A later attempt may find the version already on npm, and then the time until now measures the wait
 * for the person who started it.
 */
function requireFirstAttempt(env) {
  if (env.GITHUB_RUN_ATTEMPT !== "1")
    throw new Error("only the first attempt of a publish is a measurement");
}

/** GitHub writes the squash commit at the merge, so its committer date is the merge time. */
function mergeTime(runGh, repository, sha) {
  return readFound(runGh, `repos/${repository}/commits/${sha}`, "the release commit")?.commit
    ?.committer?.date;
}

/** A repeated publish run finds the version on npm and skips it, so its minutes measure no publish. */
function requireOwnPublish(runNpm, spec, startedAt) {
  const { name, version } = spec;
  const result = runNpm(["view", name, "time", "--json", "--prefer-online"]);
  if (result?.status !== 0) throw new Error("npm did not say when the version was published");
  const publishedAt = Date.parse(JSON.parse(String(result.stdout))?.[version]);
  if (!(publishedAt >= Date.parse(startedAt)))
    throw new Error("the version was not published by this run");
}

/** Returns the report line; `now` is the moment npm was seen to serve the version. */
export function releaseTiming({ env, now, runGh, runNpm, spec }) {
  requireFirstAttempt(env);
  const repository = env.GITHUB_REPOSITORY;
  const sha = requireMatch(env.GITHUB_SHA, COMMIT_SHA, "the release commit");
  const readRun = (id, label) =>
    readFound(runGh, `repos/${repository}/actions/runs/${requireMatch(id, RUN_ID, label)}`, label);
  const merged = mergeTime(runGh, repository, sha);
  const build = readRun(env.PORTABLE_ASSETS_RUN_ID, "the stable tag build");
  const publish = readRun(env.GITHUB_RUN_ID, "the publish run");
  requireOwnPublish(runNpm, spec, publish?.created_at);
  const phases = [
    ["merge to tag build", merged, build?.created_at],
    ["tag build", build?.created_at, build?.updated_at],
    ["tag build to publish", build?.updated_at, publish?.created_at],
    ["publish until npm serves it", publish?.created_at, now],
  ].map(([phase, from, to]) => `${phase} ${String(minutes(from, to, phase))}`);
  const total = minutes(merged, now, "merge to npm");
  return {
    line: `Release timing of ${env.GITHUB_REF_NAME}: ${String(total)} min from merge to npm (${phases.join(", ")}).`,
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runReleaseAutomationCli("report-release-timing", ({ env, runGh }) =>
    releaseTiming({
      env,
      now: new Date().toISOString(),
      runGh,
      runNpm: (args) => spawnHostExecutable("npm", args, { env }),
      spec: JSON.parse(readFileSync("package.json", "utf8")),
    }),
  );
}
