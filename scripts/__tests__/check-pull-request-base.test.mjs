import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { main, staleBaseProblem } from "../check-pull-request-base.mjs";

const REPOSITORY = "owner/repo";
const HEAD = "a".repeat(40);
const BRANCH = "fix/a&b";
const BEFORE = "2026-12-22T03:00:00Z";
const CHANGED = "2026-12-22T03:10:00Z";
const AFTER = "2026-12-22T03:20:00Z";

function edit(overrides = {}) {
  return {
    action: "edited",
    changes: { body: { from: "old" } },
    pull_request: {
      number: 7,
      head: { ref: BRANCH, repo: { full_name: REPOSITORY }, sha: HEAD },
      base: { ref: "dev" },
    },
    ...overrides,
  };
}

function baseChange(event = "base_ref_changed", createdAt = CHANGED) {
  return { event, created_at: createdAt };
}

/** A CI run of the pull request's own branch, as GitHub lists it. */
function ciRun(createdAt, branch = BRANCH, repository = REPOSITORY) {
  return {
    created_at: createdAt,
    head_branch: branch,
    head_repository: { full_name: repository },
  };
}

const OWN_PULL = { number: 7, closed_at: null };
const PULLS_PATH = "repos/owner/repo/pulls?state=all&head=owner%3Afix%2Fa%26b&per_page=100";

/** Answers the lookups the check makes and records every requested path. */
function github({
  base = "dev",
  events = [],
  runs = [ciRun(BEFORE)],
  pages,
  pulls = [OWN_PULL],
} = {}) {
  const paths = [];
  const runGh = (args) => {
    const path = args[1];
    paths.push(path);
    if (path === "repos/owner/repo/pulls/7") {
      return { status: 0, stdout: JSON.stringify({ base: { ref: base } }) };
    }
    if (path === PULLS_PATH) {
      return { status: 0, stdout: JSON.stringify(pulls) };
    }
    const page = Number(new globalThis.URLSearchParams(path.split("?")[1]).get("page") ?? "1");
    const value = path.includes("/actions/workflows/ci.yml/runs?")
      ? { workflow_runs: runs }
      : (pages?.(page) ?? events);
    return { status: 0, stdout: JSON.stringify(value) };
  };
  return { paths, runGh };
}

