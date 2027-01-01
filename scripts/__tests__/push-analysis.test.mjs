import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  BUNDLE,
  actionlint,
  checkoutFindings,
  codeqlChecks,
  languagePlan,
  sarifFindings,
  workflowChecks,
} from "../lib/push-analysis.mjs";

const hygiene = readFileSync(".github/workflows/workflow-hygiene.yml", "utf8");
const codeql = readFileSync(".github/workflows/codeql.yml", "utf8");

describe("the first head of #5039", () => {
  it("finds all three checkout refs even in jobs whose conditions exclude the event", () => {
    // Candidate 44914559, reduced to the trigger and the relevant steps.
    const source = `on:
  pull_request:
  workflow_run:
    workflows: [Release]
    types: [completed]
jobs:
  qualify: &job
    if: github.event_name != 'workflow_run'
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
          ref: \${{ github.sha }}
  relay: *job
  runtime: *job
`;
    expect(checkoutFindings(source)).toEqual(["qualify", "relay", "runtime"]);
    expect(checkoutFindings(source.replace("          ref: ${{ github.sha }}", ""))).toEqual([]);
  });

  it("reads scalar, sequence and flow triggers and ignores comments", () => {
    const job = "jobs: {a: {steps: [{uses: actions/checkout@v7, with: {ref: other}}]}}";
    for (const event of ["pull_request_target", "[workflow_run]", "{workflow_run: null}"]) {
      expect(checkoutFindings(`on: ${event}\n${job}`)).toEqual(["a"]);
    }
    expect(checkoutFindings(`on: push # workflow_run\n${job}`)).toEqual([]);
  });

  it("selects changed CI languages including the release test", () => {
    const test = "scripts/__tests__/release-publish-pipeline.test.mjs";
    expect(languagePlan(codeql, [test])).toEqual(["javascript-typescript"]);
    expect(languagePlan(codeql, [".github/workflows/ci.yml"])).toEqual(["actions"]);
    expect(languagePlan(codeql, ["docs/qa/guide.md"])).toEqual([]);
    expect(languagePlan(codeql, ["package-lock.json"])).toEqual([
      "actions",
      "javascript-typescript",
    ]);
    expect(() => languagePlan(codeql.replace("actions,", "cpp,"), [test])).toThrow();
  });

  it("treats a successful CodeQL process carrying a result as red", () => {
    const clean = { results: [], invocations: [{ executionSuccessful: true }] };
    expect(sarifFindings({ runs: [clean] })).toBe(0);
    expect(
      sarifFindings({
        runs: [{ ...clean, results: [{ ruleId: "js/incomplete-url-substring-sanitization" }] }],
      }),
    ).toBe(1);
    expect(() => sarifFindings({ runs: [] })).toThrow();
    expect(() =>
      sarifFindings({ runs: [{ results: [], invocations: [{ executionSuccessful: false }] }] }),
    ).toThrow();
  });
});

describe("the workflow hygiene actionlint binary", () => {
  it("refuses a stale or absent version and runs every yml with the CI pin", () => {
    const run = vi.fn(() => ({ status: 0, stdout: "1.7.11" }));
    expect(() => actionlint(hygiene, ["a.yml"], run)).toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    run.mockReturnValueOnce({ status: 0, stdout: "1.7.12\ninstalled by go" });
    actionlint(hygiene, ["a.yml", "b.yml"], run);
    expect(run).toHaveBeenLastCalledWith("actionlint", ["-color", "a.yml", "b.yml"]);
    expect(() => actionlint("", [], run)).toThrow();
  });

  // PR 5058: without shellcheck actionlint passed two run steps that GitHub's runner rejected.
  it("refuses a machine without shellcheck, which actionlint would silently do without", () => {
    // The runner looks the program up first, so a missing one throws before it could run.
    const run = vi.fn((tool) => {
      if (tool === "shellcheck") throw new Error("trusted host executable is unavailable");
      return { status: 0, stdout: "1.7.12" };
    });
    expect(() => actionlint(hygiene, ["a.yml"], run)).toThrow(/Install shellcheck/u);
  });
});

it("hands every workflow to actionlint, .yaml files included", () => {
  const cwd = mkdtempSync(join(tmpdir(), "keiko-workflows-"));
  try {
    mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
    writeFileSync(join(cwd, ".github/workflows/workflow-hygiene.yml"), hygiene);
    writeFileSync(join(cwd, ".github/workflows/extra.yaml"), "on: push\n");
    const run = vi.fn(() => ({ status: 0, stdout: "1.7.12" }));
    workflowChecks(cwd, [], run);
    expect(run).toHaveBeenLastCalledWith("actionlint", [
      "-color",
      ".github/workflows/extra.yaml",
      ".github/workflows/workflow-hygiene.yml",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("reads a changed page with inline script instead of skipping it", () => {
  const run = vi.fn((tool) =>
    tool === "codeql" ? { status: 1, stdout: "" } : { status: 0, stdout: "" },
  );
  run.mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ version: BUNDLE }) });
  expect(() => codeqlChecks(".", ["design-system/index.html"], run)).toThrow("extraction failed");
  expect(run).toHaveBeenCalledWith(
    "git",
    expect.arrayContaining(["checkout-index", "design-system/index.html"]),
  );
});

it("checks both action revisions and the actual init arguments", () => {
  for (const other of [
    codeql.replace("init@", "init@1"),
    codeql.replace("analyze@", "analyze@1"),
    codeql.replace("languages: ", "config: {}\n          languages: "),
    codeql
      .replace("matrix.language }}", "matrix.changed }}")
      .replace("languages: ${{ matrix.language }}", "languages: actions"),
  ]) {
    expect(() => languagePlan(other, [])).toThrow();
  }
});

it("checks the database commands and reads the SARIF even when the tool exits zero", () => {
  const clean = { results: [], invocations: [{ executionSuccessful: true }] };
  const run = vi.fn((_tool, args) => {
    if (args.includes("--format=json"))
      return { status: 0, stdout: JSON.stringify({ version: "2.27.7" }) };
    if (args.includes("analyze")) {
      const file = args.find((arg) => arg.startsWith("--output=")).slice(9);
      writeFileSync(file, JSON.stringify({ runs: [clean] }));
    }
    return { status: 0 };
  });
  const changed = ["scripts/lib/push-analysis.mjs", "scripts/gone.mjs", "docs/qa/local-ci.md"];
  const check = () => codeqlChecks(process.cwd(), changed, run);
  expect(check()).toMatchObject([{ language: "javascript-typescript" }]);
  // Only the changed scripts that still exist are read, never the whole tree.
  const [, checkout] = run.mock.calls.find(([tool]) => tool === "git");
  expect(checkout.slice(2)).toEqual(["--", "scripts/lib/push-analysis.mjs"]);
  expect(run.mock.calls.at(-1)[1]).toContain("analyze");
  clean.results.push({ ruleId: "js/incomplete-url-substring-sanitization" });
  expect(check).toThrow(/findings/u);
  run.mockReturnValueOnce({ status: 1 });
  expect(check).toThrow(/CodeQL/u);
  clean.results.length = 0;
  expect(codeqlChecks(process.cwd(), ["package-lock.json"], run)).toMatchObject([
    { language: "actions" },
  ]);
});
