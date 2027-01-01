#!/usr/bin/env node
// The hotfix lane admission (docs/qa/hotfix-lane.md). Change scope runs this from the BASE revision,
// so a pull request cannot edit the rule that admits it. It writes `hotfix-lane=true|false` to
// $GITHUB_OUTPUT. A `hotfix/` branch whose change set is more than the fix and the version cut
// fails this step with every refused path: it never silently falls back to a lean run.
//
// `--inputs <dir>` instead writes the lane's lint, format and related-test inputs (one path per
// line) for the candidate checkout of the Hotfix lane job.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
  classifyHotfixChange,
  hotfixLaneInputs,
  isDerivedOnlyEvidenceChange,
  isVersionOnlyManifestChange,
  requestsHotfixLane,
} from "./lib/hotfix-lane.mjs";
import { changedEntries } from "./lib/changed-entries.mjs";

const SHA = /^[a-f0-9]{40}$/u;

function gitShow(cwd, revision, path) {
  try {
    return execFileSync(resolveHostExecutable("git"), ["show", `${revision}:${path}`], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // A manifest that is new or deleted is no version cut: the comparison below refuses it.
    return "";
  }
}

function range(env) {
  const base = env.KEIKO_CHANGE_BASE_SHA ?? "";
  const candidate = env.KEIKO_CANDIDATE_SHA ?? "";
  if (!SHA.test(base) || !SHA.test(candidate)) {
    throw new Error("The hotfix lane needs the immutable base and candidate commits.");
  }
  return { base, candidate };
}

/** The verdict for one pull-request event. Exported so every refusal is provable without CI. */
export function admitHotfixLane(env, cwd, listChanged = changedEntries) {
  const requested = requestsHotfixLane({
    headRef: env.KEIKO_HEAD_REF,
    headRepository: env.KEIKO_HEAD_REPOSITORY,
    repository: env.GITHUB_REPOSITORY,
    baseRef: env.GITHUB_BASE_REF,
  });
  if (!requested) return { requested: false };
  const { base, candidate } = range(env);
  const compare = (rule) => (path) =>
    rule(path, gitShow(cwd, base, path), gitShow(cwd, candidate, path));
  const inspect = {
    versionOnly: compare(isVersionOnlyManifestChange),
    derivedOnly: compare(isDerivedOnlyEvidenceChange),
  };
  return {
    requested: true,
    verdict: classifyHotfixChange(listChanged(cwd, base, candidate), inspect),
  };
}

function publishAdmission(env, cwd) {
  const result = admitHotfixLane(env, cwd);
  const admitted = result.requested && result.verdict.admitted;
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `hotfix-lane=${String(admitted)}\n`);
  if (!result.requested) {
    console.log("hotfix-lane: not requested; the full matrix decides.");
    return 0;
  }
  if (admitted) {
    console.log("hotfix-lane: PASS - the change set is the fix and the version cut only.");
    return 0;
  }
  console.error("hotfix-lane: FAIL - a hotfix may carry only the fix and the version cut.");
  for (const { path, reason } of result.verdict.refused) console.error(`  ${path}: ${reason}`);
  console.error("Move these changes to an ordinary pull request, which runs the full matrix.");
  return 1;
}

function publishInputs(env, cwd, directory) {
  const { base, candidate } = range(env);
  const paths = changedEntries(cwd, base, candidate).map(({ path }) => path);
  const inputs = hotfixLaneInputs(paths, (path) => existsSync(join(cwd, path)));
  mkdirSync(directory, { recursive: true });
  for (const [name, paths] of Object.entries(inputs)) {
    writeFileSync(join(directory, `${name}.txt`), paths.map((path) => `${path}\n`).join(""));
    console.log(`hotfix-lane: ${String(paths.length)} ${name} input(s).`);
  }
  return 0;
}

export function runHotfixLane(
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
) {
  try {
    if (argv[0] === "--inputs" && typeof argv[1] === "string") {
      return publishInputs(env, cwd, argv[1]);
    }
    return publishAdmission(env, cwd);
  } catch (error) {
    console.error(
      `hotfix-lane: FAIL - ${error instanceof Error ? error.message : "the change set is unreadable"}`,
    );
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = runHotfixLane();
