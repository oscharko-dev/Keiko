import { join } from "node:path";
import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
import { evaluatePdf } from "../../../../scripts/testing/release-lab/qualification/pdf-regression.mjs";

const file = "user-findings.spec.ts";
const source = join(process.cwd(), "tests", "e2e", file);
const witness = "The handbook PDF was read: it carries the PDF witness.";
const line =
  readFileSync(source, "utf8")
    .split("\n")
    .findIndex((text) => text.includes(witness)) + 2;
const message = "expect(locator).toBeVisible() failed: " + witness;
function run(
  failure = false,
  reason = message,
  location = line,
): { report: object; exitCode: number } {
  const error = { message: reason, location: { file: source, line: location } };
  const result = {
    retry: 0,
    workerIndex: 0,
    ...(failure ? { status: "failed", error, errors: [error] } : { status: "passed", errors: [] }),
  };
  const test = {
    expectedStatus: "passed",
    projectId: "chromium",
    projectName: "chromium",
    results: [result],
    status: failure ? "unexpected" : "expected",
  };
  const spec = {
    id: "stable",
    file,
    title: "uf-4757 PDF",
    column: 1,
    line: 1,
    ok: !failure,
    tests: [test],
  };
  const stats = { expected: failure ? 0 : 1, unexpected: failure ? 1 : 0, flaky: 0, skipped: 0 };
  return {
    report: { stats, errors: [], suites: [{ title: file, specs: [spec] }] },
    exitCode: failure ? 1 : 0,
  };
}
it("LAB-0136 accepts only an identified missing PDF answer on the affected package", () => {
  const good = run();
  expect(evaluatePdf(good.report, run(true), good)).toMatch(/^[a-f0-9]{64}$/u);
  for (const bad of [
    good,
    run(true, "server exited"),
    run(true, message, line - 1),
    { ...run(true), exitCode: 2 },
  ]) {
    expect(() => evaluatePdf(good.report, bad, good)).toThrow(/wrong-failure/u);
  }
  expect(() => evaluatePdf(good.report, run(true), run(true))).toThrow(/good-build-failed/u);
});
