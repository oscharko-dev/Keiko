import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { finishedRuns, judgedTree, main, shadowLines } from "../record-local-ci-shadow.mjs";

const IDENTITY = { head: "a".repeat(40), base: "b".repeat(40), tree: "c".repeat(40) };
const github = (name, conclusion, seconds = 60) => ({
  name,
  conclusion,
  started_at: "2026-12-22T05:00:00Z",
  completed_at: new Date(Date.UTC(2026, 11, 22, 5, 0, seconds)).toISOString(),
});
const MERGE_LINE = `x\n2026Z HEAD is now at 1234567 Merge ${IDENTITY.head} into ${IDENTITY.base}\n`;
const own = (name, result, elapsed = 30_000) => ({ name, result, elapsed });

function compare(localJobs, ...attempts) {
  const record = { identity: IDENTITY, jobs: localJobs };
  return shadowLines({ record, runs: [{ id: 5, attempts }], pull: 7, at: "now" });
}

describe("one line per job", () => {
  it("carries both answers, both durations and the judged tree", () => {
    expect(compare([own("ui", "success")], [github("ui", "failure", 90)])).toEqual([
      {
        ...{ schema: 1, at: "now", pr: 7, ...IDENTITY, job: "ui" },
        ...{ local: "success", github: "failure", githubFirst: "failure" },
        ...{ localSeconds: 30, githubSeconds: 90, githubRun: 5 },
      },
    ]);
  });

  it("keeps the first answer apart from the last one", () => {
    const attempts = [
      [github("ui", "cancelled")],
      [github("ui", "failure")],
      [github("ui", "success")],
    ];
    const [line] = compare([own("ui", "success")], ...attempts);
    expect(line).toMatchObject({ github: "success", githubFirst: "failure" });
  });

  it("takes the latest answer by time when an older run is started again", () => {
    const at = (hour, conclusion) => ({
      ...github("ui", conclusion),
      started_at: `2026-12-22T0${hour}:00:00Z`,
      completed_at: `2026-12-22T0${hour}:10:00Z`,
    });
    const older = { id: 5, attempts: [[at(3, "failure")], [at(5, "failure")]] };
    const newer = { id: 6, attempts: [[at(4, "success")]] };
    const record = { identity: IDENTITY, jobs: [own("ui", "success")] };
    const [line] = shadowLines({ record, runs: [older, newer], pull: 7, at: "now" });
    expect(line).toMatchObject({ github: "failure", githubFirst: "failure", githubRun: 5 });
  });

  it("reads the run that did the work when a later one only repeats its answer", () => {
    const full = {
      id: 5,
      attempts: [[github("core", "failure", 900), github("ui", "success", 800)]],
    };
    const repeated = {
      ...github("ui", "success"),
      started_at: "2026-12-22T06:00:00Z",
      completed_at: "2026-12-22T06:00:04Z",
    };
    const edited = { id: 6, attempts: [[github("core", "skipped"), repeated]] };
    const record = { identity: IDENTITY, jobs: [own("core", "success"), own("ui", "success")] };
    const lines = shadowLines({ record, runs: [edited, full], pull: 7, at: "now" });
    const answer = { githubRun: 5 };
    expect(lines.toSorted((left, right) => (left.job < right.job ? -1 : 1))).toMatchObject([
      { ...answer, job: "core", github: "failure", githubFirst: "failure", githubSeconds: 900 },
      { ...answer, job: "ui", github: "success", githubFirst: "success", githubSeconds: 800 },
    ]);
  });

  it.each([
    ["partial", "success", "partial", "success"],
    ["not-checked", "success", "not-run", "success"],
    ["success", "cancelled", "success", "not-run"],
    ["failure", "timed_out", "failure", "failure"],
  ])("reads local %s and GitHub %s as %s and %s", (result, conclusion, local, remote) => {
    const [line] = compare([own("ui", result)], [github("ui", conclusion)]);
    expect(line).toMatchObject({ local, github: remote });
  });

  it("lists a job only one side knows, and none that neither side decided", () => {
    const lines = compare(
      [own("only here", "success"), own("skipped", "skipped")],
      [github("only there", "success"), github("skipped", "skipped")],
    );
    expect(lines.map(({ job, local, github: remote }) => [job, local, remote])).toEqual([
      ["only there", "not-run", "success"],
      ["only here", "success", "not-run"],
    ]);
    expect(lines[1].githubRun).toBeNull();
  });
});

