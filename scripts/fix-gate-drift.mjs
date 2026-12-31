#!/usr/bin/env node
// One command that repairs every value derived from the tree (quality-gate hardening plan
// 2026-11-21, P4), and its verifying twin:
//
//   npm run fix:generated     # node scripts/fix-gate-drift.mjs: regenerate, then review and commit
//   npm run verify:generated  # the same repairs, then FAIL when any of them changed a file
//
// `verify:generated` runs in the pre-push hook, in CI (Core quality) and inside `npm run
// set-version`, so a stale catalog, inventory or count fails before a CI round is spent on it.
// docs/qa/generated-values.md lists every value of this kind, its generator and its check.
//
// Each repair regenerates an artifact from its deterministic source, re-derives a count from the
// tree, or shrinks a register that may only shrink. None of them records a measurement or a new
// ratchet entry, so none can bless a regression: coverage percentages, i18n literals and
// duplicates a change introduces, performance baselines, pinned evidence digests and reviewed risk
// acceptances stay out of this list on purpose, and so does anything that needs a browser or
// another platform. Evidence that only a re-measurement can renew is CHECKED instead (FRESHNESS_
// CHECKS), so a stale record is named here and not one CI round later. The command prints every
// file each repair changed, so the result is reviewed like any other edit before it is committed.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const COVERAGE_BASELINE = "docs/qa/package-coverage-baseline.json";

/**
 * The repairs, in order, each a repository script run with this Node.js binary. The generators read
 * the built packages, so the build (what `npm run build:packages` runs) comes first.
 */
export const DRIFT_REPAIRS = Object.freeze([
  {
    label: "TypeScript toolchain the build uses",
    script: "scripts/check-typescript-toolchain.mjs",
    args: [],
  },
  { label: "package build the generators read", script: "scripts/build-packages.mjs", args: [] },
  { label: "Activity Log op catalog", script: "scripts/generate-op-catalog.mjs", args: [] },
  // After the op catalog: the list names its operations and digests.
  { label: "fixed wire values", script: "scripts/generate-fixed-wire-values.mjs", args: [] },
  {
    label: "support-code inventory",
    script: "scripts/generate-support-code-inventory.mjs",
    args: [],
  },
  {
    label: "tool catalog manifest and migration",
    script: "scripts/check-tool-catalog-conformance.mjs",
    args: ["--write"],
  },
  {
    label: "zizmor ignore anchors that only shifted",
    script: "scripts/check-zizmor-anchors.mjs",
    args: ["--fix"],
  },
  {
    label: "legacy failure-path register (shrink only)",
    script: "scripts/check-error-observability.mjs",
    args: ["--prune-register"],
  },
  {
    // Only each package's `files` count is re-derived from the coverage run's own globs; every
    // measured percentage and floor stays as recorded.
    label: "coverage baseline source counts (derived, no measurement)",
    script: "scripts/check-package-coverage.mjs",
    args: [
      "--baseline",
      COVERAGE_BASELINE,
      "--write-baseline",
      COVERAGE_BASELINE,
      "--refresh-source-inventory",
    ],
  },
  {
    label: "Jira operation summaries",
    script: "scripts/generate-jira-operation-summaries.mjs",
    args: [],
  },
  {
    label: "GitHub API accounting ledger",
    script: "scripts/testing/github-chat-lab/openapi-inventory.mjs",
    args: ["--write-ledger"],
  },
  { label: "file type icons", script: "scripts/generate-file-types.mjs", args: [] },
  {
    label: "release-lab driver module registry",
    script: "scripts/testing/release-lab/contracts/dispatch-source.mjs",
    args: ["--write"],
  },
  { label: "design-system audit palette", script: "design-system/audit-palette.js", args: [] },
  {
    label: "workflow Node lane inventory",
    script: "scripts/generate-workflow-node-lanes.mjs",
    args: [],
  },
  {
    label: "UI i18n literal ledger (shrink only)",
    script: "scripts/check-ui-i18n-guard.mjs",
    args: ["--prune-baseline"],
  },
  {
    label: "semantic duplication baseline (shrink only)",
    script: "scripts/check-semantic-duplication.mjs",
    args: ["--prune-baseline"],
  },
]);

