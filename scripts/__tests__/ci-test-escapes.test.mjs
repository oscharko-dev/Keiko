import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  controlMatch,
  matchEscapes,
  reportEscapes,
  runReportEscapes,
  settledByGreenControl,
} from "../report-ci-test-escapes.mjs";

import TestFailureReporter from "../lib/ci-test-failure-reporter.mjs";

const shell = vi.hoisted(() => ({ exec: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: shell.exec, spawnSync: shell.spawn }));
vi.mock("../lib/host-executable.mjs", () => ({
  resolveHostExecutable: (name) => `/trusted/${name}`,
}));

const head = "b".repeat(40);
const merge = "c".repeat(40);
const commit = "d".repeat(40);
const tree = "a".repeat(40);
const base = "e".repeat(40);
const skipped = "packages/keiko-ui/src/app/page.test.tsx";
const record = {
  pr: 12,
  head,
  tree,
  base,
  run: 114,
  paths: [skipped],
  at: "2026-12-19T13:00:00Z",
};

describe("full-run escape attribution", () => {
  it("matches failures only in skipped files and deduplicates runs of the same head", () => {
    const failed = new Set([skipped, "packages/keiko-editor/src/range.test.ts"]);
    const found = { ...record, kind: "confirmed" };
    expect(matchEscapes(failed, [found, { ...found, run: 113 }])).toEqual([
      { pr: 12, path: skipped, run: 114, kind: "confirmed" },
    ]);
    expect(matchEscapes(new Set(), [found])).toEqual([]);
  });

  it("labels a head as confirmed whatever order its retained records arrive in", () => {
    const failed = new Set([skipped]);
    const candidate = { ...record, kind: "candidate", run: 113 };
    const confirmed = { ...record, kind: "confirmed" };
    const expected = [{ pr: 12, path: skipped, run: 114, kind: "confirmed" }];
    expect(matchEscapes(failed, [candidate, confirmed])).toEqual(expected);
    expect(matchEscapes(failed, [confirmed, candidate])).toEqual(expected);
  });

  it("confirms a full repeat with the same pull request candidate, base and head", () => {
    const pull = { head: { sha: head }, merged: false };
    const control = { pr: 12, head, tree, base, commit };
    const evidence = { isAncestor: vi.fn() };
    expect(controlMatch(record, pull, control, evidence)).toBe("confirmed");
    expect(controlMatch(record, pull, { ...control, pr: 13 }, evidence)).toBeNull();
    expect(controlMatch(record, pull, { ...control, tree: merge }, evidence)).toBeNull();
    expect(controlMatch(record, pull, { ...control, base: merge }, evidence)).toBeNull();
    expect(controlMatch(record, { ...pull, head: { sha: merge } }, control, evidence)).toBeNull();
    expect(evidence.isAncestor).not.toHaveBeenCalled();
  });

  it("distinguishes an identical merged tree from a later candidate", () => {
    const pull = { head: { sha: head }, merged: true, merge_commit_sha: merge };
    const evidence = {
      isAncestor: (previous, current) => previous === merge && current === commit,
    };
    expect(controlMatch(record, pull, { commit, tree }, evidence)).toBe("confirmed");
    expect(controlMatch(record, pull, { commit, tree: base }, evidence)).toBe("candidate");
    expect(controlMatch(record, pull, { commit: head, tree }, evidence)).toBeNull();
  });

  it("keeps skipped evidence open when only a sibling branch passed", () => {
    const pull = { head: { sha: head }, merged: true, merge_commit_sha: merge };
    const sibling = "f".repeat(40);
    const evidence = {
      isAncestor: (previous, current) =>
        previous === merge && (current === commit || current === sibling),
    };
    const green = { commit: sibling, tree: base, at: "2026-12-19T14:00:00Z" };
    expect(settledByGreenControl(record, pull, [green], evidence, { commit, tree })).toBe(false);
  });

  it("settles earlier scoped evidence after its first green control", () => {
    const pull = { head: { sha: head }, merged: true, merge_commit_sha: merge };
    const evidence = {
      isAncestor: (previous, current) =>
        (previous === merge && current === merge) || (previous === merge && current === commit),
    };
    const green = { commit: merge, tree, at: "2026-12-19T14:00:00Z" };
    const settles = (receipt, history = evidence) =>
      settledByGreenControl(record, pull, [receipt], history, { commit, tree });
    expect(settles(green)).toBe(true);
    expect(settles({ ...green, pr: 13, head, base })).toBe(false);
    expect(settles(green, { isAncestor: () => false })).toBe(false);
    expect(settles({ ...green, at: "2026-12-19T12:00:00Z" })).toBe(false);
  });
});

