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
import { URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { answeredAlarms, isOpen, readBoard } from "../lib/process-control-board.mjs";
import { PLAN_PATH, validatePlan, windowStart } from "../lib/process-control-plan.mjs";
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
  const [from, to] = url.searchParams.get("created").split("..").map(Date.parse);
  return runs.filter((entry) => {
    const created = Date.parse(entry.created_at);
    return created >= from && created <= to + 999;
  });
}

const runList = (runs) => ({ total_count: runs.length, workflow_runs: runs });

/** Records how one attempt of a run ended; `jobs` are the ones it failed with. */
function attempt(world, { id }, number, conclusion, jobs = defect) {
  world.attempts.set(`${String(id)}/${String(number)}`, { conclusion, jobs });
}

const jobList = ({ jobs, total = jobs.length }) => ({ total_count: total, jobs });

/** Path pattern to answer, in the order they are tried. */
const ROUTES = [
  [
    /\/actions\/runs\/(\d+\/)attempts\/(\d+)$/u,
    (world, _, [, id, n]) => world.attempts.get(id + n),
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
  [/\/releases$/u, (world) => world.releases],
  [/\/issues\/\d+\/comments$/u, (world) => world.comments],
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
  return "workflow_runs" in body ? { ...body, workflow_runs: cut(body.workflow_runs) } : body;
}

function writeTo(world, method, url, { body }) {
  world.writes.push(`${method} ${url.pathname}`);
  const comment = /\/issues\/comments\/(\d+)$/u.exec(url.pathname);
  if (comment !== null) world.comments.find(({ id }) => id === +comment[1]).body = body;
  else if (method === "POST") {
    world.comments.push({ id: (ids += 1), user: { login: BOT }, created_at: world.now, body });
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

async function measure(world, argv = ["--publish"], chosen = plan) {
  const lines = [];
  const code = await main([...argv, "--json"], {
    env: { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_ACTIONS: "true" },
    log: (line) => lines.push(line),
    fetch: github(world),
    now: new Date(world.now),
    plan: chosen,
  });
  const result = JSON.parse(lines[0]);
  const chart = (id) => result.charts.find((entry) => entry.id === id);
  return { code, ...result, chart, keys: result.alarms.map(({ key }) => key) };
}

const alarmComments = (world) => world.comments.filter(({ user }) => user.login === BOT);

function answer(world, key, at, association = "OWNER") {
  world.comments.push({
    id: (ids += 1),
    user: { login: "someone" },
    author_association: association,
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
      ["the job list is cut off", { jobs: shortage.jobs, total: 150 }],
      ["the steps are unknown", { jobs: [{ ...shortage.jobs[1], steps: null }] }],
    ])("stays red when %s", async (_, { jobs, total = jobs.length }) => {
      const world = calm(2);
      const push = run({ event: "push", conclusion: "failure", head_sha: "merge-1" });
      world.devRuns = [push];
      attempt(world, push, 1, "failure", jobs);
      world.attempts.get(`${String(push.id)}/1`).total = total;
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
    const [comment] = alarmComments(world);
    expect(comment.body).toContain("- #5: dev red at merge-5\n");
    expect(comment.body).toContain("**Reaction:** Start no further gate change.");
    expect(comment.body).toContain("Newest gate change: #1. Reuse. Way back: Undo it.");
    expect(world.issueBody).toContain(
      `- [\`escaped-defects\`](https://github.com/oscharko-dev/Keiko/issues/${String(ISSUE)}#issuecomment-${String(comment.id)})`,
    );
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
    answer(world, "escaped-defects", hour(41), "NONE");
    world.comments.push({
      id: (ids += 1),
      user: { login: "someone" },
      author_association: "OWNER",
      created_at: hour(41),
      body: "Handled: escaped-defects\nCause: x\nCountermeasure:",
    });
    const [alarm] = alarmComments(world);
    // The unfilled template, and a copy of the alarm that contains it.
    for (const body of [/```text\n([^`]+)```/u.exec(alarm.body)[1], alarm.body]) {
      world.comments.push({
        id: (ids += 1),
        user: { login: "someone" },
        author_association: "OWNER",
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
    const release = (tag, at) => ({ tag_name: tag, published_at: hour(at) });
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

describe("scheduled quality runs", () => {
  it("counts a cancelled run as missing and closes the alarm with the next finished one", async () => {
    const world = calm();
    world.monitors.set(plan.fullControl, [run({ event: "schedule", conclusion: "cancelled" })]);
    const missing = await measure(world);
    expect(missing).toMatchObject({ code: 3, open: ["missing-nightly-test-control"] });
    expect(alarmComments(world)[0].body).toContain("None of its last hundred runs finished.");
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
    world.reviewComments = [
      { pull_request_url: "https://api.github.com/repos/o/r/pulls/1" },
      { pull_request_url: "https://api.github.com/repos/o/r/pulls/1", in_reply_to_id: 1 },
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

describe("a measurement that fails", () => {
  const env = { GH_TOKEN: "t", GITHUB_ACTIONS: "true" };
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
      ["/codeql.yml/runs", {}, "codeql.yml without a run list"],
      ["/ci.yml/runs", { total_count: 1001, workflow_runs: [] }, "more than 1000 runs"],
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
    const byHand = { GH_TOKEN: "t" };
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
  it("ignores an alarm marker that the control did not write", () => {
    const forged = {
      id: 1,
      user: { login: "stranger" },
      author_association: "NONE",
      created_at: hour(1),
      body: "<!-- process-control-alarm:escaped-defects -->",
    };
    expect(readBoard([forged])).toEqual([]);
  });

  it("answers only the alarm it names, and only after it was raised", () => {
    const world = { comments: [], now: hour(2) };
    answer(world, "escaped-defects", hour(1));
    const alarm = (key) => ({
      id: (ids += 1),
      user: { login: BOT },
      created_at: hour(2),
      body: `<!-- process-control-alarm:${key} -->\n### Alarm`,
    });
    world.comments.push(alarm("escaped-defects"), alarm("unstable-tests"));
    answer(world, "unstable-tests", hour(3), "MEMBER");
    const board = readBoard(world.comments);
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
    expect(readBoard(world.comments).filter(isOpen)).toHaveLength(1);
  });
});