describe("staleBaseProblem", () => {
  it.each(["opened", "reopened", "synchronize", "ready_for_review"])(
    "accepts %s for the current base, because that event starts CI itself",
    (action) => {
      const { paths, runGh } = github({ events: [baseChange()] });
      expect(staleBaseProblem(edit({ action }), REPOSITORY, runGh)).toBeUndefined();
      expect(paths).toEqual(["repos/owner/repo/pulls/7"]);
    },
  );

  // A re-run keeps the event of its run, so one from before a retarget names the old base.
  it.each(["opened", "reopened", "synchronize", "ready_for_review"])(
    "refuses a re-run of %s once the pull request has another base",
    (action) => {
      const { runGh } = github({ base: "release/2.0" });
      expect(staleBaseProblem(edit({ action }), REPOSITORY, runGh)).toContain(
        "base branch changed",
      );
    },
  );

  it("throws when the pull request names no base", () => {
    const { runGh } = github({ base: "" });
    expect(() => staleBaseProblem(edit({ action: "opened" }), REPOSITORY, runGh)).toThrow(
      "names no base",
    );
  });

  it("refuses the base change itself, also beside a changed text", () => {
    const { runGh } = github({ runs: [ciRun(AFTER)] });
    const changes = { base: { ref: { from: "dev" } }, title: { from: "old" } };
    expect(staleBaseProblem(edit({ changes }), REPOSITORY, runGh)).toContain(
      "Push a commit, or close and reopen",
    );
  });

  it("accepts a text edit of a pull request whose base never changed", () => {
    const { paths, runGh } = github({ events: [{ event: "labeled", created_at: AFTER }] });
    expect(staleBaseProblem(edit(), REPOSITORY, runGh)).toBeUndefined();
    expect(paths).toEqual(["repos/owner/repo/issues/7/events?per_page=100&page=1"]);
  });

  it.each(["base_ref_changed", "automatic_base_change_succeeded"])(
    "keeps refusing a text edit after %s until CI ran again",
    (event) => {
      const events = [baseChange(event)];
      const verdict = (runs) =>
        staleBaseProblem(edit(), REPOSITORY, github({ events, runs }).runGh) === undefined;
      expect(verdict([ciRun(BEFORE)])).toBe(false);
      expect(verdict([])).toBe(false);
      expect(verdict([ciRun(CHANGED)])).toBe(false);
      expect(verdict([ciRun(BEFORE), ciRun(AFTER)])).toBe(true);
      // The same commit on another branch, or on the same branch name of a fork.
      expect(verdict([ciRun(AFTER, "other")])).toBe(false);
      expect(verdict([ciRun(AFTER, BRANCH, "fork/repo")])).toBe(false);
    },
  );

  it("takes no CI run for its own that another pull request of the branch may have started", () => {
    const answers = { events: [baseChange()], runs: [ciRun(AFTER)] };
    const verdict = (other) =>
      staleBaseProblem(
        edit(),
        REPOSITORY,
        github({ ...answers, pulls: [OWN_PULL, { number: 8, ...other }] }).runGh,
      );
    expect(verdict({ closed_at: BEFORE })).toBeUndefined();
    for (const closedAt of [null, AFTER]) {
      expect(verdict({ closed_at: closedAt })).toContain(
        "another pull request uses the same branch",
      );
    }
    const full = Array.from({ length: 100 }, () => ({ number: 8, closed_at: BEFORE }));
    expect(() =>
      staleBaseProblem(edit(), REPOSITORY, github({ ...answers, pulls: full }).runGh),
    ).toThrow("too many pull requests");
  });

  it.each(["reopened", "ready_for_review"])(
    "accepts the CI run of a shared branch once %s followed the base change",
    (event) => {
      const verdict = (createdAt, runs = [ciRun(AFTER)]) =>
        staleBaseProblem(
          edit(),
          REPOSITORY,
          github({
            events: [baseChange(), { event, created_at: createdAt }],
            pulls: [OWN_PULL, { number: 8, closed_at: null }],
            runs,
          }).runGh,
        );
      expect(verdict(AFTER)).toBeUndefined();
      expect(verdict(CHANGED)).toContain("uses the same branch");
      expect(verdict(BEFORE)).toContain("uses the same branch");
      // GitHub starts no run while the pull request has a merge conflict.
      expect(verdict(AFTER, [ciRun(BEFORE)])).toContain("Push a commit");
    },
  );

  it("starts CI for every event it counts as a start", () => {
    const ci = parse(
      readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
    );
    expect(ci.on.pull_request.types).toEqual(
      expect.arrayContaining(["reopened", "ready_for_review", "synchronize", "opened"]),
    );
  });

  it("judges the newest of several base changes", () => {
    const events = [baseChange("base_ref_changed", AFTER), baseChange("base_ref_changed", BEFORE)];
    const { runGh } = github({ events, runs: [ciRun(CHANGED)] });
    expect(staleBaseProblem(edit(), REPOSITORY, runGh)).toBeDefined();
  });

  it("asks only for the pull-request runs of this head and the pull requests of its branch", () => {
    const { paths, runGh } = github({ events: [baseChange()], runs: [ciRun(AFTER)] });
    staleBaseProblem(edit(), REPOSITORY, runGh);
    expect(paths.slice(1)).toEqual([
      `repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${HEAD}&event=pull_request&per_page=100`,
      PULLS_PATH,
    ]);
  });

  it("reads a base change behind the first page and refuses an endless list", () => {
    const full = Array.from({ length: 100 }, () => ({ event: "labeled" }));
    const second = github({ pages: (page) => (page === 1 ? full : [baseChange()]) });
    expect(staleBaseProblem(edit(), REPOSITORY, second.runGh)).toBeDefined();
    const endless = github({ pages: () => full });
    expect(() => staleBaseProblem(edit(), REPOSITORY, endless.runGh)).toThrow("more than 50 pages");
  });

  it.each([
    ["no pull request", edit({ pull_request: undefined }), REPOSITORY],
    ["a malformed head", edit({ pull_request: { number: 7, head: { sha: "x" } } }), REPOSITORY],
    [
      "a malformed number",
      edit({ pull_request: { number: "7", head: { sha: HEAD } } }),
      REPOSITORY,
    ],
    ["a malformed repository", edit(), "owner/repo/../other"],
    ["no repository", edit(), undefined],
  ])("throws on %s before any request", (_description, event, repository) => {
    const { paths, runGh } = github();
    expect(() => staleBaseProblem(event, repository, runGh)).toThrow();
    expect(paths).toEqual([]);
  });

  it.each([
    ["an event list that is no list", { events: {} }],
    ["a base change without a time", { events: [{ event: "base_ref_changed" }] }],
    ["a pull list that is no list", { events: [baseChange()], runs: [ciRun(AFTER)], pulls: {} }],
    [
      "a pull request without a closing time",
      { events: [baseChange()], runs: [ciRun(AFTER)], pulls: [{ number: 8 }] },
    ],
    ["a run list that is no list", { events: [baseChange()], runs: null }],
    ["a run without a time", { events: [baseChange()], runs: [ciRun(undefined)] }],
  ])("throws on %s", (_description, answers) => {
    expect(() => staleBaseProblem(edit(), REPOSITORY, github(answers).runGh)).toThrow();
  });
});