function controlReports(directory, failure) {
  const shards = [
    "packages-1",
    "packages-2",
    "packages-3",
    "packages-4",
    "packages-5",
    "packages-6",
    "scripts-1",
    "scripts-2",
    "scripts-3",
    "ui",
  ];
  for (const shard of shards) {
    const paths = shard === "ui" && failure !== undefined ? [failure] : [];
    writeFileSync(join(directory, `${shard}.json`), JSON.stringify(paths));
  }
}

function evidenceArtifact(name, run, at) {
  return { name, created_at: at, expired: false, workflow_run: { id: run } };
}

function mockGitHub({
  receipts = [],
  pull = {},
  scopeRecord = record,
  receiptSource = { event: "push", head_sha: merge },
  receiptBody = { commit: merge, tree },
} = {}) {
  const cases = new Map([
    [
      "ci-skipped-tests-v1&per_page=100",
      [{ artifacts: [evidenceArtifact("ci-skipped-tests-v1", record.run, record.at)] }],
    ],
    ["ci-green-test-control-v1&per_page=100", [{ artifacts: receipts }]],
    [
      `runs/${record.run}`,
      {
        path: ".github/workflows/ci.yml",
        event: "pull_request",
        conclusion: "success",
        head_sha: head,
      },
    ],
    ["runs/115", { path: ".github/workflows/ci.yml", status: "completed", ...receiptSource }],
    ["runs/119", { created_at: "2026-12-19T14:30:00Z" }],
    [`pulls/${record.pr}`, { head: { sha: head }, merged: false, ...pull }],
  ]);
  shell.spawn.mockReturnValue({ status: 0 });
  shell.exec.mockImplementation((exe, args) => {
    if (basename(exe) === "git") return args[1] === "HEAD^{tree}" ? tree : commit;
    if (args[0] === "api") {
      const match = [...cases.keys()].find((key) => args.at(-1).endsWith(key));
      if (match === undefined) throw new Error("Unplanned GitHub API request");
      return JSON.stringify(cases.get(match));
    }
    const directory = args.at(-1);
    mkdirSync(directory, { recursive: true });
    const skip = args.includes("ci-skipped-tests-v1");
    writeFileSync(
      join(directory, skip ? "skipped.json" : "control.json"),
      JSON.stringify(skip ? scopeRecord : receiptBody),
    );
    return "";
  });
}

