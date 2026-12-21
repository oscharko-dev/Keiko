import { describe, expect, it } from "vitest";

import {
  TREE_PROVEN_RELEASE_JOBS,
  runReleaseTreeProof,
  secureReadTargetsForTag,
  treeProvenReleaseJobs,
} from "../lib/release-tree-proof.mjs";

// #4804: 1.5.17 lost three publish attempts because GitHub assigned no macOS arm64 runner to the
// customer-shape and native-boundary jobs, which the pull request had already passed on the same tree.

const REPO = "oscharko-dev/Keiko";
const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const TREE = "c".repeat(40);
const BASE = "b0".repeat(20);
const [CUSTOMER, BOUNDARY] = TREE_PROVEN_RELEASE_JOBS;
const CI_PATH = ".github/workflows/ci.yml";
const RUN_LIST = `repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${HEAD}&event=pull_request&status=success&per_page=20`;

function ok(value) {
  return { status: 0, stdout: JSON.stringify(value), stderr: "" };
}

const FAILED = { status: 1, stdout: "", stderr: "HTTP 502" };

function check(entry, index, overrides = {}) {
  const runId = 900 + index;
  const jobId = 800 + index;
  return {
    app: { id: 15368 },
    completed_at: "2026-12-21T13:02:00Z",
    conclusion: "success",
    details_url: `https://github.com/${REPO}/actions/runs/${String(runId)}/job/${String(jobId)}`,
    head_sha: HEAD,
    id: jobId,
    name: entry.pullRequestCheck,
    status: "completed",
    ...overrides,
  };
}

function job(index, overrides = {}) {
  return {
    conclusion: "success",
    completed_at: "2026-12-21T13:02:00Z",
    head_sha: HEAD,
    run_id: 900 + index,
    status: "completed",
    ...overrides,
  };
}

function run(index, overrides = {}) {
  return {
    event: "pull_request",
    head_repository: { full_name: REPO },
    head_sha: HEAD,
    id: 900 + index,
    path: CI_PATH,
    repository: { full_name: REPO },
    ...overrides,
  };
}

function nameReceipt(runId, name) {
  return [
    `repos/${REPO}/actions/runs/${runId}/artifacts?name=${name}&per_page=100`,
    ok({ total_count: 1, artifacts: [{ name, expired: false, workflow_run: { id: runId } }] }),
  ];
}

