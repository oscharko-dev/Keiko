// Gates of the quick check before a push that the pull request's own jobs judge later: what
// SonarCloud says about every changed file, old lines included, whether a lint partition still has
// room under its memory budget (PR 5049 went red on both), and what the local analyzer cannot
// measure at all (PR 5055).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";

import { resolveHostExecutable } from "./host-executable.mjs";
import { shellRuleFindings } from "./shell-rules.mjs";

const ANALYZER = "docker/gates/run-sonar.sh";
const LINT = "scripts/lint-repository.mjs";
const CODE = /\.(?:[cm]?[jt]sx?)$/u;
const SCRIPT = /\.[cm]?[jt]s$/u;
const TEST_CODE = /(?:^|\/)__tests__\/|\.test\./u;
const OUTSIDE_INPUT = /process\.(?:argv|env)\b/u;
const REACHES_SYSTEM = /["']node:(?:fs|fs\/promises|child_process)["']/u;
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

const DESIGN_TESTS = "design-system/run-tests.js";
// What the reference tests read: the design system, the interface and editor sources, tokens and assets.
const DESIGN_INPUT =
  /^(?:design-system\/|packages\/keiko-(?:ui|editor)\/src\/|packages\/keiko-ui\/(?:public\/|design-tokens\.mjs$)|packages\/keiko-security\/src\/browser-handoff-page\.ts$)/u;
const NO_BROWSER = "Executable doesn't exist";

// Every failure the test reporter lists is the missing browser, so nothing was judged as wrong.
function onlyNoBrowser(output) {
  const failures = (output.split("failing tests:")[1] ?? "").split(/^test at /mu).slice(1);
  return failures.length > 0 && failures.every((failure) => failure.includes(NO_BROWSER));
}

/**
 * The reference tests of the design system, which GitHub runs only inside its browser smoke job
 * (PR 5058). Same return forms as `sonarGate`. `paths` includes deleted files.
 */
export function designReferenceGate({ cwd, paths, run = spawnSync, exists = existsSync }) {
  if (!paths.some((path) => DESIGN_INPUT.test(path))) return undefined;
  if (!exists(join(cwd, DESIGN_TESTS))) return undefined;
  const started = Date.now();
  const options = { cwd, encoding: "utf8", maxBuffer: 2 ** 27 };
  const result = run(process.execPath, [DESIGN_TESTS, "chromium"], options);
  const output = outputOf(result);
  if (result.status !== 0 && onlyNoBrowser(output)) {
    return { unavailable: "no browser for it, run: npx playwright install chromium" };
  }
  return { code: result.status === 0 ? 0 : 1, output, ms: Date.now() - started };
}

// The caller lists no deleted file; a name without a file holds no line to judge.
const fromDisk = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** The shell rules over every changed script as a whole. Undefined without a changed script. */
export function shellRuleGate({ cwd, files, read = fromDisk }) {
  const scripts = files.filter((file) => file.endsWith(".sh"));
  if (scripts.length === 0) return undefined;
  const started = Date.now();
  const found = scripts.flatMap((file) => shellRuleFindings(file, read(join(cwd, file))));
  return { code: found.length === 0 ? 0 : 1, output: found.join("\n"), ms: Date.now() - started };
}

/**
 * Names the changed scripts whose paths or commands may come from arguments or the environment: the
 * taint rules that judge them run only on SonarCloud, so a local 0 does not cover them.
 */
export function dataFlowUnchecked({ cwd, files, read = fromDisk }) {
  const scripts = files.filter((file) => SCRIPT.test(file) && !TEST_CODE.test(file));
  const open = scripts.filter((file) => {
    const text = read(join(cwd, file));
    return OUTSIDE_INPUT.test(text) && REACHES_SYSTEM.test(text);
  });
  if (open.length === 0) return undefined;
  return `data-flow rules (paths and commands from input): unchecked for ${open.join(", ")}`;
}
