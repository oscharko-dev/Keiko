import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { checkProperty } from "../../tests/support/property-testing.ts";
import { answeredAlarms, isOpen, readBoard } from "../lib/process-control-board.mjs";
import { accountText, PLAN_PATH, validatePlan, windowStart } from "../lib/process-control-plan.mjs";
import { hotfixReleases } from "../lib/process-control-sources.mjs";
import { cli, main, parseProofs } from "../report-process-control.mjs";

// The whole control runs against an in-memory GitHub that answers the real endpoints: what a test
// changes is the delivery (a merge, a red run, a label), never an intermediate result.
const root = resolve(import.meta.dirname, "..", "..");
const readText = (path) => readFileSync(resolve(root, path), "utf8");
const committed = JSON.parse(readText(PLAN_PATH));
const HOUR = 3_600_000;
const START = Date.parse("2027-01-04T00:00:00Z");
const hour = (count) => new Date(START + count * HOUR).toISOString();
// GitHub's own answer about a run that got no macOS runner; the re-run observer's fixture.
const shortage = JSON.parse(
  readText("scripts/__tests__/fixtures/infra-failure-signature/ci-runner-not-acquired.json"),
);
const defect = [{ id: 1, name: "ui", conclusion: "failure", steps: [{ conclusion: "failure" }] }];
const CI_PATH = ".github/workflows/ci.yml";
const NIGHTLY_PATH = ".github/workflows/nightly-test-control.yml";
const ISSUE = 77;
const BOT = "github-actions[bot]";
const plan = {
  ...committed,
  noticeBoardIssue: ISSUE,
  start: hour(0),
  reviewer: { ...committed.reviewer, since: hour(35) },
  gateChanges: [{ at: hour(1), pullRequest: 1, change: "Reuse.", switchBack: "Undo it." }],
};

let ids = 1000;
const run = (overrides) => ({
  id: (ids += 1),
  path: CI_PATH,
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
  head_branch: "dev",
  head_sha: "sha",
  created_at: hour(1),
  updated_at: hour(2),
  ...overrides,
});

const pull = (number, at, overrides = {}) => ({
  number,
  created_at: hour(at - 3),
  updated_at: hour(at),
  merged_at: hour(at),
  merge_commit_sha: `merge-${String(number)}`,
  head: { ref: `branch-${String(number)}`, sha: `head-${String(number)}` },
  ...overrides,
});

/** A calm delivery: `count` merges three hours apart, one green run each, every monitor recent. */
function calm(count = 12, now = hour(count * 3 + 4)) {
  const pulls = Array.from({ length: count }, (_, index) => pull(index + 1, 4 + index * 3));
  return {
    now,
    pulls,
    pullRuns: pulls.map((entry) =>
      run({
        head_branch: entry.head.ref,
        head_sha: entry.head.sha,
        created_at: entry.created_at,
        updated_at: entry.merged_at,
      }),
    ),
    devRuns: [],
    attempts: new Map(),
    reviewComments: [],
    findings: [],
    releases: [],
    comments: [],
    monitors: new Map(
      plan.monitors.map(({ workflow }) => [
        workflow,
        [run({ event: "schedule", created_at: now, updated_at: now })],
      ]),
    ),
    issueBody: "",
  };
}

function inWindow(url, runs) {
  if (!url.searchParams.has("created")) return runs;
  // GitHub's own times are whole seconds, and both ends belong to the range.
  const [from, to] = url.searchParams.get("created").split("..").map(Date.parse);
  return runs.filter((entry) => {
    const created = Math.floor(Date.parse(entry.created_at) / 1000) * 1000;
    return created >= from && created <= to;
  });
}

const runList = (runs) => ({ total_count: runs.length, workflow_runs: runs });

/** Records how one attempt of a run ended; `jobs` are the ones it failed with. */
function attempt(world, { id }, number, conclusion, jobs = defect) {
  world.attempts.set(`${String(id)}/${String(number)}`, { conclusion, jobs });
}

const jobList = ({ jobs, total = jobs.length }) => ({ total_count: total, jobs });

/** GitHub's search counts merges the list of the window no longer holds. */
function mergedCount(world, url) {
  const query = url.searchParams.get("q");
  expect(query).toContain("repo:o/r is:pr is:merged base:dev merged:");
  const [from, to] = query.split("merged:").at(-1).split("..").map(Date.parse);
  const inside = world.pulls.filter(({ merged_at: at }) => {
    return Date.parse(at) >= from && Date.parse(at) <= to;
  });
  const items = inside.map(({ number }) => ({ number }));
  return { total_count: items.length, incomplete_results: false, items };
}

/** Path pattern to answer, in the order they are tried. */
const ROUTES = [
  [
    /\/actions\/runs\/(\d+\/)attempts\/(\d+)$/u,
    (world, _, [, id, n]) =>
      run({
        id: parseInt(id, 10),
        run_attempt: +n,
        conclusion: world.attempts.get(id + n).conclusion,
      }),
  ],
  [
    /\/actions\/runs\/(\d+\/)attempts\/(\d+)\/jobs$/u,
    (world, _, [, id, n]) => jobList(world.attempts.get(id + n) ?? { jobs: defect }),
  ],
  [/\/check-runs\/(\d+)\/annotations$/u, (_, __, [, id]) => shortage.annotations[id] ?? []],
  [/\/actions\/workflows\/ci\.yml\/runs$/u, (world, url) => runList(inWindow(url, world.pullRuns))],
  [
    /\/actions\/workflows\/([^/]+)\/runs$/u,
    (world, _, [, name]) => runList(world.monitors.get(name)),
  ],
  [/\/actions\/runs$/u, (world, url) => runList(inWindow(url, world.devRuns))],
  [/\/pulls\/comments$/u, (world) => world.reviewComments],
  [/\/pulls$/u, (world) => [...world.pulls].reverse()],
  [
    /\/pulls\/\d+$/u,
    (world) => {
      world.writesBeforeReviews ??= world.writes.length;
      if (world.pullsRefused) throw new Error("GitHub refused the pull request");
      return { changed_files: 7 };
    },
  ],
  [
    /\/pulls\/(\d+)\/reviews$/u,
    ({ brokenReview }, _, [, number]) => {
      const review = {
        id: 1,
        user: { login: committed.reviewer.login },
        commit_id: `head-${number}`,
        state: "APPROVED",
      };
      const sent = Object.entries(review).filter(([field]) => field !== brokenReview);
      return [Object.fromEntries(sent)];
    },
  ],
  [
    /\/collaborators\/([^/]+)\/permission$/u,
    (_, __, [, login]) => ({ permission: login === "maintainer" ? "write" : "read" }),
  ],
  [/^\/search\/issues$/u, mergedCount],
  [/\/releases$/u, (world) => world.releases],
  [/\/issues\/\d+\/comments$/u, (world) => world.comments],
  [/\/issues\/\d+$/u, (world) => ({ comments: world.comments.length })],
  [/\/issues$/u, (world) => world.findings],
];

function read(world, url) {
  for (const [pattern, answer] of ROUTES) {
    const match = pattern.exec(url.pathname);
    if (match !== null) return answer(world, url, match);
  }
  throw new Error(`unexpected read ${url.pathname}`);
}

function paged(url, body) {
  const page = Number(url.searchParams.get("page") ?? 1);
  const cut = (list) => list.slice((page - 1) * 100, page * 100);
  if (Array.isArray(body)) return cut(body);
  const key = ["workflow_runs", "items"].find((name) => name in body);
  return key === undefined ? body : { ...body, [key]: cut(body[key]) };
}

function writeTo(world, method, url, { body }) {
  world.writes.push(`${method} ${url.pathname}`);
  const comment = /\/issues\/comments\/(\d+)$/u.exec(url.pathname);
  const at = world.wroteAt ?? world.now;
  const dates = { created_at: at, updated_at: at };
  if (comment !== null) {
    Object.assign(
      world.comments.find(({ id }) => id === +comment[1]),
      { body, updated_at: at },
    );
  } else if (method === "POST") {
    world.comments.push({ id: (ids += 1), user: { login: BOT }, ...dates, body });
    return { id: ids };
  } else world.issueBody = body;
  return { id: comment === null ? 0 : +comment[1] };
}

function github(world) {
  world.writes = [];
  return async (address, { method = "GET", body } = {}) => {
    const url = new URL(address);
    const answer =
      method === "GET"
        ? paged(url, read(world, url))
        : writeTo(world, method, url, JSON.parse(body));
    return { ok: true, status: 200, json: async () => answer };
  };
}

async function measure(world, argv = ["--publish"], chosen = plan, env = {}) {
  const lines = [];
  const code = await main([...argv, "--json"], {
    env: { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_ACTIONS: "true", ...env },
    log: (line) => lines.push(line),
    warn: world.warn,
    fetch: github(world),
    now: new Date(world.now),
    clock: () => new Date(world.wroteAt ?? world.now),
    plan: chosen,
  });
  const result = JSON.parse(lines[0]);
  const chart = (id) => result.charts.find((entry) => entry.id === id);
  return { code, ...result, chart, keys: result.alarms.map(({ key }) => key) };
}

const alarmComments = (world) => world.comments.filter(({ user }) => user.login === BOT);

function answer(world, key, at, login = "maintainer") {
  world.comments.push({
    id: (ids += 1),
    user: { login },
    created_at: at,
    body: `Handled: ${key}\r\nCause: the selection skipped one workspace\r\nCountermeasure: it reads the graph now`,
  });
}

describe("a calm delivery", () => {
  it("measures every merge, raises nothing and allows proof reuse", async () => {
    const world = calm();
    const result = await measure(world);
    expect(result).toMatchObject({ code: 0, pulls: 12, alarms: [], open: [] });
    expect(result.chart("escaped-defects").points).toHaveLength(12);
    expect(world.comments).toEqual([]);
    expect(world.issueBody).toContain("## Open alarms\n\nNone.");
    expect(world.writes).toEqual([`PATCH /repos/o/r/issues/${String(ISSUE)}`]);
  });

  it("answers the same twice", async () => {
    const world = calm();
    const { chart: _first, ...first } = await measure(world, []);
    const { chart: _second, ...second } = await measure(world, []);
    expect(second).toEqual(first);
    expect(world.writes).toEqual([]);
  });

  it("reads past the first page", async () => {
    const result = await measure(calm(130), []);
    expect(result.pulls).toBe(130);
    expect(result.chart("red-pull-request-runs").points).toHaveLength(130);
  });
});

describe("where an escaped defect is counted", () => {
  it.each(["failure", "timed_out", "startup_failure"])("counts a %s on dev", async (conclusion) => {
    const world = calm(1);
    world.devRuns = [run({ event: "push", conclusion, head_sha: "merge-1" })];
    expect(eventsOf(await measure(world, []))).toEqual([["#1", 1]]);
  });

  const eventsOf = (result) =>
    result.chart("escaped-defects").points.map(({ label, events }) => [label, events.length]);

  it("counts red dev runs once at the merge they judged and ignores cancelled ones", async () => {
    const world = calm(3);
    world.devRuns = [
      run({ event: "push", conclusion: "failure", head_sha: "merge-2" }),
      run({ event: "push", conclusion: "timed_out", head_sha: "merge-2" }),
      run({ event: "push", conclusion: "cancelled", head_sha: "merge-3" }),
      // Its own red run reports defects. Counted, every open alarm would feed itself.
      run({
        event: "push",
        conclusion: "failure",
        head_sha: "merge-3",
        path: ".github/workflows/process-control.yml",
      }),
    ];
    expect(eventsOf(await measure(world, []))).toEqual([
      ["#1", 0],
      ["#2", 1],
      ["#3", 0],
    ]);
  });

  it("counts a user finding at the next merge, or as open after the newest", async () => {
    const world = calm(2);
    world.findings = [
      { number: 50, created_at: hour(5) },
      { number: 51, created_at: hour(9) },
      { number: 52, created_at: hour(5), pull_request: {} },
      { number: 53, created_at: hour(-5) },
      { number: 54, created_at: hour(5), state_reason: "not_planned" },
      { number: 55, created_at: hour(5), state_reason: "duplicate" },
    ];
    expect(eventsOf(await measure(world, []))).toEqual([
      ["#1", 0],
      ["#2", 1],
      ["since the last merge", 1],
    ]);
  });

  it("counts only a quick patch release as a hotfix", () => {
    const release = (tag, at, extra = {}) => ({
      tag_name: tag,
      published_at: hour(at),
      draft: false,
      prerelease: false,
      ...extra,
    });
    const releases = [
      release("v1.7.2", 40),
      release("v1.7.0", 1),
      release("v1.7.1", 10),
      release("coding-runtime-1.1.3", 11),
      release("v1.7.3", 200),
      release("v1.8.0", 201),
      release("v1.8.1", 202, { draft: true }),
    ];
    expect(hotfixReleases(releases).map(({ event }) => event)).toEqual([
      "hotfix release v1.7.1",
      "hotfix release v1.7.2",
    ]);
    expect(hotfixReleases([release("v1.7.1", 1)])).toEqual([]);
  });

  it("counts a series of red full controls once", async () => {
    const world = calm(3);
    world.monitors.set(plan.fullControl, [
      run({ event: "schedule", conclusion: "failure", created_at: hour(8), updated_at: hour(9) }),
      run({ event: "schedule", conclusion: "failure", created_at: hour(5), updated_at: hour(6) }),
      run({ event: "schedule", created_at: hour(1), updated_at: hour(2) }),
    ]);
    const result = await measure(world, []);
    expect(eventsOf(result)).toEqual([
      ["#1", 0],
      ["#2", 1],
      ["#3", 0],
    ]);
    expect(result.keys).toEqual(["full-control"]);
    expect(result.code).toBe(3);
  });

  it("counts a control that turned red as the first one of the window", async () => {
    const world = calm(3);
    world.monitors.set(plan.fullControl, [
      run({ event: "schedule", conclusion: "failure", created_at: hour(1), updated_at: hour(2) }),
      run({ event: "schedule", created_at: hour(-22), updated_at: hour(-21) }),
    ]);
    expect(eventsOf(await measure(world, []))[0]).toEqual(["#1", 1]);
  });

  it("does not call the time since the last merge a merged pull request", async () => {
    const world = calm(2);
    world.findings = [{ number: 51, created_at: hour(9) }];
    const phase = async (chosen) =>
      (await measure(world, [], chosen)).chart("escaped-defects").phases.at(-1);
    expect(await phase(plan)).toMatchObject({ events: 1, opportunities: 2 });
    const [change] = plan.gateChanges;
    const late = { ...plan, gateChanges: [{ ...change, at: hour(8) }] };
    expect(await phase(late)).toMatchObject({ events: 1, opportunities: 0, verdict: "too-few" });
    await measure(world, ["--publish"], late);
    expect(world.issueBody).toContain("| 1 before the first merged pull request |");
  });

  it("takes the first full control ever as the baseline, but still calls it red", async () => {
    const world = calm(3);
    world.monitors.set(plan.fullControl, [
      run({ event: "schedule", conclusion: "failure", created_at: hour(8), updated_at: hour(9) }),
    ]);
    const result = await measure(world, []);
    expect(eventsOf(result).every(([, count]) => count === 0)).toBe(true);
    expect(result).toMatchObject({ code: 3, keys: ["full-control"] });
  });
});

