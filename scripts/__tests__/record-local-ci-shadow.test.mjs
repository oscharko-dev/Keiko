import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  finishedRuns,
  main,
  requireSameCandidate,
  shadowLines,
} from "../record-local-ci-shadow.mjs";

const IDENTITY = { head: "a".repeat(40), base: "b".repeat(40), tree: "c".repeat(40) };
const github = (name, conclusion, seconds = 60) => ({
  name,
  conclusion,
  steps: [],
  started_at: "2026-12-22T05:00:00Z",
  completed_at: new Date(Date.UTC(2026, 11, 22, 5, 0, seconds)).toISOString(),
});
const witness = {
  ...github("core", "success"),
  steps: [{ name: "Verify pull-request merge candidate consistency", conclusion: "success" }],
};
const own = (name, result, elapsed = 30_000) => ({ name, result, elapsed });

function compare(localJobs, jobs, firstJobs = jobs) {
  const record = { identity: IDENTITY, jobs: localJobs };
  return shadowLines({ record, runs: [{ id: 5, jobs, firstJobs }], pull: 7, at: "now" });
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

  it("keeps the first attempt apart from the last one", () => {
    const [line] = compare(
      [own("ui", "success")],
      [github("ui", "success")],
      [github("ui", "failure")],
    );
    expect(line).toMatchObject({ github: "success", githubFirst: "failure" });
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
  const run = (overrides) => ({
    ...{ id: 1, name: "CI", workflow_id: 9, run_number: 1, run_attempt: 1, status: "completed" },
    ...overrides,
  });

  it("takes the newest run of each workflow and waits for it", () => {
    const runs = [run({ id: 1 }), run({ id: 2, run_number: 2 }), run({ id: 3, workflow_id: 8 })];
    expect(finishedRuns(runs).map(({ id }) => id)).toEqual([2, 3]);
    expect(() => finishedRuns([run({ status: "in_progress" })])).toThrow("still running: CI");
  });

  it("refuses a comparison of two different merges", () => {
    const log = (base) => () => `x\n2026Z   KEIKO_CANDIDATE_BASE_SHA: ${base}\n`;
    const compareWith = (base) => () => requireSameCandidate(IDENTITY, [witness], log(base));
    expect(compareWith(IDENTITY.base)).not.toThrow();
    expect(compareWith("d".repeat(40))).toThrow("GitHub used base ddd");
    expect(compareWith("")).toThrow("GitHub used base undefined");
    expect(() => requireSameCandidate(IDENTITY, [github("ui", "success")], log(""))).toThrow(
      "no finished CI run",
    );
  });

  describe("the command", () => {
    let root;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "shadow-"));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    });

    it("reads every page and both attempts, appends the lines and names what is green only here", () => {
      const jobs = Array.from({ length: 101 }, (_, index) => github(`job ${index}`, "success"));
      jobs[0] = witness;
      const answer = (path) => {
        if (path.includes("/attempts/1/")) return { jobs: [github("ui", "failure")] };
        if (!path.includes("/attempts/2/")) return { workflow_runs: [run({ run_attempt: 2 })] };
        return { jobs: path.endsWith("&page=1") ? jobs.slice(0, 100) : [github("ui", "failure")] };
      };
      const read = (path) =>
        path.endsWith("/logs")
          ? `KEIKO_CANDIDATE_BASE_SHA: ${IDENTITY.base}`
          : JSON.stringify(answer(path));
      const [result, out] = [join(root, "result.json"), join(root, "out.jsonl")];
      writeFileSync(result, JSON.stringify({ identity: IDENTITY, jobs: [own("ui", "success")] }));
      writeFileSync(out, "earlier\n");
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      main(["--result", result, "--pull", "7", "--out", out], read);
      const [first, ...lines] = readFileSync(out, "utf8").trimEnd().split("\n");
      expect(first).toBe("earlier");
      expect(lines).toHaveLength(101);
      expect(JSON.parse(lines.at(-1))).toMatchObject({ job: "ui", pr: 7, githubFirst: "failure" });
      expect(log.mock.calls.flat()).toEqual(["101 job(s) recorded, 1 green only here.", "  ui"]);
    });
  });
});
