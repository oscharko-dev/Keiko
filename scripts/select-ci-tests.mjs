#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { collectWorkspacePackages } from "./workspace-graph.mjs";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { forcedMatrix } from "./lib/ci-test-concept.mjs";
import { isReleasePullRequest } from "./check-release-pr-evidence.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
  isTestCode,
  keepPlatformClassification,
  selectPackages,
  skippedTestPaths,
  testPlanScope,
  workspaceGraph,
} from "./lib/ci-test-selection.mjs";

const SHA = /^[a-f0-9]{40}$/u;

class SelectionUnavailable extends Error {}

function git(cwd, ...args) {
  return execFileSync(resolveHostExecutable("git"), args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function recordModeMatches(header) {
  const [before, after] = header.slice(1).split(" ");
  return before === after;
}

/** Every change of the candidate against the base, with its status, refusing special files. */
export function changedEntries(cwd, base, candidate) {
  const records = git(cwd, "diff", "--raw", "--no-renames", "-z", base, candidate, "--").split(
    "\0",
  );
  if (records.pop() !== "" || records.length % 2 !== 0) throw new Error("Invalid Git diff");
  const entries = [];
  for (let index = 0; index < records.length; index += 2) {
    const match =
      /^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]+ [a-f0-9]+ ([AMD])$/u.exec(
        records[index],
      );
    if (match?.[1] === "M" && !recordModeMatches(records[index]))
      throw new Error("mode change: " + records[index + 1]);
    if (match === null) throw new Error("Change includes a special file");
    entries.push({ status: match[1], path: records[index + 1] });
  }
  return entries;
}

function changedFiles(cwd, base, candidate) {
  return changedEntries(cwd, base, candidate).map(({ path }) => path);
}

// A failed candidate fetch would otherwise read as one more unnamed `Error` in the summary.
function requireFetched(cwd, candidate) {
  try {
    git(cwd, "cat-file", "-e", `${candidate}^{commit}`);
  } catch (error) {
    throw new SelectionUnavailable("candidate commit not fetched", { cause: error });
  }
}

function verifyCandidate(env, cwd) {
  const { KEIKO_CHANGE_BASE_SHA: base, KEIKO_CANDIDATE_SHA: candidate } = env;
  if (
    !SHA.test(base ?? "") ||
    !SHA.test(candidate ?? "") ||
    git(cwd, "rev-parse", "HEAD").trim() !== base
  ) {
    throw new Error("Expected an immutable base checkout and candidate SHA");
  }
  requireFetched(cwd, candidate);
  const parents = git(cwd, "show", "-s", "--format=%P", candidate).trim().split(" ");
  if (parents.length !== 2 || parents[0] !== base || parents[1] !== env.KEIKO_CHANGE_HEAD_SHA) {
    throw new Error("Candidate parents do not match the pull request event");
  }
  return { base, candidate };
}

async function readWorkspaceGraph(cwd) {
  const workspaces = await collectWorkspacePackages(cwd, { includeDevDependencies: true });
  const entries = workspaces.map((workspace) => {
    const directory = basename(workspace.dir);
    if (relative(cwd, workspace.dir) !== join("packages", directory)) {
      throw new Error("Unrecognized workspace layout");
    }
    return [directory, workspace];
  });
  const files = git(cwd, "ls-files", "-z", "packages/*")
    .split("\0")
    .filter((path) => /\.[cm]?[jt]sx?$/u.test(path) && isTestCode(path))
    .map((path) => ({
      path,
      source: () => {
        const file = join(cwd, path);
        if (!lstatSync(file).isFile()) throw new Error("Unrecognized workspace test");
        return readFileSync(file, "utf8");
      },
    }));
  return workspaceGraph(entries, files);
}

// Only the checked-in records are data. A sibling script, deletion or unknown
// document must keep the original plan. Never emit a full-plan receipt here.
function measurementPlan(cwd, base, candidate) {
  const entries = changedEntries(cwd, base, candidate);
  const known =
    /^(?:docs\/release\/[\w.-]+-(?:calibration|perf-evidence)\.json|scripts\/[\w.-]+-performance-budget\.json|docs\/qa\/perf-evidence\.md)$/u;
  if (
    entries.length === 0 ||
    !entries.every(({ path, status }) => status !== "D" && known.test(path))
  )
    return null;
  return { selected: null, measurements: true, reason: "measurement records only" };
}

function pushPlan(env, cwd) {
  const { KEIKO_CHANGE_BASE_SHA: base, KEIKO_CANDIDATE_SHA: candidate } = env;
  if (
    env.GITHUB_REF !== "refs/heads/dev" ||
    !SHA.test(base ?? "") ||
    !SHA.test(candidate ?? "") ||
    /^0+$/u.test(base) ||
    git(cwd, "rev-parse", "HEAD").trim() !== candidate
  )
    return null;
  git(cwd, "merge-base", "--is-ancestor", base, candidate);
  return measurementPlan(cwd, base, candidate);
}

function pullMeasurements(env, cwd, base, candidate) {
  return env.GITHUB_HEAD_REF?.startsWith("hotfix/") ? null : measurementPlan(cwd, base, candidate);
}

async function resolvePullPlan(env, cwd) {
  const { base, candidate } = verifyCandidate(env, cwd);
  if (
    isReleasePullRequest(
      git(cwd, "show", `${base}:package.json`),
      git(cwd, "show", `${candidate}:package.json`),
    )
  ) {
    return { selected: null, reason: "release cut" };
  }
  if (forcedMatrix(env.KEIKO_CI_FULL_TESTS)) {
    return { selected: null, reason: "repository override" };
  }
  if (env.GITHUB_BASE_REF !== "dev" || (env.GITHUB_HEAD_REF ?? "").startsWith("release/")) {
    return { selected: null, reason: "protected release or integration branch" };
  }
  const records = pullMeasurements(env, cwd, base, candidate);
  if (records) return records;
  const graph = await readWorkspaceGraph(cwd);
  const paths = changedFiles(cwd, base, candidate);
  const selected = selectPackages(graph, paths);
  if (selected === null) {
    return {
      selected,
      reason: "diff requires full coverage",
      keepPlatforms: keepPlatformClassification(graph, paths),
    };
  }
  const tracked = git(cwd, "ls-tree", "-r", "--name-only", "-z", candidate).split("\0");
  return { selected, skipped: skippedTestPaths(tracked, selected), reason: "workspace closure" };
}

async function resolvePlan(env, cwd) {
  try {
    if (
      env.GITHUB_EVENT_NAME === "push" &&
      (!env.KEIKO_CI_FULL_TESTS || env.KEIKO_CI_FULL_TESTS === "false")
    ) {
      return pushPlan(env, cwd) ?? { selected: null, reason: "push" };
    }
    if (env.GITHUB_EVENT_NAME !== "pull_request") {
      return { selected: null, reason: env.GITHUB_EVENT_NAME ?? "unknown event" };
    }
    return await resolvePullPlan(env, cwd);
  } catch (error) {
    const cause = error instanceof SelectionUnavailable ? error.message : error.name;
    return { selected: null, reason: `selection unavailable (${cause})` };
  }
}

function publishPlan(plan, env, cwd) {
  const packages = plan.selected === null ? "" : JSON.stringify(plan.selected);
  const scope = testPlanScope(plan.selected);
  const output = [
    `test-packages=${packages}`,
    `test-scope=${scope}`,
    `test-ui=${String(plan.selected === null || plan.selected.includes("keiko-ui"))}`,
  ];
  if (plan.selected === null && !plan.keepPlatforms) {
    output.push(
      "documentation-only=false",
      "windows-relevant=true",
      'cross-platform-os=["macos-latest","windows-latest"]',
      "browser-engines-relevant=true",
    );
  }
  if (plan.skipped !== undefined) {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    const directory = join(env.RUNNER_TEMP, "ci-skipped-tests");
    mkdirSync(directory, { recursive: true });
    const report = {
      pr: event.number,
      head: env.KEIKO_CHANGE_HEAD_SHA,
      tree: git(cwd, "rev-parse", `${env.KEIKO_CANDIDATE_SHA}^{tree}`).trim(),
      base: env.KEIKO_CHANGE_BASE_SHA,
      paths: plan.skipped,
      packages: plan.selected,
    };
    writeFileSync(join(directory, "skipped.json"), JSON.stringify(report));
  }
  appendFileSync(env.GITHUB_OUTPUT, `${output.join("\n")}\n`);
  const summary = `Test selection: ${plan.reason}. ${packages || "All suites"}; skipped test files: ${String(plan.skipped?.length ?? 0)}.`;
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}

export async function runSelector(env = process.env, cwd = process.cwd()) {
  const plan = await resolvePlan(env, cwd);
  if (plan.measurements) {
    appendFileSync(env.GITHUB_OUTPUT, "test-scope=measurements\nmeasurements-only=true\n");
    if (env.GITHUB_STEP_SUMMARY)
      appendFileSync(env.GITHUB_STEP_SUMMARY, "Measurement records and their readers.\n");
    return;
  }
  publishPlan(plan, env, cwd);
}

if (isMainModule(import.meta.url)) await runSelector();
