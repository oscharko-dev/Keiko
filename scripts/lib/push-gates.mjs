// Two gates of the quick check before a push that the pull request's own jobs judge later: what
// SonarCloud says about every changed file, old lines included, and whether a lint partition still
// has room under its memory budget (PR 5049 went red on both).

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";

import { resolveHostExecutable } from "./host-executable.mjs";

const ANALYZER = "docker/gates/run-sonar.sh";
const LINT = "scripts/lint-repository.mjs";
const CODE = /\.(?:[cm]?[jt]sx?)$/u;
const GIB = 1024 ** 3;
/** The largest lint partition needs close to its 12 GiB budget. */
const LINT_MEMORY_BYTES = 14 * GIB;
/** A partition above this share of its budget is red before GitHub's runner reaches the budget. */
export const LINT_BUDGET_PERCENT = 95;

function outputOf({ stdout, stderr, error }) {
  return `${stdout ?? ""}${stderr ?? ""}` || (error?.message ?? "");
}

function program(name, { cwd, find }) {
  try {
    return find(name, { workspaceRoot: cwd });
  } catch {
    return undefined;
  }
}

/** The programs that run the analyzer here, or why they cannot. */
function analyzerPrograms({ cwd, platform, find, run }) {
  if (platform === "win32") return { unavailable: "the analyzer's script does not run on Windows" };
  const docker = program("docker", { cwd, find });
  const shell = program("bash", { cwd, find });
  if (docker === undefined || shell === undefined) return { unavailable: "it needs Docker" };
  const { status } = run(docker, ["info"], { cwd, encoding: "utf8" });
  return status === 0 ? { shell } : { unavailable: "no Docker daemon answers" };
}

/**
 * The analyzer over every changed file as a whole. Returns undefined when there is nothing to judge
 * and `{ unavailable }` when this machine cannot judge.
 */
export function sonarGate({
  cwd,
  base,
  files,
  platform = process.platform,
  run = spawnSync,
  find = resolveHostExecutable,
  exists = existsSync,
}) {
  if (files.length === 0 || !exists(join(cwd, ANALYZER))) return undefined;
  const { shell, unavailable } = analyzerPrograms({ cwd, platform, find, run });
  if (unavailable !== undefined) return { unavailable };
  const started = Date.now();
  const options = { cwd, encoding: "utf8", maxBuffer: 2 ** 27 };
  const result = run(shell, [ANALYZER, "--base", base], options);
  const output = outputOf(result);
  // 2 is the script's own word for "not scanned".
  if (result.status === 2) return { unavailable: output.trim().split("\n").slice(-5).join("\n") };
  return { code: result.status === 0 ? 0 : 1, output, ms: Date.now() - started };
}

/**
 * The repository lint for the parts the changed files grow, red above LINT_BUDGET_PERCENT of the
 * memory budget. Same return forms as `sonarGate`.
 */
export function lintHeadroomGate({
  cwd,
  files,
  run = spawnSync,
  exists = existsSync,
  memory = totalmem,
}) {
  const code = files.filter((file) => CODE.test(file));
  if (code.length === 0 || !exists(join(cwd, LINT))) return undefined;
  const bytes = memory();
  if (bytes < LINT_MEMORY_BYTES) {
    return { unavailable: `this machine has ${(bytes / GIB).toFixed(0)} GiB of memory` };
  }
  const started = Date.now();
  const env = {
    ...process.env,
    KEIKO_LINT_FILES: code.join("\n"),
    KEIKO_LINT_BUDGET_PERCENT: String(LINT_BUDGET_PERCENT),
  };
  const options = { cwd, env, encoding: "utf8", maxBuffer: 2 ** 27 };
  const result = run(process.execPath, [LINT], options);
  const output = outputOf(result);
  return { code: result.status === 0 ? 0 : 1, output, ms: Date.now() - started };
}
