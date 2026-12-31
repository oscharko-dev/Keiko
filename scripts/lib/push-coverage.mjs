// The coverage on new code, measured before a push. SonarCloud judges it only after the push, and a
// branch went red there with every local check green (PR 5057).

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { evaluate, LCOV_CANDIDATES } from "../check-new-code-coverage.mjs";
import { isCoverableProductSource } from "../sonar-analysis-scope.mjs";
import { MEASURE } from "./affected-tests.mjs";

export const COVERAGE_GATE = "coverage on new code (npm run check:coverage:new-code)";
const VITEST = "node node_modules/vitest/vitest.mjs";

const changedScripts = (files) =>
  files.filter((file) => file.startsWith("scripts/") && isCoverableProductSource(file));

// A test that only starts a script imports nothing from it, so no selection by imports would find
// every test that covers it: the whole scripts suite measures, as in the coverage jobs.
export function scriptCoverageRuns(files) {
  if (changedScripts(files).length === 0) return [];
  const command = `${VITEST} run --config vitest.coverage.scripts.config.ts ${MEASURE}`;
  return [{ command, label: "the tests of the scripts" }];
}

/** Named under NOT RUN when new code is there and no test run of this check measures it. */
export function coverageNotMeasured(files) {
  if (!files.some((file) => isCoverableProductSource(file))) return undefined;
  return "coverage on new code: not measured, this run leaves the test suites out";
}

/** A report of an earlier run would answer for code that was not measured now. */
export function dropCoverageReports(cwd) {
  for (const report of LCOV_CANDIDATES) rmSync(join(cwd, report), { force: true });
}

/** The same verdict as `check:coverage:new-code`, over what the test runs just measured. */
export function coverageGate({ cwd, base, git }) {
  const started = Date.now();
  const verdict = evaluate({
    argv: [`--base=${base}`],
    run: (args) => {
      const output = git(...args);
      if (output === undefined) throw new Error(`git ${args[0]} failed`);
      return output;
    },
    exists: (path) => existsSync(join(cwd, path)),
    read: (path) => readFileSync(join(cwd, path), "utf8"),
  });
  const output = [verdict.summary, ...verdict.failures].filter(Boolean).join("\n");
  return { code: verdict.ok ? 0 : 1, output, ms: Date.now() - started };
}