/**
 * Values tied to the tree that no deterministic generator can renew: a version moved by
 * `npm run set-version`, a hand-curated index, or evidence that only a re-measurement on its
 * reference environment can refresh. They are checked after the repairs, offline and in seconds,
 * so a stale one fails here with its own gate's message.
 */
export const FRESHNESS_CHECKS = Object.freeze([
  { label: "version consistency", script: "scripts/check-version-consistency.mjs", args: [] },
  { label: "ADR index", script: "scripts/check-adr-index.mjs", args: [] },
  {
    label: "workflow branch lists",
    script: "scripts/check-workflow-branch-parity.mjs",
    args: [],
  },
  {
    label: "release-required workflow names",
    script: "scripts/check-release-required-workflow-names.mjs",
    args: [],
  },
  { label: "end-to-end suite wiring", script: "scripts/check-e2e-suite-wiring.mjs", args: [] },
  { label: "Jira API inventory", script: "scripts/check-jira-api-inventory.mjs", args: [] },
  {
    label: "GitHub API inventory",
    script: "scripts/testing/github-chat-lab/openapi-inventory.mjs",
    args: ["--check-offline"],
  },
  {
    label: "golden Lastenheft",
    script: "scripts/generate-lastenheft-golden.mjs",
    args: ["--check"],
  },
  { label: "one file icon family", script: "scripts/check-file-type-icons.mjs", args: [] },
  { label: "Lift icon parity", script: "scripts/check-lift-icon-parity.mjs", args: [] },
  {
    label: "updater UI evidence source digests",
    script: "scripts/check-update-ui-evidence.mjs",
    args: [],
  },
  { label: "performance evidence digests", script: "scripts/perf-evidence-gate.mjs", args: [] },
]);

/**
 * Paths `git status --porcelain -z` reports as changed or untracked. The NUL-separated form never
 * quotes a path (a tab, a non-ASCII byte or a quote stays as it is, whatever core.quotePath says),
 * and a rename or copy carries its origin as the next record, which is skipped.
 */
export function changedPaths(porcelain) {
  const records = porcelain.split("\0");
  const paths = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length <= 3) continue;
    paths.push(record.slice(3));
    if (/[RC]/u.test(record.slice(0, 2))) index += 1;
  }
  return paths.sort((left, right) => left.localeCompare(right));
}

/**
 * The paths a repair changed, from two snapshots of `path -> content digest` for every path that
 * differs from HEAD: a path whose content moved, appeared or disappeared. A file that was already
 * dirty and that the repair restored to HEAD counts as changed too.
 */