describe("the committed plan", () => {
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
    const stopping = ({ stopsReuse }) => stopsReuse;
    expect(committed.characteristics.filter(stopping).map(({ id }) => id)).toEqual([
      "escaped-defects",
    ]);
    expect(committed.monitors.filter(stopping).map(({ workflow }) => workflow)).toEqual([
      "nightly-test-control.yml",
    ]);
    expect(committed.monitors.map(({ workflow, maxHours }) => [workflow, maxHours])).toEqual([
      ["nightly-test-control.yml", 36],
      ["test-stability.yml", 36],
      ["e2e-extended.yml", 36],
      ["mutation-security.yml", 36],
      ["macos-native-boundary.yml", 36],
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
    ["a monitor without a limit", { monitors: [{ workflow: "a.yml", maxHours: 0 }] }],
    ["a gate change without the way back", { gateChanges: [{ at: hour(1), change: "x" }] }],
    ["a gate change without a time", { gateChanges: [{ change: "x", switchBack: "y" }] }],
  ])("refuses %s", (_, change) => {
    expect(() => validatePlan({ ...committed, ...change })).toThrow();
  });

  it("refuses a chart without a limit, a reaction or its effect on reuse, and falling limits", () => {
    for (const change of [{ limit: 0 }, { reaction: " " }, { stopsReuse: undefined }]) {
      const [first, ...rest] = committed.characteristics;
      const characteristics = [{ ...first, ...change }, ...rest];
      expect(() => validatePlan({ ...committed, characteristics })).toThrow(first.id);
    }
    const flow = structuredClone(committed.flow);
    flow["ci-runs"].warning = 0;
    expect(() => validatePlan({ ...committed, flow })).toThrow("ci-runs");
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
    const names = ["ci", "codeql", "portable-assets", "nightly-test-control"].map(
      (file) => parse(readText(`.github/workflows/${file}.yml`)).name,
    );
    expect(workflows).toEqual(names);
    expect(steps[0].with).toMatchObject({ ref: "dev", "persist-credentials": false });
    expect(JSON.stringify(source.jobs)).not.toContain("workflow_run");
    expect(step("Measure and update the notice board")["timeout-minutes"]).toBeLessThan(
      source.jobs.measure["timeout-minutes"],
    );
    expect(source.on.schedule).toHaveLength(1);
    expect(source.on).toHaveProperty("workflow_dispatch");
    expect(source.concurrency).toEqual({ group: "process-control", "cancel-in-progress": false });
    expect(permissions).toEqual({
      actions: "read",
      checks: "read",
      contents: "read",
      issues: "write",
      "pull-requests": "read",
    });
  });

  /** Runs a step's own shell with stub `node` and `gh`, so the YAML itself is what is proven. */
  function shell(name, { nodeExit = 0, board = "[]", args = [] }) {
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
      stub("gh", `case "$*" in *POST*) echo "$*" >> "${calls}";; *) printf '%s' '${board}';; esac`);
      const output = join(directory, "output");
      const result = spawnSync("bash", [...args, "-c", step(name).run], {
        cwd: root,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "o/r",
          RUN_URL: "https://example.invalid/runs/1",
        },
      });
      const text = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
      return { status: result.status, output: text(output), calls: text(calls) };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it.skipIf(process.platform === "win32").each([0, 1, 2, 3])(
    "keeps exit code %i of the measurement",
    (nodeExit) => {
      const result = shell("Measure and update the notice board", { nodeExit, args: ["-e"] });
      expect(result.status).toBe(nodeExit);
      expect(result.output).toBe(`code=${String(nodeExit)}\n`);
      expect(result.calls).toContain("report-process-control.mjs --publish");
    },
  );

  it.skipIf(process.platform === "win32")(
    "raises one measurement alarm, and only when nothing was measured",
    () => {
      const name = "Raise an alarm when nothing was measured";
      expect(step(name).if).toBe("${{ failure() && steps.measure.outputs.code != '3' }}");
      const raised = shell(name, {});
      expect(raised.status).toBe(0);
      expect(raised.calls).toContain(`issues/${String(committed.noticeBoardIssue)}/comments`);
      const body = raised.calls.slice(raised.calls.indexOf("body=") + 5);
      const comment = (text) => ({ id: 1, user: { login: BOT }, created_at: hour(1), body: text });
      expect(readBoard([comment(body)])).toMatchObject([{ key: "measurement", resolved: false }]);
      const board = JSON.stringify([comment("<!-- process-control-alarm:measurement -->")]);
      expect(shell(name, { board }).calls).toBe("");
    },
  );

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
