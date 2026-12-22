#!/usr/bin/env node
// Reports how long this release took from the merge to its publication on npm, phase by phase, as the
// last step of the publish job (.github/workflows/release.yml). The end is the publish time npm
// records for the version. The registry smoke, the GitHub Release and the alignment that the job runs
// afterwards are not part of it.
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

/** GitHub writes the squash commit at the merge, so its committer date is the merge time. */
function mergeTime(runGh, repository, sha) {
  return readFound(runGh, `repos/${repository}/commits/${sha}`, "the release commit")?.commit
    ?.committer?.date;
}

/**
 * When npm published the version. A repeated run or attempt may find the version there and skip it; the
 * publication then belongs to an earlier one, so only the attempt that published the version reports.
 */
function ownPublishTime(runNpm, spec, startedAt) {
  const { name, version } = spec;
  const result = runNpm(["view", name, "time", "--json", "--prefer-online"]);
  if (result?.status !== 0) throw new Error("npm did not say when the version was published");
  const publishedAt = JSON.parse(String(result.stdout))?.[version];
  const published = Date.parse(publishedAt) >= Date.parse(startedAt);
  // An unreadable time compares as false and counts as not published here.
  if (!published) throw new Error("the version was not published by this attempt");
  return publishedAt;
}

/** Returns the report line. */
export function releaseTiming({ env, runGh, runNpm, spec }) {
  const repository = env.GITHUB_REPOSITORY;
  const sha = requireMatch(env.GITHUB_SHA, COMMIT_SHA, "the release commit");
  const readRun = (id, label) =>
    readFound(runGh, `repos/${repository}/actions/runs/${requireMatch(id, RUN_ID, label)}`, label);
  const merged = mergeTime(runGh, repository, sha);
  const build = readRun(env.PORTABLE_ASSETS_RUN_ID, "the stable tag build");
  const publish = readRun(env.GITHUB_RUN_ID, "the publish run");
  const published = ownPublishTime(runNpm, spec, publish?.run_started_at);
  const phases = [
    ["merge to tag build", merged, build?.created_at],
    ["tag build", build?.created_at, build?.updated_at],
    ["tag build to publish", build?.updated_at, publish?.created_at],
    ["publish run to npm", publish?.created_at, published],
  ].map(([phase, from, to]) => `${phase} ${String(minutes(from, to, phase))}`);
  const total = minutes(merged, published, "merge to npm");
  return {
    line: `Release timing of ${env.GITHUB_REF_NAME}: ${String(total)} min from merge to npm (${phases.join(", ")}).`,
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runReleaseAutomationCli("report-release-timing", ({ env, runGh }) =>
    releaseTiming({
      env,
      runGh,
      runNpm: (args) => spawnHostExecutable("npm", args, { env }),
      spec: JSON.parse(readFileSync("package.json", "utf8")),
    }),
  );
}
