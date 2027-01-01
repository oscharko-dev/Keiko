import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  evaluateSonarPullRequest,
  executeSonarPullRequestGateCli,
  isAnalyzableChange,
  measurableNewLines,
  measuresFromPayload,
  runSonarPullRequestGate,
  runSonarPullRequestGateCli,
  sonarJson,
} from "../check-sonar-pr-quality-gate.mjs";
import { parseLcov } from "../lib/new-code-coverage.mjs";
import {
  KEIKO_GATE_CONDITIONS,
  KEIKO_GATE_ID,
  KEIKO_GATE_NAME,
} from "../sonar-quality-gate-contract.mjs";

const passingMeasures = {
  new_coverage: 86.5,
  new_duplicated_lines: 0,
  new_duplicated_lines_density: 1.2,
  new_lines: 120,
  new_lines_to_cover: 40,
  new_security_hotspots: 0,
  new_security_hotspots_reviewed: 100,
  new_violations: 0,
};
const passingOverallMeasures = { security_hotspots: 0, security_hotspots_reviewed: 100 };
const passingGate = {
  conditions: KEIKO_GATE_CONDITIONS,
  id: Number(KEIKO_GATE_ID),
  name: KEIKO_GATE_NAME,
};

function evaluate(overrides = {}) {
  return evaluateSonarPullRequest({
    analysis: { analysisDate: STARTED, commitSha: "a".repeat(40), qualityGateStatus: "OK" },
    customGate: passingGate,
    headSha: "a".repeat(40),
    issuesTotal: 0,
    measurableLines: 40,
    measures: passingMeasures,
    overallMeasures: passingOverallMeasures,
    scanStartedAt: STARTED,
    ...overrides,
  });
}

function jsonResponse(payload) {
  return { json: async () => payload, ok: true, status: 200 };
}

const STARTED = "2026-12-22T10:30:00Z";

const CHANGED_SCRIPT = "scripts/changed.mjs";

// Both git questions the gate asks: which files changed, and which lines of them.
function changes(path) {
  return (_git, args) =>
    args.includes("--name-status")
      ? `M\t${path}\n`
      : `--- a/${path}\n+++ b/${path}\n@@ -1,0 +2,2 @@\n+const a = 1;\n+const b = 2;\n`;
}

function reportFor(path) {
  return { lcov: parseLcov(`SF:${path}\nDA:2,1\nDA:3,0\nend_of_record\n`), sources: ["lcov"] };
}

function fakeClock() {
  let time = 0;
  const sleep = vi.fn(async (ms) => {
    time += ms;
  });
  return { now: () => time, sleep };
}