it("fails closed when the head repository is gone and a base change must be judged", () => {
  const gone = edit({
    pull_request: { number: 7, head: { ref: BRANCH, repo: null, sha: HEAD }, base: { ref: "dev" } },
  });
  expect(staleBaseProblem(gone, REPOSITORY, github().runGh)).toBeUndefined();
  expect(() =>
    staleBaseProblem(gone, REPOSITORY, github({ events: [baseChange()] }).runGh),
  ).toThrow("no usable head branch");
});

describe("main", () => {
  let directory;

  afterEach(() => {
    if (directory !== undefined) rmSync(directory, { force: true, recursive: true });
    directory = undefined;
  });

  function run(payload, runGh) {
    directory = mkdtempSync(join(tmpdir(), "keiko-pr-base-"));
    const path = join(directory, "event.json");
    writeFileSync(path, payload);
    const log = vi.fn();
    const error = vi.fn();
    const env = { GITHUB_EVENT_PATH: path, GITHUB_REPOSITORY: REPOSITORY };
    return { code: main({ env, error, log, runGh }), error, log };
  }

  it("passes a text edit and names a stale base", () => {
    const passed = run(JSON.stringify(edit()), github().runGh);
    expect(passed.code).toBe(0);
    expect(passed.log).toHaveBeenCalledWith(expect.stringContaining("PASS"));
    const refused = run(JSON.stringify(edit()), github({ events: [baseChange()] }).runGh);
    expect(refused.code).toBe(1);
    expect(refused.error).toHaveBeenCalledWith(expect.stringContaining("base branch changed"));
  });

  it("fails closed when GitHub refuses the lookup or the payload is unreadable", () => {
    const denied = () => ({ status: 1, stderr: "gh: Forbidden (HTTP 403)", stdout: "" });
    const refused = run(JSON.stringify(edit()), denied);
    expect(refused.code).toBe(1);
    expect(refused.error).toHaveBeenCalledWith(expect.stringContaining("HTTP 403"));
    expect(run("{", github().runGh).code).toBe(1);
  });
});