function fakeGithub({ checks, routes = {} } = {}) {
  const defaults = {
    [RUN_LIST]: ok({ workflow_runs: [] }),
    [`repos/${REPO}/commits/${SHA}`]: ok({
      commit: { tree: { sha: TREE } },
      parents: [{ sha: BASE }],
    }),
    [`repos/${REPO}/commits/${HEAD}`]: ok({ commit: { tree: { sha: TREE } } }),
    [`repos/${REPO}/commits/${SHA}/pulls?per_page=100`]: ok([
      {
        number: 31,
        head: { sha: HEAD },
        base: { ref: "dev", sha: BASE, repo: { full_name: REPO } },
        merged_at: "2026-12-21T13:03:56Z",
        merge_commit_sha: SHA,
      },
    ]),
    [`repos/${REPO}/commits/${HEAD}/check-runs?filter=latest&per_page=100&page=1`]: ok({
      check_runs: checks ?? TREE_PROVEN_RELEASE_JOBS.map((entry, index) => check(entry, index)),
    }),
  };
  TREE_PROVEN_RELEASE_JOBS.forEach((entry, index) => {
    defaults[`repos/${REPO}/actions/jobs/${String(800 + index)}`] = ok(job(index));
    const artifactName = `${entry.receiptWorkflow}-candidate-${TREE}-base-${BASE}`;
    const runId = 900 + index;
    defaults[`repos/${REPO}/actions/runs/${runId}`] = ok(run(index));
    Object.assign(
      defaults,
      Object.fromEntries([
        nameReceipt(runId, artifactName),
        nameReceipt(runId, `ci-candidate-tree-${TREE}-base-${BASE}`),
      ]),
    );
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

describe("release qualifications proven by the pull request on the same tree", () => {
  it("reuses both macOS proofs bound to the committed pull-request workflows", () => {
    expect(proven(fakeGithub())).toStrictEqual([CUSTOMER.releaseJob, BOUNDARY.releaseJob]);
  });

  it.each([
    ["a failed check", { conclusion: "failure" }],
    ["a running check", { status: "in_progress", conclusion: null }],
    ["a check completed after merge", { completed_at: "2026-12-21T13:05:00Z" }],
    ["a check from another app", { app: { slug: "some-app" } }],
    ["a check without a job link", { details_url: "https://example.com/" }],
    ["a check on another head", { head_sha: "d".repeat(40) }],
  ])("proves nothing with %s", (_label, overrides) => {
    const checks = [check(CUSTOMER, 0, overrides), check(BOUNDARY, 1)];
    expect(proven(fakeGithub({ checks }))).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it("uses the newest of two same-app CI checks with that name", () => {
    const checks = [check(CUSTOMER, 0), check(CUSTOMER, 1), check(BOUNDARY, 1)];
    const receipt = `${CUSTOMER.receiptWorkflow}-candidate-${TREE}-base-${BASE}`;
    const routes = Object.fromEntries([nameReceipt(901, receipt)]);
    expect(proven(fakeGithub({ checks, routes }))).toStrictEqual([
      CUSTOMER.releaseJob,
      BOUNDARY.releaseJob,
    ]);
    checks[1].conclusion = "failure";
    expect(proven(fakeGithub({ checks, routes }))).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it.each([
    ["another workflow", { path: ".github/workflows/workflow-hygiene.yml" }],
    ["a workflow at another ref", { path: `${CI_PATH}@refs/heads/x` }],
    ["a push run", { event: "push" }],
    ["a fork head", { head_repository: { full_name: "someone/Keiko" } }],
    ["another head", { head_sha: "d".repeat(40) }],
  ])("refuses a check whose run is %s", (_label, overrides) => {
    const routes = { [`repos/${REPO}/actions/runs/900`]: ok(run(0, overrides)) };
    expect(proven(fakeGithub({ routes }))).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it.each([
    ["a failed job", { conclusion: "failure" }],
    ["a job of another run", { run_id: 901 }],
    ["a job on another head", { head_sha: "d".repeat(40) }],
  ])("refuses %s", (_label, overrides) => {
    const routes = { [`repos/${REPO}/actions/jobs/800`]: ok(job(0, overrides)) };
    expect(proven(fakeGithub({ routes }))).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it("requires the candidate receipt, even with a green check on the identical PR head", () => {
    const receipt = `repos/${REPO}/actions/runs/900/artifacts?name=coding-workbench-customer-shape-candidate-${TREE}-base-${BASE}&per_page=100`;
    expect(
      proven(fakeGithub({ routes: { [receipt]: ok({ total_count: 0, artifacts: [] }) } })),
    ).toStrictEqual([BOUNDARY.releaseJob]);
  });

  it("keeps unproved platforms in the tag matrix and reuses a complete native source proof", () => {
    const ciRun = 902;
    const proof = {
      ...check({ pullRequestCheck: "Cross-platform smoke (windows-latest)" }, 2, {
        id: 21,
        app: { id: 15368 },
        completed_at: "2026-12-21T13:02:00Z",
      }),
      details_url: `https://github.com/${REPO}/actions/runs/${ciRun}/job/802`,
    };
    const ciName = `ci-candidate-tree-${TREE}-base-${BASE}`;
    const protocolName = `secure-read-protocol-windows-x64-${TREE}`;
    const artifact = (name) =>
      ok({ total_count: 1, artifacts: [{ name, expired: false, workflow_run: { id: ciRun } }] });
    const routes = {
      [`repos/${REPO}/actions/runs/${ciRun}`]: ok(run(2)),
      [`repos/${REPO}/actions/jobs/802`]: ok(job(2)),
      [`repos/${REPO}/actions/runs/${ciRun}/artifacts?name=${ciName}&per_page=100`]:
        artifact(ciName),
      [`repos/${REPO}/actions/runs/${ciRun}/artifacts?name=${protocolName}&per_page=100`]:
        artifact(protocolName),
    };
    const runGh = fakeGithub({ checks: [proof], routes });
    const read = (path) => JSON.parse(runGh(["api", path]).stdout);
    expect(
      secureReadTargetsForTag({ repository: REPO, sha: SHA, read }).map(
        ({ platform_target }) => platform_target,
      ),
    ).toEqual(["macos-arm64", "macos-x64"]);
  });

  it("recovers native and customer receipts when an edit lists only the skipped caller", () => {
    const ciRun = 900;
    const nativeCheck = "Cross-platform smoke (windows-latest)";
    const artifactRoute = (name) => [
      `repos/${REPO}/actions/runs/${ciRun}/artifacts?name=${name}&per_page=100`,
      ok({ total_count: 1, artifacts: [{ name, expired: false, workflow_run: { id: ciRun } }] }),
    ];
    const checks = [
      check({ pullRequestCheck: "Prove PR customer shape" }, 2, { conclusion: "skipped" }),
    ];
    const routes = {
      [RUN_LIST]: ok({ workflow_runs: [run(0, { conclusion: "success" })] }),
      [`repos/${REPO}/actions/runs/${ciRun}/jobs?per_page=100`]: ok({
        jobs: [job(0, { name: CUSTOMER.pullRequestCheck }), job(0, { name: nativeCheck })],
      }),
      ...Object.fromEntries([
        artifactRoute(`ci-candidate-tree-${TREE}-base-${BASE}`),
        artifactRoute(`secure-read-protocol-windows-x64-${TREE}`),
        [
          `repos/${REPO}/actions/runs/${ciRun}/artifacts?name=secure-read-protocol-macos-arm64-${TREE}&per_page=100`,
          ok({ total_count: 0, artifacts: [] }),
        ],
        [
          `repos/${REPO}/actions/runs/${ciRun}/artifacts?name=secure-read-protocol-macos-x64-${TREE}&per_page=100`,
          ok({ total_count: 0, artifacts: [] }),
        ],
      ]),
    };
    const runGh = fakeGithub({ checks, routes });
    expect(proven(runGh)).toEqual([CUSTOMER.releaseJob]);
    const read = (path) => JSON.parse(runGh(["api", path]).stdout);
    expect(
      secureReadTargetsForTag({ repository: REPO, sha: SHA, read }).map(
        ({ platform_target }) => platform_target,
      ),
    ).toEqual(["macos-arm64", "macos-x64"]);
  });

  it("proves nothing when the tree differs or any read fails", () => {
    const differentTree = {
      [`repos/${REPO}/commits/${HEAD}`]: ok({ commit: { tree: { sha: "e".repeat(40) } } }),
    };
    expect(proven(fakeGithub({ routes: differentTree }))).toStrictEqual([]);
    for (const path of [
      `repos/${REPO}/commits/${SHA}/pulls?per_page=100`,
      `repos/${REPO}/actions/jobs/800`,
      `repos/${REPO}/actions/runs/900`,
    ]) {
      expect(proven(fakeGithub({ routes: { [path]: FAILED } }))).not.toContain(CUSTOMER.releaseJob);
    }
  });

  it("writes one output per qualification for the release workflow", () => {
    const env = { GITHUB_REPOSITORY: REPO, GITHUB_SHA: SHA };
    expect(runReleaseTreeProof({ env, runGh: fakeGithub() }).outputs).toBe(
      "customer-shape=proven\nnative-boundary=proven\n",
    );
    const none = fakeGithub({ checks: [] });
    expect(runReleaseTreeProof({ env, runGh: none })).toStrictEqual({
      line: `Release tree proof: no pull-request proof binds to ${SHA}; every qualification runs.`,
      outputs: "customer-shape=run\nnative-boundary=run\n",
    });
    expect(() => runReleaseTreeProof({ env: { GITHUB_SHA: SHA }, runGh: none })).toThrow(
      "GITHUB_REPOSITORY and GITHUB_SHA must name the release commit.",
    );
  });
});
