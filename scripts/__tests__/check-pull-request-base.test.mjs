import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { main, staleBaseProblem } from "../check-pull-request-base.mjs";

const REPOSITORY = "owner/repo";
const HEAD = "a".repeat(40);
const BEFORE = "2026-12-22T03:00:00Z";
const CHANGED = "2026-12-22T03:10:00Z";
const AFTER = "2026-12-22T03:20:00Z";

function edit(overrides = {}) {
  return {
    action: "edited",
    changes: { body: { from: "old" } },
    pull_request: { number: 7, head: { sha: HEAD }, base: { ref: "dev" } },
    ...overrides,
  };
}

function baseChange(event = "base_ref_changed", createdAt = CHANGED) {
  return { event, created_at: createdAt };
}

/** Answers the two lookups the check makes and records every requested path. */
function github({
  base = "dev",
  events = [],
  runs = [{ created_at: BEFORE }],
  pages,
  pulls = [{ number: 7, head: { sha: HEAD } }],
} = {}) {
  const paths = [];
  const runGh = (args) => {
    const path = args[1];
    paths.push(path);
    if (path === "repos/owner/repo/pulls/7") {
      return { status: 0, stdout: JSON.stringify({ base: { ref: base } }) };
    }
    if (path === `repos/owner/repo/commits/${HEAD}/pulls?per_page=100`) {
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
    const { runGh } = github({ runs: [{ created_at: AFTER }] });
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
      expect(verdict([{ created_at: BEFORE }])).toBe(false);
      expect(verdict([])).toBe(false);
      expect(verdict([{ created_at: CHANGED }])).toBe(false);
      expect(verdict([{ created_at: BEFORE }, { created_at: AFTER }])).toBe(true);
    },
  );

  // GitHub files the CI run of every pull request on one head under the same commit.
  it("takes no CI run for its own while another pull request has the same head", () => {
    const answers = { events: [baseChange()], runs: [{ created_at: AFTER }] };
    const verdict = (pulls) =>
      staleBaseProblem(edit(), REPOSITORY, github({ ...answers, pulls }).runGh);
    const own = { number: 7, head: { sha: HEAD } };
    expect(verdict([own, { number: 8, head: { sha: "b".repeat(40) } }])).toBeUndefined();
    expect(verdict([own, { number: 8, state: "closed", head: { sha: HEAD } }])).toContain(
      "another pull request has the same head",
    );
  });

  it("judges the newest of several base changes", () => {
    const events = [baseChange("base_ref_changed", AFTER), baseChange("base_ref_changed", BEFORE)];
    const { runGh } = github({ events, runs: [{ created_at: CHANGED }] });
    expect(staleBaseProblem(edit(), REPOSITORY, runGh)).toBeDefined();
  });

  it("asks only for the pull-request runs of this head", () => {
    const { paths, runGh } = github({ events: [baseChange()] });
    staleBaseProblem(edit(), REPOSITORY, runGh);
    expect(paths.at(-1)).toBe(
      `repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${HEAD}&event=pull_request&per_page=100`,
    );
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
    ["a pull list that is no list", { events: [baseChange()], pulls: {} }],
    ["a run list that is no list", { events: [baseChange()], runs: null }],
    ["a run without a time", { events: [baseChange()], runs: [{}] }],
  ])("throws on %s", (_description, answers) => {
    expect(() => staleBaseProblem(edit(), REPOSITORY, github(answers).runGh)).toThrow();
  });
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
