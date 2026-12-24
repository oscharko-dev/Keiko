import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLogLines } from "../lib/customer-shape-evidence.mjs";
import { locateNpmCli } from "./support/host-npm-cli.mjs";
import {
  addToolProject,
  answerDefect,
  endDefect,
  hasScriptRules,
  judgeScriptAnswers,
  printNpmAnswer,
  runTestsOnce,
  scriptChecks,
} from "../testing/release-lab/script-answers.mjs";
import { createProject, runWay } from "../testing/release-lab/customer-replaced-programs.mjs";
import { addNpmAnswerProject } from "../testing/release-lab/customer-coding-task.mjs";
import { scriptJudge } from "../testing/release-lab/customer-workbench.mjs";

vi.mock("../lib/customer-shape-evidence.mjs", async (original) => ({
  ...(await original()),
  activityLogLines: vi.fn(),
}));

vi.mock("../testing/release-lab/customer-replaced-programs.mjs", async (original) => ({
  ...(await original()),
  createProject: vi.fn((_context, name) => `/projects/${name}`),
  runWay: vi.fn(),
}));

const NOTICE = "Windows did not run a script file (.cmd) this check starts, such as npm";
const FAILED = { status: "failed", reasonCode: "VERIFICATION_FAILED" };
const PASSED = { status: "completed" };
const REFUSED = { ...FAILED, windowsNotice: NOTICE };
const log = (outcome, verificationOutcome) => [
  { op: "coding-runtime.tool-result-rendered", extra: { resultStatus: "completed" } },
  ...(outcome ? [{ op: "editor.verification.windows-script-probe", extra: { outcome } }] : []),
  { op: "coding-runtime.tool-result-rendered", extra: { verificationOutcome } },
];

describe("what a check has to say about a script file", () => {
  it("expects a refusal only where the rules reach the launcher", () => {
    const expected = (state) => scriptChecks(state).map((check) => [check.name, check.expected]);
    expect(expected({ rules: true, guarded: true })).toEqual([
      ["nested-npm", "refused"],
      ["tool-passes", "refused"],
      ["fallback-fails-silently", "failed-unasked"],
    ]);
    expect(expected({ rules: true, guarded: false })).toEqual([
      ["nested-npm", "passed"],
      ["tool-passes", "refused"],
      ["fallback-fails-silently", "failed-unasked"],
    ]);
    for (const guarded of [true, false])
      expect(expected({ rules: false, guarded })).toEqual([
        ["nested-npm", "passed"],
        ["tool-passes", "passed"],
        ["tool-fails-silently", "failed"],
      ]);
  });

  it.each([
    ["passed", PASSED, log(undefined, "passed"), undefined],
    ["passed", FAILED, log("ran", "failed-check"), "reported-as-failed"],
    ["passed", REFUSED, log("refused", "scripts-refused"), "called-refused"],
    ["passed", PASSED, log(undefined, "failed-check"), "other-card"],
    ["refused", REFUSED, log("refused", "scripts-refused"), undefined],
    ["refused", REFUSED, log("refused", "failed-check"), "refusal-not-told-everywhere"],
    ["refused", REFUSED, log(undefined, "scripts-refused"), "refusal-not-told-everywhere"],
    ["refused", FAILED, log(undefined, "failed-check"), "reported-as-failed"],
    ["refused", PASSED, log(undefined, "passed"), "script-was-not-refused"],
    ["failed", FAILED, log("ran", "failed-check"), undefined],
    ["failed", REFUSED, log("refused", "scripts-refused"), "failure-called-refused"],
    ["failed", FAILED, log("refused", "failed-check"), "failure-called-refused"],
    ["failed", FAILED, log("ran", "scripts-refused"), "failure-called-refused"],
    ["failed", FAILED, log("inconclusive", "failed-check"), "windows-not-asked"],
    ["failed", FAILED, log(undefined, "failed-check"), "windows-not-asked"],
    ["failed", PASSED, log(undefined, "passed"), "failure-not-seen"],
    ["failed", { status: "failed" }, log("ran", undefined), "failure-not-told"],
    ["failed", undefined, [], "not-measured"],
    ["failed-unasked", FAILED, log(undefined, "failed-check"), undefined],
    ["failed-unasked", FAILED, log("ran", "failed-check"), "windows-asked-for-nothing"],
    ["failed-unasked", REFUSED, log("refused", "scripts-refused"), "failure-called-refused"],
    ["failed-unasked", PASSED, log(undefined, "passed"), "failure-not-seen"],
  ])("judges a check that had to be %s", (expected, result, lines, defect) => {
    expect(answerDefect(expected, result, lines)).toBe(defect);
  });
});

