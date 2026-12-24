import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import SlowTestReporter from "../lib/slow-test-playwright-reporter.mjs";
import { isNearLimit, publishSlowTests, slowTestLine } from "../lib/slow-test-report.mjs";
import CiTestFailureReporter from "../lib/ci-test-failure-reporter.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function vitestRun(source) {
  const directory = mkdtempSync(join(tmpdir(), "keiko-slow-test-"));
  try {
    writeFileSync(join(directory, "slow.test.mjs"), source);
    const reporter = join(ROOT, "scripts/lib/ci-test-failure-reporter.mjs");
    return execFileSync(
      process.execPath,
      [
        join(ROOT, "node_modules/vitest/vitest.mjs"),
        "run",
        "--root",
        directory,
        "--globals",
        `--reporter=${reporter}`,
      ],
      {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_STEP_SUMMARY: join(directory, "summary.md"),
          KEIKO_TEST_FAILURE_REPORT: join(directory, "failures.json"),
        },
      },
    ).concat(readSummary(join(directory, "summary.md")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function readSummary(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

describe("slow test report", () => {
  it("names a passing test that used most of its limit in a real run, and only that one", () => {
    // Waits 3.2 s of its own 5 s limit, so a stall of well over a second still stays inside it.
    const output = vitestRun(`
      it("near its limit", () => new Promise((done) => setTimeout(done, 3200)), 5000);
      it("far from it", () => undefined, 1000);
    `);
    expect(output).toMatch(
      /::warning file=slow\.test\.mjs,title=Test near its time limit::near its limit took \d\.\d s of 5\.0 s/u,
    );
    expect(output).toContain("| slow.test.mjs | near its limit |");
    expect(output).not.toContain("far from it");
  }, 60_000);

  it("draws the line above sixty percent and ignores a test without a limit", () => {
    expect(isNearLimit(9_000, 15_000)).toBe(false);
    expect(isNearLimit(9_001, 15_000)).toBe(true);
    expect(isNearLimit(10_000, 0)).toBe(false);
  });

  it("keeps a test name from breaking out of its annotation", () => {
    const line = slowTestLine({
      file: "a,b:c.test.ts",
      name: "50% done\n::error::forged",
      durationMs: 14_000,
      limitMs: 15_000,
    });
    expect(line).toBe(
      "::warning file=a%2Cb%3Ac.test.ts,title=Test near its time limit::50%25 done%0A::error::forged took 14.0 s of 15.0 s (93 %25)",
    );
  });

  it("writes nothing for a run without slow tests", () => {
    const lines = [];
    publishSlowTests([], { log: (line) => lines.push(line), env: {} });
    expect(lines).toEqual([]);
  });

  it("applies the same rule to a browser journey", () => {
    const lines = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));
    // The real job summary of a CI shard must not list this made-up journey.
    vi.stubEnv("GITHUB_STEP_SUMMARY", "");
    try {
      const reporter = new SlowTestReporter();
      const test = {
        title: "journey",
        timeout: 60_000,
        location: { file: join(process.cwd(), "tests/e2e/x.spec.ts") },
      };
      reporter.onTestEnd(test, { duration: 10_000 });
      reporter.onTestEnd(test, { duration: 50_000 });
      reporter.onEnd();
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
    expect(lines).toEqual([
      "::warning file=tests/e2e/x.spec.ts,title=Test near its time limit::journey took 50.0 s of 60.0 s (83 %25)",
    ]);
  });

  it("lists the slowest share first in the job summary and keeps a name inside its cell", () => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-slow-summary-"));
    const summary = join(directory, "summary.md");
    try {
      publishSlowTests(
        [
          { file: "a.test.ts", name: "slow", durationMs: 7_000, limitMs: 10_000 },
          { file: "b.test.ts", name: "a|b\nc", durationMs: 9_000, limitMs: 10_000 },
        ],
        { log: () => undefined, env: { GITHUB_STEP_SUMMARY: summary } },
      );
      const rows = readFileSync(summary, "utf8").split("\n").slice(4, 6);
      expect(rows).toEqual([
        "| 90 % | 9.0 s | 10.0 s | b.test.ts | a\\|b c |",
        "| 70 % | 7.0 s | 10.0 s | a.test.ts | slow |",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("stays a report when the job summary cannot be written", () => {
    const lines = [];
    const slow = { file: "a.test.ts", name: "slow", durationMs: 9_000, limitMs: 10_000 };
    const env = { GITHUB_STEP_SUMMARY: join(tmpdir(), "keiko-missing-directory", "x", "s.md") };
    expect(() => publishSlowTests([slow], { log: (line) => lines.push(line), env })).not.toThrow();
    expect(lines.at(-1)).toContain("job summary not written: ENOENT");
  });

  it("writes the failure inventory before anything the slow-test report does", () => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-slow-order-"));
    const report = join(directory, "failed.json");
    vi.stubEnv("KEIKO_TEST_FAILURE_REPORT", report);
    const broken = {
      state: () => "failed",
      moduleId: join(process.cwd(), "a.test.ts"),
      children: {
        allTests: () => {
          throw new Error("synthetic");
        },
      },
    };
    try {
      expect(() => new CiTestFailureReporter().onTestRunEnd([broken])).toThrow("synthetic");
      expect(JSON.parse(readFileSync(report, "utf8"))).toEqual(["a.test.ts"]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("is loaded by the browser journeys in CI", () => {
    const config = readFileSync(join(ROOT, "tests/e2e/config/playwright.config.ts"), "utf8");
    // A whole line of the reporter list, so a commented-out entry does not count.
    expect(config).toMatch(
      /^[^/\n]*\["\.\.\/\.\.\/\.\.\/scripts\/lib\/slow-test-playwright-reporter\.mjs"\]/m,
    );
  });
});
