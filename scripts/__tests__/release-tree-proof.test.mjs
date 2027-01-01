import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { readGithub } from "../lib/github-api.mjs";
import {
  TREE_PROVEN_RELEASE_JOBS,
  runReleaseTreeProof,
  treeProvenReleaseJobs,
} from "../lib/release-tree-proof.mjs";

// Every success in this fixture was measured by the nightly run on the release commit.
const REPO = "oscharko-dev/Keiko";
const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const [CUSTOMER, BOUNDARY] = TREE_PROVEN_RELEASE_JOBS;

function ok(value) {
  return { status: 0, stdout: JSON.stringify(value), stderr: "" };
}

const FAILED = { status: 1, stdout: "", stderr: "HTTP 502" };

function check(entry, index, overrides = {}) {
  const runId = 900 + index;
  const jobId = 800 + index;
  return {
    app: { slug: "github-actions" },
    conclusion: "success",
    details_url: `https://github.com/${REPO}/actions/runs/${String(runId)}/job/${String(jobId)}`,
    head_sha: SHA,
    name: entry.nightlyCheck,
    status: "completed",
    ...overrides,
  };
}

function job(index, overrides = {}) {
  return {
    conclusion: "success",
    head_sha: SHA,
    name: TREE_PROVEN_RELEASE_JOBS[index].nightlyCheck,
    id: 800 + index,
    run_attempt: 1,
    run_id: 900 + index,
    status: "completed",
    ...overrides,
  };
}

function run(entry, index, overrides = {}) {
  return {
    event: "schedule",
    run_attempt: 1,
    head_branch: "dev",
    status: "completed",
    conclusion: "success",
    head_repository: { full_name: REPO },
    head_sha: SHA,
    id: 900 + index,
    path: entry.workflowPath,
    repository: { full_name: REPO },
    ...overrides,
  };
}

function firstPage() {
  const unrelated = Array.from({ length: 99 }, (_, i) => ({
    id: i + 1,
    name: "check " + String(i),
  }));
  return [check(BOUNDARY, 1), ...unrelated];
}

