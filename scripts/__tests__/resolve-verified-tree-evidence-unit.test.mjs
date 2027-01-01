import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  api,
  candidateProvedEveryReusedJob,
  runProvedHotfixLane,
  MAC_PROOF_JOB,
  MAC_SMOKE_JOB,
  PLAN_CHECKS_JOB_NAME,
  MAC_PROOF_STEP,
  provenGates,
  provenLegs,
  publish,
  newestConclusions,
  proofOf,
  REUSABLE_GATES,
  REUSED_JOB_NAMES,
  REUSED_JOB_PREFIXES,
  requireEnv,
  resolveEvidence,
  resolveGreenPullRequestRun,
  resolveMergedPullRequest,
  resolveTreeSha,
} from "../resolve-verified-tree-evidence.mjs";
import { parse } from "yaml";

import { HOTFIX_LANE_JOB_NAME, HOTFIX_SKIPPED_JOB_NAMES } from "../lib/hotfix-lane.mjs";

// ADR-0178. This resolver decides whether a required matrix runs at all, so every path that can
// answer "reuse" must be exercised directly rather than through a subprocess: a subprocess proves
// the happy path but leaves the refusals — the half that keeps the gate closed — unmeasured.
//
// Each test below drives one refusal. Together they are the claim the ADR makes: exactly one
// success path, and everything else runs the full matrix.

// The steps of a job as a hosted runner reports them: none of them asked for a Mac proof.
const HOSTED_STEPS = [{ name: "compile", conclusion: "success" }];
const TOKEN = "test-token";
const REPO = "owner/repo";
const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const TREE = "c".repeat(40);
const PULL = { number: 1, headSha: HEAD, base: "dev" };

/** A fetch stub that answers by URL substring, and records what it was asked. */
function stubFetch(routes) {
  const calls = [];
  const fetch = vi.fn(async (url) => {
    calls.push(String(url));
    for (const [needle, response] of Object.entries(routes)) {
      if (String(url).includes(needle)) {
        if (response instanceof Error) throw response;
        const { status = 200, body } = response;
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => body,
        };
      }
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  globalThis.fetch = fetch;
  return calls;
}

describe("requireEnv", () => {
  it("returns a set value and refuses an absent or blank one", () => {
    process.env.KEIKO_TEST_VALUE = " present ";
    expect(requireEnv("KEIKO_TEST_VALUE")).toBe("present");
    delete process.env.KEIKO_TEST_VALUE;
    expect(() => requireEnv("KEIKO_TEST_VALUE")).toThrow(/missing required/u);
    process.env.KEIKO_TEST_VALUE = "   ";
    expect(() => requireEnv("KEIKO_TEST_VALUE")).toThrow(/missing required/u);
    delete process.env.KEIKO_TEST_VALUE;
  });
});

describe("api", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses a successful body and sends the bearer token", async () => {
    const calls = stubFetch({ "/repos/": { body: { ok: true } } });
    await expect(api("/repos/x", TOKEN)).resolves.toEqual({ ok: true });
    expect(calls[0]).toContain("/repos/x");
  });

  it.each([401, 403, 404, 429])("throws on status %i without a second read", async (status) => {
    stubFetch({ "/repos/": { status, body: {} } });
    const wait = vi.fn();
    await expect(api("/repos/x", TOKEN, wait)).rejects.toThrow(String(status));
    expect(wait).not.toHaveBeenCalled();
  });

  const lost = { ok: false, status: 502, json: async () => ({}) };
  const answer = { ok: true, status: 200, json: async () => "answer" };

  it.each([
    ["a server error", async () => lost],
    ["a lost connection", async () => Promise.reject(new Error("socket hang up"))],
    [
      "a broken body",
      async () => ({ ...answer, json: async () => Promise.reject(new Error("terminated")) }),
    ],
  ])("reads again after %s", async (_label, failure) => {
    const wait = vi.fn();
    globalThis.fetch = vi.fn().mockImplementationOnce(failure).mockImplementationOnce(failure);
    globalThis.fetch.mockResolvedValue(answer);
    await expect(api("/repos/x", TOKEN, wait)).resolves.toBe("answer");
    expect(wait.mock.calls).toEqual([[2000], [5000]]);
  });

  it("fails closed when no read is answered", async () => {
    const wait = vi.fn();
    globalThis.fetch = vi.fn(async () => lost);
    await expect(api("/repos/x", TOKEN, wait)).rejects.toThrow(/502/u);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    globalThis.fetch = vi.fn(async () => Promise.reject(new Error("socket hang up")));
    await expect(api("/repos/x", TOKEN, wait)).rejects.toThrow(/socket hang up/u);
  });
});