describe("SonarCloud PR quality gate", () => {
  it("parses SonarCloud's periods array without treating metrics as missing", () => {
    expect(
      measuresFromPayload({
        component: {
          measures: [{ metric: "new_violations", periods: [{ value: "0" }] }],
        },
      }),
    ).toEqual({ new_violations: 0 });
    expect(
      measuresFromPayload({
        component: {
          measures: [
            { metric: "period", period: { value: "1" } },
            { metric: "value", value: "2" },
            { metric: "invalid", value: "not-a-number" },
          ],
        },
      }),
    ).toEqual({ invalid: undefined, period: 1, value: 2 });
    expect(measuresFromPayload({})).toEqual({});
  });

  it("accepts an exact-head analysis with zero findings and sufficient coverage", () => {
    expect(evaluate()).toEqual([]);
  });

  it("fails closed on stale analyses and unresolved findings", () => {
    expect(
      evaluate({
        analysis: { analysisDate: STARTED, commitSha: "b".repeat(40), qualityGateStatus: "OK" },
        issuesTotal: 1,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("current head"),
        expect.stringContaining("1 unresolved"),
      ]),
    );
    expect(evaluate({ analysis: undefined })).toEqual(
      expect.arrayContaining([
        "SonarCloud has no analysis for this pull request.",
        expect.stringContaining("SonarCloud analysis is not bound to the current head commit ("),
        "SonarCloud native quality gate is missing.",
      ]),
    );
  });

  it("rejects insufficient or missing new-code coverage", () => {
    expect(evaluate({ measures: { ...passingMeasures, new_coverage: 84.99 } })).toContain(
      "New-code coverage condition failed at 84.99%.",
    );
    expect(evaluate({ measures: { ...passingMeasures, new_coverage: undefined } })).toContain(
      "New-code coverage rate is missing despite a positive applicability count.",
    );
  });

  it("allows absent coverage only with an explicit zero coverable-line count", () => {
    expect(
      evaluate({
        measurableLines: 0,
        measures: { ...passingMeasures, new_coverage: undefined, new_lines_to_cover: 0 },
      }),
    ).toEqual([]);
    expect(
      evaluate({
        measures: { ...passingMeasures, new_coverage: undefined, new_lines_to_cover: undefined },
      }),
    ).toContain("New-code coverage applicability count is missing.");
  });

  it("fails closed when a doc-only response omits explicit applicability counters", () => {
    const failures = evaluate({
      measures: {
        new_coverage: undefined,
        new_duplicated_lines: undefined,
        new_duplicated_lines_density: undefined,
        new_lines: 12,
        new_lines_to_cover: undefined,
        new_security_hotspots: undefined,
        new_security_hotspots_reviewed: undefined,
        new_violations: 0,
      },
    });
    expect(failures).toEqual(
      expect.arrayContaining([
        "New-code coverage applicability count is missing.",
        "New-code duplication applicability count is missing.",
        "New-code security-hotspot review applicability count is missing.",
      ]),
    );
  });

  it("fails closed on a malformed measures response that omits new_lines even when other metrics are missing", () => {
    // Distinguishes a partial/transient Sonar response (new_lines absent) from a
    // legitimate doc-only PR (new_lines reported). Without new_lines we cannot
    // trust the analysis, so missing duplication/hotspots also fail closed.
    const failures = evaluate({
      measures: {
        new_coverage: undefined,
        new_duplicated_lines: undefined,
        new_duplicated_lines_density: undefined,
        new_lines: undefined,
        new_lines_to_cover: undefined,
        new_security_hotspots: undefined,
        new_security_hotspots_reviewed: undefined,
        new_violations: 0,
      },
    });
    expect(failures).toEqual(
      expect.arrayContaining([
        "New-code line count metric is missing.",
        "New-code duplication applicability count is missing.",
        "New-code security-hotspot review applicability count is missing.",
        "Cannot evaluate new-code coverage: Sonar did not report a new-code line count.",
      ]),
    );
    expect(failures).not.toContain(expect.stringContaining("undefined"));
  });

  it("skips the redundant new-code re-checks when the change touches no coverable product source", () => {
    // A documentation/workflow-only PR: SonarCloud reports no new-code line, coverage, duplication,
    // or new-hotspot metrics. With analyzable=false these re-checks are not applicable and the gate
    // relies on the native gate status, gate contract, unresolved issues, and new violations.
    expect(evaluate({ analyzable: false, measures: { new_violations: 0 } })).toEqual([]);
  });

  it("keeps the always-on checks failing closed even when the change is not analyzable", () => {
    expect(
      evaluate({
        analysis: { analysisDate: STARTED, commitSha: "a".repeat(40), qualityGateStatus: "ERROR" },
        analyzable: false,
        measures: { new_violations: 0 },
      }),
    ).toContain("SonarCloud native quality gate is ERROR.");
    expect(evaluate({ analyzable: false, measures: {} })).toContain(
      "New-code violation metric is missing.",
    );
    expect(
      evaluate({ analyzable: false, issuesTotal: 1, measures: { new_violations: 0 } }),
    ).toContain("SonarCloud reports 1 unresolved issue(s).");
    expect(
      evaluate({
        analyzable: false,
        measures: { new_violations: 0 },
        overallMeasures: { security_hotspots: 1, security_hotspots_reviewed: 99 },
      }),
    ).toContain("Overall security-hotspot review condition failed at 99%.");
  });

  it("still fails closed on absent new_lines for an analyzable change (no fail-open regression)", () => {
    expect(
      evaluate({
        analyzable: true,
        measures: { ...passingMeasures, new_lines: undefined, new_lines_to_cover: undefined },
      }),
    ).toEqual(
      expect.arrayContaining([
        "New-code line count metric is missing.",
        "Cannot evaluate new-code coverage: Sonar did not report a new-code line count.",
      ]),
    );
  });

  it("classifies changed files to decide analyzability and fails closed without a base", () => {
    const diff = (output) => () => output;
    const base = "b".repeat(40);
    const head = "h".repeat(40);
    expect(
      isAnalyzableChange({ base, execute: diff("M\tREADME.md\nA\tdocs/adr/ADR-0140.md"), head }),
    ).toBe(false);
    expect(
      isAnalyzableChange({
        base,
        execute: diff("M\tscripts/check-sonar-pr-quality-gate.mjs"),
        head,
      }),
    ).toBe(true);
    expect(
      isAnalyzableChange({ base, execute: diff("M\tpackages/keiko-ui/src/app.test.ts"), head }),
    ).toBe(false);
    // Without a base revision the diff cannot be computed, so the change is treated as analyzable
    // and the full new-code evidence stays required.
    expect(isAnalyzableChange({ execute: diff("M\tREADME.md"), head })).toBe(true);
    expect(isAnalyzableChange()).toBe(true);
  });

  it("passes the live-shaped gate for a documentation-only PR with no coverable source", async () => {
    const headSha = "a".repeat(40);
    const logs = [];
    const load = async (path) => {
      if (path.includes("project_pull_requests"))
        return {
          pullRequests: [
            {
              analysisDate: STARTED,
              commit: { sha: headSha },
              key: "2490",
              status: { qualityGateStatus: "OK" },
            },
          ],
        };
      if (path.includes("issues/search")) return { total: 0 };
      if (path.includes("qualitygates/show")) return passingGate;
      if (path.includes("metricKeys=security_hotspots"))
        return {
          component: {
            measures: Object.entries(passingOverallMeasures).map(([metric, measure]) => ({
              metric,
              value: String(measure),
            })),
          },
        };
      // Documentation-only PR: SonarCloud reports only the new-code violation count.
      return { component: { measures: [{ metric: "new_violations", value: "0" }] } };
    };
    await expect(
      runSonarPullRequestGate({
        base: "b".repeat(40),
        execute: () => "M\tREADME.md",
        headSha,
        load,
        log: (message) => logs.push(message),
        pullRequest: "2490",
        scanStartedAt: STARTED,
        token: "redacted",
      }),
    ).resolves.toBeUndefined();
    expect(logs).toEqual([`sonar-pr-quality-gate: PASS - PR #2490 is clean at ${headSha}.`]);
  });

  it("still fails closed on missing violation metric or unresolved issue total regardless of analyzability", () => {
    const violationFailure = evaluate({
      measures: { ...passingMeasures, new_violations: undefined },
    });
    expect(violationFailure).toContain("New-code violation metric is missing.");
    expect(violationFailure).not.toContain(expect.stringContaining("undefined"));

    const issuesFailure = evaluate({
      issuesTotal: undefined,
      measures: { ...passingMeasures, new_violations: 0 },
    });
    expect(issuesFailure).toContain("SonarCloud issue total is missing.");
  });

  it("reports a missing issue total explicitly", () => {
    const failures = evaluate({ issuesTotal: undefined });
    expect(failures).toContain("SonarCloud issue total is missing.");
    expect(failures).not.toContain(expect.stringContaining("undefined"));
  });

  it("rejects violations, duplication, unreviewed hotspots, and a failed native gate", () => {
    const failures = evaluate({
      analysis: { analysisDate: STARTED, commitSha: "a".repeat(40), qualityGateStatus: "ERROR" },
      measures: {
        ...passingMeasures,
        new_duplicated_lines: 1,
        new_duplicated_lines_density: 3.01,
        new_security_hotspots: 1,
        new_security_hotspots_reviewed: 99,
        new_violations: 2,
      },
    });
    expect(failures).toHaveLength(4);
  });

  it("enforces overall hotspot review against the dev main branch", () => {
    expect(
      evaluate({
        overallMeasures: { security_hotspots: 1, security_hotspots_reviewed: 99 },
      }),
    ).toContain("Overall security-hotspot review condition failed at 99%.");
    expect(evaluate({ overallMeasures: {} })).toContain(
      "Overall security-hotspot review applicability count is missing.",
    );
  });

  it("loads and validates live-shaped Sonar API evidence", async () => {
    const headSha = "a".repeat(40);
    const logs = [];
    const load = async (path) => {
      if (path.includes("project_pull_requests"))
        return {
          pullRequests: [
            {
              analysisDate: STARTED,
              commit: { sha: headSha },
              key: "2316",
              status: { qualityGateStatus: "OK" },
            },
          ],
        };
      if (path.includes("issues/search")) return { total: 0 };
      if (path.includes("qualitygates/show")) return passingGate;
      if (path.includes("metricKeys=security_hotspots")) {
        return {
          component: {
            measures: Object.entries(passingOverallMeasures).map(([metric, measure]) => ({
              metric,
              value: String(measure),
            })),
          },
        };
      }
      return {
        component: {
          measures: Object.entries(passingMeasures).map(([metric, measure]) => ({
            metric,
            periods: [{ value: String(measure) }],
          })),
        },
      };
    };
    await expect(
      runSonarPullRequestGate({
        base: "b".repeat(40),
        execute: changes(CHANGED_SCRIPT),
        headSha,
        load,
        log: (message) => logs.push(message),
        pullRequest: "2316",
        reports: reportFor(CHANGED_SCRIPT),
        scanStartedAt: STARTED,
        token: "redacted",
      }),
    ).resolves.toBeUndefined();
    expect(logs).toEqual([`sonar-pr-quality-gate: PASS - PR #2316 is clean at ${headSha}.`]);
  });

  it("sends a bearer token and fails closed on Sonar API errors", async () => {
    const calls = [];
    await expect(
      sonarJson("/api/test", "secret", async (url, init) => {
        calls.push([url, init]);
        return jsonResponse({ ok: true });
      }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toEqual([
      ["https://sonarcloud.io/api/test", { headers: { Authorization: "Bearer secret" } }],
    ]);
    await expect(
      sonarJson("/api/test", "", async () => ({ ok: false, status: 503 })),
    ).rejects.toThrow("SonarCloud API returned 503");
    await expect(
      sonarJson("/api/test", undefined, async (_url, init) => {
        expect(init).toEqual({ headers: {} });
        return jsonResponse({ anonymous: true });
      }),
    ).resolves.toEqual({ anonymous: true });
  });

  it("adapts exact-head runtime variables and reports missing variables", async () => {
    const runs = [];
    await runSonarPullRequestGateCli({
      env: {
        SONAR_HEAD_SHA: "head",
        SONAR_PULL_REQUEST: "2316",
        SONAR_SCAN_STARTED_AT: STARTED,
        SONAR_TOKEN: "token",
      },
      run: async (input) => runs.push(input),
    });
    expect(runs).toEqual([
      { headSha: "head", pullRequest: "2316", scanStartedAt: STARTED, token: "token" },
    ]);

    const errors = [];
    const exitCodes = [];
    await executeSonarPullRequestGateCli({
      env: {},
      error: (message) => errors.push(message),
      setExitCode: (value) => exitCodes.push(value),
    });
    expect(errors).toEqual([
      "sonar-pr-quality-gate: FAIL - SONAR_PULL_REQUEST and SONAR_HEAD_SHA are required.",
    ]);
    expect(exitCodes).toEqual([1]);
  });

  it("fails the live-shaped gate when the PR analysis is absent", async () => {
    const load = async (path) => {
      if (path.includes("project_pull_requests")) return { pullRequests: [] };
      if (path.includes("issues/search")) return { total: 0 };
      return { component: { measures: [] } };
    };
    await expect(
      runSonarPullRequestGate({ headSha: "head", load, pullRequest: "2316", ...fakeClock() }),
    ).rejects.toThrow("SonarCloud has no analysis");
  });

  it("uses process runtime variables and default CLI error reporting", async () => {
    const previous = {
      head: process.env.SONAR_HEAD_SHA,
      pullRequest: process.env.SONAR_PULL_REQUEST,
      scanStartedAt: process.env.SONAR_SCAN_STARTED_AT,
      token: process.env.SONAR_TOKEN,
    };
    const runs = [];
    process.env.SONAR_HEAD_SHA = "head";
    process.env.SONAR_PULL_REQUEST = "2316";
    process.env.SONAR_SCAN_STARTED_AT = STARTED;
    delete process.env.SONAR_TOKEN;
    try {
      await runSonarPullRequestGateCli({ run: async (input) => runs.push(input) });
      expect(runs).toEqual([
        { headSha: "head", pullRequest: "2316", scanStartedAt: STARTED, token: undefined },
      ]);
    } finally {
      restoreEnvironment(previous);
    }

    const env = {};
    const exitCode = process.exitCode;
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await executeSonarPullRequestGateCli({ env });
      expect(error).toHaveBeenCalledWith(
        "sonar-pr-quality-gate: FAIL - SONAR_PULL_REQUEST and SONAR_HEAD_SHA are required.",
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = exitCode;
      error.mockRestore();
    }
  });
});

function restoreEnvironment(previous) {
  if (previous.scanStartedAt === undefined) delete process.env.SONAR_SCAN_STARTED_AT;
  else process.env.SONAR_SCAN_STARTED_AT = previous.scanStartedAt;
  if (previous.head === undefined) delete process.env.SONAR_HEAD_SHA;
  else process.env.SONAR_HEAD_SHA = previous.head;
  if (previous.pullRequest === undefined) delete process.env.SONAR_PULL_REQUEST;
  else process.env.SONAR_PULL_REQUEST = previous.pullRequest;
  if (previous.token === undefined) delete process.env.SONAR_TOKEN;
  else process.env.SONAR_TOKEN = previous.token;
}

// What SonarCloud answered for the early analysis of a head (2026-12-25): no coverage report was
// given to it, so it counted no line to cover, its own gate said OK and the comment read "passed".
describe("an analysis made without coverage", () => {
  const unjudged = {
    ...passingMeasures,
    new_coverage: undefined,
    new_lines_to_cover: 0,
  };
  const refused = /SonarCloud judged no new line to cover/u;

  it("is refused when this run's reports recorded new lines", () => {
    expect(evaluate({ measures: unjudged, measurableLines: 2 })).toEqual([
      expect.stringMatching(refused),
    ]);
  });

  it("is refused when SonarCloud names no number of lines to cover at all", () => {
    const measures = { ...unjudged, new_lines_to_cover: undefined };
    expect(evaluate({ measures, measurableLines: 2 }).join(" ")).toMatch(refused);
  });

  it("passes a change in which there is no line to cover", () => {
    expect(evaluate({ measures: unjudged, measurableLines: 0 })).toEqual([]);
  });

  it("is refused when this run has no coverage report to compare with", () => {
    expect(evaluate({ measures: unjudged, measurableLines: undefined })).toEqual([
      expect.stringContaining("No coverage report of this run, or no base commit"),
    ]);
  });

  it("is refused at the entry point, from the diff and the reports", async () => {
    const headSha = "a".repeat(40);
    const load = async (path) => {
      if (path.includes("project_pull_requests")) {
        const status = { qualityGateStatus: "OK" };
        return {
          pullRequests: [{ analysisDate: STARTED, commit: { sha: headSha }, key: "7", status }],
        };
      }
      if (path.includes("issues/search")) return { total: 0 };
      if (path.includes("qualitygates/show")) return passingGate;
      const overall = path.includes("metricKeys=security_hotspots");
      const measures = Object.entries(overall ? passingOverallMeasures : unjudged)
        .filter(([, value]) => value !== undefined)
        .map(([metric, value]) => ({ metric, value: String(value) }));
      return { component: { measures } };
    };

    await expect(
      runSonarPullRequestGate({
        base: "b".repeat(40),
        execute: changes(CHANGED_SCRIPT),
        headSha,
        load,
        log: () => undefined,
        pullRequest: "7",
        reports: reportFor(CHANGED_SCRIPT),
        scanStartedAt: STARTED,
      }),
    ).rejects.toThrow(refused);
  });

  it("counts only new lines that SonarCloud analyses", () => {
    const count = (path, reports = reportFor(path)) =>
      measurableNewLines({
        base: "b".repeat(40),
        execute: changes(path),
        reports,
      });

    expect(count(CHANGED_SCRIPT)).toBe(2);
    // sonar.exclusions: SonarCloud never sees these, so it can owe them no coverage.
    expect(count("scripts/native-quality/check.mjs")).toBe(0);
    expect(count(CHANGED_SCRIPT, reportFor("scripts/another.mjs"))).toBe(0);
    expect(measurableNewLines({ reports: reportFor(CHANGED_SCRIPT) })).toBe(undefined);
  });

  it.each(["sonar.exclusions", "sonar.coverage.exclusions"])(
    "owes no coverage for a file that %s names",
    (key) => {
      const counted = (properties) =>
        measurableNewLines({
          base: "b".repeat(40),
          execute: changes(CHANGED_SCRIPT),
          properties,
          reports: reportFor(CHANGED_SCRIPT),
        });

      expect(counted("sonar.organization=o\n")).toBe(2);
      expect(counted(`${key}=docs/**,scripts/**\n`)).toBe(0);
    },
  );
});

// The reports and SonarCloud measure the merge of the pull request into its base, not its head.
describe.skipIf(process.platform === "win32")("the measured lines, in real git", () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
  });

  // Nothing is inherited: with a caller's GIT_DIR these commands would write into that repository.
  const env = {
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: process.env.PATH ?? "",
  };
  const execute = (binary, args, options) => execFileSync(binary, args, { ...options, env });

  // `dev` gets three lines above the line the branch edits, and the job checks out the merge.
  function mergeCandidate(edit) {
    const root = mkdtempSync(join(tmpdir(), "keiko-sonar-lines-"));
    roots.push(root);
    const git = (...args) => execute("git", args, { cwd: root, encoding: "utf8" }).trim();
    const file = join(root, CHANGED_SCRIPT);
    const commit = (lines) => {
      writeFileSync(file, `${lines.join("\n")}\n`);
      git("add", "-A");
      git("commit", "-qm", "c");
    };
    mkdirSync(join(root, "scripts"));
    git("init", "-q", "-b", "dev");
    const before = [
      "export const z = 0;",
      "// about",
      "export const a = 'x y';",
      "export const b = 2;",
    ];
    commit(before);
    git("switch", "-qc", "change");
    commit(edit(before));
    git("switch", "-q", "dev");
    commit(["import 'x';", "import 'y';", "import 'z';", ...before]);
    const base = git("rev-parse", "HEAD");
    git("merge", "-q", "--no-ff", "-m", "m", "change");
    return { base, root };
  }

  // Every statement of the merge: the three added lines, then the file's own in lines 4, 6 and 7.
  const statements = [1, 2, 3, 4, 6, 7].map((line) => `DA:${String(line)},1`).join("\n");
  const reports = {
    lcov: parseLcov(`SF:${CHANGED_SCRIPT}\n${statements}\nend_of_record\n`),
    sources: ["lcov"],
  };
  const counted = (edit) => measurableNewLines({ ...mergeCandidate(edit), execute, reports });

  // In the branch alone the comment is line 2, which in the merge is one of the added statements.
  it("does not take a changed comment for a statement the base branch added", () => {
    expect(counted((lines) => lines.toSpliced(1, 1, "// more about a"))).toBe(0);
  });

  it("counts a changed statement", () => {
    expect(counted((lines) => lines.toSpliced(2, 1, "export const a = 3;"))).toBe(1);
  });

  it.each([
    "export const a = 'xy';",
    "  export const a = 'x y';",
    "export const a='x y';",
    "export const a = 'x y';  ",
  ])("counts executable whitespace edits in %s", (statement) => {
    expect(counted((lines) => lines.toSpliced(2, 1, statement))).toBe(1);
  });

  it("still excludes whitespace changes to a comment without coverage data", () => {
    expect(counted((lines) => lines.toSpliced(1, 1, "//  about"))).toBe(0);
  });
});