describe("red and unstable runs", () => {
  it("tells a red run from one that recovered without a change", async () => {
    const world = calm(2);
    const recovered = run({ head_branch: "branch-1", run_attempt: 2 });
    const rerunGreen = run({ head_branch: "branch-1", run_attempt: 2 });
    const cancelledFirst = run({ head_branch: "gone", run_attempt: 3, pull_requests: [] });
    world.pullRuns = [
      recovered,
      rerunGreen,
      cancelledFirst,
      run({ conclusion: "failure", pull_requests: [{ number: 9 }] }),
      run({ conclusion: "cancelled" }),
    ];
    attempt(world, recovered, 1, "failure");
    attempt(world, rerunGreen, 1, "success");
    attempt(world, cancelledFirst, 1, "cancelled");
    attempt(world, cancelledFirst, 2, "cancelled");
    const result = await measure(world, []);
    const labels = (id) =>
      result
        .chart(id)
        .points.filter(({ events }) => events.length > 0)
        .map(({ label }) => label);
    // The four decided pull-request runs and the nightly full control.
    expect(result.chart("unstable-tests").points).toHaveLength(5);
    expect(labels("red-pull-request-runs")).toEqual(["#9"]);
    expect(labels("unstable-tests")).toEqual(["#1"]);
  });

  it("counts a full control that recovered without a change as unstable, not as an escape", async () => {
    const world = calm(2);
    const night = run({ event: "schedule", run_attempt: 2, created_at: hour(8) });
    world.monitors.set(plan.fullControl, [night]);
    attempt(world, night, 1, "failure");
    const result = await measure(world, []);
    const events = (id) => result.chart(id).points.flatMap((point) => point.events);
    expect(events("unstable-tests")).toEqual([`recovered run ${String(night.id)}`]);
    expect(events("escaped-defects")).toEqual([]);
  });

  it("counts a CI run on dev that recovered without a change as unstable too", async () => {
    const world = calm(2);
    const ci = { event: "push", path: ".github/workflows/ci.yml", head_sha: "merge-1" };
    const recovered = run({ ...ci, run_attempt: 2 });
    world.devRuns = [recovered, run(ci), run({ ...ci, path: ".github/workflows/codeql.yml" })];
    attempt(world, recovered, 1, "failure");
    const result = await measure(world, []);
    const { points } = result.chart("unstable-tests");
    // Two pull-request runs, two CI runs on dev and the nightly full control.
    expect(points).toHaveLength(5);
    expect(points.flatMap(({ events }) => events)).toEqual([
      `recovered run ${String(recovered.id)}`,
    ]);
    expect(result.chart("red-pull-request-runs").points).toHaveLength(2);
  });

  describe("when GitHub had no runner (ADR-0161)", () => {
    const events = (result, id) => result.chart(id).points.flatMap((point) => point.events);

    it("keeps a real red whose new attempt measured nothing", async () => {
      const world = calm(2);
      const again = run({ conclusion: "failure", run_attempt: 2 });
      world.pullRuns = [again];
      const failed = [{ status: "completed", conclusion: "failure" }];
      attempt(world, again, 1, "failure");
      attempt(world, again, 2, "failure", [
        {
          id: 9,
          name: "verdict",
          conclusion: "failure",
          steps: [{ ...failed[0], name: "Stop without a verdict" }],
        },
      ]);
      const result = await measure(world, []);
      expect(events(result, "red-pull-request-runs")).toEqual([`red run ${String(again.id)}`]);
    });

    it("does not call a run unstable that was started again for want of a runner", async () => {
      const world = calm(2);
      const restarted = run({ head_branch: "branch-1", run_attempt: 2 });
      world.pullRuns = [restarted];
      attempt(world, restarted, 1, "failure", shortage.jobs);
      const result = await measure(world, []);
      expect(events(result, "unstable-tests")).toEqual([]);
      expect(events(result, "red-pull-request-runs")).toEqual([]);
      // It judged the commit green, once.
      expect(result.chart("red-pull-request-runs").points).toHaveLength(1);
    });

    it("sees the unstable test behind a restart", async () => {
      const world = calm(2);
      const restarted = run({ head_branch: "branch-1", run_attempt: 3 });
      world.pullRuns = [restarted];
      attempt(world, restarted, 1, "failure", shortage.jobs);
      attempt(world, restarted, 2, "failure");
      const result = await measure(world, []);
      expect(events(result, "unstable-tests")).toEqual([`recovered run ${String(restarted.id)}`]);
    });

    it("counts a restarted run that stays red once, and one that never got a runner not at all", async () => {
      const world = calm(2);
      const red = run({ conclusion: "failure", run_attempt: 2 });
      const starved = run({ conclusion: "failure", run_attempt: 3 });
      world.pullRuns = [red, starved];
      attempt(world, red, 1, "failure", shortage.jobs);
      attempt(world, red, 2, "failure");
      for (const n of [1, 2, 3]) attempt(world, starved, n, "failure", shortage.jobs);
      const result = await measure(world, []);
      expect(events(result, "red-pull-request-runs")).toEqual([`red run ${String(red.id)}`]);
      expect(result.chart("red-pull-request-runs").points).toHaveLength(1);
    });

    it("counts no escaped defect when a run on dev got no runner, and one when it was red", async () => {
      const world = calm(2);
      const push = { event: "push", conclusion: "failure" };
      const starved = run({ ...push, head_sha: "merge-1" });
      const mixed = run({ ...push, head_sha: "merge-2" });
      world.devRuns = [starved, mixed];
      attempt(world, starved, 1, "failure", shortage.jobs);
      attempt(world, mixed, 1, "failure", [...shortage.jobs, ...defect]);
      const result = await measure(world, []);
      expect(events(result, "escaped-defects")).toEqual(["dev red at merge-2"]);
    });

    it("keeps a real red that was started again by hand and then got no runner", async () => {
      const world = calm();
      const again = { conclusion: "failure", run_attempt: 2 };
      const request = run(again);
      const push = run({ ...again, event: "push", head_sha: "merge-1" });
      const night = run({
        ...again,
        path: NIGHTLY_PATH,
        event: "schedule",
        created_at: world.now,
      });
      world.pullRuns.push(request);
      world.devRuns = [push];
      world.monitors.get(plan.fullControl).push(night);
      for (const entry of [request, push, night]) {
        attempt(world, entry, 1, "failure");
        attempt(world, entry, 2, "failure", shortage.jobs);
      }
      world.monitors.get(plan.fullControl)[0].created_at = hour(20);
      const result = await measure(world, []);
      expect(events(result, "red-pull-request-runs")).toEqual([`red run ${String(request.id)}`]);
      expect(events(result, "escaped-defects")).toContain("dev red at merge-1");
      expect(result.keys).toContain("full-control");
    });

    it.each([
      ["GitHub gives no reason it is known for", { jobs: [{ ...shortage.jobs[1], id: 7 }] }],
      ["the steps are unknown", { jobs: [{ ...shortage.jobs[1], steps: null }] }],
    ])("stays red when %s", async (_, { jobs }) => {
      const world = calm(2);
      const push = run({ event: "push", conclusion: "failure", head_sha: "merge-1" });
      world.devRuns = [push];
      attempt(world, push, 1, "failure", jobs);
      const result = await measure(world, []);
      expect(events(result, "escaped-defects")).toEqual(["dev red at merge-1"]);
    });

    it("treats a full control without a runner as missing, never as red", async () => {
      const world = calm();
      const night = run({
        path: NIGHTLY_PATH,
        event: "schedule",
        conclusion: "failure",
        created_at: world.now,
      });
      world.monitors.set(plan.fullControl, [night]);
      const jobs = shortage.jobs.map((job) => ({
        ...job,
        name: `Nightly full control / ${job.name}`,
      }));
      attempt(world, night, 1, "failure", jobs);
      expect((await measure(world, [])).keys).toEqual(["missing-nightly-test-control"]);
      attempt(world, night, 1, "failure");
      expect((await measure(world, [])).keys).toEqual(["full-control"]);
    });
  });

  it("does not call a run unstable whose earlier attempt lost its machine", async () => {
    const world = calm();
    const recovered = run({ head_branch: "branch-1", run_attempt: 2 });
    world.pullRuns = [recovered];
    const cutOff = [{ status: "in_progress", conclusion: null }];
    attempt(world, recovered, 1, "failure", [
      { id: 1, name: "ui", conclusion: "failure", steps: cutOff },
    ]);
    const result = await measure(world, []);
    expect(result.chart("unstable-tests").points.flatMap((point) => point.events)).toEqual([]);
  });

  describe("a red run that is started again by hand", () => {
    const states = [
      ["is still running", { status: "in_progress", conclusion: null }],
      ["was cancelled", { conclusion: "cancelled" }],
    ];
    const events = (result, id) => result.chart(id).points.flatMap((point) => point.events);

    it.each(states)("stays red while the new attempt %s", async (_, state) => {
      const world = calm();
      const again = { ...state, run_attempt: 3 };
      const request = run(again);
      const push = run({ ...again, event: "push", head_sha: "merge-1" });
      const night = run({ ...again, event: "schedule", created_at: world.now });
      world.pullRuns.push(request);
      world.devRuns = [push];
      world.monitors.get(plan.fullControl)[0].created_at = hour(20);
      world.monitors.get(plan.fullControl).push(night);
      for (const entry of [request, push, night]) {
        attempt(world, entry, 1, "failure");
        attempt(world, entry, 2, "cancelled");
      }
      const result = await measure(world, []);
      expect(events(result, "red-pull-request-runs")).toEqual([`red run ${String(request.id)}`]);
      expect(events(result, "escaped-defects")).toContain("dev red at merge-1");
      expect(result).toMatchObject({ code: 3, keys: ["full-control"] });
    });

    it.each(states)("keeps a green night fresh while its new attempt %s", async (_, state) => {
      const world = calm();
      const night = run({ ...state, event: "schedule", run_attempt: 2, created_at: world.now });
      world.monitors.set("test-stability.yml", [night]);
      attempt(world, night, 1, "success");
      expect((await measure(world, [])).keys).toEqual([]);
    });

    // Nobody waits for the nightly Sonar scan, so a red one must reach the board (#4947).
    it("alarms a red run of a watched signal and clears with the next green one", async () => {
      const world = calm();
      const red = run({ event: "schedule", conclusion: "failure", created_at: world.now });
      world.monitors.set("sonar-dev-analysis.yml", [red]);
      attempt(world, red, 1, "failure");
      const published = await measure(world);
      expect(published.keys).toEqual(["failing-sonar-dev-analysis"]);
      expect(published.open).toContain("failing-sonar-dev-analysis");
      world.monitors.set("sonar-dev-analysis.yml", [
        run({ event: "schedule", created_at: world.now }),
      ]);
      const cleared = await measure(world);
      expect(cleared.keys).toEqual([]);
      expect(cleared.open).not.toContain("failing-sonar-dev-analysis");
    });

    it("alarms a failed re-run of an older night that ended after the newer green one", async () => {
      const world = calm();
      const green = run({ event: "schedule", created_at: hour(30), updated_at: hour(31) });
      const again = run({
        event: "schedule",
        conclusion: "failure",
        run_attempt: 2,
        created_at: hour(6),
        updated_at: hour(39),
      });
      world.monitors.set("sonar-dev-analysis.yml", [green, again]);
      attempt(world, again, 2, "failure");
      attempt(world, again, 1, "success");
      expect((await measure(world, [])).keys).toEqual(["failing-sonar-dev-analysis"]);
      // A green re-run of the older night, ending last, clears no red of the newer one.
      const red = { ...green, conclusion: "failure" };
      const older = { ...again, conclusion: "success" };
      world.monitors.set("sonar-dev-analysis.yml", [red, older]);
      attempt(world, red, 1, "failure");
      expect((await measure(world, [])).keys).toEqual(["failing-sonar-dev-analysis"]);
      // The same re-run ended before the green night: the newer verdict stands.
      world.monitors.set("sonar-dev-analysis.yml", [green, { ...again, updated_at: hour(8) }]);
      expect((await measure(world, [])).keys).toEqual([]);
    });

    it("takes the newest attempt that judged, not any red one before it", async () => {
      const world = calm(2);
      const push = run({
        event: "push",
        conclusion: "failure",
        run_attempt: 3,
        head_sha: "merge-1",
      });
      world.devRuns = [push];
      attempt(world, push, 1, "failure");
      attempt(world, push, 2, "success");
      attempt(world, push, 3, "failure", shortage.jobs);
      const result = await measure(world, []);
      expect(events(result, "escaped-defects")).toEqual([]);
      expect(events(result, "unstable-tests")).toEqual([`recovered run ${String(push.id)}`]);
    });

    it("has no verdict before its first attempt ends", async () => {
      const world = calm(2);
      world.pullRuns = [run({ status: "in_progress", conclusion: null })];
      expect((await measure(world, [])).chart("red-pull-request-runs").points).toEqual([]);
    });

    it("is unstable when a cancelled attempt came first and a red one second", async () => {
      const world = calm(2);
      const recovered = run({ run_attempt: 3 });
      world.pullRuns = [recovered];
      attempt(world, recovered, 1, "cancelled");
      attempt(world, recovered, 2, "failure");
      const result = await measure(world, []);
      expect(events(result, "unstable-tests")).toEqual([`recovered run ${String(recovered.id)}`]);
    });
  });

  it("knows two forks with the same branch name and one branch used twice apart", async () => {
    const world = calm(2);
    const owned = (login) => ({ head_repository: { owner: { login } } });
    const fork = (number, login) => ({
      ref: "fix",
      sha: `head-${String(number)}`,
      user: { login },
    });
    world.pulls = [
      pull(1, 4, { head: fork(1, "ada") }),
      pull(2, 5, { head: fork(2, "bob") }),
      pull(3, 9, { head: fork(3, "ada") }),
    ];
    const red = { conclusion: "failure", head_branch: "fix", pull_requests: [] };
    world.pullRuns = [
      run({ ...red, ...owned("bob"), created_at: hour(3) }),
      run({ ...red, ...owned("ada"), created_at: hour(3) }),
      run({ ...red, ...owned("ada"), created_at: hour(8) }),
      // A deleted fork: only the pull request still says whose branch it was.
      run({ ...red, head_repository: null, created_at: hour(6.5) }),
    ];
    const result = await measure(world, []);
    const labels = result.chart("red-pull-request-runs").points.map(({ label }) => label);
    expect(labels.sort()).toEqual(["#1", "#2", "#3", "#3"]);
  });

  it("loses no run between two of the windows it asks for", async () => {
    const world = calm(2, hour(24 * 7));
    // The start of a phase may carry a fraction of a second; GitHub's times never do.
    const chosen = { ...plan, start: "2027-01-04T00:00:00.500Z" };
    world.pullRuns = [1, 24 * 3, 24 * 3 + 1 / 3600, 24 * 6].map((at) =>
      run({ created_at: hour(at) }),
    );
    const result = await measure(world, [], chosen);
    expect(result.chart("red-pull-request-runs").points).toHaveLength(4);
  });

  it("never asks GitHub for more than sixteen answers at once", async () => {
    const world = calm(2);
    world.pullRuns = Array.from({ length: 150 }, () => run({ run_attempt: 2 }));
    for (const entry of world.pullRuns) attempt(world, entry, 1, "failure");
    let [active, most, sent] = [0, 0, 0];
    const answers = github(world);
    const counting = async (...request) => {
      [active, sent] = [active + 1, sent + 1];
      most = Math.max(most, active);
      await Promise.resolve();
      try {
        return await answers(...request);
      } finally {
        active -= 1;
      }
    };
    const lines = [];
    await main(["--json"], {
      env: { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" },
      log: (line) => lines.push(line),
      fetch: counting,
      now: new Date(world.now),
      plan,
    });
    const result = JSON.parse(lines[0]);
    expect(most).toBe(16);
    expect(result.requests).toBe(sent);
    expect(
      result.charts.at(-1).points.filter(({ events: list }) => list.length === 1),
    ).toHaveLength(150);
  });

  it("reads every page of a busy window", async () => {
    const world = calm(2);
    world.pullRuns = Array.from({ length: 230 }, () => run({ conclusion: "failure" }));
    const result = await measure(world, []);
    expect(result.chart("red-pull-request-runs").points).toHaveLength(230);
  });
});

describe("a rise in escaped defects", () => {
  /** Every merge from the fifth on leaves dev red. */
  function worsening(count) {
    const world = calm(count);
    world.devRuns = world.pulls.slice(4).map((entry) =>
      run({
        event: "push",
        conclusion: "failure",
        head_sha: entry.merge_commit_sha,
      }),
    );
    return world;
  }

  it("raises one alarm that names the merges, the reaction and the way back", async () => {
    const world = worsening(12);
    const result = await measure(world);
    expect(result).toMatchObject({ code: 3, open: ["escaped-defects"] });
    // The table of the reviewer must not use up the requests that the alarms need.
    expect(world.writesBeforeReviews).toBe(1);
    const [comment] = alarmComments(world);
    expect(comment.body).toContain("- #5: dev red at merge-5\n");
    expect(comment.body).toContain("**Reaction:** Start no further gate change.");
    expect(comment.body).toContain("Newest gate change up to then: #1. Reuse. Way back: Undo it.");
    expect(world.issueBody).toContain(
      `- [\`escaped-defects\`](https://github.com/oscharko-dev/Keiko/issues/${String(ISSUE)}#issuecomment-${String(comment.id)})`,
    );
  });

  it("names the newest gate change before the newest defect, not a later one", async () => {
    const world = worsening(12);
    const change = (at, pullRequest) => ({
      at,
      pullRequest,
      change: `Change ${String(pullRequest)}.`,
      switchBack: "Undo it.",
    });
    const last = world.pulls.at(-1).merged_at;
    const later = new Date(Date.parse(last) + HOUR).toISOString();
    const named = async (...gateChanges) =>
      (await measure(world, [], { ...plan, gateChanges })).alarms[0].evidence.at(-1);
    expect(await named(change(later, 3), change(hour(1), 1), change(last, 2))).toContain("#2.");
    expect(await named(change(hour(1), 1), change(hour(2), 2))).toContain("#2.");
    expect(await named(change(later, 3))).not.toContain("Newest gate change");
  });

  it("does not blame a gate change that is younger than the defects", async () => {
    // Reported before the change, counted at the merge that brought it.
    const world = calm(6);
    world.findings = [1, 2, 3, 4, 5].map((number) => ({ number, created_at: hour(17) }));
    const changed = (at) => ({ at, pullRequest: 9, change: "Less.", switchBack: "More." });
    const evidence = async (at) => {
      const result = await measure(world, [], { ...plan, gateChanges: [changed(at)] });
      return result.alarms[0].evidence.join("\n");
    };
    expect(await evidence(hour(19))).not.toContain("#9");
    expect(await evidence(hour(16))).toContain("#9");
  });

  it("does not blame a gate change that was merged while the red full control ran", async () => {
    // Enough other defects for the chart; the run is the newest of them.
    const world = calm(12);
    world.findings = [1, 2, 3, 4, 5].map((number) => ({ number, created_at: hour(6) }));
    const night = (from, to, conclusion) => {
      const entry = run({
        event: "schedule",
        created_at: hour(from),
        updated_at: hour(to),
        conclusion,
      });
      attempt(world, entry, 1, conclusion);
      return entry;
    };
    world.monitors.set(plan.fullControl, [night(8, 10, "failure"), night(3, 4, "success")]);
    const evidence = async (at) => {
      const gateChanges = [{ at, pullRequest: 9, change: "Less.", switchBack: "More." }];
      const { alarms } = await measure(world, [], { ...plan, gateChanges });
      const lines = (key) => alarms.find((alarm) => alarm.key === key).evidence.join("\n");
      expect(lines("escaped-defects")).toContain("red full control run");
      return [lines("escaped-defects"), lines("full-control")].map((text) => text.includes("#9."));
    };
    expect(await evidence(hour(9))).toEqual([false, false]);
    expect(await evidence(hour(7))).toEqual([true, true]);
  });

  it("dates a full control that was never green by its oldest run", async () => {
    const world = calm();
    const nights = [38, 30].map((at) =>
      run({ event: "schedule", created_at: hour(at), conclusion: "failure" }),
    );
    for (const entry of nights) attempt(world, entry, 1, "failure");
    world.monitors.set(plan.fullControl, nights);
    const gateChanges = [{ at: hour(34), pullRequest: 9, change: "Less.", switchBack: "More." }];
    const { alarms } = await measure(world, [], { ...plan, gateChanges });
    const { evidence } = alarms.find(({ key }) => key === "full-control");
    expect(evidence.join("\n")).not.toContain("#9");
  });

  it("does not blame a gate change that came after the first red full control", async () => {
    const world = calm();
    const night = (at, conclusion) => {
      const entry = run({ event: "schedule", created_at: hour(at), conclusion });
      attempt(world, entry, 1, conclusion);
      return entry;
    };
    world.monitors.set(plan.fullControl, [
      night(38, "failure"),
      night(30, "failure"),
      night(10, "success"),
      night(5, "failure"),
    ]);
    const evidence = async (at) => {
      const gateChanges = [{ at, pullRequest: 9, change: "Less.", switchBack: "More." }];
      const { alarms } = await measure(world, [], { ...plan, gateChanges });
      return alarms.find(({ key }) => key === "full-control").evidence.join("\n");
    };
    expect(await evidence(hour(34))).not.toContain("#9");
    expect(await evidence(hour(29))).toContain("#9");
  });

  it("does not show an account just below its limit as if it had reached it", async () => {
    const { result, body } = await (async () => {
      const world = worsening(12);
      const measured = await measure(world);
      return { result: measured, body: world.issueBody };
    })();
    const { value, limit, title } = result.chart("escaped-defects");
    const shown = /\| (\d+\.\d\d) of /u.exec(body.slice(body.indexOf(`| ${title}`)))[1];
    expect(value - Number(shown)).toBeGreaterThanOrEqual(-1e-6);
    expect(limit).toBe(3.5);
    expect([3.4999, 3.475, 3.5, 2.3, 0].map(accountText)).toEqual([
      "3.49",
      "3.47",
      "3.50",
      "2.30",
      "0.00",
    ]);
  });

  it("updates the open alarm instead of repeating it", async () => {
    const world = worsening(12);
    await measure(world);
    const before = alarmComments(world)[0].body;
    await measure(world);
    expect(world.writes).toEqual([`PATCH /repos/o/r/issues/${String(ISSUE)}`]);
    const grown = { ...worsening(14), comments: world.comments };
    await measure(grown);
    expect(alarmComments(grown)).toHaveLength(1);
    expect(alarmComments(grown)[0].body).not.toBe(before);
  });

  it("stays open until a maintainer names cause and countermeasure", async () => {
    const world = worsening(12);
    await measure(world);
    world.now = hour(42);
    answer(world, "escaped-defects", hour(41), "stranger");
    world.comments.push({
      id: (ids += 1),
      user: { login: "maintainer" },
      created_at: hour(41),
      body: "Handled: escaped-defects\nCause: x\nCountermeasure:",
    });
    const [alarm] = alarmComments(world);
    // The unfilled template, and a copy of the alarm that contains it.
    for (const body of [/```text\n([^`]+)```/u.exec(alarm.body)[1], alarm.body]) {
      world.comments.push({
        id: (ids += 1),
        user: { login: "maintainer" },
        created_at: hour(41),
        body,
      });
    }
    expect((await measure(world)).code).toBe(3);
    answer(world, "escaped-defects", hour(41));
    const answered = await measure(world);
    expect(answered).toMatchObject({ code: 0, open: [] });
    expect(answered.chart("escaped-defects").value).toBe(committed.characteristics[0].limit / 2);
    expect(alarmComments(world)).toHaveLength(1);
  });

  it("still waits for the answer when the numbers recover on their own", async () => {
    const world = worsening(12);
    await measure(world);
    const recovered = { ...calm(12), comments: world.comments };
    const result = await measure(recovered);
    expect(result).toMatchObject({ code: 3, alarms: [], open: ["escaped-defects"] });
  });

  it("opens a second alarm for every defect the answered one did not list", async () => {
    const world = worsening(12);
    await measure(world);
    // Eight more merges break dev before the answer to the first twelve arrives.
    const worse = { ...worsening(20), comments: world.comments };
    answer(worse, "escaped-defects", worse.now);
    const result = await measure(worse);
    expect(result.code).toBe(3);
    expect(alarmComments(worse)).toHaveLength(2);
    expect(alarmComments(worse)[1].body).toContain("- #13: dev red at merge-13");
    expect(alarmComments(worse)[1].body).not.toContain("- #12: ");
    // A result that arrives late for an old merge is not covered by the answer either.
    worse.findings = [{ number: 60, created_at: hour(6) }];
    const late = await measure(worse, []);
    const events = late.chart("escaped-defects").points.flatMap((point) => point.events);
    expect(events).toContain("user finding #60");
    expect(events).not.toContain("dev red at merge-5");
  });
});

describe("the answer to an alarm", () => {
  it("closes every kind of defect, whatever its name looks like", async () => {
    const world = calm(6);
    world.devRuns = [
      run({ event: "push", conclusion: "failure", head_sha: "merge-4" }),
      run({ event: "push", conclusion: "failure", head_sha: "merge-6" }),
    ];
    world.findings = [
      { number: 50, created_at: hour(12) },
      { number: 51, created_at: hour(20) },
    ];
    const release = (tag, at) => ({ id: at, tag_name: tag, published_at: hour(at) });
    world.releases = [release("v2.0.0", 11), release("v2.0.1", 12), release("v2.0.2", 21)];
    const night = (id, conclusion, at) =>
      run({ id, event: "schedule", conclusion, created_at: hour(at), updated_at: hour(at + 0.5) });
    world.monitors.set(plan.fullControl, [
      night(901, "success", 10),
      night(902, "failure", 12),
      night(903, "success", 15),
    ]);
    const result = await measure(world);
    const listed = result.chart("escaped-defects").contributors.flatMap(({ events }) => events);
    expect(listed).toEqual([
      "dev red at merge-4",
      "user finding #50",
      "hotfix release v2.0.1",
      "red full control run 902",
      "dev red at merge-6",
      "user finding #51",
      "hotfix release v2.0.2",
    ]);
    answer(world, "escaped-defects", world.now);
    for (let round = 0; round < 2; round += 1) {
      expect(await measure(world)).toMatchObject({ code: 0, open: [] });
    }
    expect(alarmComments(world)).toHaveLength(1);
  });

  const listed = (id, key) => ({
    id,
    user: { login: BOT },
    created_at: hour(1),
    body: `<!-- process-control-alarm:${key} -->\n### Alarm`,
  });

  it("closes every alarm that one comment names with its own cause and countermeasure", () => {
    const block = (key, rest = "\nCountermeasure: the selection reads the graph") =>
      `Handled: ${key}\nCause: the selection skipped one${rest}`;
    const closed = (...parts) =>
      readBoard(
        [
          listed(1, "escaped-defects"),
          listed(2, "unstable-tests"),
          { id: 3, user: { login: "maintainer" }, created_at: hour(2), body: parts.join("\n\n") },
        ],
        new Set(["maintainer"]),
      )
        .filter((entry) => !isOpen(entry))
        .map(({ key }) => key);
    const both = ["escaped-defects", "unstable-tests"];
    expect(closed(...both.map((key) => block(key)))).toEqual(both);
    expect(closed(block(both[0], ""), block(both[1]))).toEqual([both[1]]);
    expect(closed(block(both[0]), block(both[1], ""))).toEqual([both[0]]);
    // With one name the order does not matter.
    const [name, ...reason] = block(both[0]).split("\n");
    expect(closed([...reason, name].join("\n"))).toEqual([both[0]]);
  });

  it("answers exactly the alarms that have their own cause and countermeasure", async () => {
    // A missing run and the full control clear themselves, so no answer closes them.
    const KEYS = ["escaped-defects", "unstable-tests", "flow-ci-runs", "flow-lead-hours"];
    const board = KEYS.map((key, index) => listed(index + 1, key));
    await checkProperty({
      name: "an answer closes only the alarms it explains",
      generate: (random) =>
        KEYS.map((key) => ({
          key,
          order: random.integer(0, 99),
          parts: random.integer(0, 4),
        })).sort((left, right) => left.order - right.order),
      property: (blocks) => {
        // 0 is not named, 1 has neither part, 2 only the cause, 3 only the countermeasure, 4 both.
        const body = blocks
          .filter(({ parts }) => parts > 0)
          .map(({ key, parts }) =>
            [
              `Handled: ${key}`,
              ...(parts === 2 || parts === 4 ? [`Cause: the reason of ${key}`] : []),
              ...(parts >= 3 ? [`Countermeasure: the cure of ${key}`] : []),
            ].join("\n"),
          )
          .join("\n\n");
        const reply = { id: 9, user: { login: "maintainer" }, created_at: hour(2), body };
        const closed = readBoard([...board, reply], new Set(["maintainer"]))
          .filter((entry) => !isOpen(entry))
          .map(({ key }) => key);
        const explained = blocks.filter(({ parts }) => parts === 4).map(({ key }) => key);
        expect(closed.toSorted()).toEqual(explained.toSorted());
      },
    });
  });

  it("starts the account at half its limit when the answer came while the process was read", async () => {
    const world = calm(6);
    world.devRuns = [4, 5, 6].flatMap((number) => [
      run({ event: "push", conclusion: "failure", head_sha: `merge-${String(number)}` }),
    ]);
    world.findings = [4, 5].map((number) => ({ number, created_at: hour(number * 2) }));
    expect((await measure(world)).open).toEqual(["escaped-defects"]);
    answer(world, "escaped-defects", new Date(Date.parse(world.now) + 30_000).toISOString());
    const after = await measure(world, []);
    expect(after.open).toEqual([]);
    expect(after.chart("escaped-defects").value).toBe(3.5 / 2);
  });

  it("closes red and recovered runs as well", async () => {
    const world = calm(2);
    world.pullRuns = Array.from({ length: 40 }, (_, index) =>
      run({ conclusion: index % 2 === 0 ? "failure" : "success", run_attempt: 1 + (index % 2) }),
    );
    for (const entry of world.pullRuns) attempt(world, entry, 1, "failure");
    world.pullRuns.push(...Array.from({ length: 30 }, () => run({ conclusion: "failure" })));
    const keys = ["red-pull-request-runs", "unstable-tests"];
    expect((await measure(world)).open).toEqual(keys);
    for (const key of keys) answer(world, key, world.now);
    expect((await measure(world)).open).toEqual([]);
    expect(alarmComments(world)).toHaveLength(2);
  });
});

describe("an alarm that changes while it is answered", () => {
  function broken(count) {
    const world = calm(count);
    world.devRuns = world.pulls
      .slice(4)
      .map(({ merge_commit_sha: sha }) =>
        run({ event: "push", conclusion: "failure", head_sha: sha }),
      );
    return world;
  }

  const seconds = (at, count) => new Date(Date.parse(at) + count * 1000).toISOString();

  it("is not closed by an answer to its shorter list", async () => {
    const world = broken(12);
    await measure(world);
    const grown = { ...broken(14), comments: world.comments };
    // Written while a measurement was running: its author saw twelve merges, not fourteen.
    const written = seconds(grown.now, 30);
    grown.wroteAt = seconds(grown.now, 20);
    await measure(grown);
    expect(alarmComments(grown)[0].body).toContain("- #14: ");
    answer(grown, "escaped-defects", written);
    grown.now = hour(60);
    expect(await measure(grown)).toMatchObject({ code: 3, open: ["escaped-defects"] });
    answer(grown, "escaped-defects", grown.now);
    expect(await measure(grown)).toMatchObject({ code: 0, open: [] });
  });

  it("stays answered when only its wording changed meanwhile, or somebody edits it later", async () => {
    const world = broken(12);
    await measure(world);
    const [alarm] = alarmComments(world);
    // One more merge, a clean one: the account in the text falls, the list stays.
    const calmer = { ...broken(13), comments: world.comments };
    calmer.devRuns.pop();
    const before = alarm.body;
    await measure(calmer);
    expect(alarm.body).not.toBe(before);
    answer(calmer, "escaped-defects", seconds(world.now, 1));
    expect(await measure(calmer)).toMatchObject({ code: 0, open: [] });
    Object.assign(alarm, { body: `${alarm.body}\nA note.`, updated_at: hour(90) });
    expect(await measure(calmer)).toMatchObject({ code: 0, open: [] });
  });

  it("keeps the time its list grew through every later change of its wording", async () => {
    const world = broken(12);
    await measure(world);
    const grown = { ...broken(14), comments: world.comments };
    await measure(grown);
    const calmer = { ...broken(15), comments: world.comments };
    calmer.devRuns.pop();
    await measure(calmer);
    answer(calmer, "escaped-defects", seconds(world.now, 1));
    expect(await measure(calmer)).toMatchObject({ code: 3, open: ["escaped-defects"] });
  });

  it("needs a new answer for five other slow pull requests", async () => {
    const slow = (count) => {
      const world = calm(count);
      world.pulls = world.pulls.map((entry) => ({ ...entry, created_at: hour(-90) }));
      return world;
    };
    const world = slow(5);
    await measure(world);
    const next = { ...slow(10), comments: world.comments, now: hour(60) };
    await measure(next);
    expect(alarmComments(next)[0].body).toContain("Pull requests: #6, #7, #8, #9, #10");
    // After the newest merge, but before the alarm named these five.
    answer(next, "flow-lead-hours", hour(50));
    expect((await measure(next)).open).toEqual(["flow-lead-hours"]);
    answer(next, "flow-lead-hours", hour(61));
    expect((await measure(next)).open).toEqual([]);
  });

  it("does not cover five slow pull requests that its alarm never listed", async () => {
    const slow = (count) => {
      const world = calm(count);
      world.pulls = world.pulls.map((entry) => ({ ...entry, created_at: hour(-90) }));
      return world;
    };
    const world = slow(5);
    await measure(world);
    // Five more were merged and nobody has measured since; the answer speaks of the first five.
    const next = { ...slow(10), comments: world.comments, now: hour(60) };
    answer(next, "flow-lead-hours", hour(50));
    expect((await measure(next)).open).toEqual(["flow-lead-hours"]);
    expect(alarmComments(next)).toHaveLength(2);
    expect(alarmComments(next)[1].body).toContain("Pull requests: #6, #7, #8, #9, #10");
  });

  it("asks nobody's rights for the comment of a bot", async () => {
    const world = calm();
    answer(world, "escaped-defects", hour(1), "reviewer[bot]");
    world.comments[0].user.type = "Bot";
    const answers = github(world);
    const asked = [];
    const watching = (address, init) => {
      asked.push(new URL(address).pathname);
      return answers(address, init);
    };
    const env = { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" };
    await main([], { env, log: () => undefined, fetch: watching, now: new Date(world.now), plan });
    expect(asked.filter((path) => path.includes("collaborators"))).toEqual([]);
  });

  it("is read after the process, so an answer that just arrived counts", async () => {
    const world = broken(12);
    await measure(world);
    const answers = github(world);
    let answered = false;
    const during = async (address, init) => {
      if (!answered && new URL(address).pathname.endsWith("/releases")) {
        answered = true;
        answer(world, "escaped-defects", world.now);
      }
      if (new URL(address).pathname.endsWith("/comments") && !address.includes("/pulls/")) {
        expect(answered).toBe(true);
      }
      return answers(address, init);
    };
    const code = await main(["--publish"], {
      env: { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_ACTIONS: "true" },
      log: () => undefined,
      fetch: during,
      now: new Date(world.now),
      plan,
    });
    expect(code).toBe(0);
  });

  it("says when its list was cut, and the rest comes back after the answer", async () => {
    const world = calm(2);
    world.pullRuns = Array.from({ length: 340 }, (_, index) =>
      run({ conclusion: "failure", created_at: hour(1 + index / 1000) }),
    );
    await measure(world);
    const [alarm] = alarmComments(world);
    expect(alarm.body.match(/^- run /gmu)).toHaveLength(300);
    expect(alarm.body).toContain("- Not listed, because a comment has no room for them: 40 older");
    answer(world, "red-pull-request-runs", world.now);
    await measure(world);
    expect(alarmComments(world)).toHaveLength(2);
    expect(alarmComments(world)[1].body.match(/^- run /gmu)).toHaveLength(40);
    expect(alarmComments(world)[1].body).not.toContain("Not listed");
  });
});

describe("scheduled quality runs", () => {
  it("does not take a run by hand that skipped the watched work for a fresh one", async () => {
    const world = calm();
    const byHand = run({ event: "workflow_dispatch", created_at: world.now });
    world.monitors.set("e2e-extended.yml", [
      byHand,
      run({ event: "schedule", created_at: hour(-20) }),
    ]);
    const job = (name, conclusion) => ({ id: name.length, name, conclusion, steps: [] });
    const real = job("code-task-real-binary / Milestone 1", "success");
    attempt(world, byHand, 1, "success", [
      real,
      job("extended e2e (${{ matrix.suite }})", "skipped"),
    ]);
    expect((await measure(world, [])).keys).toEqual(["missing-e2e-extended"]);
    attempt(world, byHand, 1, "success", [real, job("extended e2e (test:e2e:editor)", null)]);
    expect((await measure(world, [])).keys).toEqual(["missing-e2e-extended"]);
    attempt(world, byHand, 1, "success", [job("extended e2e (test:e2e:editor)", "success")]);
    expect((await measure(world, [])).keys).toEqual([]);
  });

  it("judges the work of a run by hand by the attempt that finished", async () => {
    const world = calm();
    const byHand = run({
      event: "workflow_dispatch",
      created_at: world.now,
      run_attempt: 2,
      conclusion: "cancelled",
    });
    world.monitors.set("e2e-extended.yml", [byHand]);
    const job = (conclusion) => [{ id: 1, name: "extended e2e (editor)", conclusion, steps: [] }];
    attempt(world, byHand, 1, "success", job("success"));
    attempt(world, byHand, 2, "cancelled", job("skipped"));
    expect((await measure(world, [])).keys).toEqual([]);
    // What it did, whether it had a runner and what was red are read from one answer.
    const failed = {
      ...job("failure")[0],
      steps: [{ status: "completed", conclusion: "failure" }],
    };
    byHand.conclusion = "failure";
    attempt(world, byHand, 2, "failure", [failed]);
    const answers = github(world);
    const asked = [];
    await main(["--json"], {
      env: { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" },
      log: (line) => expect(line).toContain("charts"),
      fetch: (address, init) => {
        asked.push(new URL(address).pathname);
        return answers(address, init);
      },
      now: new Date(world.now),
      plan,
    });
    const list = `/repos/o/r/actions/runs/${String(byHand.id)}/attempts/2/jobs`;
    expect(asked.filter((path) => path === list)).toEqual([list]);
  });

  it("does not take a run without a runner for a fresh one, whatever its workflow", async () => {
    const world = calm();
    const [red, green] = [
      run({ event: "schedule", conclusion: "failure", created_at: world.now }),
      run({ event: "schedule", created_at: hour(-10) }),
    ];
    attempt(world, red, 1, "failure", shortage.jobs);
    // Whatever order the answer has, the newest run that counts decides.
    world.monitors.set("test-stability.yml", [
      run({ event: "schedule", created_at: hour(-11), conclusion: "cancelled" }),
      green,
      red,
    ]);
    const late = await measure(world, []);
    expect(late.keys).toEqual(["missing-test-stability"]);
    expect(late.alarms[0].evidence.join()).toContain(
      "got no runner, lost its machine or ended without a verdict counts as missing",
    );
    // The run before it still counts while it is fresh, and a red one that judged is fresh too.
    green.created_at = hour(10);
    expect((await measure(world, [])).keys).toEqual([]);
    attempt(world, red, 1, "failure");
    green.created_at = hour(-10);
    expect((await measure(world, [])).keys).toEqual([]);
  });

  it("counts a red run whose machine was lost as missing, because it measured nothing", async () => {
    const world = calm();
    const night = run({ event: "schedule", conclusion: "failure", created_at: world.now });
    world.monitors.set("mutation-security.yml", [night]);
    // GitHub's answer about run 51017274112: the job failed while its step was still running.
    const cutOff = [
      { status: "completed", conclusion: "success" },
      { status: "in_progress", conclusion: null },
      { status: "pending", conclusion: null },
    ];
    const lost = (name, steps = cutOff) => ({
      id: name.length,
      name,
      conclusion: "failure",
      steps,
    });
    attempt(world, night, 1, "failure", [lost("Full mutation regression")]);
    const missing = await measure(world, []);
    expect(missing.keys).toEqual(["missing-mutation-security"]);
    expect(missing.alarms[0].evidence.join()).toContain("lost its machine");
    // A week later GitHub no longer lists the steps (run 49655221103).
    attempt(world, night, 1, "failure", [lost("Full mutation regression", [])]);
    expect((await measure(world, [])).keys).toEqual(["missing-mutation-security"]);
    // One job that failed by its own step is a verdict, whatever happened to the others.
    const failed = [{ status: "completed", conclusion: "failure" }];
    attempt(world, night, 1, "failure", [
      lost("one"),
      { id: 9, name: "two", conclusion: "failure", steps: failed },
    ]);
    expect((await measure(world, [])).keys).toEqual([]);
    // Unless the job that joins the parts says itself that one of them left no report.
    const verdict = (name) => ({
      id: 9,
      name: "Full mutation regression",
      conclusion: "failure",
      steps: [{ name, status: "completed", conclusion: "failure" }],
    });
    attempt(world, night, 1, "failure", [lost("one"), verdict("Stop without a verdict")]);
    expect((await measure(world, [])).keys).toEqual(["missing-mutation-security"]);
    attempt(world, night, 1, "failure", [lost("one"), verdict("Fail the lane after reporting")]);
    expect((await measure(world, [])).keys).toEqual([]);
    // A part that failed by itself, for example in its build, is a defect and not a missing run.
    const broken = { id: 8, name: "two", conclusion: "failure", steps: failed };
    attempt(world, night, 1, "failure", [broken, verdict("Stop without a verdict")]);
    expect((await measure(world, [])).keys).toEqual([]);
    // A part that was stopped at its time limit is no verdict either.
    const stopped = { id: 7, name: "three", conclusion: "cancelled", steps: [] };
    attempt(world, night, 1, "failure", [stopped, verdict("Stop without a verdict")]);
    expect((await measure(world, [])).keys).toEqual(["missing-mutation-security"]);
    // All parts were green and the verdict still found no report.
    attempt(world, night, 1, "failure", [verdict("Stop without a verdict")]);
    expect((await measure(world, [])).keys).toEqual(["missing-mutation-security"]);
  });

  it("does not take the red aggregate of a full control for a verdict when only machines were lost", async () => {
    const world = calm();
    const path = ".github/workflows/nightly-test-control.yml";
    const night = run({ event: "schedule", conclusion: "failure", created_at: world.now, path });
    world.monitors.set("nightly-test-control.yml", [night]);
    const job = (name, conclusion) => ({
      id: name.length,
      name,
      conclusion: "failure",
      steps: [{ status: "completed", conclusion }],
    });
    const aggregate = job("Nightly full control / ci", "failure");
    attempt(world, night, 1, "failure", [job("Nightly full control / e2e", null), aggregate]);
    expect((await measure(world, [])).keys).toEqual(["missing-nightly-test-control"]);
    attempt(world, night, 1, "failure", [job("Nightly full control / ci", null)]);
    expect((await measure(world, [])).keys).toEqual(["missing-nightly-test-control"]);
    // A job stopped at its time limit is "cancelled" for GitHub: then the aggregate is all that is red.
    const stopped = { ...job("Nightly full control / unit", "cancelled"), conclusion: "cancelled" };
    attempt(world, night, 1, "failure", [
      job("Nightly full control / e2e", null),
      stopped,
      aggregate,
    ]);
    expect((await measure(world, [])).keys).toEqual(["full-control"]);
    attempt(world, night, 1, "failure", [job("Nightly full control / e2e", "failure"), aggregate]);
    expect((await measure(world, [])).keys).toEqual(["full-control"]);
  });

  it("raises a scheduled run that is red twice in a row and names what is new in it", async () => {
    const world = calm();
    const job = (name, conclusion = "failure") => ({
      id: name.length,
      name,
      conclusion,
      steps: [{ status: "completed", conclusion }],
    });
    const night = (hours, conclusion, ...jobs) => {
      const entry = run({ event: "schedule", conclusion, created_at: hour(40 - hours) });
      attempt(world, entry, 1, conclusion, jobs);
      return entry;
    };
    const older = night(30, "failure", job("publish"), job("intake"), job("ci", "success"));
    const newest = night(6, "failure", job("publish"), job("panel"));
    world.monitors.set("e2e-extended.yml", [newest]);
    expect((await measure(world, [])).keys).toEqual([]);
    world.monitors.set("e2e-extended.yml", [older, newest]);
    const { alarms, keys, code } = await measure(world);
    expect({ keys, code }).toEqual({ keys: ["failing-e2e-extended"], code: 0 });
    expect(alarms[0].evidence).toEqual([
      `Newest run: ${String(newest.id)}.`,
      "Red again: publish",
      "Red only in the newest run: panel",
    ]);
    // A cancelled night between them is no green one, and one green night ends the alarm.
    const cancelled = night(12, "cancelled");
    world.monitors.set("e2e-extended.yml", [older, cancelled, newest]);
    expect((await measure(world)).open).toEqual(["failing-e2e-extended"]);
    // Runs that go missing afterwards say nothing about the condition.
    for (const entry of [older, newest]) entry.created_at = hour(-Number(entry === older) - 1);
    world.monitors.set("e2e-extended.yml", [older, newest]);
    expect((await measure(world)).open.toSorted()).toEqual([
      "failing-e2e-extended",
      "missing-e2e-extended",
    ]);
    world.monitors.set("e2e-extended.yml", [older, newest, night(1, "success")]);
    expect((await measure(world)).open).toEqual([]);
    // The same comment all the time, beside the one about the missing run.
    expect(alarmComments(world)).toHaveLength(2);
    world.monitors.set("e2e-extended.yml", [older, night(12, "success"), newest]);
    expect((await measure(world)).open).toEqual([]);
  });

  it("counts a full control as missing when only a coverage shard lost its machine", async () => {
    // The guard of the coverage job is red because of a shard, like the aggregate after it.
    const guard = "Require every coverage suite to have executed";
    const { jobs } = parse(readText(CI_PATH));
    expect(jobs["coverage-sonar"].steps.map(({ name }) => name)).toContain(guard);
    const suites = [
      ["coverage-packages", "Coverage shard (packages 1/6)"],
      ["coverage-scripts", "Coverage shard (scripts 1/3)"],
      ["coverage-ui", "Coverage suite (keiko-ui)"],
    ];
    for (const [id, name] of suites) {
      expect(name.startsWith(jobs[id].name.split("${{")[0]), id).toBe(true);
    }
    const world = calm();
    const night = run({
      event: "schedule",
      conclusion: "failure",
      created_at: world.now,
      path: NIGHTLY_PATH,
    });
    world.monitors.set("nightly-test-control.yml", [night]);
    const job = (id, name, step, conclusion) => ({
      id,
      name: `Nightly full control / ${name}`,
      conclusion: "failure",
      steps: [{ name: step, status: "completed", conclusion }],
    });
    const joins = [
      job(1, "Coverage and SonarCloud", guard, "failure"),
      job(2, "ci", "Require every job", "failure"),
    ];
    for (const [, name] of suites) {
      const shard = (conclusion) => job(3, name, "Run the shard", conclusion);
      attempt(world, night, 1, "failure", [shard(null), ...joins]);
      expect((await measure(world, [])).keys, name).toEqual(["missing-nightly-test-control"]);
      // A shard that failed by itself is a verdict.
      attempt(world, night, 1, "failure", [shard("failure"), ...joins]);
      expect((await measure(world, [])).keys, name).toEqual(["full-control"]);
    }
    // A shard stopped at its time limit leaves the guard and the aggregate red as well. The aggregate
    // then judged. Where it lost its machine too, beside a lost job, there is no verdict.
    const stopped = {
      ...job(3, suites[0][1], "Run the shard", "cancelled"),
      conclusion: "cancelled",
    };
    const lost = job(4, "Secret scan", "Scan", null);
    attempt(world, night, 1, "failure", [stopped, lost, ...joins]);
    expect((await measure(world, [])).keys).toEqual(["full-control"]);
    const lostAggregate = job(2, "ci", "Require every job", null);
    attempt(world, night, 1, "failure", [stopped, lost, joins[0], lostAggregate]);
    expect((await measure(world, [])).keys).toEqual(["missing-nightly-test-control"]);
    // A guard with no red or stopped suite behind it is red for its own reason, also beside a lost
    // job that it does not join.
    attempt(world, night, 1, "failure", joins);
    expect((await measure(world, [])).keys).toEqual(["full-control"]);
    attempt(world, night, 1, "failure", [lost, ...joins]);
    expect((await measure(world, [])).keys).toEqual(["full-control"]);
  });

  it("goes back over every attempt in a row that measured nothing", async () => {
    const nothing = { name: "Stop without a verdict", conclusion: "failure" };
    const jobs = [{ id: 9, name: "verdict", conclusion: "failure", steps: [nothing] }];
    const world = calm();
    const night = run({ event: "schedule", conclusion: "failure", created_at: world.now });
    world.monitors.set("nightly-test-control.yml", [{ ...night, run_attempt: 3 }]);
    attempt(world, night, 2, "failure", jobs);
    attempt(world, night, 3, "failure", jobs);
    for (const [verdict, keys] of [
      ["success", []],
      ["failure", ["full-control"]],
    ]) {
      attempt(world, night, 1, verdict);
      expect((await measure(world, [])).keys, verdict).toEqual(keys);
    }
  });

  it("names a job stopped at its time limit among the jobs of a red run", async () => {
    const world = calm();
    const stopped = { id: 3, name: "soak", conclusion: "cancelled", steps: [] };
    const nights = [30, 6].map((hours) => {
      const entry = run({ event: "schedule", conclusion: "failure", created_at: hour(40 - hours) });
      attempt(world, entry, 1, "failure", [stopped]);
      return entry;
    });
    world.monitors.set("test-stability.yml", nights);
    const { alarms } = await measure(world, []);
    expect(alarms[0].evidence).toContain("Red again: soak");
  });

  it("names a job of its workflow wherever a run by hand can do something else", () => {
    for (const { workflow, job } of committed.monitors) {
      const { on, jobs } = parse(readText(`.github/workflows/${workflow}`));
      const choices = Object.keys(on.workflow_dispatch?.inputs ?? {});
      expect(job === undefined, workflow).toBe(choices.length === 0);
      if (job === undefined) continue;
      expect(
        Object.values(jobs).some(({ name }) => name?.startsWith(job)),
        workflow,
      ).toBe(true);
    }
  });

  it("counts a cancelled run as missing and closes the alarm with the next finished one", async () => {
    const world = calm();
    world.monitors.set(plan.fullControl, [run({ event: "schedule", conclusion: "cancelled" })]);
    const missing = await measure(world);
    expect(missing).toMatchObject({ code: 3, open: ["missing-nightly-test-control"] });
    expect(alarmComments(world)[0].body).toContain(
      "None of its last hundred runs finished and judged.",
    );
    // The age of a night is the age of the commit it judged: a re-run does not refresh it.
    world.monitors.set(plan.fullControl, [
      run({ event: "schedule", created_at: hour(-30), updated_at: world.now }),
    ]);
    expect((await measure(world)).open).toEqual(["missing-nightly-test-control"]);
    world.monitors.set(plan.fullControl, [run({ event: "schedule", created_at: world.now })]);
    expect(await measure(world)).toMatchObject({ code: 0, open: [] });
    expect(alarmComments(world)[0].body).toContain(":resolved -->");
    expect(alarmComments(world)[0].body).toContain("Closed by itself on");
    world.monitors.set(plan.fullControl, []);
    await measure(world);
    expect(alarmComments(world)).toHaveLength(2);
  });

  it("is overdue only after its own limit, and only the full control stops reuse", async () => {
    const age = (hours) => new Date(START + (40 - hours) * HOUR).toISOString();
    const world = calm();
    world.monitors.set("test-stability.yml", [run({ event: "schedule", created_at: age(35.9) })]);
    world.monitors.set("codeql.yml", [run({ event: "schedule", created_at: age(100) })]);
    expect((await measure(world, [])).keys).toEqual([]);
    world.monitors.set("test-stability.yml", [run({ event: "schedule", created_at: age(36.1) })]);
    const late = await measure(world, []);
    expect(late.keys).toEqual(["missing-test-stability"]);
    expect(late.code).toBe(0);
  });

  it("does not take a pull request's run for the schedule", async () => {
    const world = calm();
    world.monitors.set("codeql.yml", [run({ created_at: world.now })]);
    expect((await measure(world, [])).keys).toEqual(["missing-codeql"]);
  });

  it("knows every committed monitor as a scheduled workflow that can be started again", () => {
    for (const { workflow, maxHours } of committed.monitors) {
      const triggers = parse(readText(`.github/workflows/${workflow}`)).on;
      // By hand, or with the next merge.
      expect("workflow_dispatch" in triggers || "push" in triggers, workflow).toBe(true);
      const crons = triggers.schedule.map(({ cron }) => cron.split(" "));
      const daily = crons.some(([, , , , weekday]) => weekday === "*");
      expect(maxHours, workflow).toBe(daily ? 36 : 192);
    }
  });
});

describe("flow of the pull requests", () => {
  it("raises an alarm for five slow pull requests and accepts its answer", async () => {
    const world = calm(5);
    world.pulls = world.pulls.map((entry) => ({ ...entry, created_at: hour(-90) }));
    const text = { user: { login: "someone" }, body: "text" };
    world.reviewComments = [
      {
        ...text,
        id: 1,
        created_at: hour(2),
        pull_request_url: "https://api.github.com/repos/o/r/pulls/1",
      },
      {
        ...text,
        id: 2,
        created_at: hour(3),
        pull_request_url: "https://api.github.com/repos/o/r/pulls/1",
        in_reply_to_id: 1,
      },
    ];
    const slow = await measure(world);
    expect(slow).toMatchObject({ code: 0, open: ["flow-lead-hours"] });
    expect(alarmComments(world)[0].body).toContain("Pull requests: #1, #2, #3, #4, #5");
    const threads = slow.flow.find(({ id }) => id === "review-threads");
    expect(threads.points[0].mean).toBe(0.2);
    answer(world, "flow-lead-hours", world.now);
    expect((await measure(world)).open).toEqual([]);
  });
});

describe("a flow alarm between two measurements", () => {
  const flowOf = ({ alarms }) => alarms.find(({ key }) => key === "flow-lead-hours");
  const slowGroup = (world, first) => {
    world.pulls = world.pulls.map((entry, index) =>
      index >= first && index < first + 5 ? { ...entry, created_at: hour(-90) } : entry,
    );
    return world;
  };

  it("still names the slow group when the next five are merged or cannot be judged", async () => {
    const world = slowGroup(calm(10), 0);
    const listed = ["#1", "#2", "#3", "#4", "#5"];
    expect(flowOf(await measure(world)).evidence).toEqual([
      expect.stringContaining("Mean of five pull requests"),
      `Pull requests: ${listed.join(", ")}`,
    ]);
    answer(world, "flow-lead-hours", world.now);
    expect(flowOf(await measure(world))).toBeUndefined();
    // Without a run on its merged head the last group has no reading of its attempts.
    const blind = slowGroup(calm(10), 0);
    blind.pullRuns = blind.pullRuns.slice(0, 5);
    blind.pullRuns.forEach((entry) =>
      Object.assign(entry, { run_attempt: 5, conclusion: "failure" }),
    );
    const { alarms } = await measure(blind, []);
    expect(alarms.map(({ key }) => key)).toContain("flow-final-head-attempts");
  });

  it("names several slow groups, and leaves older ones to the board", async () => {
    const two = slowGroup(slowGroup(calm(10), 0), 5);
    const { evidence } = flowOf(await measure(two, []));
    expect(evidence.filter((line) => line.startsWith("Pull requests:"))).toHaveLength(2);
    expect(flowOf(await measure(slowGroup(calm(15), 0), []))).toBeDefined();
    expect(flowOf(await measure(slowGroup(calm(20), 0), []))).toBeUndefined();
  });

  it("keeps an unanswered group in its alarm until somebody answers", async () => {
    const world = slowGroup(calm(5), 0);
    await measure(world);
    const later = { ...slowGroup(slowGroup(calm(25), 0), 20), comments: world.comments };
    const { evidence } = flowOf(await measure(later));
    expect(evidence).toContain("Pull requests: #1, #2, #3, #4, #5");
    expect(evidence).toContain("Pull requests: #21, #22, #23, #24, #25");
    expect(alarmComments(later)).toHaveLength(1);
    answer(later, "flow-lead-hours", new Date(Date.parse(later.now) + 120_000).toISOString());
    expect(flowOf(await measure(later))).toBeUndefined();
  });

  it("keeps a listed group that gives no signal or has no reading any more", async () => {
    const world = calm(5);
    const own = world.pullRuns;
    const again = own.map((entry) => ({ ...entry, run_attempt: 3 }));
    for (const entry of again) {
      attempt(world, entry, 1, "success");
      attempt(world, entry, 2, "success");
    }
    const key = "flow-final-head-attempts";
    const evidence = async () =>
      (await measure(world)).alarms.find((alarm) => alarm.key === key)?.evidence;
    world.pullRuns = again;
    const five = "Pull requests: #1, #2, #3, #4, #5";
    expect(await evidence()).toEqual([expect.stringContaining("3.00, action limit"), five]);
    world.pullRuns = own;
    expect(await evidence()).toEqual([
      expect.stringContaining("1.00, action limit 1.74 (listed earlier, waits for an answer)"),
      five,
    ]);
    world.pullRuns = [];
    expect(await evidence()).toEqual([expect.stringContaining("no longer complete"), five]);
    answer(world, key, world.now);
    expect(await evidence()).toBeUndefined();
  });

  it("never rounds a mean up to the limit it stayed below", async () => {
    const world = calm(5);
    const { action } = plan.flow["lead-hours"];
    world.pulls = world.pulls.map((entry) => ({
      ...entry,
      created_at: new Date(
        Date.parse(entry.merged_at) - (action - 0.001) * 3_600_000,
      ).toISOString(),
    }));
    await measure(slowGroup(world, 5));
    const alarmed = { ...slowGroup(calm(5), 0), comments: [] };
    await measure(alarmed);
    const { evidence } = flowOf(await measure({ ...world, comments: alarmed.comments }));
    expect(evidence[0]).toContain(
      `${(action - 0.01).toFixed(2)}, action limit ${action.toFixed(2)}`,
    );
  });

  it("shows the action limit that the group met", async () => {
    const world = slowGroup(calm(5), 0);
    const [first] = flowOf(await measure(world, [])).evidence;
    expect(first).toContain(`action limit ${plan.flow["lead-hours"].action.toFixed(2)} (`);
  });
});

describe("the flow charts after sixty days", () => {
  const day = 24;
  /** Four merges a day; `slow` ones were open for ten days. */
  function year(days, slow = () => false) {
    const world = calm(2, hour(days * day));
    world.pulls = Array.from({ length: days * 4 }, (_, index) => {
      const at = 1 + index * 6;
      return pull(index + 1, at, slow(index) ? { created_at: hour(at - 10 * day) } : {});
    });
    world.pullRuns = [];
    for (const runs of world.monitors.values()) runs[0].created_at = world.now;
    return world;
  }
  const lead = ({ flow }) => flow.find(({ id }) => id === "lead-hours");
  const settled = { ...plan, flowLimitsSettled: true };

  it("keeps every group of five while the window moves on without a merge", async () => {
    const world = year(61, (index) => index >= 235 && index < 240);
    const before = lead(await measure(world, [], settled));
    // Six hours later one more old merge has left the window.
    for (const later of [6, 12, 18, 24]) {
      world.now = hour(61 * day + later);
      const after = lead(await measure(world, [], settled));
      expect(after.raised).toEqual(before.raised);
      expect(after.limits).toEqual(before.limits);
      expect(after.points.at(-1)).toEqual(before.points.at(-1));
    }
    expect(before.raised).toMatchObject([
      { signals: ["above the action limit"], pulls: ["#236", "#237", "#238", "#239", "#240"] },
    ]);
  });

  it("asks for its own limits in the plan before they leave the window, and then uses the plan", async () => {
    const early = await measure(year(45), []);
    expect(early.keys).not.toContain("flow-limits");
    const world = year(47);
    const due = await measure(world);
    const { limits } = lead(due);
    expect(limits.action).toBeLessThan(plan.flow["lead-hours"].action);
    expect(due.keys).toContain("flow-limits");
    const [alarm] = alarmComments(world);
    expect(alarm.body).toContain(
      `- lead-hours: centre ${limits.centre.toFixed(2)}, warning ${limits.warning.toFixed(2)}, action ${limits.action.toFixed(2)}`,
    );
    const { centre, warning, action } = plan.flow["lead-hours"];
    expect(lead(await measure(year(47), [], settled)).limits).toEqual({ centre, warning, action });
    // The alarm ends with the plan, not with an answer.
    answer(world, "flow-limits", world.now);
    expect((await measure(world)).open).toContain("flow-limits");
    expect((await measure(world, ["--publish"], settled)).open).not.toContain("flow-limits");

    const late = await measure(year(62), []);
    expect(lead(late).limits).toEqual({ centre, warning, action });
    expect(late.alarms.find(({ key }) => key === "flow-limits").evidence).toEqual([
      expect.stringContaining("have left the window"),
    ]);
    const { reaction } = late.alarms.find(({ key }) => key === "flow-limits");
    expect(reaction).toContain("from the edit history");
    expect(due.alarms.find(({ key }) => key === "flow-limits").reaction).toContain("Write these");
  });

  it("asks for them as soon as the fiftieth mean has settled them", async () => {
    const busy = (count) => {
      const world = calm(count);
      for (const runs of world.monitors.values()) runs[0].created_at = world.now;
      return world;
    };
    expect((await measure(busy(249), [])).keys).not.toContain("flow-limits");
    expect((await measure(busy(250), [])).keys).toContain("flow-limits");
    // A chart that skipped a group without a reading is one mean behind: its limits still move.
    const behind = (count) => {
      const world = busy(count);
      world.pullRuns = world.pullRuns.slice(1);
      return world;
    };
    expect((await measure(behind(250), [])).keys).not.toContain("flow-limits");
    expect((await measure(behind(255), [])).keys).toContain("flow-limits");
  });

  it("does not count a merge at the start of the phase, as the window does not either", async () => {
    const world = year(61, (index) => index >= 235 && index < 240);
    const groups = lead(await measure(world, [], settled)).raised;
    expect(groups).toHaveLength(1);
    world.pulls.unshift(pull(9999, 0, { merged_at: plan.start }));
    expect(lead(await measure(world, [], settled)).raised).toEqual(groups);
  });

  it("fails when GitHub counts the older merges incompletely", async () => {
    const world = year(61);
    const answers = github(world);
    const broken = async (address, init) =>
      address.includes("/search/")
        ? {
            ok: true,
            status: 200,
            json: async () => ({ total_count: 3, incomplete_results: true }),
          }
        : answers(address, init);
    const env = { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" };
    const deps = { env, fetch: broken, now: new Date(world.now), plan, error: () => undefined };
    expect(await cli([], deps)).toBe(2);
  });
});

describe("local proofs", () => {
  const proof = (overrides) => ({
    schema: 1,
    at: hour(20),
    pr: 3,
    head: "h",
    tree: "t",
    job: "ui",
    local: "success",
    github: "success",
    githubFirst: "success",
    githubRun: 5,
    ...overrides,
  });
  const jsonl = (...proofs) => proofs.map((entry) => JSON.stringify(entry)).join("\n");
  let directory;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "keiko-process-control-"));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  function file(...proofs) {
    const path = join(directory, "proofs.jsonl");
    writeFileSync(path, `${jsonl(...proofs)}\n`);
    return ["--proofs", path];
  }

  it("stops reuse at the first local green that GitHub calls red", async () => {
    const world = calm();
    const agreed = await measure(
      world,
      file(
        proof({}),
        proof({ job: "core", githubFirst: "failure" }),
        proof({ job: "partial", local: "partial", github: "failure" }),
        proof({ job: "skipped", github: "not-run" }),
      ),
    );
    expect(agreed).toMatchObject({ code: 0, proof: { compared: 2, heads: 1, unstable: 1 } });
    const broken = await measure(world, file(proof({ github: "failure" })));
    expect(broken).toMatchObject({ code: 3, open: ["proof-disagreement"] });
    expect(broken.alarms[0].evidence).toEqual(["#3: ui, run 5"]);
  });

  it("keeps the last line per tree and job and refuses a malformed one", () => {
    const repeated = jsonl(proof({ github: "failure" }), proof({}));
    expect(parseProofs(repeated)).toEqual([proof({})]);
    for (const broken of [
      { schema: 2 },
      { local: "ok" },
      { github: "ok" },
      { at: "x" },
      { job: 1 },
    ]) {
      expect(() => parseProofs(jsonl(proof({}), proof(broken)))).toThrow("line 2");
    }
  });
});

describe("a partial answer from GitHub", () => {
  const ok = (body, link = "") => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (name === "link" ? link : null) },
    json: async () => body,
  });
  /** One command-line measurement whose answers `change` may replace, with every address it asked. */
  async function through(world, change) {
    const [asked, lines, errors] = [[], [], []];
    const code = await cli(["--json"], {
      env: { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" },
      log: (line) => lines.push(line),
      error: (line) => errors.push(line),
      now: new Date(world.now),
      plan,
      fetch: async (address, init) => {
        const url = new URL(address);
        asked.push(url);
        const answer = await github(world)(address, init);
        return change(url, await answer.json(), asked) ?? answer;
      },
    });
    return {
      code,
      asked,
      message: errors.join(),
      result: lines.map((line) => JSON.parse(line))[0],
    };
  }
  const isList = (url, end) => url.pathname.endsWith(end);

  it("finds a pull request that moved to a page it had already read", async () => {
    const world = calm(130);
    for (const runs of world.monitors.values()) runs[0].created_at = world.now;
    world.devRuns = [run({ event: "push", conclusion: "failure", head_sha: "merge-5" })];
    const without = (body) => ok(body.filter(({ number }) => number !== 5));
    const second = (url) => isList(url, "/pulls") && url.searchParams.get("page") === "2";
    const once = await through(world, (url, body, asked) =>
      second(url) && asked.filter(second).length === 1 ? without(body) : undefined,
    );
    expect(once.result.pulls).toBe(130);
    expect(once.result.charts[0].points[4]).toMatchObject({ events: ["dev red at merge-5"] });
    const always = await through(world, (url, body) => (second(url) ? without(body) : undefined));
    expect(always).toMatchObject({ code: 2 });
    expect(always.message).toContain("left merged pull requests out three times in a row: #5");
  });

  it("does not fail when the search does not know the newest merge yet, but still misses an older one", async () => {
    const world = calm();
    const found = world.pulls.slice(0, -1).map(({ number }) => ({ number }));
    const lagging = (url) =>
      isList(url, "/search/issues")
        ? ok({ total_count: found.length, incomplete_results: false, items: found })
        : undefined;
    const { code, result } = await through(world, lagging);
    expect([code, result.pulls]).toEqual([0, 12]);
    const lost = await through(world, (url, body) =>
      isList(url, "/pulls") ? ok(body.filter(({ number }) => number !== 5)) : lagging(url),
    );
    expect(lost.code).toBe(2);
    expect(lost.message).toContain("in a row: #5");
    const unsure = { total_count: found.length, incomplete_results: true, items: found };
    const guess = await through(world, (url) =>
      isList(url, "/search/issues") ? ok(unsure) : undefined,
    );
    expect(guess.code).toBe(2);
  });

  it("does not wait for a merge that is newer than the measurement", async () => {
    const world = calm();
    const later = { number: 13 };
    const found = [...world.pulls.map(({ number }) => ({ number })), later];
    const { asked, code } = await through(world, (url) => {
      if (!isList(url, "/search/issues")) return undefined;
      const upTo = /merged:\S+\.\.(\S+)/u.exec(url.searchParams.get("q"))[1];
      const items = Date.parse(upTo) > Date.parse(world.now) ? found : found.slice(0, -1);
      return ok({ total_count: items.length, incomplete_results: false, items });
    });
    expect(code).toBe(0);
    // A fixed order, or entries would change pages between two requests.
    const search = asked.find((url) => isList(url, "/search/issues"));
    expect([search.searchParams.get("sort"), search.searchParams.get("order")]).toEqual([
      "created",
      "asc",
    ]);
  });

  it("reads the search again when an entry moved to a page it had already read", async () => {
    const world = calm(130);
    const items = world.pulls.map(({ number }) => ({ number }));
    const shifted = (times) => {
      let left = times;
      return (url) => {
        if (!isList(url, "/search/issues") || url.searchParams.get("page") !== "2")
          return undefined;
        left -= 1;
        const page = left < 0 ? items.slice(100) : [items[99], ...items.slice(101)];
        return ok({ total_count: 130, incomplete_results: false, items: page });
      };
    };
    expect((await through(world, shifted(2))).code).toBe(0);
    const always = await through(world, shifted(3));
    expect(always.code).toBe(2);
    expect(always.message).toContain("in a row: the search sent 129 of 130");
  });

  it("does not trust a search that does not say whether it is complete", async () => {
    const { code } = await through(calm(), (url, body) =>
      isList(url, "/search/issues") ? ok({ ...body, incomplete_results: undefined }) : undefined,
    );
    expect(code).toBe(2);
  });

  it("counts a record once when it moves to the next page", async () => {
    const world = calm(2);
    world.pullRuns = Array.from({ length: 150 }, () => run({ conclusion: "failure" }));
    const twice = await through(world, (url, body) => {
      if (!isList(url, "/ci.yml/runs") || body.workflow_runs.length === 0) return undefined;
      if (url.searchParams.get("page") === "1") return undefined;
      return ok({ ...body, workflow_runs: [world.pullRuns[99], ...body.workflow_runs] });
    });
    expect(twice.result.charts[1].points).toHaveLength(150);
    // The repeated one must not stand in for one that is missing.
    const hidden = await through(world, (url, body) => {
      if (!isList(url, "/ci.yml/runs") || url.searchParams.get("page") === "1") return undefined;
      return ok({ ...body, workflow_runs: [world.pullRuns[99], ...body.workflow_runs.slice(1)] });
    });
    expect(hidden.message).toContain("GitHub sent 149 of 150 entries");
  });

  it("believes the largest number GitHub gave for a list", async () => {
    const world = calm(2);
    world.pullRuns = Array.from({ length: 150 }, () => run({ conclusion: "failure" }));
    const { code, message } = await through(world, (url) =>
      isList(url, "/ci.yml/runs") && url.searchParams.get("page") === "2"
        ? ok({ total_count: 0, workflow_runs: [] })
        : undefined,
    );
    expect(code).toBe(2);
    expect(message).toContain("GitHub sent 100 of 150 entries");
  });

  it("reads on after a short page when GitHub names another", async () => {
    const world = calm(2);
    world.pullRuns = Array.from({ length: 60 }, () => run({ conclusion: "failure" }));
    const cut = (named) => (url, body) => {
      if (!isList(url, "/ci.yml/runs")) return undefined;
      const page = Number(url.searchParams.get("page"));
      const runs = body.total_count === 0 ? [] : world.pullRuns.slice((page - 1) * 40, page * 40);
      const more = named && runs.length === 40 ? '<https://api.github.com/x>; rel="next"' : "";
      return ok({ ...body, workflow_runs: runs }, more);
    };
    const whole = await through(world, cut(true));
    expect(whole.result.charts[1].points).toHaveLength(60);
    const short = await through(world, cut(false));
    expect(short.code).toBe(2);
    expect(short.message).toContain("GitHub sent 40 of 60 entries");
  });

  /** A delivery that has at least one record of every kind the control reads. */
  function complete() {
    const world = calm();
    const push = run({ event: "push", conclusion: "failure", head_sha: "merge-1" });
    const again = run({ event: "push", run_attempt: 2 });
    attempt(world, push, 1, "failure");
    attempt(world, again, 1, "failure");
    world.devRuns = [push, again];
    world.findings = [{ number: 50, created_at: hour(5) }];
    world.releases = [{ id: 1, tag_name: "v2.0.0", published_at: hour(2) }];
    world.comments = [{ id: 1, user: { login: "someone" }, created_at: hour(1), body: "text" }];
    world.reviewComments = [
      {
        id: 1,
        user: null,
        body: "text",
        created_at: hour(2),
        pull_request_url: "https://api.github.com/repos/o/r/pulls/1",
      },
    ];
    return world;
  }
  it("measures a delivery that has every kind of record", async () => {
    expect((await through(complete(), () => undefined)).code).toBe(0);
  });

  /** Only their absence is a broken answer; GitHub itself leaves them empty at times. */
  const MAY_BE_EMPTY = new Set(["head_branch", "user", "body"]);
  it.each([
    [/\/actions\/runs$/u, "id", "created_at", "updated_at", "status", "event"],
    [/\/actions\/runs$/u, "conclusion", "run_attempt", "head_sha", "path", "head_branch"],
    [/\/codeql\.yml\/runs$/u, "status", "conclusion"],
    [/\/attempts\/1$/u, "conclusion", "updated_at"],
    [/\/jobs$/u, "id", "name", "conclusion"],
    [/\/pulls$/u, "number", "created_at", "updated_at", "merged_at", "merge_commit_sha", "head"],
    [/\/pulls\/comments$/u, "id", "created_at", "user", "body"],
    [/\/issues\/77\/comments$/u, "id", "created_at", "user", "body"],
    [/^\/search\/issues$/u, "number"],
    [/\/repos\/o\/r\/issues$/u, "number", "created_at"],
    [/\/releases$/u, "id", "tag_name", "published_at"],
  ])("fails on a record of %s without one of its fields", async (pattern, ...fields) => {
    for (const field of fields) {
      for (const value of [undefined, ""]) {
        const { code, message } = await through(complete(), (url, body) => {
          if (!pattern.test(url.pathname)) return undefined;
          const key = ["workflow_runs", "jobs", "items"].find((name) => name in body);
          const broken = ([first, ...rest]) =>
            first === undefined ? [] : [{ ...first, [field]: value }, ...rest];
          if (key !== undefined) return ok({ ...body, [key]: broken(body[key]) });
          return ok(Array.isArray(body) ? broken(body) : { ...body, [field]: value });
        });
        const isJob = pattern.source.includes("jobs");
        if (value === "" && (MAY_BE_EMPTY.has(field) || (isJob && field === "conclusion")))
          continue;
        expect([field, code]).toEqual([field, 2]);
        expect(message).toContain(`without a valid ${field}`);
      }
    }
  });

  it("needs the branch of a pull request, and an answer to every question about a runner", async () => {
    const headless = await through(complete(), (url, body) =>
      isList(url, "/pulls")
        ? ok(body.map((entry) => ({ ...entry, head: { sha: "x" } })))
        : undefined,
    );
    expect(headless.message).toContain("without a valid head");
    const world = calm();
    const red = run({ event: "push", conclusion: "failure", head_sha: "merge-1" });
    attempt(world, red, 1, "failure", shortage.jobs);
    world.devRuns = [red];
    const silent = await through(world, (url) =>
      url.pathname.endsWith("/annotations") ? ok({}) : undefined,
    );
    expect(silent.code).toBe(2);
    expect(silent.message).toContain("without a list");
  });

  it("fails when GitHub does not say how many comments the notice board has", async () => {
    const { code, message } = await through(complete(), (url) =>
      url.pathname.endsWith(`/issues/${String(ISSUE)}`) ? ok({}) : undefined,
    );
    expect(code).toBe(2);
    expect(message).toContain("comments of the notice board");
  });

  it("accepts what GitHub really leaves empty", async () => {
    const world = complete();
    world.releases.push({ id: 2, tag_name: "", published_at: null, draft: true });
    world.pulls.push(pull(77, 5, { merged_at: null, merge_commit_sha: null }));
    world.pullRuns.push(run({ status: "queued", conclusion: null }));
    expect((await through(world, () => undefined)).code).toBe(0);
  });

  it("reads on after a short page of a list without a number", async () => {
    const world = calm(5);
    world.reviewComments = [1, 2, 3].map((id) => ({
      id,
      user: null,
      body: "",
      created_at: hour(2),
      pull_request_url: "https://api.github.com/repos/o/r/pulls/1",
    }));
    const { result } = await through(world, (url) => {
      if (!isList(url, "/pulls/comments")) return undefined;
      const page = Number(url.searchParams.get("page"));
      const link = page < 3 ? '<https://api.github.com/x>; rel="next"' : "";
      return ok(world.reviewComments.slice(page - 1, page), link);
    });
    const threads = result.flow.find(({ id }) => id === "review-threads");
    expect(threads.points[0].mean).toBe(3 / 5);
  });

  it("fails when GitHub does not say how many runs there are", async () => {
    const { code, message } = await through(calm(), (url, { workflow_runs: runs }) =>
      isList(url, "/ci.yml/runs") ? ok({ workflow_runs: runs }) : undefined,
    );
    expect(code).toBe(2);
    expect(message).toContain("did not say how many");
  });

  it("fails when the jobs of a red run are cut off", async () => {
    const world = calm(2);
    const push = run({ event: "push", conclusion: "failure", head_sha: "merge-1" });
    world.devRuns = [push];
    attempt(world, push, 1, "failure", shortage.jobs);
    world.attempts.get(`${String(push.id)}/1`).total = 150;
    const { code, message } = await through(world, () => undefined);
    expect(code).toBe(2);
    expect(message).toContain("GitHub sent 3 of 150 entries");
  });

  it("reads the full controls of the window from every page they need", async () => {
    const world = calm();
    const nights = Array.from({ length: 130 }, (_, index) =>
      run({ event: "schedule", created_at: hour(39 - index / 10) }),
    );
    world.monitors.set(plan.fullControl, nights);
    Object.assign(nights[120], { conclusion: "failure" });
    attempt(world, nights[120], 1, "failure");
    const { result } = await through(world, () => undefined);
    const events = result.charts[0].points.flatMap((point) => point.events);
    expect(events).toEqual([`red full control run ${String(nights[120].id)}`]);
    const cut = await through(world, (url, body) =>
      isList(url, `/${plan.fullControl}/runs`)
        ? ok({ ...body, workflow_runs: body.workflow_runs.slice(0, 40) })
        : undefined,
    );
    expect(cut.message).toContain("GitHub sent 40 of 130 entries");
  });

  it("asks only for the newest hundred runs of every other workflow", async () => {
    const world = calm();
    world.monitors.set(
      "codeql.yml",
      Array.from({ length: 130 }, () => run({ event: "schedule", created_at: world.now })),
    );
    const { code, asked } = await through(world, () => undefined);
    expect(code).toBe(0);
    expect(asked.filter((url) => isList(url, "/codeql.yml/runs"))).toHaveLength(1);
  });

  it("fails when comments of the notice board are missing", async () => {
    const world = calm();
    world.comments = [1, 2, 3].map((id) => ({
      id,
      user: { login: "someone" },
      created_at: hour(1),
      body: "text",
    }));
    expect((await through(world, () => undefined)).code).toBe(0);
    const { code, message } = await through(world, (url, body) =>
      isList(url, `/issues/${String(ISSUE)}/comments`) ? ok(body.slice(1)) : undefined,
    );
    expect(code).toBe(2);
    expect(message).toContain("sent 2 of 3 comments of the notice board");
  });

  it("reads every release, because the hotfix may stand on a later page", async () => {
    const world = calm(2);
    const release = (id, tag, at) => ({ id, tag_name: tag, published_at: hour(at) });
    world.releases = [
      ...Array.from({ length: 100 }, (_, index) => release(index + 1, `lab-${String(index)}`, 1)),
      release(101, "v2.0.1", 3),
      release(102, "v2.0.0", 2),
    ];
    const { result } = await through(world, () => undefined);
    expect(result.charts[0].points[0].events).toEqual(["hotfix release v2.0.1"]);
  });

  it.each([
    ["refused one", () => ({ ok: false, status: 403 })],
    ["sent a malformed one", () => ok({})],
  ])("sends no waiting request after GitHub %s", async (_, broken) => {
    const world = calm(2);
    world.pullRuns = Array.from({ length: 90 }, () => run({ run_attempt: 2 }));
    for (const entry of world.pullRuns) attempt(world, entry, 1, "failure");
    const isAttempt = (url) => /attempts\/1$/u.test(url.pathname);
    const { code, asked } = await through(world, (url) => (isAttempt(url) ? broken() : undefined));
    await nextTurn();
    expect(code).toBe(2);
    expect(asked.filter(isAttempt).length).toBeLessThanOrEqual(16);
  });
});