describe("the runs of a head", () => {
  it("waits for every run", () => {
    const run = { name: "CI", status: "completed" };
    expect(finishedRuns([run])).toEqual([run]);
    expect(() => finishedRuns([run, { ...run, status: "queued" }])).toThrow("still running: CI");
  });

  it("reads the judged tree from the first job that checked out the merge", () => {
    const jobs = [
      { ...github("skipped", "skipped"), id: 1 },
      { ...github("log deleted", "success"), id: 4 },
      { ...github("base only", "success"), id: 2 },
      { ...github("merge", "success"), id: 3 },
    ];
    const answers = {
      "actions/jobs/2/logs": `HEAD is now at 7654321 Merge ${"f".repeat(40)} into ${IDENTITY.base}`,
      "actions/jobs/3/logs": MERGE_LINE,
      "commits/1234567": JSON.stringify({ commit: { tree: { sha: IDENTITY.tree } } }),
    };
    let failure = "Not Found (HTTP 404)";
    const read = (path) => {
      if (path in answers) return answers[path];
      throw Object.assign(new Error("Command failed"), { stderr: `gh: ${failure}` });
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(judgedTree({ attempts: [jobs] }, IDENTITY.head, read)).toBe(IDENTITY.tree);
    expect(judgedTree({ attempts: [jobs.slice(0, 3)] }, IDENTITY.head, read)).toBeUndefined();
    expect(log.mock.calls[0]).toEqual(["GitHub no longer has the log of job 4."]);
    failure = "Gone (HTTP 410)";
    expect(judgedTree({ attempts: [jobs] }, IDENTITY.head, read)).toBe(IDENTITY.tree);
    vi.restoreAllMocks();
    failure = "Bad Gateway (HTTP 502)";
    expect(() => judgedTree({ attempts: [jobs] }, IDENTITY.head, read)).toThrow("Command failed");
  });
});

describe.skipIf(process.platform === "win32")("the command", () => {
  let root;
  let out;
  let log;
  let asked;

  /** GitHub's answers: CI with two attempts, the second on two pages, and a run of another merge. */
  function read(path) {
    asked.push(path);
    if (path.endsWith("/logs")) return path.includes("/jobs/9/") ? "nothing" : MERGE_LINE;
    if (path.startsWith("commits/"))
      return JSON.stringify({ commit: { tree: { sha: IDENTITY.tree } } });
    if (path.startsWith("actions/runs?")) {
      const run = { id: 1, name: "CI", status: "completed", run_attempt: 2 };
      return JSON.stringify({
        workflow_runs: [run, { ...run, id: 2, name: "Other", run_attempt: 1 }],
      });
    }
    if (path.includes("/runs/2/")) {
      return JSON.stringify({ jobs: [{ ...github("other", "success"), id: 9 }] });
    }
    const ui = github("ui", "failure");
    if (path.includes("/attempts/1/")) return JSON.stringify({ jobs: [ui] });
    const jobs = Array.from({ length: 100 }, (_, index) => github(`job ${index}`, "success"));
    jobs[0] = { ...jobs[0], id: 3 };
    return JSON.stringify({ jobs: path.endsWith("&page=1") ? jobs : [github("last", "failure")] });
  }

  function record(identity = IDENTITY) {
    const result = join(root, "result.json");
    writeFileSync(
      result,
      JSON.stringify({ identity, jobs: [own("ui", "success"), own("other", "success")] }),
    );
    return ["--result", result, "--pull", "7", "--out", out];
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "shadow-"));
    out = join(root, "out.jsonl");
    asked = [];
    log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("appends a line per job, names what is green only here and what it left out", () => {
    writeFileSync(out, "earlier\n");
    main(record(), read);
    const [first, ...lines] = readFileSync(out, "utf8").trimEnd().split("\n");
    expect(first).toBe("earlier");
    expect(lines).toHaveLength(102);
    expect(JSON.parse(lines[0])).toMatchObject({ job: "ui", pr: 7, github: "failure" });
    expect(lines.map((line) => JSON.parse(line).job)).toContain("last");
    expect(lines.map((line) => JSON.parse(line).job)).not.toContain("other");
    expect(log.mock.calls.flat()).toEqual([
      "Left out: Other run 2 does not show that it judged this merge.",
      "Not compared: other.",
      "102 job(s) recorded, 1 green only here.",
      "  ui",
    ]);
    const [query] = asked;
    expect(query).toContain("event=pull_request");
    expect(query).toContain(`head_sha=${IDENTITY.head}`);
  });

  it("does not compare while GitHub is still running", () => {
    const running = (path) =>
      path.startsWith("actions/runs?")
        ? read(path).replace("completed", "in_progress")
        : read(path);
    expect(() => main(record(), running)).toThrow("still running: CI");
  });

  it("writes nothing when GitHub judged another merge", () => {
    const other = { ...IDENTITY, tree: "d".repeat(40) };
    expect(() => main(record(other), read)).toThrow("no finished run that judged the tree ddd");
    expect(existsSync(out)).toBe(false);
  });

  it.each([[["--pull", "x"]], [["--pull", "0"]], [["--pull"]], [["--out"]], [["--result"]]])(
    "refuses missing or wrong options before it reads anything (%j)",
    ([name, value]) => {
      const argv = record();
      argv.splice(argv.indexOf(name), 2, ...(value === undefined ? [] : [name, value]));
      const never = () => expect.unreachable();
      expect(() => main(argv, never)).toThrow("Usage: --result");
    },
  );

  it("reads and writes only below the working, home or temporary folder", () => {
    const never = vi.fn();
    const [, result] = record();
    const refused = [
      ["/etc/hosts", out],
      [result, "/shadow-list.jsonl"],
    ];
    for (const [from, to] of refused) {
      const argv = ["--result", from, "--pull", "7", "--out", to];
      expect(() => main(argv, never)).toThrow("must lie in the working directory");
    }
    expect(never).not.toHaveBeenCalled();
  });
});