export function newlyChanged(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .filter((path) => before.get(path) !== after.get(path))
    .sort((left, right) => left.localeCompare(right));
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * What a changed path holds now: a regular file by its content, a symbolic link by its target text
 * (a link to a directory cannot be read as a file), anything else by its kind.
 */
export function contentDigest(root, path) {
  let entry;
  try {
    entry = lstatSync(join(root, path));
  } catch (error) {
    if (error?.code === "ENOENT") return "deleted";
    throw error;
  }
  if (entry.isSymbolicLink()) return `link:${sha256(readlinkSync(join(root, path)))}`;
  if (entry.isFile()) return sha256(readFileSync(join(root, path)));
  return entry.isDirectory() ? "directory" : "other";
}

export function gitStatus(root, git, spawn = spawnSync) {
  const result = spawn(git, ["status", "--porcelain", "-z", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error("git status failed");
  return new Map(changedPaths(result.stdout).map((path) => [path, contentDigest(root, path)]));
}

/**
 * Runs every repair in order and reports what each one changed. A repair that fails is named and
 * the remaining repairs still run, so one broken generator does not hide the others.
 */
export function runRepairs({ repairs, run, status, log }) {
  const failed = [];
  for (const repair of repairs) {
    const before = status();
    log(`fix-gate-drift: ${repair.label}`);
    if (run(repair) !== 0) failed.push(repair.label);
    for (const path of newlyChanged(before, status())) log(`fix-gate-drift:   changed ${path}`);
  }
  return failed;
}

/** Runs each freshness check and returns the labels of those that failed. */
export function runChecks({ checks, run, log }) {
  const failed = [];
  for (const check of checks) {
    log(`fix-gate-drift: check ${check.label}`);
    if (run(check) !== 0) failed.push(check.label);
  }
  return failed;
}

/**
 * Formats the files the repairs changed with the repository's Prettier, so a generator that writes
 * plain JSON never leaves `format:check` red. Paths Prettier ignores or cannot parse stay as they are.
 */
export function formatChanged({ root, paths, spawn }) {
  const present = paths.filter((path) => existsSync(join(root, path)));
  if (present.length === 0) return 0;
  const prettier = join(
    dirname(createRequire(import.meta.url).resolve("prettier/package.json")),
    "bin",
    "prettier.cjs",
  );
  const args = [prettier, "--write", "--ignore-unknown", "--log-level", "warn", ...present];
  return spawn(process.execPath, args, { cwd: root, stdio: "inherit" }).status ?? 1;
}

function failureSummary(repairFailures, checkFailures) {
  return [...repairFailures, ...checkFailures.map((label) => `check ${label}`)];
}

function reportVerification(changed, { log, error }) {
  if (changed.length === 0) {
    log("verify:generated: PASS — every generated and derived file is current");
    return 0;
  }
  for (const path of changed) error(`verify:generated:   stale ${path}`);
  error(
    `verify:generated: FAIL — ${String(changed.length)} file(s) were stale and are now regenerated ` +
      "in the working tree; review and commit them (or run npm run fix:generated).",
  );
  return 1;
}

const DEFAULT_SEAMS = Object.freeze({
  repairs: DRIFT_REPAIRS,
  checks: FRESHNESS_CHECKS,
  format: formatChanged,
  spawn: spawnSync,
});

/**
 * Runs the repairs, formats what they changed, runs the freshness checks and returns the exit code.
 * With `--verify`, a file the run changed fails it as well. `argv`, `root`, `git`, `spawn`,
 * `repairs`, `checks`, `format`, `log` and `error` are seams for the in-process tests; the command
 * line uses its own arguments, this checkout, the trusted Git binary (resolved through the
 * trusted-root helper rather than PATH, javascript:S4036), `spawnSync`, DRIFT_REPAIRS,
 * FRESHNESS_CHECKS, Prettier and the console. Every repair runs with this process's Node.js binary.
 */
export function main(options = {}) {
  const { argv, root, spawn, repairs, checks, format, log, error } = {
    argv: process.argv.slice(2),
    root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    log: console.log,
    error: console.error,
    ...DEFAULT_SEAMS,
    ...options,
  };
  const git = options.git ?? resolveHostExecutable("git");
  const verify = argv.includes("--verify");
  const run = ({ script, args }) =>
    spawn(process.execPath, [script, ...args], { cwd: root, stdio: "inherit" }).status ?? 1;
  const status = () => gitStatus(root, git, spawn);
  const start = status();
  const repairFailures = runRepairs({ repairs, run, status, log });
  if (format({ root, paths: newlyChanged(start, status()), spawn }) !== 0) {
    repairFailures.push("formatting the regenerated files");
  }
  const failed = failureSummary(repairFailures, runChecks({ checks, run, log }));
  const outcome = verify ? reportVerification(newlyChanged(start, status()), { log, error }) : 0;
  if (failed.length > 0) {
    error(`fix-gate-drift: FAIL — ${failed.join(", ")}`);
    return 1;
  }
  if (!verify) log("fix-gate-drift: PASS — review the changed files, then commit them");
  return outcome;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