describe("a second check that passes after a refused one", () => {
  const GAP = "Not checked: Tests – this change is not verified";
  const lines = [
    ...log("refused", "scripts-refused"),
    { op: "coding-runtime.tool-result-rendered", extra: { verificationOutcome: "passed" } },
  ];

  it("shows both cards, in this order", () => {
    expect(answerDefect("refused", REFUSED, lines, { later: ["passed"] })).toBeUndefined();
    expect(answerDefect("refused", REFUSED, lines)).toBe("refusal-not-told-everywhere");
    expect(answerDefect("refused", REFUSED, lines.toReversed(), { later: ["passed"] })).toBe(
      "refusal-not-told-everywhere",
    );
  });

  it.each([
    [PASSED, GAP, undefined],
    [PASSED, "Done, not fully verified", undefined],
    [PASSED, "Run finished. Tests: Not run. Lint: Passed", undefined],
    [PASSED, "Run finished. Lint: Passed", "gap-not-named-at-the-end"],
    [PASSED, undefined, "gap-not-named-at-the-end"],
    [FAILED, GAP, "second-check-reported-as-failed"],
    [undefined, GAP, "second-check-not-measured"],
  ])("judges the end after %o", (second, shownText, defect) => {
    expect(endDefect(second, shownText)).toBe(defect);
  });

  it("belongs to the refused tool only", () => {
    const seconds = (rules) =>
      scriptChecks({ rules, guarded: true }).flatMap(({ name, second }) =>
        second === undefined ? [] : [[name, second]],
      );
    expect(seconds(true)).toEqual([["tool-passes", "lint"]]);
    expect(seconds(false)).toEqual([]);
  });

  it.each([
    [GAP, []],
    ["Run finished. Lint: Passed", ["tool-passes-gap-not-named-at-the-end"]],
  ])("is judged by what the window says: %s", async (shownText, defects) => {
    vi.stubEnv("KEIKO_CUSTOMER_CASE", "staged-script-rules");
    vi.stubEnv("KEIKO_CUSTOMER_SCRIPT_RULES", "true");
    const written = [];
    vi.mocked(activityLogLines).mockImplementation(() => [...written]);
    const runOnce = async (_context, _session, { name, second }) => {
      if (second !== undefined) {
        written.push(...lines);
        return { planned: { answer: REFUSED, second: PASSED }, told: "over", shownText };
      }
      const passes = name === "nested-npm";
      written.push(...log(undefined, passes ? "passed" : "failed-check"));
      return { planned: { answer: passes ? PASSED : FAILED }, told: "over" };
    };
    expect(await judgeScriptAnswers({}, {}, undefined, runOnce)).toEqual(defects);
    vi.unstubAllEnvs();
  });
});

describe("a published version that never asks Windows", () => {
  const judge = (lines, result = FAILED) =>
    answerDefect("failed", result, lines, { published: true });

  it("only has to keep the failure a failure", () => {
    expect(judge(log(undefined, "failed-check"))).toBeUndefined();
    expect(judge(log("inconclusive", "failed-check"))).toBe("windows-not-asked");
    expect(judge(log("refused", "scripts-refused"), REFUSED)).toBe("failure-called-refused");
  });
});

