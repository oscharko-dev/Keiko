#!/usr/bin/env node
// Release-only checks, judged on the pull request that cuts the release (#4808 follow-up).
//
// The committed performance evidence pins compare checked-in measurements with a file-granular
// digest of their toolchain. Since #4808 (owner decision 2026-12-17) they no longer block ordinary
// pull requests, because a pin failure forces a re-measurement on the reference machine. They still
// block the release when `prepack` stages the tarball, and 1.5.19 showed what that costs: a stale
// digest surfaced only after the tag was set (owner decision 2026-12-18).
//
// A release pull request must pass all prepack checks. On an ordinary change the
// performance checks emit regeneration instructions for drift.
// Changing the approved OpenCode version or the selected runtime packages requires current
// coding evidence on the approving pull request as well. A missing comparison blocks it.
// Nothing is measured here; each check is deterministic and reads committed files.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { selectedRuntimePins } from "./lib/performance-pins.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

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

function baseDocument(baseSha, path) {
  return execFileSync(resolveHostExecutable("git"), ["show", `${baseSha}:${path}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

const runtimeReceipt = "docs/release/2952-coding-runtime-perf-evidence.json";
function runtimePin(input) {
  const selected = JSON.parse(input).sidecarRuntimes.filter(
    (entry) => entry.name === "opencode-compatible",
  );
  const version = selected[0]?.upstream?.version;
  if (selected.length !== 1 || typeof version !== "string" || !version.trim())
    throw new TypeError("expected one approved OpenCode version");
  return { version, approval: selected[0] };
}

const approvals = "portable-runtime-approvals.json";
const RUNTIME_CHECK = "check:perf-evidence:coding-runtime";
function evidencePolicy(baseSha, io, manifestChanged) {
  const current = runtimePin(io.readHeadApproval());
  if (
    JSON.stringify(current.approval) ===
      JSON.stringify(runtimePin(io.readBaseApproval(baseSha)).approval) &&
    !manifestChanged
  )
    return { changed: false, stale: false };
  const receipt = io.readRuntimeEvidence();
  return {
    changed: true,
    stale:
      receipt.environment?.runtimeVersion !== current.version ||
      !receipt.documentSha256 ||
      receipt.documentSha256 === io.readBaseEvidenceDigest(baseSha),
  };
}

function runtimePolicy(baseSha, io, previous, current) {
  try {
    return evidencePolicy(
      baseSha,
      io,
      selectedRuntimePins(JSON.parse(previous)) !== selectedRuntimePins(JSON.parse(current)),
    );
  } catch {
    return { changed: true, stale: true };
  }
}

function hostNpm() {
  const where = { workspaceRoot: repoRoot };
  return hostNpmInvocation(resolveHostExecutable("npm", where), where);
}

/** Whether the npm script passes. Windows cannot spawn npm.cmd, so npm is started as the host does. */
export function runNpmCheck(name, { spawn = spawnSync, npm = hostNpm, strict = false } = {}) {
  const { command, args } = npm();
  const result = spawn(
    command,
    [...args, "run", "--silent", name, ...(strict ? ["--", "--enforce-source-freshness"] : [])],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );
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
    readBaseManifest: io.readBaseManifest ?? ((base) => baseDocument(base, "package.json")),
    readBaseApproval: io.readBaseApproval ?? ((base) => baseDocument(base, approvals)),
    readHeadApproval:
      io.readHeadApproval ?? (() => readFileSync(join(repoRoot, approvals), "utf8")),
    readBaseEvidenceDigest:
      io.readBaseEvidenceDigest ??
      ((base) => JSON.parse(baseDocument(base, runtimeReceipt)).documentSha256),
    readRuntimeEvidence:
      io.readRuntimeEvidence ??
      (() => JSON.parse(readFileSync(join(repoRoot, runtimeReceipt), "utf8"))),
    readHeadManifest:
      io.readHeadManifest ?? (() => readFileSync(join(repoRoot, "package.json"), "utf8")),
    runCheck: io.runCheck ?? ((name, strict) => runNpmCheck(name, { spawn: io.spawn, strict })),
    runSearch: io.runSearch ?? (() => runSearchCheck(io.spawn)),
  };
}

/**
 * Decide the verdict. Exported with injectable collaborators so both lanes and every failure path
 * are proven without running the real checks.
 */
export function runReleasePrEvidence(env = process.env, io = {}) {
  const resolved = resolveIo(io);
  const { log, readBaseManifest, readHeadManifest, runCheck, runSearch } = resolved;
  const baseSha = env.KEIKO_PR_BASE_SHA ?? "";
  if (!/^[0-9a-f]{40}$/u.test(baseSha)) {
    log("::error::release-pr-evidence: KEIKO_PR_BASE_SHA must be the 40-hex base commit");
    return 2;
  }
  const baseManifest = readBaseManifest(baseSha);
  const headManifest = readHeadManifest();
  const release = isReleasePullRequest(baseManifest, headManifest);
  const runtime = runtimePolicy(baseSha, resolved, baseManifest, headManifest);
  const failed = checkReleaseReaders(runtime, runCheck, log);
  const unsearched = release && !runSearch();
  if (unsearched) {
    log(
      "::error::release-pr-evidence: the release has no passing search-quality result or waiver.",
    );
  }
  if (!release && runtime.changed && failed.includes(RUNTIME_CHECK)) {
    log("::error::release-pr-evidence: OpenCode changed and the coding performance check failed.");
    return 1;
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

if (isMainModule(import.meta.url)) process.exitCode = runReleasePrEvidence();

function checkReleaseReaders(runtime, runCheck, log) {
  const failed = RELEASE_PR_CHECKS.filter(
    (name) => !runCheck(name, runtime.changed && name === RUNTIME_CHECK),
  );
  if (runtime.stale) {
    log(
      "::error::release-pr-evidence: the approved OpenCode version requires current coding performance evidence for the new selection. " +
        REGENERATION_HINT,
    );
    if (!failed.includes(RUNTIME_CHECK)) failed.push(RUNTIME_CHECK);
  }
  return failed;
}
