// quick-check: guard
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { URL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { evaluateCondition, expressionScope, interpolate } from "../lib/ci-local/expressions.mjs";
import { expandMatrix } from "../lib/ci-local/plan.mjs";
import { publishCoverage, resolveReusableCoverage } from "../resolve-reusable-coverage.mjs";
import {
  REUSED_JOB_NAMES,
  REUSED_JOB_PREFIXES,
  publish,
  resolveEvidence,
} from "../resolve-verified-tree-evidence.mjs";

// Owner rule of 2026-12-17: no check runs twice for one tree. After a merge whose tree the pull
// request already measured, `dev` may run exactly what is still unproven, and nothing else
// (ADR-0178 D9). On 2026-12-23 one leg of #4969 got no machine, its run was therefore not green as a
// whole, and `dev` measured everything again.
//
// This suite runs the two real resolvers against the answers GitHub gives for such a run, feeds
// their outputs into the real conditions and matrices of ci.yml, and compares the jobs that would
// measure something with the jobs the pull request had proven.

// The steps of a job as a hosted runner reports them: none of them asked for a Mac proof.
const HOSTED_STEPS = [{ name: "compile", conclusion: "success" }];
const REPOSITORY = "owner/repo";
const MERGE = "a".repeat(40);
const HEAD = "b".repeat(40);
const TREE = "c".repeat(40);
const RUN = 4969;
const workflow = parse(
  readFileSync(join(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8"),
);

/** Runs on every push to `dev`: it merges the coverage files for the analysis of the branch. */
const MERGES_FILES = "Coverage and SonarCloud";
const ARM64 = "Portable secure-read smoke (macos-arm64)";
const CHANGE_SCOPE = {
  "documentation-only": "false",
  "cross-platform-os": '["macos-latest","windows-latest"]',
  "cross-platform-exclude":
    '[{"os":"macos-latest","leg":"install"},{"os":"macos-latest","leg":"install-optional"}]',
  "test-packages": "",
  "test-ui": "",
};
const DEV_PUSH = { event_name: "push", ref: "refs/heads/dev", event: {}, base_ref: "" };

function scopeOf(contexts) {
  // The repository variable that switches our Mac off is unset here, as it is by default.
  return expressionScope(
    { vars: {}, ...contexts },
    {
      success: () => true,
      cancelled: () => false,
      always: () => true,
      failure: () => false,
    },
  );
}

/** These two measure nothing: each says who answers a leg that no run has proven yet. */
const DECIDES = ["mac-proof", "mac-smoke-proof"];

function needsOf(verifiedTree, covered = []) {
  const needs = {
    "verified-tree": { result: "success", outputs: verifiedTree },
    "change-scope": { result: "success", outputs: CHANGE_SCOPE },
  };
  for (const id of DECIDES) {
    const job = workflow.jobs[id];
    const steps = { decide: { outputs: { covered: JSON.stringify(covered) } } };
    const scope = scopeOf({ github: DEV_PUSH, needs, steps });
    needs[id] = evaluateCondition(job.if, scope)
      ? { result: "success", outputs: { ours: String(interpolate(job.outputs.ours, scope)) } }
      : { result: "skipped", outputs: {} };
  }
  return needs;
}

/** The gates of ci.yml that may be reused, found by their condition, not by a list kept here. */
const GATES = Object.entries(workflow.jobs).filter(
  ([id, job]) =>
    !DECIDES.includes(id) &&
    String(job.if ?? "").includes("needs.verified-tree.outputs.proven-gates"),
);

/** Every leg of `gates` that measures something, given what `Verified tree` published. */
function measuringLegs(verifiedTree) {
  const github = DEV_PUSH;
  const needs = needsOf(verifiedTree);
  return GATES.flatMap(([, job]) => {
    if (!evaluateCondition(job.if, scopeOf({ github, needs }))) return [];
    return expandMatrix(job.strategy, scopeOf({ github, needs }))
      .map((matrix) => {
        const scope = scopeOf({ github, needs, matrix });
        return {
          name: interpolate(job.name, scope),
          proven: interpolate(job.env?.PROVEN, scope) === true,
          runner: interpolate(job["runs-on"], scope),
        };
      })
      .filter(({ proven, runner }) => {
        // A proven leg that still starts must not wait for a machine of its platform.
        if (proven) expect(runner).toBe("ubuntu-latest");
        return !proven;
      })
      .map(({ name }) => name);
  });
}

/**
 * The jobs of a `dev` run that are no repetition: they judge the commit, its history and this run,
 * or merge files. `sbom-provenance` is skipped with the job whose document it attests.
 */
const ALWAYS_ON = [
  "change-scope",
  "ci",
  "coverage-sonar",
  "protected-branch-gate",
  "sbom-provenance",
  "secret-scan",
  "verified-tree",
];

/** Every job and leg the full matrix consists of. */
const EVERY_LEG = measuringLegs({});

const ARTIFACTS = new Map([
  ...[1, 2, 3, 4, 5, 6].map((n) => [`Coverage shard (packages ${n}/6)`, `packages-${n}`]),
  ...[1, 2, 3].map((n) => [`Coverage shard (scripts ${n}/3)`, `scripts-${n}`]),
]);

function artifactOf(name) {
  if (name === "Coverage suite (keiko-ui)") return "coverage-report-ui";
  return ARTIFACTS.has(name) ? `coverage-blob-${ARTIFACTS.get(name)}` : undefined;
}

/** What the pull-request run left behind: every leg succeeded except those `failed` names. */
function pullRequestRun(failed = {}, { conclusion = "failure", without = [], jobs, extra } = {}) {
  const listed =
    jobs ??
    EVERY_LEG.map((name) => ({
      name,
      run_attempt: 1,
      steps: HOSTED_STEPS,
      conclusion: Object.hasOwn(failed, name) ? failed[name] : "success",
    }));
  const succeeded = listed.filter((job) => job.conclusion === "success");
  // A repeated attempt lists a finished job again, but its file exists once.
  const files = new Set(succeeded.map(({ name }) => artifactOf(name)).filter(Boolean));
  return {
    jobs: listed,
    run: {
      id: RUN,
      event: "pull_request",
      head_sha: HEAD,
      conclusion,
      display_title: "PR 1 into dev: a title",
    },
    artifacts: [...files, ...(extra ?? ["ci-test-plan-full"])]
      .filter((name) => !without.includes(name))
      .map((name) => ({ name, expired: false })),
  };
}

/** GitHub's answers, page by page and filter by filter. */
function serve({ jobs, run, artifacts }) {
  const answer = (url) => {
    const { pathname, searchParams } = new URL(url);
    const page = Number(searchParams.get("page") ?? "1");
    if (pathname.endsWith(`/commits/${MERGE}/pulls`)) {
      return [
        {
          number: 1,
          merged_at: "x",
          merge_commit_sha: MERGE,
          head: { sha: HEAD },
          base: { ref: "dev" },
        },
      ];
    }
    if (pathname.includes("/commits/")) return { commit: { tree: { sha: TREE } } };
    if (pathname.endsWith("/jobs")) {
      const size = Number(searchParams.get("per_page"));
      return { jobs: jobs.slice((page - 1) * size, page * size) };
    }
    if (pathname.endsWith("/artifacts")) {
      return { artifacts: artifacts.filter(({ name }) => name === searchParams.get("name")) };
    }
    if (pathname.endsWith("/workflows/ci.yml/runs")) {
      const wanted = searchParams.get("status");
      return { workflow_runs: wanted === null || wanted === run.conclusion ? [run] : [] };
    }
    throw new Error(`unexpected request ${url}`);
  };
  vi.stubGlobal("fetch", async (url) => ({
    ok: true,
    status: 200,
    json: async () => answer(String(url)),
  }));
}

function outputsOf(file) {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  writeFileSync(file, "");
  return Object.fromEntries(
    lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

/** Run the steps of `Verified tree` for the merge and return the outputs of the job. */
async function verifiedTree(pullRequest) {
  const directory = mkdtempSync(join(tmpdir(), "keiko-dev-run-"));
  const file = join(directory, "out");
  writeFileSync(file, "");
  const job = workflow.jobs["verified-tree"];
  const github = { ...DEV_PUSH, sha: MERGE, repository: REPOSITORY, token: "token" };
  const needs = needsOf({});
  const steps = {};
  const run = async (id, entry) => {
    const step = job.steps.find((candidate) => candidate.id === id);
    const scope = scopeOf({ github, needs, steps });
    if (step.if !== undefined && !evaluateCondition(step.if, scope)) {
      steps[id] = { outputs: {} };
      return;
    }
    for (const [key, value] of Object.entries(step.env)) {
      vi.stubEnv(key, String(interpolate(value, scope) ?? ""));
    }
    await entry();
    steps[id] = { outputs: outputsOf(file) };
  };
  vi.stubEnv("GITHUB_OUTPUT", file);
  vi.stubEnv("GITHUB_REF", github.ref);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  serve(pullRequest);
  try {
    await run("resolve", async () => publish(await resolveEvidence()));
    await run("coverage", async () => publishCoverage(await resolveReusableCoverage()));
    const scope = scopeOf({ github, needs, steps });
    return Object.fromEntries(
      Object.entries(job.outputs).map(([key, value]) => [key, interpolate(value, scope) ?? ""]),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The verdict of the required `ci` job when the legs that ran here ended as `results` says. */
function ciVerdict(published, results = {}) {
  const github = DEV_PUSH;
  const measured = measuringLegs(published);
  const needs = needsOf(published);
  for (const id of workflow.jobs.ci.needs) {
    if (Object.hasOwn(needs, id)) continue;
    const job = workflow.jobs[id];
    const gated = GATES.some(([key]) => key === id);
    const ran = !gated || evaluateCondition(job.if, scopeOf({ github, needs: needsOf(published) }));
    const prefix = String(job.name).split("${{")[0];
    const bad = measured.find((name) => name.startsWith(prefix) && Object.hasOwn(results, name));
    needs[id] = { result: ran ? (results[bad] ?? "success") : "skipped", outputs: {} };
  }
  // The PR-only plan consumer cannot run on an integration event.
  expect(evaluateCondition(workflow.jobs["plan-checks"].if, scopeOf({ github, needs }))).toBe(
    false,
  );
  needs["plan-checks"] = { result: "skipped", outputs: {} };
  needs["hotfix-lane"] = { result: "skipped", outputs: {} };
  needs["sbom-provenance"] = { result: "skipped", outputs: {} };
  const [step] = workflow.jobs.ci.steps;
  const env = Object.fromEntries(
    Object.entries(step.env).map(([key, value]) => [
      key,
      String(interpolate(value, scopeOf({ github, needs })) ?? ""),
    ]),
  );
  try {
    execFileSync("bash", ["-e", "-c", step.run], {
      env: { PATH: process.env.PATH, ...env },
      stdio: "pipe",
    });
    return "success";
  } catch (error) {
    return error.status === 1 ? "failure" : "error";
  }
}

/** The suite a coverage leg belongs to, as the job key of ci.yml. */
function suiteOf(name) {
  if (name.includes("(packages ")) return "coverage-packages";
  return name.includes("(scripts ") ? "coverage-scripts" : "coverage-ui";
}

/**
 * What `Coverage and SonarCloud` collects: every artifact with the run it is downloaded from, and
 * whether its check of the suites accepts the run.
 */
function collectedCoverage(published, pullRequest, result = "success") {
  const github = { ...DEV_PUSH, repository: REPOSITORY, token: "token" };
  const measured = measuringLegs(published).filter((name) => artifactOf(name) !== undefined);
  const needs = needsOf(published);
  for (const suite of ["coverage-packages", "coverage-scripts", "coverage-ui"]) {
    const ran = measured.some((name) => suiteOf(name) === suite);
    needs[suite] = { result: ran ? result : "skipped", outputs: {} };
  }
  const scope = scopeOf({ github, needs });
  const own = measured.map(artifactOf);
  const proving = pullRequest.artifacts.map(({ name }) => name);
  const steps = workflow.jobs["coverage-sonar"].steps;
  const files = steps
    .filter(
      ({ uses, name }) => uses?.startsWith("actions/download-artifact@") && !/failure/u.test(name),
    )
    .filter((step) => evaluateCondition(step.if, scope))
    .flatMap((step) => {
      const run = interpolate(step.with["run-id"], scope);
      const wanted = step.with.name ?? interpolate(step.with.pattern, scope);
      return (run === undefined ? own : proving)
        .filter((name) => matchesGlob(name, wanted))
        .map((name) => `${name} from ${run === undefined ? "this run" : run}`);
    });
  const guard = steps.find(({ name }) => name === "Require every coverage suite to have executed");
  const env = Object.fromEntries(
    Object.entries(guard.env).map(([key, value]) => [key, String(interpolate(value, scope) ?? "")]),
  );
  const { status } = spawnSync("bash", ["-c", guard.run], {
    env: { PATH: process.env.PATH, ...env },
  });
  return { files: files.toSorted(), accepted: status === 0 };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the dev run after a merge of a measured tree", () => {
  it("knows every reusable job of ci.yml, and each one runs without a proof", () => {
    expect(EVERY_LEG.length).toBeGreaterThan(25);
    expect(new Set(EVERY_LEG).size).toBe(EVERY_LEG.length);
    for (const name of REUSED_JOB_NAMES) expect(EVERY_LEG).toContain(name);
    for (const name of EVERY_LEG) {
      const known =
        REUSED_JOB_NAMES.includes(name) || REUSED_JOB_PREFIXES.some((p) => name.startsWith(p));
      expect(known, name).toBe(true);
    }
  });

  // A new job of ci.yml without the guard would repeat after every merge. Whoever adds one either
  // makes it reusable or names here why it judges the commit and not the tree.
  it("starts no other job after a green pull-request run", async () => {
    const published = await verifiedTree(pullRequestRun({}, { conclusion: "success" }));
    const scope = scopeOf({ github: DEV_PUSH, needs: needsOf(published) });
    const started = Object.entries(workflow.jobs)
      .filter(([, job]) => job.if === undefined || evaluateCondition(job.if, scope))
      .map(([id]) => id);
    expect(started.toSorted()).toEqual(ALWAYS_ON);
  });

  it("measures nothing in a proven leg that still starts", () => {
    const starting = Object.values(workflow.jobs).filter(({ env }) => env?.PROVEN !== undefined);
    expect(starting).toHaveLength(1);
    for (const { steps } of starting) {
      const [proven, ...others] = steps;
      expect(proven.run).toMatch(/^echo /u);
      // It runs on Linux (measuringLegs checks that), so a step for another system does not start.
      const scope = scopeOf({ env: { PROVEN: "true" }, runner: { os: "Linux" }, github: DEV_PUSH });
      for (const step of others) {
        const starts = step.if === undefined || evaluateCondition(step.if, scope);
        expect(starts, step.name ?? step.uses).toBe(false);
      }
    }
  });

  it.each([
    ["was proven", "success", false],
    ["got no machine", "cancelled", true],
  ])("asks our Mac after a merge only when the Apple Silicon leg %s", async (_, end, asked) => {
    const published = await verifiedTree(pullRequestRun({ [ARM64]: end }));
    const scope = scopeOf({ github: DEV_PUSH, needs: needsOf(published) });
    expect(evaluateCondition(workflow.jobs["mac-proof"].if, scope)).toBe(asked);
  });

  it.each([
    [
      "mac-proof",
      ARM64,
      "portable-secure-read",
      { platform_target: "macos-arm64" },
      "mac-arm64-secure-read",
    ],
    [
      "mac-smoke-proof",
      "Cross-platform smoke (macos-latest)",
      "cross-platform-smoke",
      { os: "macos-latest" },
      "mac-arm64-smoke",
    ],
  ])("passes the decision of %s to the measuring job", async (id, name, leg, matrix, check) => {
    const published = await verifiedTree(pullRequestRun({ [name]: "cancelled" }));
    const job = workflow.jobs[leg];
    const requireProof = job.steps.find(
      (step) => step.name === "Require the signed proof of our Mac",
    );
    expect(requireProof.if).toContain(id);
    for (const covered of [[], [check]]) {
      const needs = needsOf(published, covered);
      expect(needs[id].result).toBe("success");
      const scope = scopeOf({ github: DEV_PUSH, matrix, needs });
      const env = { OURS: String(interpolate(job.env.OURS, scope)), PROVEN: "false" };
      expect(evaluateCondition(requireProof.if, scopeOf({ github: DEV_PUSH, needs, env }))).toBe(
        covered.length > 0,
      );
    }
    expect(measuringLegs(published)).toContain(name);
  });

  it("measures nothing after a green pull-request run", async () => {
    const published = await verifiedTree(pullRequestRun({}, { conclusion: "success" }));
    expect(measuringLegs(published)).toEqual([MERGES_FILES]);
    expect(ciVerdict(published)).toBe("success");
  });

  // The recorded shape of #4969: three attempts, each listing every job, the arm64 leg cancelled
  // twice for want of a machine and queued a third time while `dev` started. With the jobs that
  // are never reused the list is longer than one page of the API.
  it("measures only the leg that got no machine (#4969)", async () => {
    const others = ["Protected branch gate", "Change scope", "Secret scan", "Verified tree"];
    const listed = [...others, "Sonar early signal", ...EVERY_LEG];
    const jobs = [1, 2, 3].flatMap((attempt) =>
      listed.map((name) => ({
        name,
        run_attempt: attempt,
        steps: HOSTED_STEPS,
        conclusion: name === ARM64 ? (attempt === 3 ? null : "cancelled") : "success",
      })),
    );
    expect(jobs.length).toBeGreaterThan(100);
    const published = await verifiedTree(pullRequestRun({}, { jobs, conclusion: null }));
    expect(measuringLegs(published).toSorted()).toEqual([MERGES_FILES, ARM64].toSorted());
    expect(ciVerdict(published)).toBe("success");
    expect(ciVerdict(published, { [ARM64]: "failure" })).toBe("failure");
    expect(ciVerdict(published, { [ARM64]: "cancelled" })).toBe("failure");
  });

  // Merged before the run had ended, as #4934 (1.7.2) was: package shards 1, 4 and 6, script
  // shard 3, two browser shards and four more jobs had no result.
  it("measures only the unfinished jobs of a run that was overtaken by the merge (#4934)", async () => {
    const unfinished = [
      "Coverage shard (packages 1/6)",
      "Coverage shard (packages 4/6)",
      "Coverage shard (packages 6/6)",
      "Coverage shard (scripts 3/3)",
      "Firefox smoke (shard 2/2)",
      "WebKit smoke (shard 1/2)",
      "WebKit smoke (shard 2/2)",
      "Cross-platform smoke (macos-latest)",
      "Core quality",
      "ui",
    ];
    const failed = Object.fromEntries(unfinished.map((name) => [name, null]));
    const published = await verifiedTree(pullRequestRun(failed));
    expect(measuringLegs(published).toSorted()).toEqual([MERGES_FILES, ...unfinished].toSorted());
    expect(published["coverage-package-blobs"]).toBe("coverage-blob-packages-[235]");
    expect(published["coverage-script-blobs"]).toBe("coverage-blob-scripts-[12]");
    expect(ciVerdict(published)).toBe("success");
  });

  it.each(EVERY_LEG.filter((name) => name !== MERGES_FILES))(
    "measures %s alone when it alone is unproven, and is red when it fails",
    async (name) => {
      for (const conclusion of ["failure", "cancelled", "skipped", "timed_out", null]) {
        const published = await verifiedTree(pullRequestRun({ [name]: conclusion }));
        expect(measuringLegs(published).toSorted()).toEqual([MERGES_FILES, name].toSorted());
      }
      const pullRequest = pullRequestRun({ [name]: "failure" });
      const published = await verifiedTree(pullRequest);
      expect(ciVerdict(published)).toBe("success");
      if (artifactOf(name) === undefined) {
        expect(ciVerdict(published, { [name]: "failure" })).toBe("failure");
        return;
      }
      // `ci` learns of a failed suite from the job that merges the files and refuses to.
      expect(collectedCoverage(published, pullRequest, "failure").accepted).toBe(false);
      expect(ciVerdict(published, { [MERGES_FILES]: "failure" })).toBe("failure");
    },
  );

  it.each([
    ["none", []],
    ["a job outside the coverage chain", [ARM64]],
    ["one package shard", ["Coverage shard (packages 4/6)"]],
    ["one script shard", ["Coverage shard (scripts 2/3)"]],
    ["keiko-ui", ["Coverage suite (keiko-ui)"]],
    ["shards of both suites", ["Coverage shard (packages 1/6)", "Coverage shard (scripts 3/3)"]],
    ["every script shard", [1, 2, 3].map((n) => `Coverage shard (scripts ${n}/3)`)],
    ["every coverage leg", [...ARTIFACTS.keys(), "Coverage suite (keiko-ui)"]],
  ])("collects every coverage file exactly once when unproven is: %s", async (_label, names) => {
    const pullRequest = pullRequestRun(Object.fromEntries(names.map((name) => [name, "failure"])));
    const collected = collectedCoverage(await verifiedTree(pullRequest), pullRequest);
    expect(collected).toEqual({
      accepted: true,
      files: EVERY_LEG.filter((name) => artifactOf(name) !== undefined)
        .map((name) => `${artifactOf(name)} from ${names.includes(name) ? "this run" : RUN}`)
        .toSorted(),
    });
  });

  it("does not take the file of a shard whose job failed, or a job whose file is gone", async () => {
    const shard = "Coverage shard (packages 2/6)";
    const late = pullRequestRun(
      { [shard]: "failure" },
      { extra: ["ci-test-plan-full", "coverage-blob-packages-2"] },
    );
    expect(measuringLegs(await verifiedTree(late))).toContain(shard);
    const gone = pullRequestRun({ [ARM64]: "cancelled" }, { without: ["coverage-blob-scripts-1"] });
    expect(measuringLegs(await verifiedTree(gone)).toSorted()).toEqual(
      [MERGES_FILES, ARM64, "Coverage shard (scripts 1/3)"].toSorted(),
    );
  });

  // The files of a scoped run hold only the selected packages, so no shard of it is a whole one.
  it("never takes a shard of a run that left out tests", async () => {
    const scoped = pullRequestRun(
      { "Coverage shard (packages 2/6)": "failure" },
      { extra: ["ci-test-plan-0123", "ci-skipped-tests-v1"] },
    );
    const measured = measuringLegs(await verifiedTree(scoped));
    for (const name of [...ARTIFACTS.keys(), "Coverage suite (keiko-ui)"]) {
      expect(measured).toContain(name);
    }
    expect(measured).not.toContain("ui");
  });

  it("measures everything when nothing is proven or the answer is unreadable", async () => {
    const nothing = Object.fromEntries(EVERY_LEG.map((name) => [name, "failure"]));
    const none = await verifiedTree(pullRequestRun(nothing));
    expect(none["tree-verified"]).toBe("false");
    expect(measuringLegs(none)).toEqual(EVERY_LEG);
    const unreadable = pullRequestRun({}, { jobs: [{ name: "ui", conclusion: "success" }] });
    await expect(verifiedTree(unreadable)).rejects.toThrow("unreadable job");
  });

  it("is red when a gate is skipped that nobody proved", async () => {
    const published = await verifiedTree(pullRequestRun({ ui: "cancelled" }));
    expect(ciVerdict(published)).toBe("success");
    expect(ciVerdict(published, { ui: "skipped" })).toBe("failure");
  });
});
