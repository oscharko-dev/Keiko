import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { main, staleBaseProblem } from "../check-pull-request-base.mjs";

const REPOSITORY = "owner/repo";
const HEAD = "a".repeat(40);
const PULL_PATH = "repos/owner/repo/pulls/7";
const RUNS_PATH = `repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${HEAD}&event=pull_request&per_page=100`;

function readWorkflow(file) {
  return parse(readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8"));
}

/** The name GitHub gives a CI run, rendered from the `run-name` that ci.yml commits. */
function runName(number, base, title) {
  const committed =
    /^\$\{\{ github\.event_name == 'pull_request' && format\('([^']+)', ([^)]+)\) \|\| '' \}\}$/u;
  const [, template, names] = committed.exec(readWorkflow("ci.yml")["run-name"]);
  const values = {
    "github.base_ref": base,
    "github.event.pull_request.number": String(number),
    "github.event.pull_request.title": title,
  };
  const given = names.split(", ").map((name) => values[name]);
  return template.replace(/\{(\d)\}/gu, (_match, index) => given[Number(index)]);
}

/** CI runs of the head, oldest first, as [base, pull request, title]. */
function ciRuns(...runs) {
  return runs
    .map(([base, number = 7, title = "fix: a title"], index) => ({
      display_title: runName(number, base, title),
      created_at: `2026-12-22T03:${String(10 + index)}:00Z`,
      run_number: 100 + index,
      run_started_at: `2026-12-22T03:${String(10 + index)}:00Z`,
    }))
    .reverse();
}

function event(action, base = "dev") {
  return {
    action,
    pull_request: { number: 7, head: { sha: HEAD }, base: { ref: base } },
  };
}

/** Answers the two lookups the check makes and records every requested path. */
function github({ base = "dev", runs = ciRuns(["dev"]) } = {}) {
  const paths = [];
  const runGh = (args) => {
    paths.push(args[1]);
    const value = args[1] === PULL_PATH ? { base: { ref: base } } : { workflow_runs: runs };
    return { status: 0, stdout: JSON.stringify(value) };
  };
  return { paths, runGh };
}

function problem(payload, answers, rerun = false) {
  const { runGh } = github(answers);
  return staleBaseProblem({ event: payload, repository: REPOSITORY, rerun, runGh });
}

describe("staleBaseProblem", () => {
  it.each(["opened", "reopened", "synchronize"])(
    "accepts %s for the current base, because that event starts CI itself",
    (action) => {
      const { paths, runGh } = github({ runs: [] });
      const input = { event: event(action), repository: REPOSITORY, rerun: false, runGh };
      expect(staleBaseProblem(input)).toBeUndefined();
      expect(paths).toEqual([PULL_PATH]);
    },
  );

  // A push at one moment and a retarget in the next: the push run still names the old base.
  it.each(["opened", "reopened", "synchronize"])(
    "refuses %s that names another base than the pull request has",
    (action) => {
      expect(problem(event(action), { base: "release/2.0" })).toContain("against dev");
    },
  );

  it("reads the runs of this head for a text edit and accepts the current base", () => {
    const { paths, runGh } = github();
    const input = { event: event("edited"), repository: REPOSITORY, rerun: false, runGh };
    expect(staleBaseProblem(input)).toBeUndefined();
    expect(paths).toEqual([PULL_PATH, RUNS_PATH]);
  });

  // The change itself, and every later text edit until CI measured the new base.
  it("refuses an edit until CI measured the new base", () => {
    const edited = event("edited", "release/2.0");
    const refusal = problem(edited, { base: "release/2.0" });
    expect(refusal).toContain("against dev, and the base branch is release/2.0 now");
    expect(refusal).toContain("Push a commit, or close and reopen");
    const measured = ciRuns(["dev"], ["release/2.0"]);
    expect(problem(edited, { base: "release/2.0", runs: measured })).toBeUndefined();
  });

  // GitHub may create the run of a push after a base change that followed the push. It names the
  // base of the push, so its late creation proves nothing about the new base.
  it("does not trust a later run that measured the earlier base", () => {
    const runs = ciRuns(["dev"], ["dev"]);
    expect(problem(event("edited"), { base: "release/2.0", runs })).toContain("against dev");
  });

  // dev, then release/2.0 measured after a reopen, then back to dev: the first run of the check
  // named dev all along, so only the recorded runs show what CI measured last.
  it("refuses the way back to an earlier base, for an edit and for every re-run", () => {
    const runs = ciRuns(["dev"], ["release/2.0"]);
    expect(problem(event("edited"), { runs })).toContain("against release/2.0");
    for (const action of ["opened", "reopened", "synchronize", "ready_for_review", "edited"]) {
      expect(problem(event(action), { runs }, true)).toContain("against release/2.0");
    }
  });

  it("accepts a re-run from before a base change once CI measured the new base", () => {
    const answers = { base: "release/2.0", runs: ciRuns(["dev"], ["release/2.0"]) };
    expect(problem(event("synchronize"), answers, true)).toBeUndefined();
    expect(problem(event("edited"), answers, true)).toBeUndefined();
  });

  it("judges the newest run, not the order of the answer", () => {
    const runs = ciRuns(["release/2.0"], ["dev"]);
    expect(problem(event("edited"), { runs })).toBeUndefined();
    expect(problem(event("edited"), { runs: [...runs].reverse() })).toBeUndefined();
  });

  // A re-run replaces the CI results only. CodeQL and the dependency review keep the newest run's
  // base, so neither base is measured completely until a push or a reopen.
  it("accepts neither base once an older run for another base was re-run", () => {
    const [newest, first] = ciRuns(["dev"], ["release/2.0"]);
    const runs = [newest, { ...first, run_started_at: "2026-12-22T04:00:00Z" }];
    expect(problem(event("edited"), { runs })).toContain("against release/2.0");
    expect(problem(event("edited"), { base: "release/2.0", runs })).toContain("against dev");
    const same = ciRuns(["dev"], ["dev"]);
    same[1].run_started_at = "2026-12-22T04:00:00Z";
    expect(problem(event("edited"), { runs: same })).toBeUndefined();
  });

  it("counts no run of another pull request on the same head", () => {
    const runs = ciRuns(["dev", 7], ["release/2.0", 8], ["release/2.0", 77]);
    expect(problem(event("edited"), { runs })).toBeUndefined();
    expect(problem(event("edited"), { base: "release/2.0", runs })).toContain("against dev");
  });

  it("refuses a head without a run that names this pull request", () => {
    const started = "2026-12-22T03:10:00Z";
    // Runs from before ci.yml had a run name carry the bare title of the pull request.
    const unnamed = ["fix: a title", "fix: PR 7 into dev: x", undefined].map((title) => ({
      display_title: title,
      run_number: 100,
      run_started_at: started,
    }));
    for (const runs of [[], unnamed, ciRuns(["dev", 8])]) {
      expect(problem(event("edited"), { runs })).toContain("no CI run of this head names this");
    }
  });

  it("reads the base from the start of the name, whatever the title says", () => {
    for (const title of ["PR 7 into release/2.0: x", "into release/2.0: x", "{0} {1}", ""]) {
      expect(problem(event("edited"), { runs: ciRuns(["dev", 7, title]) })).toBeUndefined();
    }
    const foreign = ciRuns(["release/2.0", 8, "PR 7 into dev: x"]);
    expect(problem(event("edited"), { runs: foreign })).toContain("no CI run of this head");
  });

  // Leaving the draft state starts neither CI nor the other workflows that judge the candidate.
  it("judges ready_for_review by the recorded runs", () => {
    expect(problem(event("ready_for_review"))).toBeUndefined();
    const retargeted = event("ready_for_review", "release/2.0");
    expect(problem(retargeted, { base: "release/2.0" })).toContain("against dev");
  });

  it("starts every workflow that judges the candidate for the same events", () => {
    const starts = ["opened", "reopened", "synchronize"];
    expect(readWorkflow("ci.yml").on.pull_request.types).toEqual(starts);
    // Without `types` GitHub starts a workflow for exactly these three.
    for (const file of ["codeql.yml", "dependency-review.yml"]) {
      expect(readWorkflow(file).on.pull_request, file).not.toHaveProperty("types");
    }
  });

  it.each([
    ["no pull request", { action: "edited" }, REPOSITORY],
    ["a malformed head", { pull_request: { number: 7, head: { sha: "x" } } }, REPOSITORY],
    ["a malformed number", { pull_request: { number: "7", head: { sha: HEAD } } }, REPOSITORY],
    ["a malformed repository", event("edited"), "owner/repo/../other"],
    ["no repository", event("edited"), undefined],
  ])("throws on %s before any request", (_description, payload, repository) => {
    const { paths, runGh } = github();
    const input = { event: payload, repository, rerun: false, runGh };
    expect(() => staleBaseProblem(input)).toThrow();
    expect(paths).toEqual([]);
  });

  it.each([
    ["a pull request without a base", { base: "" }, "names no base"],
    ["a run list that is no list", { runs: null }, "not a list"],
    ["more runs than one page", { runs: new Array(100).fill(ciRuns(["dev"])[0]) }, "too many"],
    [
      "an own run without a start",
      { runs: [{ display_title: runName(7, "dev", "x"), run_number: 100 }] },
      "no usable number or start",
    ],
    [
      "an own run without a number",
      { runs: [{ ...ciRuns(["dev"])[0], run_number: null }] },
      "no usable number or start",
    ],
  ])("throws on %s", (_description, answers, message) => {
    expect(() => problem(event("edited"), answers)).toThrow(message);
  });
});

describe("main", () => {
  let directory;

  afterEach(() => {
    if (directory !== undefined) rmSync(directory, { force: true, recursive: true });
    directory = undefined;
  });

  function run(payload, runGh, attempt = "1") {
    directory = mkdtempSync(join(tmpdir(), "keiko-pr-base-"));
    const path = join(directory, "event.json");
    writeFileSync(path, payload);
    const log = vi.fn();
    const error = vi.fn();
    const env = {
      GITHUB_EVENT_PATH: path,
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_RUN_ATTEMPT: attempt,
    };
    return { code: main({ env, error, log, runGh }), error, log };
  }

  it("passes a text edit and names a stale base", () => {
    const passed = run(JSON.stringify(event("edited")), github().runGh);
    expect(passed.code).toBe(0);
    expect(passed.log).toHaveBeenCalledWith(expect.stringContaining("PASS"));
    const refused = run(JSON.stringify(event("edited")), github({ base: "release/2.0" }).runGh);
    expect(refused.code).toBe(1);
    expect(refused.error).toHaveBeenCalledWith(expect.stringContaining("against dev"));
  });

  it("judges every attempt but the first by the recorded runs", () => {
    const pushed = JSON.stringify(event("synchronize"));
    const answers = { runs: ciRuns(["dev"], ["release/2.0"]) };
    expect(run(pushed, github(answers).runGh).code).toBe(0);
    for (const attempt of ["2", ""]) {
      expect(run(pushed, github(answers).runGh, attempt).code).toBe(1);
    }
  });

  it("fails closed when GitHub refuses the lookup or the payload is unreadable", () => {
    const denied = () => ({ status: 1, stderr: "gh: Forbidden (HTTP 403)", stdout: "" });
    const refused = run(JSON.stringify(event("edited")), denied);
    expect(refused.code).toBe(1);
    expect(refused.error).toHaveBeenCalledWith(expect.stringContaining("HTTP 403"));
    expect(run("{", github().runGh).code).toBe(1);
  });
});