describe("where the checks run", () => {
  const lab = (name) =>
    readFileSync(join(import.meta.dirname, "..", "testing", "release-lab", name), "utf8");
  const STATES = ["script-rules", "helper-missing"];

  it("covers both states without the sandbox and gives them the time", () => {
    const judge = () => ["asked"];
    for (const state of STATES) expect(scriptJudge(state, judge)).toBe(judge);
    for (const state of [undefined, "programs-allowed", "reader-missing"])
      expect(scriptJudge(state, judge)()).toEqual([]);
    expect(lab("customer-applocker.ps1")).toContain(`-match '-(${STATES.join("|")})$') { 18 }`);
  });

  it("learns the rules from the worker, which proves them first", () => {
    const worker = lab("customer-applocker-worker.ps1");
    const told = worker.indexOf("$env:KEIKO_CUSTOMER_SCRIPT_RULES = if");
    const proven = worker.indexOf("if ($env:KEIKO_CUSTOMER_SCRIPT_RULES -eq 'true')");
    expect(told).toBeGreaterThan(0);
    expect(proven).toBeGreaterThan(told);
    vi.stubEnv("KEIKO_CUSTOMER_SCRIPT_RULES", "true");
    expect(hasScriptRules()).toBe(true);
    vi.stubEnv("KEIKO_CUSTOMER_SCRIPT_RULES", "false");
    expect(hasScriptRules()).toBe(false);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["staged-script-rules", "true", ["tool-passes-reported-as-failed"]],
    ["staged-helper-missing", "false", ["tool-fails-silently-windows-not-asked"]],
    ["negative-helper-missing", "false", []],
  ])("judges the case %s by its name, its rules and the lines of each check", async (...row) => {
    const [name, rules, defects] = row;
    vi.stubEnv("KEIKO_CUSTOMER_CASE", name);
    vi.stubEnv("KEIKO_CUSTOMER_SCRIPT_RULES", rules);
    const lines = log("refused", "scripts-refused");
    vi.mocked(activityLogLines).mockImplementation(() => [...lines]);
    const passes = (check) =>
      check === "nested-npm" || (check === "tool-passes" && rules !== "true");
    const runOnce = async (_context, _session, { name: check }) => {
      lines.push(...log(undefined, passes(check) ? "passed" : "failed-check"));
      return { planned: { answer: passes(check) ? PASSED : FAILED }, told: "over" };
    };
    expect(await judgeScriptAnswers({}, {}, undefined, runOnce)).toEqual(defects);
    const unguarded = await judgeScriptAnswers({}, {}, () => "without-the-guard", runOnce);
    expect(unguarded).toHaveLength(3);
  });
});

describe("one task that only runs tests", () => {
  const verifiers = (plan) => {
    const asked = [];
    for (let call = plan.next(); call !== undefined; call = plan.next(PASSED))
      asked.push(JSON.parse(call.arguments).verifierId);
    return asked;
  };

  it("hands the project and every check of it to the window", async () => {
    const plans = [];
    vi.mocked(runWay).mockImplementation(async (_context, _session, way, work) => {
      plans.push([way.name, work.repository, verifiers(work.plan())]);
      return { told: "over" };
    });
    const addProject = () => undefined;
    await runTestsOnce({}, {}, { name: "alone", addProject });
    await runTestsOnce({}, {}, { name: "two", addProject, second: "lint" });
    await printNpmAnswer({}, {});
    expect(plans).toEqual([
      ["alone", "/projects/alone", ["test"]],
      ["two", "/projects/two", ["test", "lint"]],
      ["npm-answer", "/projects/npm-answer", ["test"]],
    ]);
    expect(createProject).toHaveBeenLastCalledWith({}, "npm-answer", addNpmAnswerProject);
  });
});

describe("the project whose test is a tool of its own", () => {
  let project;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "keiko tool-"));
    execFileSync("git", ["init", "-q"], { cwd: project });
  });
  afterEach(() => rmSync(project, { force: true, recursive: true }));

  const test = () =>
    spawnSync(process.execPath, [locateNpmCli(), "test"], { cwd: project, encoding: "utf8" });

  it("commits the launcher npm writes, which starts Node.js", () => {
    addToolProject(project, 'console.log("KEIKO_TOOL_OK");');
    const launcher = "node_modules/.bin/keiko-lab-tool.cmd";
    const files = execFileSync("git", ["ls-files"], { cwd: project, encoding: "utf8" });
    expect(files).toContain(launcher);
    expect(readFileSync(join(project, launcher), "utf8")).toMatch(/_prog=node"[^]*cli\.cjs/u);
    expect(test()).toMatchObject({ status: 0, stdout: expect.stringContaining("KEIKO_TOOL_OK") });
  });

  it("can fail without a word of its own", () => {
    addToolProject(project, "process.exit(1);");
    const { status, stdout } = test();
    expect(status).toBe(1);
    expect(stdout.trimEnd().split("\n").at(-1)).toBe("> keiko-lab-tool");
  });
});