describe("resolveTreeSha", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("reads a well-formed tree sha", async () => {
    stubFetch({ "/commits/": { body: { commit: { tree: { sha: TREE } } } } });
    await expect(resolveTreeSha(REPO, SHA, TOKEN)).resolves.toBe(TREE);
  });

  it.each([
    ["a missing tree", { commit: {} }],
    ["a non-string sha", { commit: { tree: { sha: 7 } } }],
    ["a malformed sha", { commit: { tree: { sha: "not-a-sha" } } }],
  ])("throws on %s rather than returning something unusable", async (_label, body) => {
    stubFetch({ "/commits/": { body } });
    await expect(resolveTreeSha(REPO, SHA, TOKEN)).rejects.toThrow(/tree sha/u);
  });
});

describe("resolveMergedPullRequest", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const merged = {
    number: 1,
    merged_at: "2026-09-20T00:00:00Z",
    merge_commit_sha: SHA,
    head: { sha: HEAD },
    base: { ref: "dev" },
  };

  it("accepts the pull request whose merge commit is exactly this commit", async () => {
    stubFetch({ "/pulls": { body: [merged] } });
    await expect(resolveMergedPullRequest(REPO, SHA, TOKEN)).resolves.toEqual({
      ...PULL,
    });
  });

  it.each([
    ["the payload is not a list", {}],
    ["no candidate matches", []],
    [
      "the pull request merely CONTAINS the commit",
      [{ ...merged, merge_commit_sha: "d".repeat(40) }],
    ],
    ["the pull request is not merged", [{ ...merged, merged_at: null }]],
  ])("returns null when %s", async (_label, body) => {
    stubFetch({ "/pulls": { body } });
    await expect(resolveMergedPullRequest(REPO, SHA, TOKEN)).resolves.toBeNull();
  });
});

/** Every job a full pull-request run reports, as `[name, conclusion]` records. */
const FULL_RUN_JOBS = [
  ...REUSED_JOB_NAMES,
  ...REUSED_JOB_PREFIXES.map((prefix) => `${prefix} (ubuntu-latest)`),
].map((name) => ({ name, conclusion: "success", steps: HOSTED_STEPS }));