describe("CI test escape report and green receipts", () => {
  let directory;

  function fixture({ failure, event = {} } = {}) {
    directory = mkdtempSync(join(tmpdir(), "keiko-ci-control-report-"));
    writeFileSync(join(directory, "event.json"), JSON.stringify(event));
    controlReports(directory, failure);
    return {
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_RUN_ID: "119",
      GITHUB_EVENT_PATH: join(directory, "event.json"),
      GITHUB_STEP_SUMMARY: join(directory, "summary.md"),
      RUNNER_TEMP: directory,
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("refuses a missing, misplaced or absent inventory folder from the command line", () => {
    const io = { error: vi.fn() };
    expect(runReportEscapes(["node", "script"], {}, io)).toBe(2);
    expect(runReportEscapes(["node", "script", ""], {}, io)).toBe(2);
    const filesystemRoot = resolve("/");
    expect(runReportEscapes(["node", "script", filesystemRoot], {}, io)).toBe(1);
    const missing = join(tmpdir(), `keiko-ci-escapes-missing-${String(process.pid)}`);
    expect(runReportEscapes(["node", "script", missing], {}, io)).toBe(1);
    expect(io.error).toHaveBeenCalledTimes(4);
    for (const [line] of io.error.mock.calls)
      expect(line).toMatch(/^report-ci-test-escapes: FAIL /u);
    expect(shell.exec).not.toHaveBeenCalled();
    expect(shell.spawn).not.toHaveBeenCalled();
  });

  it.each([
    [null, "error"],
    [undefined, "error"],
    [{ code: "pretend" }, "error"],
    [new Error("private text"), "error"],
    [Object.assign(new Error("details"), { code: "ENOENT\nprivate" }), "error"],
    [Object.assign(new Error("private text"), { code: "ENOTDIR" }), "ENOTDIR"],
  ])("fails closed when directory validation throws case %#", (failure, label) => {
    const io = { error: vi.fn() };
    const env = {
      get RUNNER_TEMP() {
        throw failure;
      },
    };
    expect(runReportEscapes(["node", "script", "inventory"], env, io)).toBe(1);
    expect(io.error).toHaveBeenCalledWith(
      `report-ci-test-escapes: FAIL cannot read the failure inventory folder (${label})`,
    );
    expect(shell.exec).not.toHaveBeenCalled();
    expect(shell.spawn).not.toHaveBeenCalled();
  });

  it("runs the report for a permitted inventory folder from the command line", () => {
    const env = fixture();
    mockGitHub();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(runReportEscapes(["node", "script", directory], env)).toBe(0);
  });

  it("accepts an inventory folder in a RUNNER_TEMP outside the home and temporary folders", () => {
    const env = fixture();
    mockGitHub();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    // A self-hosted runner may keep its scratch folder elsewhere: move home and tmp away from it.
    const elsewhere = join(directory, "elsewhere");
    mkdirSync(elsewhere);
    for (const name of ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"]) {
      vi.stubEnv(name, elsewhere);
    }
    const io = { error: vi.fn() };
    const inventory = ["node", "script", directory];
    expect(runReportEscapes(inventory, { ...env, RUNNER_TEMP: "" }, io)).toBe(1);
    expect(runReportEscapes(inventory, { ...env, RUNNER_TEMP: dirname(directory) }, io)).toBe(0);
    vi.unstubAllEnvs();
  });

  it("writes a receipt after all full-control inventories are green", () => {
    const env = fixture();
    mockGitHub();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(reportEscapes(directory, env)).toBe(0);
    expect(JSON.parse(readFileSync(join(directory, "control.json"), "utf8"))).toEqual({
      commit,
      tree,
    });
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("10 failure inventories");
    expect(shell.exec.mock.calls.at(-1)?.[1]).toEqual(["rev-parse", "HEAD^{tree}"]);
  });

  it("fails and names a confirmed escape without publishing a green receipt", () => {
    const env = fixture({
      failure: skipped,
      event: { number: record.pr, pull_request: { head: { sha: head }, base: { sha: base } } },
    });
    mockGitHub();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(reportEscapes(directory, env)).toBe(1);
    expect(error).toHaveBeenCalledWith("::error::CI test-selection escape or candidate detected");
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain(
      `confirmed escape, PR #12, scoped run 114: \`${skipped}\``,
    );
    expect(() => readFileSync(join(directory, "control.json"))).toThrow(/ENOENT/u);
  });

  it("reads a green integrated control receipt before attributing later failures", () => {
    const env = fixture({ failure: skipped });
    mockGitHub({
      pull: { merged: true, merge_commit_sha: merge },
      receipts: [evidenceArtifact("ci-green-test-control-v1", 115, "2026-12-19T14:00:00Z")],
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(reportEscapes(directory, env)).toBe(0);
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("Matches: 0.");
  });

  it.each([12, 13])("requires GitHub to bind a PR receipt to its own candidate (%s)", (number) => {
    const env = fixture({
      failure: skipped,
      event: { number: record.pr, pull_request: { head: { sha: head }, base: { sha: base } } },
    });
    mockGitHub({
      receipts: [evidenceArtifact("ci-green-test-control-v1", 115, "2026-12-19T14:00:00Z")],
      receiptSource: {
        event: "pull_request",
        head_sha: head,
        pull_requests: [{ number, head: { sha: head }, base: { sha: base } }],
      },
      receiptBody: { commit: merge, tree, pr: record.pr, head, base },
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(reportEscapes(directory, env)).toBe(number === record.pr ? 0 : 1);
  });

  it("still attributes a failure if an older control commit is no longer available", () => {
    const env = fixture({ failure: skipped });
    mockGitHub({
      pull: { merged: true, merge_commit_sha: merge },
      receipts: [evidenceArtifact("ci-green-test-control-v1", 115, "2026-12-19T14:00:00Z")],
    });
    shell.spawn.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 128 });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(reportEscapes(directory, env)).toBe(1);
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("confirmed escape, PR #12");
  });

  it("does not suppress an earlier failed control with a later green receipt", () => {
    const env = fixture({ failure: skipped });
    mockGitHub({
      pull: { merged: true, merge_commit_sha: merge },
      receipts: [evidenceArtifact("ci-green-test-control-v1", 115, "2026-12-19T15:00:00Z")],
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(reportEscapes(directory, env)).toBe(1);
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("confirmed escape, PR #12");
  });

  it("refuses invalid skipped-file data instead of reporting an unbound success", () => {
    const env = fixture({ failure: skipped });
    mockGitHub({ scopeRecord: { ...record, paths: ["packages/../outside.ts"] } });
    expect(() => reportEscapes(directory, env)).toThrow("Invalid skipped-test evidence");
  });

  it.each([
    [Object.assign(new Error("Command failed: gh api\n    at x"), { status: 4 }), "exit 4"],
    [null, "error"],
    [Object.assign(new Error("private details"), { code: "bad-code" }), "error"],
    [new Error("private details"), "error"],
    [Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT" }), "ETIMEDOUT"],
  ])("ends red with one bounded line when GitHub cannot answer (%#)", (failure, label) => {
    const env = fixture({ failure: skipped });
    mockGitHub();
    shell.exec.mockImplementation((exe) => {
      if (basename(exe) === "git") return commit;
      throw failure;
    });
    const io = { error: vi.fn() };
    expect(runReportEscapes(["node", "script", directory], env, io)).toBe(1);
    expect(io.error).toHaveBeenCalledExactlyOnceWith(
      `report-ci-test-escapes: FAIL the escape report could not be completed (${label})`,
    );
    for (const [exe, , options] of shell.exec.mock.calls) {
      if (basename(exe) === "gh") expect(options.timeout).toBeGreaterThan(0);
    }
  });

  function unavailable(env, matches) {
    const answer = shell.exec.getMockImplementation();
    shell.exec.mockImplementation((exe, args, options) => {
      if (basename(exe) === "gh" && matches(args)) {
        throw Object.assign(new Error("Command failed"), { status: 1 });
      }
      return answer(exe, args, options);
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(reportEscapes(directory, env)).toBe(1);
    return readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  }

  it("keeps a confirmed escape when its green receipt cannot be downloaded", () => {
    const env = fixture({ failure: skipped });
    mockGitHub({
      pull: { merged: true, merge_commit_sha: merge },
      receipts: [evidenceArtifact("ci-green-test-control-v1", 115, "2026-12-19T14:00:00Z")],
    });
    const summary = unavailable(env, (args) => args.includes("ci-green-test-control-v1"));
    expect(summary).toContain("confirmed escape, PR #12");
    expect(summary).toContain("Audit evidence incomplete: 1 retained records could not be read.");
  });

  it("reports an unreadable skip record as incomplete audit evidence", () => {
    const env = fixture({ failure: skipped });
    mockGitHub();
    const summary = unavailable(env, (args) => args[0] === "run");
    expect(summary).toContain("Matches: 0.");
    expect(summary).toContain("Audit evidence incomplete: 1 retained records could not be read.");
  });

  it("stops reading records once the lookup budget is spent", () => {
    const env = fixture({ failure: skipped });
    mockGitHub();
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (now += 30 * 60_000));
    shell.exec.mockClear();
    const summary = unavailable(env, () => false);
    expect(summary).toContain("Audit evidence incomplete: 1 retained records could not be read.");
    expect(shell.exec.mock.calls.some(([, args]) => args[0] === "run")).toBe(false);
  });

  it("fails a partial full control and reports the missing inventories", () => {
    const env = fixture();
    mockGitHub();
    rmSync(join(directory, "ui.json"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(reportEscapes(directory, env)).toBe(1);
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain(
      "Failure inventory incomplete.",
    );
  });

  it("keeps only failed file paths in the Vitest reporter artifact", () => {
    fixture();
    const report = join(directory, "child", "failure.json");
    vi.stubEnv("KEIKO_TEST_FAILURE_REPORT", report);
    const children = { allTests: () => [] };
    const failure = {
      state: () => "failed",
      moduleId: resolve(skipped),
      secret: "not evidence",
      children,
    };
    const green = { state: () => "passed", moduleId: resolve("tests/green.test.ts"), children };
    new TestFailureReporter().onTestRunEnd([green, failure, failure]);
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual([skipped]);
  });
});