function fakeGithub({ checks, routes = {} } = {}) {
  const records = checks ?? TREE_PROVEN_RELEASE_JOBS.map((entry, index) => check(entry, index));
  const defaults = {};
  const prefix = `repos/${REPO}/commits/${SHA}/check-runs?filter=latest&per_page=100&page=`;
  // A full last page is followed by an empty one, even when total_count is exact.
  for (let cursor = 0; cursor <= records.length; cursor += 100) {
    defaults[prefix + String(cursor / 100 + 1)] = ok({
      check_runs: records.slice(cursor, cursor + 100),
      total_count: records.length,
    });
  }
  TREE_PROVEN_RELEASE_JOBS.forEach((entry, index) => {
    defaults[`repos/${REPO}/actions/jobs/${String(800 + index)}`] = ok(job(index));
    defaults[`repos/${REPO}/actions/runs/${String(900 + index)}`] = ok(run(entry, index));
  });
  const all = { ...defaults, ...routes };
  return (args) => {
    if (args.includes("--method")) throw new Error(`unexpected write: ${args.join(" ")}`);
    return all[args.at(-1)] ?? { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
  };
}

function proven(runGh) {
  return [...treeProvenReleaseJobs({ runGh, repository: REPO, sha: SHA })];
}

describe("release qualifications proven on the publication commit", () => {
  it.each(TREE_PROVEN_RELEASE_JOBS)(
    "matches a check name that $workflowPath really reports",
    ({ nightlyCheck, workflowPath }) => {
      const workflow = parse(
        readFileSync(join(import.meta.dirname, "../..", workflowPath), "utf8"),
      );

      expect(Object.values(workflow.jobs).map((entry) => entry.name)).toContain(nightlyCheck);
    },
  );

  it("binds the publishing checks to the same job names as the nightly proof", () => {
    const { jobs } = parse(readFileSync(".github/workflows/release.yml", "utf8"));
    expect(TREE_PROVEN_RELEASE_JOBS.map(({ releaseJob }) => releaseJob)).toEqual([
      jobs["qualify-customer-shape"].name,
      [jobs["native-boundary"].name, BOUNDARY.nightlyCheck].join(" / "),
    ]);
  });

  it("reuses green nightly qualifications from each committed workflow", () => {
    expect(proven(fakeGithub())).toStrictEqual([CUSTOMER.releaseJob, BOUNDARY.releaseJob]);
  });

  it.each([
    ["a stale check from another commit", { head_sha: HEAD }],
    ["a failed check", { conclusion: "failure" }],
    ["a running check", { status: "in_progress", conclusion: null }],
    ["a check from another app", { app: { slug: "some-app" } }],
    ["a check without a job link", { details_url: "https://example.com/" }],
    ["a check on another head", { head_sha: "d".repeat(40) }],
  ])("proves nothing with %s", (_label, overrides) => {
    const checks = [check(CUSTOMER, 0, overrides), check(BOUNDARY, 1)];
    expect(proven(fakeGithub({ checks }))).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it("finds the second qualification after a full page of checks", () => {
    const checks = [...firstPage(), check(CUSTOMER, 0)];
    expect(proven(fakeGithub({ checks }))).toStrictEqual([
      CUSTOMER.releaseJob,
      BOUNDARY.releaseJob,
    ]);
  });

  it("refuses a second occurrence on the next page even when both were successful", () => {
    const checks = [...firstPage(), check(CUSTOMER, 0), check(BOUNDARY, 1)];
    expect(proven(fakeGithub({ checks }))).toStrictEqual([CUSTOMER.releaseJob]);
  });

  it("proves nothing for an ambiguous check name", () => {
    const checks = [check(CUSTOMER, 0), check(CUSTOMER, 0), check(BOUNDARY, 1)];
    expect(proven(fakeGithub({ checks }))).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it.each([
    ["another workflow", { path: ".github/workflows/ci.yml" }],
    ["a workflow at another ref", { path: `${CUSTOMER.workflowPath}@refs/heads/x` }],
    ["a pull request", { event: "pull_request" }],
    ["a manual run", { event: "workflow_dispatch" }],
    ["a different branch", { head_branch: "release/1.12" }],
    ["a red nightly run", { conclusion: "failure" }],
    ["an incomplete nightly run", { status: "in_progress" }],
    ["a push run", { event: "push" }],
    ["a fork head", { head_repository: { full_name: "someone/Keiko" } }],
    ["another head", { head_sha: "d".repeat(40) }],
  ])("refuses a check whose run is %s", (_label, overrides) => {
    const routes = { [`repos/${REPO}/actions/runs/900`]: ok(run(CUSTOMER, 0, overrides)) };
    expect(proven(fakeGithub({ routes }))).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it.each([
    ["a renamed job", { name: "Other qualification" }],
    ["a job from a different attempt", { run_attempt: 2 }],
    ["a different job", { id: 802 }],
    ["a skipped job", { conclusion: "skipped" }],
    ["a failed job", { conclusion: "failure" }],
    ["a job of another run", { run_id: 901 }],
    ["a job on another head", { head_sha: "d".repeat(40) }],
  ])("refuses %s", (_label, overrides) => {
    const routes = { [`repos/${REPO}/actions/jobs/800`]: ok(job(0, overrides)) };
    expect(proven(fakeGithub({ routes }))).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it.each([HEAD, "d".repeat(40)])(
    "rejects a green native boundary on %s even for the same tree",
    (head) => {
      const checks = [check(CUSTOMER, 0), check(BOUNDARY, 1, { head_sha: head })];
      expect(proven(fakeGithub({ checks }))).toEqual([CUSTOMER.releaseJob]);
    },
  );

  it("falls back on both jobs if the release inventory is incomplete or unreadable", () => {
    const page = `repos/${REPO}/commits/${SHA}/check-runs?filter=latest&per_page=100&page=1`;
    const list = [check(CUSTOMER, 0), check(BOUNDARY, 1)];
    for (const result of [
      FAILED,
      ok({
        total_count: 101,
        check_runs: [...list, ...Array.from({ length: 98 }, () => ({ name: "gate" }))],
      }),
      ok({ check_runs: false }),
      ok({ total_count: 0, check_runs: [] }),
    ]) {
      expect(proven(fakeGithub({ routes: { [page]: result } }))).toStrictEqual([]);
    }
    for (const path of ["actions/jobs/800", "actions/runs/900"]) {
      expect(
        proven(fakeGithub({ routes: { ["repos/" + REPO + "/" + path]: FAILED } })),
      ).toStrictEqual([BOUNDARY.releaseJob]);
    }
  });

  it("binds nightly jobs across a complete inventory without consulting pull requests", () => {
    const prefix = `repos/${REPO}/commits/${SHA}/check-runs?filter=latest&per_page=100&page=`;
    const first = Array.from({ length: 99 }, (_, index) => ({ name: `other ${String(index)}` }));
    const routes = {
      [prefix + "1"]: ok({ total_count: 101, check_runs: [check(CUSTOMER, 0), ...first] }),
      [prefix + "2"]: ok({ total_count: 101, check_runs: [check(BOUNDARY, 1)] }),
    };
    const read = fakeGithub({ routes });
    const paths = [];
    const jobs = proven((args) => {
      const path = args.at(-1);
      paths.push(path);
      return read(args);
    });
    expect(jobs).toStrictEqual([CUSTOMER.releaseJob, BOUNDARY.releaseJob]);
    expect(paths.slice(0, 2)).toEqual([prefix + "1", prefix + "2"]);
    expect(paths.some((path) => path.includes("/pulls"))).toBe(false);
  });

  it.each([404, 502])("remeasures the affected job after HTTP %i on either lookup", (status) => {
    for (const path of ["actions/jobs/800", "actions/runs/900"]) {
      const routes = {
        [`repos/${REPO}/${path}`]: { status: 1, stdout: "", stderr: `HTTP ${String(status)}` },
      };
      expect(proven(fakeGithub({ routes }))).toStrictEqual([BOUNDARY.releaseJob]);
    }
  });

  it("rechecks the actual job conclusions on every publisher read", () => {
    const routes = {};
    const reader = fakeGithub();
    const publish = (args) => routes[args.at(-1)] ?? reader(args);
    expect(proven(publish)).toEqual([CUSTOMER.releaseJob, BOUNDARY.releaseJob]);
    routes[`repos/${REPO}/actions/jobs/801`] = ok(job(1, { conclusion: "failure" }));
    expect(proven(publish)).toEqual([CUSTOMER.releaseJob]);
  });

  it.each(TREE_PROVEN_RELEASE_JOBS)(
    "keeps $releaseJob live on empty or unreadable inputs",
    (entry) => {
      expect(proven(fakeGithub({ checks: [] }))).not.toContain(entry.releaseJob);
      expect(proven(() => FAILED)).not.toContain(entry.releaseJob);
    },
  );
  it.each([
    [101, 101, 1],
    [undefined, undefined, 1],
    [101, 102, 100],
    [102, 102, 100],
  ])("rejects incomplete or changing page counts %s to %s after %i checks", (first, last, size) => {
    const prefix = `repos/${REPO}/commits/${SHA}/check-runs?filter=latest&per_page=100&page=`;
    const records = Array.from({ length: size }, (_, i) => ({
      id: i + 1,
      name: "check " + String(i),
    }));
    records[0] = check(BOUNDARY, 1);
    const routes = {
      [prefix + "1"]: ok({ total_count: first, check_runs: records }),
      [prefix + "2"]: ok({ total_count: last, check_runs: [check(CUSTOMER, 0)] }),
    };
    expect(proven(fakeGithub({ routes }))).toEqual([]);
  });

  it.each([
    [404, { kind: "missing" }],
    [502, { kind: "error", reason: "HTTP 502" }],
  ])("recognises HTTP %i and discards a partial listing", (status, outcome) => {
    const path = `repos/${REPO}/commits/${SHA}/check-runs?filter=latest&per_page=100&page=2`;
    const unavailable = { ...FAILED, stderr: `gh: HTTP ${String(status)}` };
    const read = fakeGithub({
      checks: [...firstPage(), check(CUSTOMER, 0)],
      routes: { [path]: unavailable },
    });
    expect(readGithub(read, path)).toStrictEqual(outcome);
    expect(proven(read)).toStrictEqual([]);
  });

  it("keeps the native boundary live when the tag commit has only a green PR check", () => {
    const routes = {
      [`repos/${REPO}/actions/runs/901`]: ok(run(BOUNDARY, 1, { event: "pull_request" })),
    };
    expect(proven(fakeGithub({ routes }))).toEqual([CUSTOMER.releaseJob]);
  });

  // #4850: even a later PR that names this exact commit cannot replace a nightly.
  // Its position in a long list of associated pulls must have no bearing on the proof.
  it("ignores later pull requests beyond the first hundred on the same commit", () => {
    const pulls = Array.from({ length: 101 }, (_, index) => ({ number: index + 1 }));
    const checks = [check(CUSTOMER, 0), check(BOUNDARY, 1, { pull_requests: pulls })];
    const routes = {
      [`repos/${REPO}/actions/runs/901`]: ok(
        run(BOUNDARY, 1, { event: "pull_request", pull_requests: pulls.slice(100) }),
      ),
    };
    const read = fakeGithub({ checks, routes });
    const requested = [];
    const result = proven((args) => {
      requested.push(args.at(-1));
      return read(args);
    });

    expect(result).toStrictEqual([CUSTOMER.releaseJob]);
    expect(requested).toContain(`repos/${REPO}/actions/runs/901`);
    expect(requested.some((path) => path.includes("/pulls"))).toBe(false);
  });

  it("writes one output per qualification for the release workflow", () => {
    const env = { GITHUB_REPOSITORY: REPO, GITHUB_SHA: SHA };
    expect(runReleaseTreeProof({ env, runGh: fakeGithub() }).outputs).toBe(
      "customer-shape=proven\nnative-boundary=proven\n",
    );
    const none = fakeGithub({ checks: [] });
    expect(runReleaseTreeProof({ env, runGh: none })).toStrictEqual({
      line: `Release tree proof: no nightly proof binds to ${SHA}; every qualification runs.`,
      outputs: "customer-shape=run\nnative-boundary=run\n",
    });
    expect(() => runReleaseTreeProof({ env: { GITHUB_SHA: SHA }, runGh: none })).toThrow(
      "GITHUB_REPOSITORY and GITHUB_SHA must name the release commit.",
    );
  });
});