describe("candidateProvedEveryReusedJob", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const everyJob = [
    "Semantic duplication",
    "Core quality",
    "Repository lint (1/2)",
    "Repository lint (2/2)",
    "SonarJS rules after a rule engine change",
    "Coverage suite (keiko-ui)",
    "Coverage and SonarCloud",
    "Build, scan, SBOM, smoke",
    "Coverage shard (packages 1/6)",
    "Coverage shard (packages 2/6)",
    "Coverage shard (packages 3/6)",
    "Coverage shard (packages 4/6)",
    "Coverage shard (packages 5/6)",
    "Coverage shard (packages 6/6)",
    "Portable secure-read smoke (linux-x64)",
    "Portable secure-read smoke (windows-x64)",
    "Portable secure-read smoke (macos-arm64)",
    "Firefox smoke (shard 1/2)",
    "Firefox smoke (shard 2/2)",
    "WebKit smoke (shard 1/2)",
    "WebKit smoke (shard 2/2)",
    "ui",
    "ui journeys",
    "Cross-platform smoke (ubuntu-latest)",
    "Coverage shard (scripts 1/3)",
    "Coverage shard (scripts 2/3)",
    "Coverage shard (scripts 3/3)",
  ].map((name) => ({ name, conclusion: "success", steps: HOSTED_STEPS }));

  // A planned run reduces steps and matrix legs inside jobs that still conclude `success`.
  it("lends nothing from a run that had a base plan", async () => {
    const planned = [...everyJob, { name: PLAN_CHECKS_JOB_NAME, conclusion: "success" }];
    stubFetch({ "/jobs": { body: { jobs: planned } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(false);
    const proof = proofOf(new Map(planned.map(({ name, conclusion }) => [name, conclusion])));
    expect(proof.gates).toEqual([]);
    expect(proof.legs).toEqual({});
    const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    expect(workflow.jobs["plan-checks"].name).toBe(PLAN_CHECKS_JOB_NAME);
  });

  it("still lends from a run whose plan job was skipped", async () => {
    const unplanned = [...everyJob, { name: PLAN_CHECKS_JOB_NAME, conclusion: "skipped" }];
    stubFetch({ "/jobs": { body: { jobs: unplanned } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(true);
  });

  it("accepts a regular PR with three hosted portable proofs and no Intel leg", async () => {
    stubFetch({ "/jobs": { body: { jobs: everyJob } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(true);
    const proof = proofOf(new Map(everyJob.map(({ name, conclusion }) => [name, conclusion])));
    const lent = provenGates(proof, true);
    expect(lent).toContain(",portable-secure-read,");
    expect(lent).not.toContain("portable-secure-read/macos-x64");
    expect(proof.unproven).toEqual([]);
  });

  it("accepts a candidate that executed every reused job", async () => {
    stubFetch({ "/jobs": { body: { jobs: everyJob } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(true);
  });

  it("reuses proven checks on dev while independently requiring complete coverage evidence", async () => {
    const jobs = everyJob.filter(
      ({ name }) =>
        !name.startsWith("Coverage shard (scripts ") && name !== "Coverage suite (keiko-ui)",
    );
    const artifact = { name: "ci-skipped-tests-v1", workflow_run: { id: 1 }, expired: false };
    const accepted = { "/artifacts": { body: { artifacts: [artifact] } } };
    stubFetch({ "/jobs": { body: { jobs } }, ...accepted });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(true);
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);

    stubFetch({ "/jobs": { body: { jobs } }, "/artifacts": { body: { artifacts: [] } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(false);
    stubFetch({
      "/jobs": { body: { jobs: jobs.filter(({ name }) => name !== "ui") } },
      ...accepted,
    });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(false);
  });

  it("refuses a candidate that SKIPPED one of them", async () => {
    const skipped = everyJob.map((job) =>
      job.name === "ui" ? { ...job, conclusion: "skipped" } : job,
    );
    stubFetch({ "/jobs": { body: { jobs: skipped } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
  });

  it("refuses a candidate missing a matrix-suffixed job entirely", async () => {
    const withoutMatrix = everyJob.filter((job) => !job.name.startsWith("Cross-platform smoke"));
    stubFetch({ "/jobs": { body: { jobs: withoutMatrix } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
  });

  it.each([
    ["packages", 1, 6],
    ["packages", 2, 6],
    ["packages", 3, 6],
    ["packages", 4, 6],
    ["packages", 5, 6],
    ["packages", 6, 6],
    ["scripts", 1, 3],
    ["scripts", 2, 3],
    ["scripts", 3, 3],
  ])("requires successful exact evidence for %s test shard %s/%s", async (suite, shard, count) => {
    const name = `Coverage shard (${suite} ${shard}/${count})`;
    const missing = everyJob.filter((job) => job.name !== name);
    for (const conclusion of [undefined, "failure", "cancelled", "skipped"]) {
      const jobs = conclusion === undefined ? missing : [...missing, { name, conclusion }];
      stubFetch({ "/jobs": { body: { jobs } } });
      await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
    }
  });

  it("refuses a partial package-test matrix even if the retired compatibility job passed", async () => {
    const jobs = everyJob.filter((job) => !job.name.startsWith("Coverage shard (packages"));
    jobs.push({ name: "Node 26 compatibility", conclusion: "success" });
    stubFetch({ "/jobs": { body: { jobs } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
  });

  it.each([
    ["Firefox", 1],
    ["Firefox", 2],
    ["WebKit", 1],
    ["WebKit", 2],
  ])("requires successful exact evidence for %s shard %s", async (browser, shard) => {
    const name = `${browser} smoke (shard ${shard}/2)`;
    const missing = everyJob.filter((job) => job.name !== name);
    for (const conclusion of [undefined, "failure", "cancelled", "skipped"]) {
      const jobs = conclusion === undefined ? missing : [...missing, { name, conclusion }];
      stubFetch({ "/jobs": { body: { jobs } } });
      await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
    }
  });

  // GitHub gives up on large job pages, so the run is read in pages of 30 (#4969).
  it("counts the jobs beyond the first page, for reuse and for the hotfix lane", async () => {
    const filler = Array.from({ length: 30 }, (_, at) => ({
      name: `Extra ${at}`,
      conclusion: "success",
    }));
    const rest = [...everyJob, { name: HOTFIX_LANE_JOB_NAME, conclusion: "success" }];
    const calls = stubFetch({
      "&page=2": { body: { jobs: rest.slice(0, 30) } },
      "&page=3": { body: { jobs: rest.slice(30) } },
      "/jobs": { body: { jobs: filler } },
    });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(true);
    await expect(runProvedHotfixLane(REPO, 1, TOKEN)).resolves.toBe(true);
    expect(calls.every((url) => url.includes("per_page=30&page="))).toBe(true);
  });

  it("refuses a malformed payload", async () => {
    stubFetch({ "/jobs": { body: {} } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
  });

  it.each(["linux-x64", "windows-x64", "macos-arm64"])(
    "refuses reuse when the portable secure-read proof for %s is absent or failed",
    async (target) => {
      const name = `Portable secure-read smoke (${target})`;
      const missing = everyJob.filter((job) => job.name !== name);
      stubFetch({ "/jobs": { body: { jobs: missing } } });
      await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
      for (const conclusion of ["failure", "cancelled", "skipped"]) {
        stubFetch({ "/jobs": { body: { jobs: [...missing, { name, conclusion }] } } });
        await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
      }
    },
  );
});

function greenRun(id) {
  return {
    id,
    conclusion: "success",
    event: "pull_request",
    head_sha: HEAD,
    display_title: "PR 1 into dev: a title",
  };
}

describe("resolveGreenPullRequestRun", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns null when no run matches", async () => {
    stubFetch({ "/runs": { body: { workflow_runs: [] } } });
    await expect(resolveGreenPullRequestRun(REPO, PULL, "ci.yml", TOKEN)).resolves.toBeNull();
  });

  it("returns null for a malformed payload", async () => {
    stubFetch({ "/runs": { body: {} } });
    await expect(resolveGreenPullRequestRun(REPO, PULL, "ci.yml", TOKEN)).resolves.toBeNull();
  });

  it("asks for the green pull-request runs of the head and returns the first that proved all", async () => {
    const calls = stubFetch({
      "/runs/1/jobs": { body: { jobs: FULL_RUN_JOBS.slice(1) } },
      "/runs/2/jobs": { body: { jobs: FULL_RUN_JOBS } },
      "/runs?": { body: { workflow_runs: [greenRun(1), greenRun(2)] } },
    });
    await expect(resolveGreenPullRequestRun(REPO, PULL, "ci.yml", TOKEN)).resolves.toEqual({
      runId: 2,
    });
    expect(calls[0]).toBe(
      `https://api.github.com/repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${HEAD}&event=pull_request&status=success&per_page=20`,
    );
  });

  it.each([
    ["another event", { event: "workflow_dispatch" }],
    ["another head", { head_sha: SHA }],
    ["no event", { event: undefined }],
    ["another pull request", { display_title: "PR 2 into dev: a title" }],
    ["another base", { display_title: "PR 1 into release/2.0: a title" }],
    ["no recorded base", { display_title: "a title" }],
  ])("skips a green run of %s even when the answer lists it", async (_label, change) => {
    stubFetch({
      "/jobs": { body: { jobs: FULL_RUN_JOBS } },
      "/runs?": { body: { workflow_runs: [{ ...greenRun(1), ...change }] } },
    });
    await expect(resolveGreenPullRequestRun(REPO, PULL, "ci.yml", TOKEN)).resolves.toBeNull();
  });

  it("skips a run whose conclusion is not success", async () => {
    stubFetch({ "/runs": { body: { workflow_runs: [{ id: 1, conclusion: "failure" }] } } });
    await expect(resolveGreenPullRequestRun(REPO, PULL, "ci.yml", TOKEN)).resolves.toBeNull();
  });
});

describe("resolveEvidence", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // A CI runner sets both to its own values, and both choose the lane or the workflow.
    delete process.env.GITHUB_REF;
    delete process.env.KEIKO_WORKFLOW_FILE;
    process.env.KEIKO_EVENT_NAME = "push";
    process.env.KEIKO_REPOSITORY = REPO;
    process.env.KEIKO_HEAD_SHA = SHA;
    process.env.KEIKO_TOKEN = TOKEN;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
  });

  it.each(["pull_request", "workflow_dispatch", "schedule", "merge_queue"])(
    "refuses reuse for the %s event before making any request",
    async (event) => {
      process.env.KEIKO_EVENT_NAME = event;
      const calls = stubFetch({});
      const result = await resolveEvidence();
      expect(result.verified).toBe(false);
      expect(calls).toEqual([]);
    },
  );

  it("refuses when no merged pull request resolves to this commit", async () => {
    stubFetch({ "/pulls": { body: [] } });
    const result = await resolveEvidence();
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("no merged pull request");
  });

  it("refuses when the trees differ by one byte", async () => {
    let commitCall = 0;
    globalThis.fetch = vi.fn(async (url) => {
      const text = String(url);
      if (text.includes("/pulls")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              number: 1,
              merged_at: "x",
              merge_commit_sha: SHA,
              head: { sha: HEAD },
              base: { ref: "dev" },
            },
          ],
        };
      }
      commitCall += 1;
      const sha = commitCall === 1 ? TREE : "d".repeat(40);
      return { ok: true, status: 200, json: async () => ({ commit: { tree: { sha } } }) };
    });
    const result = await resolveEvidence();
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("tree differs");
  });

  describe("on an integration commit whose tree the pull request proved", () => {
    const pull = {
      number: 1,
      merged_at: "x",
      merge_commit_sha: SHA,
      head: { sha: HEAD },
      base: { ref: "dev" },
    };
    const hotfixJobs = [
      ...FULL_RUN_JOBS.filter(({ name }) => !HOTFIX_SKIPPED_JOB_NAMES.includes(name)),
      { name: HOTFIX_LANE_JOB_NAME, conclusion: "success" },
    ];

    function integrate(jobs) {
      return stubFetch({
        "/pulls": { body: [pull] },
        "/jobs": { body: { jobs } },
        "/runs?": { body: { workflow_runs: [greenRun(9)] } },
        "/commits/": { body: { commit: { tree: { sha: TREE } } } },
      });
    }

    const proven = (lane) => ({
      verified: true,
      runId: 9,
      headSha: HEAD,
      treeSha: TREE,
      lane,
      proof: {
        gates: [...Object.keys(REUSABLE_GATES), "cross-platform-smoke"],
        legs: {},
        unproven: [],
      },
    });

    it.each([
      ["push", "refs/heads/dev"],
      ["push", "refs/heads/release/2.0"],
      ["merge_group", "refs/heads/gh-readonly-queue/dev/pr-1"],
    ])("reuses a full run on %s of %s", async (event, ref) => {
      process.env.KEIKO_EVENT_NAME = event;
      process.env.GITHUB_REF = ref;
      integrate(FULL_RUN_JOBS);
      await expect(resolveEvidence()).resolves.toEqual(proven("full"));
    });

    // Only a dev push accepts the hotfix lane, and its verdict must say so.
    it("reuses an admitted hotfix only on a push to dev", async () => {
      integrate(hotfixJobs);
      process.env.GITHUB_REF = "refs/heads/dev";
      await expect(resolveEvidence()).resolves.toEqual(proven("hotfix"));
      process.env.GITHUB_REF = "refs/heads/release/2.0";
      await expect(resolveEvidence()).resolves.toMatchObject({ verified: false });
      process.env.GITHUB_REF = "refs/heads/dev";
      process.env.KEIKO_EVENT_NAME = "merge_group";
      await expect(resolveEvidence()).resolves.toMatchObject({ verified: false });
    });
  });

  it("refuses when the head has no complete green run", async () => {
    globalThis.fetch = vi.fn(async (url) => {
      const text = String(url);
      if (text.includes("/pulls")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              number: 1,
              merged_at: "x",
              merge_commit_sha: SHA,
              head: { sha: HEAD },
              base: { ref: "dev" },
            },
          ],
        };
      }
      if (text.includes("/runs")) {
        return { ok: true, status: 200, json: async () => ({ workflow_runs: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ commit: { tree: { sha: TREE } } }) };
    });
    const result = await resolveEvidence();
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("no complete green CI run");
  });
});

describe("newestConclusions", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const job = (name, run_attempt, conclusion) => ({ name, run_attempt, conclusion });

  it.each([
    [
      "a later attempt replaces an earlier one",
      [job("ui", 1, "failure"), job("ui", 2, "success")],
      "success",
    ],
    ["whatever the order", [job("ui", 2, "failure"), job("ui", 1, "success")], "failure"],
    ["a running repetition proves nothing", [job("ui", 1, "success"), job("ui", 2, null)], null],
    [
      "of two jobs of one name the worse counts",
      [job("ui", 1, "failure"), job("ui", 1, "success")],
      "failure",
    ],
    ["in either order", [job("ui", 1, "success"), job("ui", 1, "failure")], "failure"],
  ])("%s", async (_label, jobs, expected) => {
    stubFetch({ "/jobs": { body: { jobs } } });
    expect((await newestConclusions(REPO, 1, TOKEN)).get("ui")).toBe(expected);
  });

  it.each([
    ["no list", {}],
    ["a job without an attempt", { jobs: [{ name: "ui", conclusion: "success" }] }],
    ["a job without a name", { jobs: [{ run_attempt: 1, conclusion: "success" }] }],
    ["an endless list", { jobs: Array.from({ length: 30 }, () => job("ui", 1, "success")) }],
  ])("throws on %s, which runs everything", async (_label, body) => {
    stubFetch({ "/jobs": { body } });
    await expect(newestConclusions(REPO, 1, TOKEN)).rejects.toThrow(/run 1/u);
  });
});

describe("a run that is not green as a whole", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.KEIKO_WORKFLOW_FILE;
    process.env.KEIKO_REPOSITORY = REPO;
    process.env.KEIKO_HEAD_SHA = SHA;
    process.env.KEIKO_TOKEN = TOKEN;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
  });

  const run = (id, change = {}) => ({ ...greenRun(id), conclusion: "failure", ...change });
  const jobs = FULL_RUN_JOBS.map((entry) => ({
    ...entry,
    run_attempt: 1,
    conclusion: entry.name === "ui" ? "failure" : "success",
  }));

  function integrate(event, ref, runs) {
    process.env.KEIKO_EVENT_NAME = event;
    process.env.GITHUB_REF = ref;
    return stubFetch({
      "/pulls": {
        body: [
          {
            number: 1,
            merged_at: "x",
            merge_commit_sha: SHA,
            head: { sha: HEAD },
            base: { ref: "dev" },
          },
        ],
      },
      "/jobs": { body: { jobs } },
      "status=success": { body: { workflow_runs: [] } },
      "/runs?": { body: { workflow_runs: runs } },
      "/commits/": { body: { commit: { tree: { sha: TREE } } } },
    });
  }

  it("proves its green jobs on a push to dev, and only the newest run counts", async () => {
    const calls = integrate("push", "refs/heads/dev", [run(3), run(8), run(5)]);
    await expect(resolveEvidence()).resolves.toMatchObject({
      verified: true,
      runId: 8,
      lane: "full",
      proof: { unproven: ["ui"] },
    });
    expect(calls.filter((url) => url.includes("/jobs"))).toEqual([
      expect.stringContaining("/runs/8/jobs"),
    ]);
  });

  it.each([
    ["push", "refs/heads/release/2.0"],
    ["merge_group", "refs/heads/gh-readonly-queue/dev/pr-1"],
  ])("proves nothing on %s of %s", async (event, ref) => {
    integrate(event, ref, [run(8)]);
    await expect(resolveEvidence()).resolves.toMatchObject({ verified: false });
  });

  it.each([
    ["another event", { event: "workflow_dispatch" }],
    ["another head", { head_sha: SHA }],
    ["an unusable id", { id: "8" }],
    ["another pull request", { display_title: "PR 2 into dev: a title" }],
    ["another base", { display_title: "PR 1 into release/2.0: a title" }],
    ["no recorded base", { display_title: "a title" }],
  ])("ignores a run of %s", async (_label, change) => {
    integrate("push", "refs/heads/dev", [run(8, change)]);
    await expect(resolveEvidence()).resolves.toMatchObject({ verified: false });
  });

  const legs = ["macos-latest", "windows-latest", "windows-latest, install"].concat(
    "windows-latest, install-optional",
  );
  const crossPlatform = (extra) =>
    proofOf(
      new Map([...legs.map((leg) => [`Cross-platform smoke (${leg})`, "success"]), ...extra]),
    );

  // Run 50809259456: attempt 1 was cancelled before GitHub expanded the matrix.
  it("ignores the raw name of a matrix that an earlier attempt never expanded", () => {
    const raw = "Cross-platform smoke (${{ matrix.os }})";
    expect(crossPlatform([[raw, "cancelled"]]).gates).toContain("cross-platform-smoke");
    expect(proofOf(new Map([[raw, "success"]])).gates).not.toContain("cross-platform-smoke");
  });

  it("runs the whole matrix, never an empty one, when an unknown leg failed", () => {
    const proof = crossPlatform([["Cross-platform smoke (other)", "failure"]]);
    expect(proof.gates).not.toContain("cross-platform-smoke");
    expect(proof.legs).not.toHaveProperty("cross-platform-smoke");
    expect(proof.unproven.filter((name) => name.startsWith("Cross-platform"))).toHaveLength(4);
  });

  it("credits the hotfix lane only when its own job succeeded", () => {
    const base = FULL_RUN_JOBS.filter(({ name }) => !HOTFIX_SKIPPED_JOB_NAMES.includes(name)).map(
      ({ name }) => [name, "success"],
    );
    const lane = (conclusion) => proofOf(new Map([...base, [HOTFIX_LANE_JOB_NAME, conclusion]]));
    expect(lane("success")).toMatchObject({ lane: "hotfix", unproven: [] });
    expect(lane("failure").lane).toBe("full");
    expect(lane("failure").unproven.toSorted()).toEqual([...HOTFIX_SKIPPED_JOB_NAMES].toSorted());
  });
});

describe("publish", () => {
  let dir;
  let logs;
  let restore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keiko-publish-"));
    process.env.GITHUB_OUTPUT = join(dir, "out");
    writeFileSync(process.env.GITHUB_OUTPUT, "");
    const log = console.log;
    logs = [];
    console.log = (message) => logs.push(String(message));
    restore = () => {
      console.log = log;
      rmSync(dir, { force: true, recursive: true });
      delete process.env.GITHUB_OUTPUT;
    };
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it("writes the complete identity when a tree is verified", async () => {
    const proof = { gates: ["ui", "coverage-ui"], legs: {}, unproven: [] };
    await publish({ verified: true, runId: 7, headSha: HEAD, treeSha: TREE, proof });
    const written = readFileSync(process.env.GITHUB_OUTPUT, "utf8");
    expect(written).toContain("tree-verified=true");
    expect(written).toContain("evidence-run-id=7");
    expect(written).toContain(`evidence-head-sha=${HEAD}`);
    expect(written).toContain(`evidence-tree-sha=${TREE}`);
    expect(written).toContain("proven-gates=,ui,coverage-ui,\n");
    expect(written).toContain("unproven-jobs=[]\n");
    expect(logs.join("\n")).toContain("already proven green");
  });

  it("writes an empty identity and the reason when it is not", async () => {
    await publish({ verified: false, reason: "no merged pull request" });
    const written = readFileSync(process.env.GITHUB_OUTPUT, "utf8");
    expect(written).toContain("tree-verified=false");
    expect(written).toContain("evidence-run-id=\n");
    expect(logs.join("\n")).toContain("full matrix required");
  });
});

// A key can be removed and the proof switched off after a pull request's run: a success that rests
// on the proof is asked for again on `dev` instead of being lent.
describe("a success that rests on a Mac proof", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const jobsWith = (steps, without = []) =>
    FULL_RUN_JOBS.filter(({ name }) => !without.includes(name)).map((job) => ({
      ...job,
      run_attempt: 1,
      ...(job.name === MAC_PROOF_JOB ? { steps } : {}),
    }));
  const asked = (conclusion) => [{ name: MAC_PROOF_STEP, conclusion }];
  const resting = [
    ["the proof was asked for", asked("success")],
    ["the steps are missing", undefined],
    ["no step is listed", []],
    ["the step has no conclusion", asked(null)],
  ];

  it.each(resting)("lends no green run when %s", async (_, steps) => {
    stubFetch({ "/jobs": { body: { jobs: jobsWith(steps) } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(false);
  });

  it.each(resting)("leaves only that leg to dev of a partial run when %s", async (_, steps) => {
    stubFetch({ "/jobs": { body: { jobs: jobsWith(steps) } } });
    const proof = proofOf(await newestConclusions(REPO, 1, TOKEN));
    expect(proof.unproven).toEqual([MAC_PROOF_JOB]);
    const lent = provenGates(proof, true);
    expect(lent).not.toContain(",portable-secure-read,");
    expect(lent).not.toContain("portable-secure-read/macos-arm64");
    expect(lent).toContain(",portable-secure-read/windows-x64,");
  });

  it("lends no hotfix run either", async () => {
    const jobs = [
      ...jobsWith(asked("success"), HOTFIX_SKIPPED_JOB_NAMES),
      { name: HOTFIX_LANE_JOB_NAME, conclusion: "success", run_attempt: 1 },
    ];
    stubFetch({ "/jobs": { body: { jobs } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(false);
    const proof = proofOf(await newestConclusions(REPO, 1, TOKEN));
    expect(proof.lane).toBe("hotfix");
    expect(proof.unproven).toContain(MAC_PROOF_JOB);
  });

  it("lends the leg a hosted Mac answered", async () => {
    stubFetch({ "/jobs": { body: { jobs: jobsWith(asked("skipped")) } } });
    await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(true);
    expect(proofOf(await newestConclusions(REPO, 1, TOKEN)).unproven).toEqual([]);
  });

  describe("the macOS smoke leg, one of a matrix read by its prefix", () => {
    // Beside the macOS leg, the Windows legs of the same matrix, proven by hosted runners.
    const windows = ["", ", install", ", install-optional"].map(
      (leg) => `Cross-platform smoke (windows-latest${leg})`,
    );
    const hosted = (name) => ({ name, conclusion: "success", run_attempt: 1, steps: HOSTED_STEPS });
    // The resolver reads 30 jobs a page.
    const paged = (jobs) => ({
      "page=2": { body: { jobs: jobs.slice(30) } },
      "/jobs": { body: { jobs: jobs.slice(0, 30) } },
    });
    const smokeWith = (steps) => [
      ...jobsWith(asked("skipped")),
      ...windows.map(hosted),
      { name: MAC_SMOKE_JOB, conclusion: "success", run_attempt: 1, steps },
    ];

    it.each(resting)("lends no green run when %s", async (_, steps) => {
      stubFetch({ "/jobs": { body: { jobs: smokeWith(steps) } } });
      await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(false);
      await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN, true)).resolves.toBe(false);
    });

    it.each(resting)("leaves only that leg to dev of a partial run when %s", async (_, steps) => {
      stubFetch(paged(smokeWith(steps)));
      const proof = proofOf(await newestConclusions(REPO, 1, TOKEN));
      expect(proof.unproven).toEqual([MAC_SMOKE_JOB]);
      expect(provenGates(proof, true)).not.toContain(",cross-platform-smoke,");
      expect(provenLegs(proof)["cross-platform-smoke"]).not.toContainEqual({
        os: "macos-latest",
        leg: "full",
      });
    });

    it.each(resting)("runs a failed Windows leg on dev too when %s", async (_, steps) => {
      const failed = { ...hosted(windows[0]), conclusion: "failure" };
      const jobs = smokeWith(steps).map((job) => (job.name === windows[0] ? failed : job));
      stubFetch(paged(jobs));
      const proof = proofOf(await newestConclusions(REPO, 1, TOKEN));
      expect(proof.unproven).toEqual(expect.arrayContaining([MAC_SMOKE_JOB, windows[0]]));
      for (const os of ["macos-latest", "windows-latest"]) {
        expect(provenLegs(proof)["cross-platform-smoke"]).not.toContainEqual({ os, leg: "full" });
      }
    });

    // A change that needs no Windows leg: the run lists the macOS leg alone.
    it.each(resting)("leaves dev the leg alone without Windows legs when %s", async (_, steps) => {
      const alone = smokeWith(steps).filter((job) => !windows.includes(job.name));
      stubFetch(paged(alone));
      const proof = proofOf(await newestConclusions(REPO, 1, TOKEN));
      expect(proof.unproven).toEqual([MAC_SMOKE_JOB]);
      expect(provenLegs(proof)["cross-platform-smoke"]).toContainEqual({
        os: "windows-latest",
        leg: "full",
      });
    });

    it("runs every leg when a leg this table does not know failed beside it", async () => {
      const unknown = {
        name: "Cross-platform smoke (windows-latest, new-leg)",
        conclusion: "failure",
        run_attempt: 1,
      };
      stubFetch(paged([...smokeWith(asked("skipped")), unknown]));
      const proof = proofOf(await newestConclusions(REPO, 1, TOKEN));
      expect(proof.unproven).toContain(MAC_SMOKE_JOB);
      expect(provenLegs(proof)["cross-platform-smoke"]).toBeUndefined();
    });

    it("lends the leg a hosted Mac answered", async () => {
      stubFetch(paged(smokeWith(asked("skipped"))));
      await expect(candidateProvedEveryReusedJob(REPO, 1, TOKEN)).resolves.toBe(true);
      expect(proofOf(await newestConclusions(REPO, 1, TOKEN)).unproven).toEqual([]);
    });

    it("has the job and the step under the names ci.yml gives them", () => {
      const ci = parse(
        readFileSync(resolve(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8"),
      );
      const smoke = ci.jobs["cross-platform-smoke"];
      const name = smoke.name
        .replace("${{ matrix.os }}", "macos-latest")
        .replace("${{ matrix.leg != 'full' && format(', {0}', matrix.leg) || '' }}", "");
      expect(name).toBe(MAC_SMOKE_JOB);
      const deferred = smoke.steps.find((step) => step.name === "Mac measurement deferred");
      expect(deferred.if).toContain("outputs.ours != 'true'");
      const decision = proofOf(new Map([[name, "rests-on-mac-proof"]]));
      expect(decision.gates).not.toContain("cross-platform-smoke");
      const step = smoke.steps.find((entry) => entry.name === MAC_PROOF_STEP);
      expect(step?.if).toBe("env.OURS == 'true' && needs.mac-smoke-proof.outputs.ours == 'true'");
    });
  });

  it("finds the job and the step under the names ci.yml gives them", () => {
    const ci = parse(
      readFileSync(resolve(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8"),
    );
    const leg = ci.jobs["portable-secure-read"];
    expect(leg.name.replace("${{ matrix.platform_target }}", "macos-arm64")).toBe(MAC_PROOF_JOB);
    const step = leg.steps.find(({ name }) => name === MAC_PROOF_STEP);
    expect(step?.if).toBe("env.OURS == 'true' && needs.mac-proof.outputs.ours == 'true'");
  });
});