describe("the start of the job's own scan", () => {
  it("is required: without it no analysis is this job's", () => {
    expect(evaluate({ scanStartedAt: undefined })).toEqual([
      "SonarCloud's latest analysis is not the one this job's scan made.",
    ]);
  });
});

const OWN_HEAD = "a".repeat(40);
const workflow = parse(
  readFileSync(join(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8"),
);
const final = workflow.jobs["coverage-sonar"];
const stepOf = (job, name) => job.steps.find((entry) => entry.name === name);

describe("the gate and an earlier analysis of the same head", () => {
  const gateOf = (analysisDate) =>
    evaluateSonarPullRequest({
      analysis: { analysisDate, commitSha: OWN_HEAD, qualityGateStatus: "OK" },
      headSha: OWN_HEAD,
      issuesTotal: 0,
      measures: { new_violations: 0 },
      scanStartedAt: "2026-12-22T10:30:00Z",
    });
  const refused = "SonarCloud's latest analysis is not the one this job's scan made.";

  it("refuses an analysis of the same commit made before its own scan started", () => {
    expect(gateOf("2026-12-22T10:05:00+0000")).toContain(refused);
    expect(gateOf(undefined)).toContain(refused);
    expect(gateOf("2026-12-22T10:30:00+0000")).not.toContain(refused);
    expect(gateOf("2026-12-22T10:41:07+0000")).not.toContain(refused);
  });

  it("forwards that start from the entry point to the verdict", async () => {
    const gate = (analysisDate) =>
      runSonarPullRequestGate({
        headSha: OWN_HEAD,
        load: (path) => {
          if (path.includes("project_pull_requests")) {
            const status = { qualityGateStatus: "OK" };
            const entry = { analysisDate, commit: { sha: OWN_HEAD }, key: "7", status };
            return Promise.resolve({ pullRequests: [entry] });
          }
          if (path.includes("issues/search")) return Promise.resolve({ total: 0 });
          const measure = { metric: "new_violations", periods: [{ value: "0" }] };
          return Promise.resolve({ component: { measures: [measure] } });
        },
        log: vi.fn(),
        pullRequest: "7",
        scanStartedAt: "2026-12-22T10:30:00Z",
        ...fakeClock(),
      });

    await expect(gate("2026-12-22T10:05:00+0000")).rejects.toThrow(refused);
    await expect(gate("2026-12-22T10:41:07+0000")).rejects.not.toThrow(refused);
  });

  const listing = (commits) => {
    let reads = 0;
    return (path) => {
      if (path.includes("project_pull_requests")) {
        const sha = commits[Math.min(reads++, commits.length - 1)];
        const status = { qualityGateStatus: "OK" };
        const entry = { analysisDate: STARTED, commit: { sha }, key: "7", status };
        return Promise.resolve({ pullRequests: [entry] });
      }
      if (path.includes("issues/search")) return Promise.resolve({ total: 0 });
      if (path.includes("qualitygates/show")) return Promise.resolve(passingGate);
      const values = path.includes("metricKeys=security_hotspots")
        ? passingOverallMeasures
        : { new_violations: 0 };
      const measures = Object.entries(values).map(([metric, value]) => ({
        metric,
        value: String(value),
      }));
      return Promise.resolve({ component: { measures } });
    };
  };

  const waitingGate = (commits, clock) =>
    runSonarPullRequestGate({
      base: "b".repeat(40),
      execute: () => "M\tREADME.md",
      headSha: OWN_HEAD,
      load: listing(commits),
      log: vi.fn(),
      pullRequest: "7",
      scanStartedAt: STARTED,
      ...clock,
    });

  it("waits while the list still names the previous commit", async () => {
    const clock = fakeClock();

    await expect(
      waitingGate(["c".repeat(40), "c".repeat(40), OWN_HEAD], clock),
    ).resolves.toBeUndefined();
    expect(clock.sleep).toHaveBeenCalledTimes(2);
  });

  it("stays red after its time when the list never names the head, and names both commits", async () => {
    const clock = fakeClock();

    await expect(waitingGate(["c".repeat(40)], clock)).rejects.toThrow(
      `(expected ${OWN_HEAD}, found ${"c".repeat(40)}).`,
    );
    expect(clock.now()).toBe(5 * 60_000);
  });

  it("requires the start of its own scan", async () => {
    const env = { SONAR_HEAD_SHA: OWN_HEAD, SONAR_PULL_REQUEST: "7" };

    await expect(runSonarPullRequestGateCli({ env, run: vi.fn() })).rejects.toThrow(
      "SONAR_SCAN_STARTED_AT",
    );
  });

  it("is given that start by the job's own scan, which writes it before the scanner runs", () => {
    const scan = stepOf(final, "SonarCloud CI-based analysis (ADR-0131 / ADR-0134)");

    expect(scan.id).toBe("sonar-scan");
    expect(scan.run.indexOf('echo "started=')).toBeGreaterThanOrEqual(0);
    expect(scan.run.indexOf('echo "started=')).toBeLessThan(scan.run.indexOf('sonar-scanner"'));
    expect(
      stepOf(final, "Verify SonarCloud Banking Grade pull-request evidence").env,
    ).toMatchObject({ SONAR_SCAN_STARTED_AT: "${{ steps.sonar-scan.outputs.started }}" });
  });
});
