// The coverage on new code, measured before a push. SonarCloud judges it only after the push, and a
// branch went red there with every local check green (PR 5057).

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { evaluate, LCOV_CANDIDATES } from "../check-new-code-coverage.mjs";
import { isCoverableProductSource } from "../sonar-analysis-scope.mjs";
import { MEASURE } from "./affected-tests.mjs";

export const COVERAGE_GATE = "coverage on new code (npm run check:coverage:new-code)";
const VITEST = "node node_modules/vitest/vitest.mjs";

/** The package suites reach no script: the tests that import a changed one measure it. */
export function scriptCoverageRuns(files) {
  const scripts = files.filter(
    (file) => file.startsWith("scripts/") && isCoverableProductSource(file),
  );
  if (scripts.length === 0) return [];
  const command = `${VITEST} related --run --config vitest.coverage.scripts.config.ts ${MEASURE}`;
  return [
    { command: `${command} ${scripts.join(" ")}`, label: "the tests of the changed scripts" },
  ];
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
