#!/usr/bin/env node
// Release-only checks, judged on the pull request that cuts the release (#4808 follow-up).
//
// The committed performance evidence pins compare checked-in measurements with a file-granular
// digest of their toolchain. Since #4808 (owner decision 2026-12-17) they no longer block ordinary
// pull requests, because a pin failure forces a re-measurement on the reference machine. They still
// block the release when `prepack` stages the tarball, and 1.5.19 showed what that costs: a stale
// digest surfaced only after the tag was set (owner decision 2026-12-18).
//
// So the pull request that changes the root package version (the release pull request) runs every
// check that otherwise first runs in the release path, and fails on the same checks the release runs. Any
// other pull request runs the same checks for information only and gets a warning annotation that
// names the regeneration commands, so the evidence can be renewed before the release pull request.
// Nothing is measured here; each check is deterministic and reads committed files.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Every npm script that runs in the release path (release.yml, `prepack`) and in no pull-request
 * workflow of its own. `scripts/__tests__/release-pr-evidence.test.mjs` derives the uncovered set
 * from the workflows and fails when a new release-only check is not listed here.
 */
export const RELEASE_PR_CHECKS = Object.freeze([
  "check:tool-catalog-performance",
  "check:perf-evidence:editor",
  "check:perf-evidence:workspace",
  "check:perf-evidence:coding-runtime",
]);

const REGENERATION_HINT =
  "Renew the committed evidence on its reference environment before the release pull request " +
  "(docs/qa/perf-evidence.md): `npm run perf:evidence:regen` (editor), " +
  "`npm run test:e2e:workspace-perf` (workspace), `npm run perf:evidence:coding-runtime` " +
  "(coding runtime), `npm run perf:evidence:regen:tool-catalog` (tool catalog).";

/** The `version` of a package.json document, or undefined when it has none. */
export function manifestVersion(text) {
  const version = JSON.parse(text)?.version;
  return typeof version === "string" ? version : undefined;
}

/** A pull request cuts a release exactly when it changes the root package version. */
export function isReleasePullRequest(baseManifestText, headManifestText) {
  const head = manifestVersion(headManifestText);
  if (head === undefined) throw new Error("the head package.json has no version");
  return manifestVersion(baseManifestText) !== head;
}

function defaultReadBaseManifest(baseSha) {
  return execFileSync(resolveHostExecutable("git"), ["show", `${baseSha}:package.json`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

function hostNpm() {
  const where = { workspaceRoot: repoRoot };
  return hostNpmInvocation(resolveHostExecutable("npm", where), where);
}

/** Whether the npm script passes. Windows cannot spawn npm.cmd, so npm is started as the host does. */
export function runNpmCheck(name, { spawn = spawnSync, npm = hostNpm } = {}) {
  const { command, args } = npm();
  const result = spawn(command, [...args, "run", "--silent", name], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  return result.status === 0;
}

function runSearchCheck(spawn = spawnSync) {
  return (
    spawn(process.execPath, ["scripts/check-release-search-quality.mjs"], {
      cwd: repoRoot,
      stdio: "inherit",
    }).status === 0
  );
}

function resolveIo(io) {
  return {
    log: io.log ?? console.log,
    readBaseManifest: io.readBaseManifest ?? defaultReadBaseManifest,
    readHeadManifest:
      io.readHeadManifest ?? (() => readFileSync(join(repoRoot, "package.json"), "utf8")),
    runCheck: io.runCheck ?? ((name) => runNpmCheck(name, { spawn: io.spawn })),
    runSearch: io.runSearch ?? (() => runSearchCheck(io.spawn)),
  };
}

/**
 * Decide the verdict. Exported with injectable collaborators so both lanes and every failure path
 * are proven without running the real checks.
 */
export function runReleasePrEvidence(env = process.env, io = {}) {
  const { log, readBaseManifest, readHeadManifest, runCheck, runSearch } = resolveIo(io);
  const baseSha = env.KEIKO_PR_BASE_SHA ?? "";
  if (!/^[0-9a-f]{40}$/u.test(baseSha)) {
    log("::error::release-pr-evidence: KEIKO_PR_BASE_SHA must be the 40-hex base commit");
    return 2;
  }
  const release = isReleasePullRequest(readBaseManifest(baseSha), readHeadManifest());
  const failed = RELEASE_PR_CHECKS.filter((name) => !runCheck(name));
  const unsearched = release && !runSearch();
  if (unsearched) {
    log(
      "::error::release-pr-evidence: the release has no passing search-quality result or waiver.",
    );
  }
  return reportChecks({ log, release, failed, unsearched });
}

function reportChecks({ log, release, failed, unsearched }) {
  if (failed.length === 0) {
    if (unsearched) return 1;
    log(
      `release-pr-evidence: PASS - ${String(RELEASE_PR_CHECKS.length)} release-only checks hold.`,
    );
    return 0;
  }
  const names = failed.join(", ");
  if (release) {
    log(`::error::release-pr-evidence: the release would fail on: ${names}. ${REGENERATION_HINT}`);
    return 1;
  }
  log(
    `::warning::release-pr-evidence: the next release pull request will fail on: ${names}. ` +
      REGENERATION_HINT,
  );
  return 0;
}

if (startedDirectly(import.meta)) process.exitCode = runReleasePrEvidence();