describe("a measurement that fails", () => {
  const env = { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_ACTIONS: "true" };
  async function failing(argv, deps) {
    const errors = [];
    const error = (line) => errors.push(line);
    const code = await cli(argv, { env, error, log: () => undefined, plan, ...deps });
    return { code, message: errors.join() };
  }

  it("is exit 2, never a calm verdict", async () => {
    const world = calm();
    const now = new Date(world.now);
    const refusing = (pattern, body) => async (address, init) =>
      new URL(address).pathname.endsWith(pattern)
        ? { ok: true, status: 200, json: async () => body }
        : github(world)(address, init);
    const refused = async () => ({ ok: false, status: 403 });
    expect(await failing([], { env: {} })).toMatchObject({ code: 2 });
    expect((await failing([], { fetch: refused, now })).message).toContain("GitHub API 403");
    for (const [endpoint, body, cause] of [
      ["/pulls", { message: "no" }, "without a list"],
      ["/codeql.yml/runs", {}, "codeql.yml/runs?branch=dev without a list"],
      ["/ci.yml/runs", { total_count: 1001, workflow_runs: [] }, "sent 0 of 1001 entries"],
    ]) {
      const result = await failing([], { fetch: refusing(endpoint, body), now });
      expect(result.code).toBe(2);
      expect(result.message).toContain(cause);
    }
    expect((await failing(["--proofs"], { fetch: github(world), now })).message).toContain(
      "--proofs needs a value",
    );
  });

  it("does not claim a board it could not write", async () => {
    const world = calm();
    const now = new Date(world.now);
    // An alarm counts by its author, so a run by hand would post alarms nobody can close.
    const byHand = { ...env, GITHUB_ACTIONS: undefined };
    expect((await failing(["--publish"], { env: byHand, now })).message).toContain("the workflow");
    const unnamed = { ...plan, noticeBoardIssue: 0 };
    expect(
      (await failing(["--publish"], { fetch: github(world), now, plan: unnamed })).message,
    ).toContain("no notice board issue");
    const readOnly = async (address, init) =>
      init?.method === "PATCH" ? { ok: false, status: 403 } : github(world)(address, init);
    expect((await failing(["--publish"], { fetch: readOnly, now })).message).toContain(
      "403 for PATCH",
    );
  });

  it("writes the readable board into the job summary", async () => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-process-control-"));
    try {
      const summary = join(directory, "summary.md");
      const world = calm();
      const lines = [];
      await main([], {
        env: { ...env, GITHUB_STEP_SUMMARY: summary },
        log: (line) => lines.push(line),
        fetch: github(world),
        now: new Date(world.now),
        plan,
      });
      expect(readFileSync(summary, "utf8")).toBe(lines[0]);
      expect(lines[0]).toContain("#1: Reuse.");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("the notice board", () => {
  it("shows what the automated reviewer still found, without an alarm", async () => {
    const world = calm();
    const finding = {
      id: 9001,
      user: { login: committed.reviewer.login, type: "Bot" },
      pull_request_url: "https://api.github.com/repos/o/r/pulls/12",
      created_at: hour(36),
      body: "**Potential issue**",
    };
    await measure(world);
    expect(world.issueBody).toContain("without a valid finding: 1 of 10.");
    expect(world.issueBody).toContain("| #12 | 7 | 0 | 0 | 0 | yes |");
    world.reviewComments = [finding];
    expect(await measure(world)).toMatchObject({ code: 0, open: [] });
    expect(world.issueBody).toContain("without a valid finding: 0 of 10.");
    expect(world.issueBody).toContain("| #12 | 7 | 0 | 0 | 1 | yes |");
    const later = { ...plan, reviewer: { ...plan.reviewer, since: hour(99) } };
    await measure(world, ["--publish"], later);
    expect(world.issueBody).toContain("No merge yet since the verdicts are written down.");
  });

  it("does not show a table built from a review without its verdict", async () => {
    for (const field of ["id", "state", "user", "commit_id"]) {
      const world = Object.assign(calm(), { warn: vi.fn(), brokenReview: field });
      expect(await measure(world)).toMatchObject({ code: 0, reviews: null });
      expect(world.warn.mock.calls.flat().join()).toContain(`without a valid ${field}`);
    }
  });

  it("measures without the automated reviewer when its findings cannot be read", async () => {
    const warn = vi.fn();
    const world = Object.assign(calm(), { pullsRefused: true, warn });
    expect(await measure(world)).toMatchObject({ code: 0, open: [], reviews: null });
    expect(world.issueBody).toContain("Could not be read this time.");
    expect(world.issueBody).toContain("## Scheduled quality runs");
    expect(warn.mock.calls.flat().join()).toContain("GitHub refused the pull request");
  });

  it("shows at most the newest twenty merges and never more than the row asked for", async () => {
    const world = calm(40);
    await measure(world, ["--publish"], {
      ...plan,
      reviewer: { ...plan.reviewer, since: hour(0), cleanMerges: 30 },
    });
    expect(world.issueBody).toContain("without a valid finding: 30 of 30.");
    expect(world.issueBody).toContain("| #21 | 7 |");
    expect(world.issueBody).not.toContain("| #20 | 7 |");
  });

  it("ignores an alarm marker that the control did not write", () => {
    const forged = {
      id: 1,
      user: { login: "stranger" },
      created_at: hour(1),
      body: "<!-- process-control-alarm:escaped-defects -->",
    };
    expect(readBoard([forged], new Set(["maintainer"]))).toEqual([]);
  });

  it("answers only the alarm it names, and only after it was raised", () => {
    const world = { comments: [], now: hour(2) };
    answer(world, "escaped-defects", hour(1));
    const alarm = (key) => ({
      id: (ids += 1),
      user: { login: BOT },
      created_at: hour(2),
      updated_at: hour(2),
      body: `<!-- process-control-alarm:${key} -->\n### Alarm`,
    });
    world.comments.push(alarm("escaped-defects"), alarm("unstable-tests"));
    answer(world, "unstable-tests", hour(3));
    const board = readBoard(world.comments, new Set(["maintainer"]));
    expect(board.filter(isOpen).map(({ key }) => key)).toEqual(["escaped-defects"]);
    expect(answeredAlarms(board)).toEqual(
      new Map([["unstable-tests", [{ at: hour(3), events: [] }]]]),
    );
  });

  it("lets nobody answer away an alarm that ends with its condition", () => {
    const world = { comments: [] };
    world.comments.push({
      id: (ids += 1),
      user: { login: BOT },
      created_at: hour(2),
      body: "<!-- process-control-alarm:measurement -->\n### Alarm",
    });
    answer(world, "measurement", hour(3));
    expect(readBoard(world.comments, new Set(["maintainer"])).filter(isOpen)).toHaveLength(1);
  });
});

describe("the committed plan", () => {
  /** The committed monitors and a broken one, so that nothing else is missing. */
  const withMonitor = (change) => [
    ...committed.monitors,
    { workflow: "other.yml", maxHours: 36, stopsReuse: false, ...change },
  ];
  const changeWith = (change) => ({ ...committed.gateChanges[0], ...change });

  it("is valid and names the permanent issue", () => {
    expect(validatePlan(committed)).toBe(committed);
    expect(committed.noticeBoardIssue).toBe(4951);
  });

  it("keeps the accepted rates and limits at their strictest value so far", () => {
    // A pin may move or tighten, never relax: a higher number here needs an owner decision.
    const pins = committed.characteristics.map(({ accepted, detect, limit }) => [
      accepted,
      detect,
      limit,
    ]);
    expect(pins).toEqual([
      [0.25, 0.5, 3.5],
      [0.53, 0.7, 6],
      [0.02, 0.06, 3],
    ]);
  });

  it("keeps what the control watches, from when, and what stops proof reuse", () => {
    // Each of these can disarm the control without moving a limit.
    expect(committed.start).toBe("2026-12-20T04:18:00Z");
    expect(committed.characteristics.map(({ model }) => model)).toEqual([
      "poisson",
      "bernoulli",
      "bernoulli",
    ]);
    // A recorded gate change stays: new ones are appended.
    expect(
      committed.gateChanges.slice(0, 2).map(({ at, pullRequest }) => [at, pullRequest]),
    ).toEqual([
      ["2026-12-20T10:14:49Z", 4897],
      ["2026-12-21T21:46:40Z", 4945],
    ]);
    expect(committed.fullControl).toBe("nightly-test-control.yml");
    expect(committed.reviewer).toMatchObject({ since: "2026-12-22T07:30:00Z", cleanMerges: 10 });
    const stopping = ({ stopsReuse }) => stopsReuse;
    expect(committed.characteristics.filter(stopping).map(({ id }) => id)).toEqual([
      "escaped-defects",
    ]);
    expect(committed.monitors.filter(stopping).map(({ workflow }) => workflow)).toEqual([
      "nightly-test-control.yml",
    ]);
    expect(committed.monitors.filter(({ alarmsRed }) => alarmsRed)).toEqual([
      { workflow: "sonar-dev-analysis.yml", maxHours: 36, stopsReuse: false, alarmsRed: true },
      { workflow: "macos-native-boundary.yml", maxHours: 36, stopsReuse: false, alarmsRed: true },
      {
        workflow: "coding-workbench-customer-shape.yml",
        maxHours: 36,
        stopsReuse: false,
        alarmsRed: true,
        job: "Qualify staged Coding Workbench on macOS 26",
      },
      {
        workflow: "npm-folder-qualify.yml",
        maxHours: 36,
        stopsReuse: false,
        alarmsRed: true,
        job: "macOS delivery forms as a standard account",
      },
    ]);
    expect(committed.monitors.map(({ workflow, maxHours }) => [workflow, maxHours])).toEqual([
      ["sonar-dev-analysis.yml", 36],
      ["nightly-test-control.yml", 36],
      ["test-stability.yml", 36],
      ["e2e-extended.yml", 36],
      ["mutation-security.yml", 36],
      ["macos-native-boundary.yml", 36],
      ["coding-workbench-customer-shape.yml", 36],
      ["npm-folder-qualify.yml", 36],
      ["code-task-real-binary.yml", 36],
      ["nightly-perf-evidence.yml", 36],
      ["osv-scanner.yml", 36],
      ["release-alignment.yml", 36],
      ["secret-scanning-queue.yml", 36],
      ["codeql.yml", 192],
      ["ci-health.yml", 192],
    ]);
    const flow = Object.values(committed.flow);
    expect(flow.map(({ centre, warning, action }) => [centre, warning, action])).toEqual([
      [15.86, 29.83, 36.82],
      [20.31, 38.43, 47.49],
      [30.24, 61.1, 76.53],
      [1.22, 1.56, 1.74],
    ]);
  });

  it.each([
    ["another schema", { schemaVersion: 2 }],
    ["no issue number", { noticeBoardIssue: "77" }],
    ["no start", { start: "soon" }],
    ["a missing chart", { characteristics: committed.characteristics.slice(1) }],
    ["a missing flow chart", { flow: {} }],
    ["an unmonitored full control", { fullControl: "other.yml" }],
    ["a monitor with an empty job", { monitors: withMonitor({ job: " " }) }],
    ["a reviewer without a start", { reviewer: { ...committed.reviewer, since: "" } }],
    ["a reviewer without a name", { reviewer: { ...committed.reviewer, login: " " } }],
    ["no clean merges", { reviewer: { ...committed.reviewer, cleanMerges: 0 } }],
    ["half a clean merge", { reviewer: { ...committed.reviewer, cleanMerges: 1.5 } }],
    ["no word on the flow limits", { flowLimitsSettled: undefined }],
    ["a monitor without a limit", { monitors: withMonitor({ maxHours: 0 }) }],
    ["a monitor that is no workflow file", { monitors: withMonitor({ workflow: "A b.yml" }) }],
    ["a monitor with more than a file name", { monitors: withMonitor({ workflow: "x/a.yml" }) }],
    ["a monitor with an unclear limit", { monitors: withMonitor({ maxHours: "36" }) }],
    ["a monitor without its effect", { monitors: withMonitor({ stopsReuse: undefined }) }],
    ["a gate change without the way back", { gateChanges: [changeWith({ switchBack: "" })] }],
    ["a gate change without its text", { gateChanges: [changeWith({ change: "" })] }],
    ["a gate change with half a number", { gateChanges: [changeWith({ pullRequest: 1.5 })] }],
    ["a gate change without a time", { gateChanges: [changeWith({ at: undefined })] }],
    ["a gate change without its pull request", { gateChanges: [changeWith({ pullRequest: 0 })] }],
  ])("refuses %s", (_, change) => {
    expect(() => validatePlan({ ...committed, ...change })).toThrow();
  });

  it("refuses a chart without a limit, a reaction or its effect on reuse, and falling limits", () => {
    for (const change of [{ limit: 0 }, { reaction: " " }, { stopsReuse: undefined }]) {
      const [first, ...rest] = committed.characteristics;
      const characteristics = [{ ...first, ...change }, ...rest];
      expect(() => validatePlan({ ...committed, characteristics })).toThrow(first.id);
    }
    for (const change of [{ warning: 0 }, { warning: 999 }, { title: "" }]) {
      const flow = structuredClone(committed.flow);
      Object.assign(flow["ci-runs"], change);
      expect(() => validatePlan({ ...committed, flow })).toThrow("ci-runs");
    }
  });

  it("looks back at most sixty days and forgets an answer from before", async () => {
    const early = { ...plan, start: hour(0) };
    expect(windowStart(early, new Date(hour(24 * 30)))).toBe(hour(0));
    expect(windowStart(early, new Date(hour(24 * 70)))).toBe(hour(24 * 10));
    const world = calm(2);
    world.comments = [
      {
        id: (ids += 1),
        user: { login: BOT },
        created_at: hour(-9),
        updated_at: hour(-9),
        body: "<!-- process-control-alarm:escaped-defects -->\n",
      },
    ];
    answer(world, "escaped-defects", hour(-8));
    const quiet = { ...plan, gateChanges: [] };
    expect((await measure(world, [], quiet)).chart("escaped-defects").value).toBe(0);
  });
});

describe("the workflow", () => {
  const source = parse(readText(".github/workflows/process-control.yml"));
  const { steps, permissions } = source.jobs.measure;
  const step = (name) => steps.find((entry) => entry.name === name);

  it("runs when the checks of a merge have finished, on a clock and by hand", () => {
    const { workflows, types, branches } = source.on.workflow_run;
    expect({ types, branches }).toEqual({ types: ["completed"], branches: ["dev"] });
    const names = ["codeql", "nightly-test-control"].map(
      (file) => parse(readText(`.github/workflows/${file}.yml`)).name,
    );
    expect(workflows).toEqual(names);
    expect(steps[0].with).toMatchObject({
      ref: "${{ github.event.repository.default_branch }}",
      "persist-credentials": false,
    });
    expect(source.jobs.measure.if).toBe(
      "github.event_name != 'workflow_run' || (github.event.workflow_run.head_repository.full_name == github.repository && github.event.workflow_run.event != 'pull_request')",
    );
    expect(JSON.stringify(steps)).not.toContain("workflow_run");
    expect(step("Measure and update the notice board")["timeout-minutes"]).toBeLessThan(
      source.jobs.measure["timeout-minutes"],
    );
    expect(source.on.schedule).toHaveLength(1);
    expect(source.on).toHaveProperty("workflow_dispatch");
    expect(source).not.toHaveProperty("concurrency");
    expect(source.jobs.measure.concurrency).toEqual({
      group: "process-control",
      "cancel-in-progress": false,
    });
    expect(permissions).toEqual({
      actions: "read",
      checks: "read",
      contents: "read",
      issues: "write",
      "pull-requests": "read",
    });
  });

  /** Runs a step's own shell with stub `node` and `gh`, so the YAML itself is what is proven. */
  function shell(name, { nodeExit = 0, board = "[]", page = "", args = [] }) {
    const directory = mkdtempSync(join(tmpdir(), "keiko-process-control-"));
    try {
      const bin = join(directory, "bin");
      mkdirSync(bin);
      const calls = join(directory, "calls");
      const stub = (tool, body) => {
        writeFileSync(join(bin, tool), `#!/bin/sh\n${body}\n`);
        chmodSync(join(bin, tool), 0o755);
      };
      stub("node", `echo "node $*" >> "${calls}"; exit ${String(nodeExit)}`);
      stub(
        "gh",
        `case "$*" in *POST*|*PATCH*) echo "$*" >> "${calls}";; *comments*) printf '%s' '${board}';; *) printf '%s' '${page}';; esac`,
      );
      const output = join(directory, "output");
      const result = spawnSync("bash", [...args, "-c", step(name).run], {
        cwd: root,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "o/r",
          RUN_URL: "https://example.invalid/runs/1",
          issue: step(name).env.issue,
          NOTICE_BOARD: "https://example.invalid/issues/1",
        },
      });
      const text = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
      const { status, stdout } = result;
      return { status, stdout, output: text(output), calls: text(calls) };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  // An alarm is a finding about the process: red would hide the real reds of the commit it stands on.
  it.skipIf(process.platform === "win32").each([
    [0, 0],
    [3, 0],
    [1, 1],
    [2, 2],
  ])("after exit code %i of the measurement the step ends with %i", (nodeExit, status) => {
    const result = shell("Measure and update the notice board", { nodeExit, args: ["-e"] });
    expect(result.status).toBe(status);
    expect(result.output).toBe(nodeExit === 0 ? "calm=yes\n" : "");
    expect(result.calls).toContain("report-process-control.mjs --publish");
    const title = "::warning title=Process control alarm::";
    const warnings = result.stdout.split("\n").filter((line) => line.startsWith(title));
    expect(warnings).toHaveLength(nodeExit === 3 ? 1 : 0);
    expect(warnings.every((line) => /https:\/\/example\.invalid\/issues\/1\b/u.test(line))).toBe(
      true,
    );
  });

  it("gives every step less time than the job, so a stalled one still raises the alarm", () => {
    const { steps, "timeout-minutes": whole } = source.jobs.measure;
    const limits = steps.map((entry) => entry["timeout-minutes"]);
    expect(limits.every((limit) => Number.isInteger(limit) && limit > 0)).toBe(true);
    expect(limits.reduce((sum, limit) => sum + limit, 0)).toBeLessThan(whole);
  });

  it("lets local proofs count only after a measurement without a stopping alarm", () => {
    const { measure: measuring, permit } = source.jobs;
    expect(measuring.outputs).toEqual({ calm: "${{ steps.measure.outputs.calm }}" });
    expect(step("Measure and update the notice board").id).toBe("measure");
    expect(permit.needs).toBe("measure");
    expect(permit.if).toBe("${{ needs.measure.outputs.calm == 'yes' }}");
    expect(permit.permissions).toEqual({});
    expect(JSON.stringify(source.jobs)).not.toContain("continue-on-error");
    // The lock names both jobs, so the document and the workflow must not drift apart.
    const lock = readText("docs/qa/process-control.md").split("### The lock on proof reuse")[1];
    expect(lock).toContain(`\`${permit.name}\``);
    expect(lock).toContain(`\`${measuring.name}\``);
    const board = `/issues/${String(committed.noticeBoardIssue)}`;
    expect(step("Measure and update the notice board").env.NOTICE_BOARD).toMatch(
      new RegExp(`${board}$`, "u"),
    );
  });

  it.skipIf(process.platform === "win32")(
    "raises one measurement alarm, and only when nothing was measured",
    () => {
      const name = "Raise an alarm when nothing was measured";
      expect(step(name).if).toBe("${{ failure() }}");
      // Last, because it sees only the failures of the steps before it.
      expect(source.jobs.measure.steps.at(-1).name).toBe(name);
      const raised = shell(name, {});
      expect(raised.status).toBe(0);
      expect(raised.calls).toContain(`issues/${String(committed.noticeBoardIssue)}/comments`);
      const [body, page] = raised.calls.split(" -f body=").slice(1);
      const comment = (text) => ({ id: 1, user: { login: BOT }, created_at: hour(1), body: text });
      expect(readBoard([comment(body)], new Set())).toMatchObject([
        { key: "measurement", resolved: false },
      ]);
      expect(page).toContain("**The newest measurement failed.** Everything below is older.");
      const board = JSON.stringify([comment("<!-- process-control-alarm:measurement -->")]);
      const [note] = page.split("https:");
      const older = `${note}https://example.invalid/runs/0`;
      for (const [old, rest] of [
        [`${older}\n\n## Open alarms\n\nNone.`, "\n\n## Open alarms\n\nNone."],
        // Edited by hand on the web page; and a page that was empty before the first failure.
        [`${older}\r\n\r\n## Open alarms\r\n\r\nNone.`, "\n\n## Open alarms\n\nNone."],
        [older, ""],
      ]) {
        const { calls: again } = shell(name, { board, page: old });
        expect(again).not.toContain("-X POST");
        expect(again).toContain(`-f body=${note}https://example.invalid/runs/1${rest} --silent`);
        expect(again).not.toMatch(/runs\/0|\n{3}/u);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "says on the page that the newest measurement failed, above the old state",
    () => {
      const page = "## Open alarms\n\nNone.";
      const { calls } = shell("Raise an alarm when nothing was measured", { page });
      const patched = calls.slice(calls.indexOf("-X PATCH"));
      expect(patched).toContain(`repos/o/r/issues/${String(committed.noticeBoardIssue)} `);
      expect(patched).toMatch(/newest measurement failed[^#]+runs\/1\n\n## Open alarms/u);
    },
  );

  it("can raise that alarm without a checkout", () => {
    const { run: script, env } = step("Raise an alarm when nothing was measured");
    expect(env.issue).toBe(String(committed.noticeBoardIssue));
    expect(script).not.toMatch(/docs\/|scripts\//u);
  });

  it("closes a measurement alarm with the next successful measurement", async () => {
    const world = calm();
    world.comments = [
      {
        id: (ids += 1),
        user: { login: BOT },
        created_at: hour(1),
        body: "<!-- process-control-alarm:measurement -->\n### Alarm\n",
      },
    ];
    expect(await measure(world)).toMatchObject({ code: 0, open: [] });
    expect(world.comments[0].body).toContain(":resolved -->");
  });
});
