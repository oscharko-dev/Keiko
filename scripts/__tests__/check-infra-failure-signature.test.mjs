import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  CLASSIFICATION,
  INFRA_ANNOTATION_SIGNATURES,
  OBSERVER_WORKFLOW_PATH,
  RERUN_ELIGIBLE_WORKFLOW_PATHS,
  classifyJob,
  classifyRun,
  classifyRunJobs,
  collectObservation,
  MACOS_PULL_REQUEST_WORKFLOWS,
  executeInfraFailureCli,
  ghApi,
  isFailedJob,
  matchedInfraSignature,
  parseObserverOptions,
  renderDecisionSummary,
  requestRerun,
  requireRepositorySlug,
  requireRunId,
  runObserver,
} from "../check-infra-failure-signature.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OBSERVER_WORKFLOW = resolve(repoRoot, OBSERVER_WORKFLOW_PATH);
const ALLOWLISTED_LANE = ".github/workflows/ci.yml";

// Every fixture below is a redacted capture of a real GitHub REST payload; provenance and the reason
// each one exists are recorded in the fixture's own `provenance` block.
function fixture(name) {
  const url = new URL(`./fixtures/infra-failure-signature/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8"));
}

const infraRun = fixture("infra-run-allowlisted");
const observedInfraRun = fixture("infra-run-observed");
const genuineRun = fixture("genuine-run");
const mixedRun = fixture("mixed-run");
const zeroStepWithoutAnnotation = fixture("zero-step-without-annotation");
const ciRunnerNotAcquired = fixture("ci-runner-not-acquired");
const concurrencyCancelledRun = fixture("concurrency-cancelled-run");

function withRun(observation, run) {
  return { ...observation, run: { ...observation.run, ...run } };
}

function failedJobOf(observation) {
  const job = observation.jobs.find(isFailedJob);
  return { job, annotations: observation.annotations[String(job.id)] };
}

describe("infrastructure-failure signature classification", () => {
  it("classifies a run whose every failed job executed zero steps under a pinned signature as infra", () => {
    const decision = classifyRun(infraRun);

    expect(decision).toMatchObject({
      classification: CLASSIFICATION.infra,
      decision: "rerun",
      runId: 30157827347,
      runAttempt: 1,
      workflowPath: ALLOWLISTED_LANE,
      failedJobCount: 1,
      infraJobCount: 1,
      signatures: ["runner-internal-error"],
    });
  });

  it("classifies a genuinely red run as genuine even though it is on an allowlisted lane", () => {
    const decision = classifyRun(genuineRun);

    expect(decision).toMatchObject({
      classification: CLASSIFICATION.genuine,
      decision: "no-action",
      workflowPath: ALLOWLISTED_LANE,
      failedJobCount: 4,
      infraJobCount: 0,
      signatures: [],
    });
  });

  it("classifies a mixed run as genuine because rerun-failed-jobs would re-execute the genuine job", () => {
    const decision = classifyRun(mixedRun);

    expect(decision).toMatchObject({
      classification: CLASSIFICATION.genuine,
      decision: "no-action",
      failedJobCount: 2,
      infraJobCount: 1,
    });
  });

  it("re-runs at most twice, so a persistent shortage ends red", () => {
    expect(classifyRun(withRun(infraRun, { run_attempt: 2 })).decision).toBe("rerun");
    for (const attempt of [3, 4, 17]) {
      expect(classifyRun(withRun(infraRun, { run_attempt: attempt }))).toMatchObject({
        classification: CLASSIFICATION.alreadyAttempted,
        decision: "no-action",
      });
    }
  });

  it("leaves a run alone that somebody re-ran before the observer read it", () => {
    for (const status of ["queued", "in_progress", undefined]) {
      expect(classifyRun(withRun(infraRun, { run_attempt: 2, status }))).toMatchObject({
        classification: CLASSIFICATION.alreadyAttempted,
        decision: "no-action",
      });
    }
  });

  it("never brings back a run that somebody cancelled, even with a job that got no runner", () => {
    expect(classifyRun(ciRunnerNotAcquired).decision).toBe("rerun");
    expect(classifyRun(withRun(ciRunnerNotAcquired, { conclusion: "cancelled" }))).toMatchObject({
      classification: CLASSIFICATION.genuine,
      decision: "no-action",
    });
  });

  it("leaves a failed run alone in which somebody cancelled one job beside the shortage", () => {
    const stopped = { id: 9, name: "Core quality", conclusion: "cancelled", steps: [] };
    const jobs = [...ciRunnerNotAcquired.jobs, stopped];
    const annotations = {
      ...ciRunnerNotAcquired.annotations,
      9: [{ annotation_level: "failure", message: "The run was canceled by @someone." }],
    };
    const observation = { ...ciRunnerNotAcquired, jobs, jobsTotal: jobs.length, annotations };
    expect(classifyRun(observation).decision).toBe("no-action");
  });

  it("takes no action on its own workflow_run payload", () => {
    const decision = classifyRun(withRun(infraRun, { path: OBSERVER_WORKFLOW_PATH }));

    expect(decision).toMatchObject({
      classification: CLASSIFICATION.selfEvent,
      decision: "no-action",
    });
  });

  it("excludes every lane that is not on the path allowlist, including a rename", () => {
    const excluded = [
      ".github/workflows/nightly-perf-evidence.yml",
      ".github/workflows/mutation-security.yml",
      ".github/workflows/keiko-for-quality-action.yml",
      ".github/workflows/osv-scanner.yml",
      ".github/workflows/ci-renamed.yml",
      "dynamic/github-code-scanning/codeql",
      "ci.yml",
    ];

    for (const path of excluded) {
      expect(classifyRun(withRun(infraRun, { path }))).toMatchObject({
        classification: CLASSIFICATION.excludedLane,
        decision: "no-action",
        workflowPath: path,
      });
    }
  });

  it("excludes the incident run as observed, because its lane is deliberately not allowlisted", () => {
    expect(classifyRun(observedInfraRun)).toMatchObject({
      classification: CLASSIFICATION.excludedLane,
      decision: "no-action",
      workflowPath: ".github/workflows/keiko-for-quality-action.yml",
    });
  });

  it("fails closed on a malformed or unexpected payload", () => {
    const malformed = [
      undefined,
      null,
      42,
      {},
      { run: null },
      { run: {} },
      { run: { id: "30157827347", run_attempt: 1, path: ALLOWLISTED_LANE } },
      { run: { id: 0, run_attempt: 1, path: ALLOWLISTED_LANE } },
      { run: { id: 1, run_attempt: 0, path: ALLOWLISTED_LANE } },
      { run: { id: 1, run_attempt: 1.5, path: ALLOWLISTED_LANE } },
      { run: { id: 1, run_attempt: 1, path: "" } },
      { run: { id: 1, run_attempt: 1 } },
    ];

    for (const observation of malformed) {
      expect(classifyRun(observation)).toMatchObject({
        classification: CLASSIFICATION.genuine,
        decision: "no-action",
      });
    }
  });

  it("fails closed when the job list is missing or provably truncated", () => {
    const base = withRun(infraRun, {});

    expect(classifyRun({ ...base, jobs: undefined })).toMatchObject({
      classification: CLASSIFICATION.genuine,
      reason: "job list is missing or incomplete",
    });
    expect(classifyRun({ ...base, jobsTotal: base.jobs.length + 1 })).toMatchObject({
      classification: CLASSIFICATION.genuine,
      reason: "job list is missing or incomplete",
    });
    expect(classifyRun({ ...base, jobsTotal: "2" })).toMatchObject({
      classification: CLASSIFICATION.genuine,
      reason: "job list is missing or incomplete",
    });
  });

  it("does not treat a run without any failed job as vacuously infrastructure weather", () => {
    const decision = classifyRun({
      ...infraRun,
      jobsTotal: 1,
      jobs: [{ id: 1, name: "ci", conclusion: "success", steps: [{ conclusion: "success" }] }],
    });

    expect(decision).toMatchObject({
      classification: CLASSIFICATION.genuine,
      decision: "no-action",
      failedJobCount: 0,
      infraJobCount: 0,
      reason: "the run reports no failed job",
    });
  });

  it("treats an unknown job conclusion as failed, so it must carry the signature itself", () => {
    const infraJob = infraRun.jobs.find(isFailedJob);
    const decision = classifyRun({
      ...infraRun,
      jobsTotal: 2,
      jobs: [infraJob, { id: 7, name: "timed out", conclusion: "timed_out", steps: [] }],
    });

    expect(decision).toMatchObject({
      classification: CLASSIFICATION.genuine,
      failedJobCount: 2,
      infraJobCount: 1,
    });
  });
});

describe("per-job classification", () => {
  it("accepts the observed runner internal error", () => {
    const { job, annotations } = failedJobOf(infraRun);

    expect(classifyJob(job, annotations)).toMatchObject({
      classification: CLASSIFICATION.infra,
      signature: "runner-internal-error",
    });
  });

  it("rejects a zero-step job that carries no annotation at all", () => {
    const { job, annotations } = failedJobOf(zeroStepWithoutAnnotation);

    expect(annotations).toEqual([]);
    expect(classifyJob(job, annotations)).toMatchObject({
      classification: CLASSIFICATION.genuine,
      reason: "no pinned runner-failure signature",
    });
  });

  it("rejects a zero-step job cancelled by a higher-priority concurrency request", () => {
    const { job, annotations } = failedJobOf(concurrencyCancelledRun);

    expect(annotations[0].message).toContain("Canceling since a higher priority waiting request");
    expect(classifyJob(job, annotations)).toMatchObject({
      classification: CLASSIFICATION.genuine,
      reason: "no pinned runner-failure signature",
    });
  });

  it("rejects every failed job of a genuinely red run", () => {
    for (const job of genuineRun.jobs.filter(isFailedJob)) {
      const verdict = classifyJob(job, genuineRun.annotations[String(job.id)]);
      expect(verdict.classification).toBe(CLASSIFICATION.genuine);
      expect(verdict.reason).toMatch(/step\(s\) executed$/u);
    }
  });

  it("counts only steps that reached a terminal state", () => {
    const annotations = infraRun.annotations["89678551433"];
    const queued = { id: 1, conclusion: "failure", steps: [{ conclusion: null }, {}] };
    const ran = { id: 1, conclusion: "failure", steps: [{ conclusion: "skipped" }] };

    expect(classifyJob(queued, annotations).classification).toBe(CLASSIFICATION.infra);
    expect(classifyJob(ran, annotations)).toMatchObject({
      classification: CLASSIFICATION.genuine,
      reason: "1 step(s) executed",
    });
  });

  it("fails closed on a job with no step list and on a malformed job", () => {
    const annotations = infraRun.annotations["89678551433"];

    expect(classifyJob({ id: 1, conclusion: "failure" }, annotations)).toMatchObject({
      classification: CLASSIFICATION.genuine,
      reason: "job payload carries no step list",
    });
    expect(classifyJob(null, annotations)).toMatchObject({
      classification: CLASSIFICATION.genuine,
      reason: "job payload is malformed",
    });
  });

  it("treats a job whose conclusion is missing or non-string as failed", () => {
    expect(isFailedJob({ conclusion: "success" })).toBe(false);
    expect(isFailedJob({ conclusion: "skipped" })).toBe(false);
    expect(isFailedJob({ conclusion: "neutral" })).toBe(false);
    expect(isFailedJob({ conclusion: null })).toBe(true);
    expect(isFailedJob({})).toBe(true);
    expect(isFailedJob("job")).toBe(true);
  });
});

describe("pinned annotation signatures", () => {
  const message = "GitHub Actions has encountered an internal error when running your job.";

  it("matches the observed wording case-insensitively and without the trailing period", () => {
    expect(matchedInfraSignature([{ annotation_level: "failure", message }])).toBe(
      "runner-internal-error",
    );
    expect(
      matchedInfraSignature([
        { annotation_level: "failure", message: `  ${message.slice(0, -1).toUpperCase()}  ` },
      ]),
    ).toBe("runner-internal-error");
  });

  it("ignores the same wording at a non-failure annotation level", () => {
    expect(matchedInfraSignature([{ annotation_level: "notice", message }])).toBeUndefined();
    expect(matchedInfraSignature([{ annotation_level: "warning", message }])).toBeUndefined();
  });

  it("does not match a message that merely contains the wording", () => {
    const embedded = `Step failed. ${message} See the log.`;

    expect(
      matchedInfraSignature([{ annotation_level: "failure", message: embedded }]),
    ).toBeUndefined();
  });

  it("ignores malformed annotation entries and a non-array payload", () => {
    expect(matchedInfraSignature(undefined)).toBeUndefined();
    expect(matchedInfraSignature("failure")).toBeUndefined();
    expect(matchedInfraSignature([null, 7, {}, { annotation_level: "failure" }])).toBeUndefined();
  });

  it("keeps every signature id unique so a decision record is unambiguous", () => {
    const ids = INFRA_ANNOTATION_SIGNATURES.map((signature) => signature.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("runner-internal-error");
  });
});

// #4804: GitHub's wording when it never assigned a hosted runner (job 154513801004 of the 1.5.17
// release run 50111895016, 2026-12-17), and the classification a lane-owning caller receives.
describe("a job GitHub never assigned a runner", () => {
  const NOT_ACQUIRED = {
    annotation_level: "failure",
    message: "The job was not acquired by Runner of type hosted even after multiple attempts",
  };
  const run = { id: 50_111_895_016, run_attempt: 1, path: ".github/workflows/release.yml" };
  const unacquired = { id: 1, conclusion: "cancelled", steps: [] };
  const passed = { id: 2, conclusion: "success", steps: [{ conclusion: "success" }] };

  function observation(overrides = {}) {
    return {
      run,
      jobs: [unacquired, passed],
      jobsTotal: 2,
      annotations: { 1: [NOT_ACQUIRED] },
      ...overrides,
    };
  }

  it("matches the pinned not-acquired signature only on a zero-step job", () => {
    expect(matchedInfraSignature([NOT_ACQUIRED])).toBe("runner-not-acquired");
    expect(classifyJob(unacquired, [NOT_ACQUIRED]).classification).toBe(CLASSIFICATION.infra);
    expect(
      classifyJob({ ...unacquired, steps: [{ conclusion: "success" }] }, [NOT_ACQUIRED])
        .classification,
    ).toBe(CLASSIFICATION.genuine);
  });

  it("classifies a lane outside the allowlist for its owning caller, never through classifyRun", () => {
    expect(classifyRunJobs(observation()).decision).toBe("rerun");
    expect(classifyRun(observation()).classification).toBe(CLASSIFICATION.excludedLane);
  });

  it("keeps every other rule for the owning caller", () => {
    expect(classifyRunJobs(observation({ run: { ...run, run_attempt: 2 } })).classification).toBe(
      CLASSIFICATION.alreadyAttempted,
    );
    expect(classifyRunJobs(observation({ annotations: {} })).decision).toBe("no-action");
    expect(classifyRunJobs(observation({ jobsTotal: 3 })).decision).toBe("no-action");
    expect(classifyRunJobs(observation({ run: undefined })).decision).toBe("no-action");
  });
});

describe("the ci aggregate of a run that lacked a runner", () => {
  const lane = ".github/workflows/ci.yml";
  const macos = ciRunnerNotAcquired.jobs.find((job) => job.conclusion === "cancelled");
  const aggregate = ciRunnerNotAcquired.jobs.find((job) => job.name === "ci");

  function withJobs(jobs) {
    return { ...ciRunnerNotAcquired, jobs, jobsTotal: jobs.length };
  }

  it("re-runs the recorded run although its aggregate executed a step and failed", () => {
    expect(isFailedJob(aggregate)).toBe(true);
    expect(classifyRun(ciRunnerNotAcquired)).toMatchObject({
      classification: CLASSIFICATION.infra,
      decision: "rerun",
      failedJobCount: 2,
      infraJobCount: 1,
      signatures: ["runner-not-acquired"],
    });
  });

  it("never re-runs a run in which only the aggregate failed", () => {
    expect(classifyRun(withJobs([aggregate]))).toMatchObject({
      classification: CLASSIFICATION.genuine,
      decision: "no-action",
    });
  });

  it("judges an aggregate that got no runner itself like every other job", () => {
    const starved = { ...aggregate, conclusion: "cancelled", steps: [] };
    const annotations = {
      ...ciRunnerNotAcquired.annotations,
      [String(aggregate.id)]: ciRunnerNotAcquired.annotations[String(macos.id)],
    };
    expect(classifyRun({ ...withJobs([starved]), annotations }).classification).toBe(
      CLASSIFICATION.infra,
    );
    expect(classifyRun({ ...withJobs([macos, starved]), annotations: {} }).classification).toBe(
      CLASSIFICATION.genuine,
    );
    const unannotated = { [String(macos.id)]: annotations[String(macos.id)] };
    expect(
      classifyRun({ ...withJobs([macos, starved]), annotations: unannotated }).classification,
    ).toBe(CLASSIFICATION.genuine);
  });

  it("never re-runs a run in which a measuring job failed beside the shortage", () => {
    const red = { id: 7, name: "Core quality", conclusion: "failure", steps: aggregate.steps };
    expect(classifyRun(withJobs([macos, aggregate, red])).classification).toBe(
      CLASSIFICATION.genuine,
    );
  });

  it("excuses the aggregate only by its exact name and only on its own workflow", () => {
    const renamed = { ...aggregate, name: "ci lint" };
    expect(classifyRun(withJobs([macos, renamed])).decision).toBe("no-action");
    const elsewhere = withRun(ciRunnerNotAcquired, {
      path: ".github/workflows/workflow-hygiene.yml",
    });
    expect(classifyRun(elsewhere).decision).toBe("no-action");
  });

  it("names a job that really exists, joins other jobs and executes nothing else", () => {
    const { jobs } = parse(readFileSync(resolve(repoRoot, lane), "utf8"));
    expect(jobs.ci.name).toContain("&& 'ci' ||");
    expect(jobs.ci.needs.length).toBeGreaterThan(1);
    expect(jobs.ci.steps.map((step) => step.name)).toEqual([
      "Require every result, including provenance on push",
    ]);
  });

  it("never re-runs a head the pull request has left, because that would cancel the newer run", () => {
    for (const isCurrent of [false, undefined]) {
      expect(classifyRun({ ...ciRunnerNotAcquired, isCurrent })).toMatchObject({
        classification: CLASSIFICATION.superseded,
        decision: "no-action",
      });
    }
  });
});

describe("a run that a newer one replaced", () => {
  const head = "a".repeat(40);
  const pull = { state: "open", head: { sha: head } };
  const own = { ...ciRunnerNotAcquired.run, head_sha: head, head_branch: "fix/a&b", run_number: 7 };
  own.head_repository = { full_name: "o/r" };

  // Answers the REST reads of the production collector; an unexpected path fails the test.
  function observe({
    run = {},
    pulls = [pull],
    runs,
    jobs = ciRunnerNotAcquired.jobs,
    now,
    tagged = [{ ref: "refs/tags/v1.7.2", object: { type: "commit", sha: head } }],
  } = {}) {
    const observed = { ...own, ...run };
    let reads = 0;
    const request = vi.fn((path) => {
      if (path.includes("/annotations?")) {
        const id = /check-runs\/(\d+)\//u.exec(path)[1];
        return ciRunnerNotAcquired.annotations[id] ?? [];
      }
      if (path.includes("/jobs?")) return { total_count: jobs.length, jobs };
      if (path.endsWith("/pulls?per_page=100")) return pulls;
      if (path === "repos/o/r/git/matching-refs/tags/v1.7.2") return tagged;
      if (path === "repos/o/r/git/tags/annotated") return { object: { sha: head } };
      if (path.includes("/actions/workflows/")) return { workflow_runs: runs ?? [observed] };
      expect(path).toBe(`repos/o/r/actions/runs/${String(own.id)}`);
      reads += 1;
      return reads === 1 ? observed : { ...observed, ...now };
    });
    const decision = classifyRun(collectObservation(own.id, { repository: "o/r", request }));
    return { decision, paths: request.mock.calls.map(([path]) => path) };
  }

  it("re-runs the newest run of an open pull request", () => {
    const { decision, paths } = observe();
    expect(decision.classification).toBe(CLASSIFICATION.infra);
    expect(paths).toContain(
      "repos/o/r/actions/workflows/ci.yml/runs?event=pull_request&branch=fix%2Fa%26b&per_page=100",
    );
  });

  it("leaves a run alone whose head is no longer the head of an open pull request", () => {
    for (const pulls of [
      [],
      [{ ...pull, state: "closed" }],
      [{ ...pull, head: { sha: "b".repeat(40) } }],
      [{ state: "open" }, null],
      { message: "unexpected" },
    ]) {
      expect(observe({ pulls }).decision.classification).toBe(CLASSIFICATION.superseded);
    }
    const hostile = observe({ run: { head_sha: "../../x" } });
    expect(hostile.decision.classification).toBe(CLASSIFICATION.superseded);
    expect(hostile.paths.some((path) => path.includes("/pulls"))).toBe(false);
  });

  // A reopen, or an edit in workflow-hygiene.yml, starts a newer run on the SAME head. The re-run
  // would cancel it and answer for the old event.
  it.each(["queued", "in_progress", "completed"])(
    "never cancels or outlives a newer %s run of the same head",
    (status) => {
      const edited = { ...own, id: own.id + 1, run_number: 8, status };
      const { decision } = observe({ runs: [edited, own] });
      expect(decision).toMatchObject({
        classification: CLASSIFICATION.superseded,
        decision: "no-action",
      });
    },
  );

  it("ignores a same-named branch of another repository and fails closed without its own run", () => {
    const fork = { ...own, id: 1, run_number: 9, head_repository: { full_name: "fork/r" } };
    expect(observe({ runs: [fork, own] }).decision.classification).toBe(CLASSIFICATION.infra);
    for (const runs of [[], [fork]]) {
      expect(observe({ runs }).decision.classification).toBe(CLASSIFICATION.superseded);
    }
  });

  // A person can act while the observer still reads jobs and annotations.
  it.each([
    ["re-ran it and that attempt failed too", { run_attempt: 2 }],
    ["re-ran it", { status: "queued" }],
    ["cancelled it", { conclusion: "cancelled" }],
  ])("does not act on a run after somebody %s", (_label, now) => {
    for (const run of [{}, { event: "push", head_branch: "dev" }]) {
      expect(observe({ run }).decision.classification).toBe(CLASSIFICATION.infra);
      expect(observe({ run, now }).decision.classification).toBe(CLASSIFICATION.superseded);
    }
  });

  it("does not repeat a tag build after the tag was moved, and looks no pull request up for it", () => {
    const run = {
      path: ".github/workflows/portable-assets.yml",
      event: "push",
      head_branch: "v1.7.2",
    };
    const moved = { ...own, ...run, id: own.id + 1, run_number: 8 };
    const jobs = ciRunnerNotAcquired.jobs.filter(({ name }) => name !== "ci");
    const current = observe({ run, jobs });
    expect(current.decision.classification).toBe(CLASSIFICATION.infra);
    expect(current.paths.some((path) => path.includes("/pulls"))).toBe(false);
    expect(observe({ run, jobs, runs: [moved, { ...own, ...run }] }).decision.classification).toBe(
      CLASSIFICATION.superseded,
    );
  });

  it("does not repeat a tag build whose tag was deleted or names another commit", () => {
    const run = {
      path: ".github/workflows/portable-assets.yml",
      event: "push",
      head_branch: "v1.7.2",
    };
    const jobs = ciRunnerNotAcquired.jobs.filter(({ name }) => name !== "ci");
    const at = (object, ref = "refs/tags/v1.7.2") => [{ ref, object }];
    const annotated = at({ type: "tag", sha: "annotated" });
    expect(observe({ run, jobs, tagged: annotated }).decision.classification).toBe(
      CLASSIFICATION.infra,
    );
    for (const tagged of [
      [],
      { message: "Not Found" },
      at({ type: "commit", sha: "b".repeat(40) }),
      at({ type: "commit", sha: head }, "refs/tags/v1.7.20"),
    ]) {
      expect(observe({ run, jobs, tagged }).decision.classification).toBe(
        CLASSIFICATION.superseded,
      );
    }
  });

  it("asks only for a run whose jobs qualify", () => {
    for (const { decision, paths } of [
      observe({ jobs: genuineRun.jobs }),
      observe({ run: { path: ".github/workflows/osv-scanner.yml" } }),
    ]) {
      expect(decision.decision).toBe("no-action");
      expect(paths.some((path) => /\/pulls|\/workflows\//u.test(path))).toBe(false);
    }
  });
});

it("re-runs exactly these lanes", () => {
  expect([...RERUN_ELIGIBLE_WORKFLOW_PATHS].sort()).toEqual([
    ".github/workflows/ci.yml",
    ".github/workflows/coding-workbench-customer-shape.yml",
    ".github/workflows/macos-native-boundary.yml",
    ".github/workflows/nightly-test-control.yml",
    ".github/workflows/portable-assets.yml",
    ".github/workflows/workflow-hygiene.yml",
  ]);
});

it("never re-runs what somebody dispatched, on any lane", () => {
  for (const path of RERUN_ELIGIBLE_WORKFLOW_PATHS) {
    const dispatched = withRun(ciRunnerNotAcquired, { path, event: "workflow_dispatch" });
    expect(classifyRun(dispatched).classification).toBe(CLASSIFICATION.excludedLane);
  }
});

describe("release pull requests without a Mac runner", () => {
  const run = {
    ...ciRunnerNotAcquired.run,
    path: ".github/workflows/portable-assets.yml",
    head_repository: { full_name: "o/r" },
    repository: { full_name: "o/r" },
    head_sha: "a".repeat(40),
    head_branch: "release/cut",
    run_number: 7,
    pull_requests: [{ number: 7, base: { ref: "dev" } }],
  };
  const jobs = ciRunnerNotAcquired.jobs.map((job) => {
    if (job.name === "ci")
      return {
        ...job,
        name: "Report release PR packages",
        steps: [{ name: "Check both Mac package uploads in this attempt", conclusion: "failure" }],
      };
    if (isFailedJob(job)) return { ...job, name: "Stage and smoke portable asset (macos-arm64)" };
    return job;
  });
  const pr = { ...ciRunnerNotAcquired, run, jobs };

  it("checks the live PR number, repository, dev base and newest head before retrying", () => {
    const current = {
      number: 7,
      state: "open",
      base: { ref: "dev" },
      head: {
        sha: run.head_sha,
        ref: run.head_branch,
        repo: run.repository,
      },
    };
    function observe(pull, runs = [run]) {
      const request = (path) => {
        if (path.includes("/annotations?")) return pr.annotations[path.split("/").at(-2)] ?? [];
        if (path.includes("/jobs?")) return { total_count: jobs.length, jobs };
        if (path.includes("/pulls?")) return [pull];
        if (path.includes("/runs?")) return { workflow_runs: runs };
        return run;
      };
      return classifyRun(collectObservation(run.id, { repository: "o/r", request })).decision;
    }
    expect(observe(current)).toBe("rerun");
    for (const change of [
      { state: "closed" },
      { number: 8 },
      { head: { ...current.head, ref: "elsewhere" } },
      { head: { ...current.head, repo: { full_name: "fork/r" } } },
      { base: { ref: "other" } },
      { head: { ...current.head, sha: "b".repeat(40) } },
    ])
      expect(observe({ ...current, ...change })).toBe("no-action");
    expect(observe(current, [run, { ...run, id: run.id + 1, run_number: 8 }])).toBe("no-action");
  });

  it("requests a whole new attempt for either missing Mac", () => {
    for (const target of ["macos-arm64", "macos-x64"]) {
      const legs = jobs.map((job) => ({ ...job, name: job.name.replace("macos-arm64", target) }));
      const request = vi.fn();
      const { acted } = runObserver(
        { mode: "enforce", runId: run.id },
        { repository: "o/r", collect: () => ({ ...pr, jobs: legs }), request },
      );
      expect(acted).toBe(true);
      expect(request).toHaveBeenCalledExactlyOnceWith(
        "repos/o/r/actions/runs/" + String(run.id) + "/rerun",
        "POST",
      );
    }
  });

  it("leaves forks, stale heads, partial inventories, cancellations and exhausted attempts alone", () => {
    for (const change of [
      { head_repository: { full_name: "fork/r" } },
      { conclusion: "cancelled" },
      { pull_requests: [] },
      { pull_requests: [null] },
      { pull_requests: [...run.pull_requests, ...run.pull_requests] },
      { run_attempt: 3 },
      { event: "schedule" },
    ])
      expect(classifyRun(withRun(pr, change)).decision).toBe("no-action");
    expect(classifyRun({ ...pr, isCurrent: false }).decision).toBe("no-action");
    expect(classifyRun({ ...pr, jobsTotal: 4 }).decision).toBe("no-action");
  });

  it("requires a pinned zero-step Mac failure and no genuine failure", () => {
    for (const change of [
      { name: "Stage and smoke portable asset (windows-x64)" },
      { steps: [{ conclusion: "failure" }] },
    ]) {
      const changed = jobs.map((job) => (job.name.includes("macos") ? { ...job, ...change } : job));
      expect(classifyRun({ ...pr, jobs: changed }).decision).toBe("no-action");
    }
    const reportError = jobs.map((job) =>
      job.name.startsWith("Report")
        ? { ...job, steps: [{ name: "Checkout", conclusion: "failure" }] }
        : job,
    );
    expect(classifyRun({ ...pr, jobs: reportError }).decision).toBe("no-action");
    expect(classifyRun({ ...pr, annotations: {} }).decision).toBe("no-action");
    expect(
      classifyRun({ ...pr, jobs: [...jobs, failedJobOf(genuineRun).job], jobsTotal: 4 }).decision,
    ).toBe("no-action");
  });
});

describe("the stable tag build", () => {
  const path = ".github/workflows/portable-assets.yml";
  const tagBuild = {
    ...withRun(infraRun, { path, event: "push", head_branch: "v1.7.2" }),
    isCurrent: true,
  };

  it("is re-run, another branch, a beta tag and a dispatch are not", () => {
    expect(classifyRun(tagBuild).decision).toBe("rerun");
    for (const run of [
      { head_branch: "feat/x" },
      { head_branch: "v1.7.2-beta.1" },
      { head_branch: undefined },
      { event: "workflow_dispatch" },
      { event: "schedule" },
    ]) {
      expect(classifyRun(withRun(tagBuild, run)).classification).toBe(CLASSIFICATION.excludedLane);
    }
  });

  it.each([
    [
      "a build that keeps its earlier stages re-runs only its failed jobs",
      true,
      "rerun-failed-jobs",
    ],
    ["a build that cannot keep them is re-run whole", false, "rerun"],
    ["a build of unknown kind is re-run whole", undefined, "rerun"],
  ])("%s", (_name, keepsEarlierStages, scope) => {
    const request = vi.fn();
    requestRerun(5, path, { repository: "o/r", request, keepsEarlierStages });
    expect(request).toHaveBeenCalledExactlyOnceWith(`repos/o/r/actions/runs/5/${scope}`, "POST");
  });
});

describe("the dev rehearsal", () => {
  const path = ".github/workflows/portable-assets.yml";
  const own = {
    ...ciRunnerNotAcquired.run,
    path,
    event: "push",
    head_branch: "dev",
    run_number: 7,
    head_repository: { full_name: "o/r" },
    head_sha: "a".repeat(40),
    created_at: "2026-12-22T11:03:26Z",
  };
  const today = Date.parse("2026-12-22T12:00:00Z");
  const jobs = ciRunnerNotAcquired.jobs.filter(({ name }) => name !== "ci");
  const ACTIVE =
    /actions\/runs\?event=pull_request&status=(requested|waiting|queued|pending|in_progress)&/u;

  const refs = (head) => ({
    "repos/o/r/git/ref/heads/dev": { object: { sha: head } },
    "repos/o/r/git/matching-refs/tags/v1.7.3": [
      { ref: "refs/tags/v1.7.3", object: { type: "commit", sha: own.head_sha } },
    ],
  });

  // Answers the REST reads of the production collector; an unexpected path fails the test.
  /** What GitHub answers: the value, or the error its request would throw. */
  function answered(value) {
    if (value instanceof Error) throw value;
    return value;
  }

  const annotationsOf = (requested) =>
    ciRunnerNotAcquired.annotations[/check-runs\/(\d+)\//u.exec(requested)[1]] ?? [];

  function sweep({
    active = {},
    runs = [own],
    head = own.head_sha,
    now = today,
    listed = jobs,
    target = "rehearsal",
    tagRuns = [],
    support = { type: "file" },
  } = {}) {
    const request = vi.fn((requested) => {
      if (requested.includes("/annotations?")) return annotationsOf(requested);
      if (requested.includes("/jobs?")) return { total_count: listed.length, jobs: listed };
      const status = ACTIVE.exec(requested)?.[1];
      if (status !== undefined) return active[status] ?? { total_count: 0, workflow_runs: [] };
      if (requested.endsWith("event=push&per_page=100")) return { workflow_runs: tagRuns };
      if (requested.includes("/actions/workflows/")) return { workflow_runs: runs };
      if (requested.startsWith("repos/o/r/git/")) return refs(head)[requested];
      if (requested.startsWith("repos/o/r/contents/")) return answered(support);
      const read = [...runs, ...tagRuns].find(
        ({ id }) => requested === `repos/o/r/actions/runs/${String(id)}`,
      );
      expect(read, requested).toBeDefined();
      return read;
    });
    const rerun = vi.fn();
    const { decision } = runObserver(
      parseObserverOptions(["--sweep", target, "--mode", "enforce"]),
      {
        repository: "o/r",
        request,
        rerun,
        now,
      },
    );
    return { decision, rerun, paths: request.mock.calls.map(([requested]) => requested) };
  }

  const running = (workflowPath) => ({ total_count: 1, workflow_runs: [{ path: workflowPath }] });

  it("is taken up by the sweep and re-run whole while no pull request wants a macOS runner", () => {
    const { decision, rerun, paths } = sweep({
      active: { in_progress: running(".github/workflows/workflow-hygiene.yml") },
    });
    expect(paths[0]).toBe(
      "repos/o/r/actions/workflows/portable-assets.yml/runs?event=push&branch=dev&per_page=1",
    );
    expect(decision.classification).toBe(CLASSIFICATION.infra);
    expect(rerun).toHaveBeenCalledExactlyOnceWith(
      own.id,
      path,
      expect.objectContaining({ keepsEarlierStages: false }),
    );
  });

  it.each([
    ".github/workflows/macos-native-boundary.yml",
    ".github/workflows/npm-folder-qualify.yml",
  ])("does not reserve a PR place for nightly qualification %s", (name) => {
    const { decision, rerun } = sweep({ active: { in_progress: running(name) } });
    expect(decision.classification).toBe(CLASSIFICATION.infra);
    expect(rerun).toHaveBeenCalledExactlyOnceWith(
      own.id,
      path,
      expect.objectContaining({ keepsEarlierStages: false }),
    );
  });

  it.each([
    ["requested", ".github/workflows/ci.yml"],
    ["waiting", ".github/workflows/portable-assets.yml"],
    ["queued", ".github/workflows/ci.yml"],
    ["pending", ".github/workflows/coding-workbench-customer-shape.yml"],
    ["in_progress", ".github/workflows/portable-assets.yml"],
  ])("waits while a %s pull request run of %s needs the runners", (status, workflowPath) => {
    const { decision, rerun } = sweep({ active: { [status]: running(workflowPath) } });
    expect(decision).toMatchObject({
      classification: CLASSIFICATION.deferred,
      decision: "no-action",
    });
    expect(rerun).not.toHaveBeenCalled();
  });

  it("waits when the active runs cannot be read completely", () => {
    for (const page of [
      { message: "unexpected" },
      { total_count: 101, workflow_runs: [] },
      { workflow_runs: [] },
    ]) {
      const { decision } = sweep({ active: { queued: page } });
      expect(decision.classification).toBe(CLASSIFICATION.deferred);
    }
  });

  it("is left alone once dev moved on, whether or not the new head has a run", () => {
    const newer = { ...own, id: own.id + 1, run_number: 8, status: "queued" };
    expect(sweep({ runs: [newer, own] }).decision.classification).toBe(
      CLASSIFICATION.alreadyAttempted,
    );
    // A newer commit without a portable run of its own: a re-run would find no build to own.
    const { decision, rerun } = sweep({ head: "b".repeat(40) });
    expect(decision.classification).toBe(CLASSIFICATION.superseded);
    expect(rerun).not.toHaveBeenCalled();
  });

  it("stops at the third attempt and does nothing for a cancelled or a green rehearsal", () => {
    const green = jobs.map((job) => ({ ...job, conclusion: "success" }));
    for (const input of [
      { runs: [{ ...own, run_attempt: 3 }] },
      { runs: [{ ...own, conclusion: "cancelled" }] },
      { runs: [{ ...own, conclusion: "success" }], listed: green },
    ]) {
      expect(sweep(input).rerun).not.toHaveBeenCalled();
    }
  });

  it("has nothing to do without a rehearsal GitHub would still re-run", () => {
    for (const input of [
      { runs: [] },
      { now: Date.parse("2027-01-21T00:00:00Z") },
      { runs: [{ ...own, created_at: undefined }] },
    ]) {
      const { decision, rerun, paths } = sweep(input);
      expect(decision).toMatchObject({ classification: "genuine", runId: null });
      expect(paths).toHaveLength(1);
      expect(paths[0]).toContain("branch=dev&per_page=1");
      expect(rerun).not.toHaveBeenCalled();
    }
  });

  const release = { ...own, id: 9001, head_branch: "v1.7.3", run_number: 9 };
  const sweepRelease = (run) => sweep({ target: "release", tagRuns: [own, run], runs: [run] });

  it.each([
    ["accepts stages of earlier attempts", { type: "file" }, true],
    ["predates that and demands one attempt", new Error("HTTP 404"), false],
  ])("keeps earlier stages only when the tagged commit %s", (_name, support, keeps) => {
    const run = { ...release, run_attempt: 3 };
    const { rerun, paths } = sweep({
      target: "release",
      tagRuns: [own, run],
      runs: [run],
      support,
    });
    expect(paths).toContain(
      `repos/o/r/contents/scripts/lib/portable-stage-attempt.mjs?ref=${run.head_sha}`,
    );
    expect(rerun).toHaveBeenCalledExactlyOnceWith(
      release.id,
      path,
      expect.objectContaining({ keepsEarlierStages: keeps }),
    );
  });

  it.each([3, 5, 7])("lets the sweep carry a tag build on after attempt %i", (attempt) => {
    const { decision, rerun } = sweepRelease({ ...release, run_attempt: attempt });
    expect(decision.classification).toBe(CLASSIFICATION.infra);
    expect(rerun).toHaveBeenCalledExactlyOnceWith(
      release.id,
      path,
      expect.objectContaining({ keepsEarlierStages: true }),
    );
  });

  it("stops a tag build at eight attempts, and its completion observer already at three", () => {
    expect(sweepRelease({ ...release, run_attempt: 8 }).rerun).not.toHaveBeenCalled();
    const observed = { ...ciRunnerNotAcquired, jobs, jobsTotal: jobs.length, isCurrent: true };
    expect(classifyRun({ ...observed, run: { ...release, run_attempt: 3 } }).classification).toBe(
      CLASSIFICATION.alreadyAttempted,
    );
  });

  it("carries no tag build on whose failure is real", () => {
    const real = jobs.map((job) => ({
      ...job,
      steps: [{ name: "Stage", conclusion: "failure" }],
    }));
    const { decision, rerun } = sweep({
      target: "release",
      tagRuns: [release],
      runs: [release],
      listed: real,
    });
    expect(decision.classification).toBe(CLASSIFICATION.genuine);
    expect(rerun).not.toHaveBeenCalled();
  });

  it("keeps a rehearsal waiting while a tag build is not finished", () => {
    const { decision } = sweep({ tagRuns: [{ ...release, status: "queued" }] });
    expect(decision.classification).toBe(CLASSIFICATION.deferred);
  });

  it("rejects a sweep without a known target", () => {
    for (const argv of [["--sweep"], ["--sweep", "everything"]]) {
      expect(() => parseObserverOptions(argv)).toThrow(/--sweep must be/u);
    }
  });

  it("waits for every workflow that can take a macOS runner for a pull request", () => {
    const directory = resolve(repoRoot, ".github", "workflows");
    const macosPullRequest = readdirSync(directory)
      .filter((file) => {
        const source = readFileSync(resolve(directory, file), "utf8");
        return /^ {2}pull_request:/mu.test(source) && /\bmacos-(?:\d|latest)/u.test(source);
      })
      .map((file) => `.github/workflows/${file}`);
    expect([...MACOS_PULL_REQUEST_WORKFLOWS].sort()).toEqual(macosPullRequest.sort());
  });

  it("never waits for runners as a tag build: a release goes first", () => {
    const tag = { ...ciRunnerNotAcquired, jobs, jobsTotal: jobs.length, isCurrent: true };
    const run = { ...own, head_branch: "v1.7.2" };
    expect(classifyRun({ ...tag, run }).classification).toBe(CLASSIFICATION.infra);
    expect(classifyRun({ ...tag, run: own }).classification).toBe(CLASSIFICATION.deferred);
  });
});

describe("a re-run of the dev rehearsal", () => {
  const workflow = readFileSync(resolve(repoRoot, ".github/workflows/portable-assets.yml"), "utf8");

  it("measures even a Windows re-run and keeps the planner on the nightly bundle", () => {
    const { jobs } = parse(workflow);
    expect(jobs.stage.if).not.toContain("run_attempt");
    expect(jobs.stage.if).not.toContain("outputs.ready");
    expect(jobs.assemble.if).toContain("needs.rehearsal-readiness.outputs.ready == 'true'");
  });
});

describe("input validation", () => {
  it("requires a repository slug of the form owner/name", () => {
    expect(requireRepositorySlug("oscharko-dev/Keiko")).toBe("oscharko-dev/Keiko");
    for (const value of [undefined, "", "Keiko", "owner/name/extra", "owner/na me", 7]) {
      expect(() => requireRepositorySlug(value)).toThrow(/repository slug/u);
    }
  });

  it("requires a positive integer run id", () => {
    expect(requireRunId(30157827347)).toBe("30157827347");
    expect(requireRunId("30157827347")).toBe("30157827347");
    for (const value of [undefined, "", "0", "-1", "1e3", "12 34", "../../etc", 0]) {
      expect(() => requireRunId(value)).toThrow(/run id/u);
    }
  });
});

describe("GitHub REST access", () => {
  const ok = { status: 0, stdout: '{"id":1}' };

  it("passes the api path through and parses the response", () => {
    const execute = vi.fn().mockReturnValue(ok);

    expect(ghApi("repos/o/r/actions/runs/1", { execute, ghExecutable: "/usr/bin/gh" })).toEqual({
      id: 1,
    });
    expect(execute).toHaveBeenCalledWith(
      "/usr/bin/gh",
      ["api", "repos/o/r/actions/runs/1"],
      expect.objectContaining({ encoding: "utf8" }),
    );
  });

  it("sends an explicit method when one is requested", () => {
    const execute = vi.fn().mockReturnValue({ status: 0, stdout: "" });

    expect(ghApi("repos/o/r/x", { execute, ghExecutable: "gh", method: "POST" })).toBeUndefined();
    expect(execute).toHaveBeenCalledWith(
      "gh",
      ["api", "--method", "POST", "repos/o/r/x"],
      expect.anything(),
    );
  });

  it("throws on a non-zero exit status and on a spawn error", () => {
    const failed = vi.fn().mockReturnValue({ status: 1, stdout: "" });
    const spawnFailure = vi.fn().mockReturnValue({ error: new Error("ENOENT"), status: null });

    expect(() => ghApi("repos/o/r/x", { execute: failed, ghExecutable: "gh" })).toThrow(
      /exited with status 1/u,
    );
    expect(() => ghApi("repos/o/r/x", { execute: spawnFailure, ghExecutable: "gh" })).toThrow(
      /ENOENT/u,
    );
  });

  it("collects annotations for failed jobs only", () => {
    const request = vi.fn((path) => {
      if (path.endsWith("/jobs?per_page=100")) {
        return {
          total_count: 2,
          jobs: [
            { id: 11, conclusion: "failure", steps: [] },
            { id: 12, conclusion: "success", steps: [] },
          ],
        };
      }
      if (path.includes("/check-runs/")) return [{ annotation_level: "failure", message: "x" }];
      return { id: 30157827347, run_attempt: 1, path: ALLOWLISTED_LANE };
    });

    const observation = collectObservation("30157827347", {
      repository: "oscharko-dev/Keiko",
      request,
    });

    expect(observation.jobsTotal).toBe(2);
    expect(Object.keys(observation.annotations)).toEqual(["11"]);
    expect(request).toHaveBeenCalledWith(
      "repos/oscharko-dev/Keiko/check-runs/11/annotations?per_page=100",
    );
  });

  it("addresses annotations by the check run GitHub points at, not by the job id", () => {
    // A workflow job and its check run are different entities even where their ids currently
    // coincide, so the fetch follows `check_run_url`. The map stays keyed by JOB id, because that is
    // what the classifier looks a job's annotations up by.
    const request = vi.fn((path) => {
      if (path.endsWith("/jobs?per_page=100")) {
        return {
          total_count: 1,
          jobs: [
            {
              id: 11,
              conclusion: "failure",
              steps: [],
              check_run_url: "https://api.github.com/repos/o/r/check-runs/99",
            },
          ],
        };
      }
      return path.includes("/check-runs/") ? [] : { id: 1, run_attempt: 1, path: ALLOWLISTED_LANE };
    });

    const observation = collectObservation(1, { repository: "o/r", request });

    expect(request).toHaveBeenCalledWith("repos/o/r/check-runs/99/annotations?per_page=100");
    expect(Object.keys(observation.annotations)).toEqual(["11"]);
  });

  it("fetches no annotations at all when the check run pointer is unusable", () => {
    const request = vi.fn((path) =>
      path.endsWith("/jobs?per_page=100")
        ? {
            total_count: 1,
            jobs: [{ id: 11, conclusion: "failure", steps: [], check_run_url: "not-a-url" }],
          }
        : { id: 1, run_attempt: 1, path: ALLOWLISTED_LANE },
    );

    const observation = collectObservation(1, { repository: "o/r", request });

    expect(observation.annotations).toEqual({});
    expect(request).not.toHaveBeenCalledWith(expect.stringContaining("/check-runs/"));
  });

  it("tolerates a jobs page of an unexpected shape without inventing jobs", () => {
    const request = vi.fn().mockReturnValue("unexpected");

    expect(collectObservation(1, { repository: "o/r", request })).toMatchObject({
      jobs: [],
      jobsTotal: undefined,
      annotations: {},
    });
  });

  it("posts the run-granular re-run request exactly once", () => {
    const request = vi.fn().mockReturnValue(undefined);

    requestRerun(30157827347, ALLOWLISTED_LANE, { repository: "oscharko-dev/Keiko", request });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "repos/oscharko-dev/Keiko/actions/runs/30157827347/rerun-failed-jobs",
      "POST",
    );
  });

  it("refuses to build an api path from an unvalidated repository or run id", () => {
    expect(() =>
      requestRerun(1, ALLOWLISTED_LANE, { repository: "../../evil", request: vi.fn() }),
    ).toThrow();
    expect(() => collectObservation("1;rm", { repository: "o/r", request: vi.fn() })).toThrow();
  });
});

describe("observer bounds", () => {
  const enforce = { mode: "enforce", input: "ignored" };
  const dryRun = { mode: "dry-run", input: "ignored" };

  function observe(options, observation) {
    const rerun = vi.fn();
    const read = vi.fn().mockReturnValue(JSON.stringify(observation));
    const result = runObserver(options, { read, rerun });
    return { ...result, rerun };
  }

  it("requests exactly one re-run for an infrastructure-signature run in enforce mode", () => {
    const { acted, rerun } = observe(enforce, infraRun);

    expect(acted).toBe(true);
    expect(rerun).toHaveBeenCalledTimes(1);
    expect(rerun.mock.calls[0].slice(0, 2)).toEqual([30157827347, ALLOWLISTED_LANE]);
  });

  it("never calls the re-run api in dry-run mode", () => {
    const { decision, acted, rerun } = observe(dryRun, infraRun);

    expect(decision.classification).toBe(CLASSIFICATION.infra);
    expect(acted).toBe(false);
    expect(rerun).not.toHaveBeenCalled();
  });

  it("never calls the re-run api for a genuine, mixed, excluded or retried run", () => {
    for (const observation of [
      genuineRun,
      mixedRun,
      observedInfraRun,
      withRun(infraRun, { run_attempt: 3 }),
      { ...ciRunnerNotAcquired, isCurrent: false },
      withRun(infraRun, { path: OBSERVER_WORKFLOW_PATH }),
    ]) {
      const { acted, rerun } = observe(enforce, observation);
      expect(acted).toBe(false);
      expect(rerun).not.toHaveBeenCalled();
    }
  });

  it("collects the observation over the network only when no input file is given", () => {
    const collect = vi.fn().mockReturnValue(infraRun);
    const read = vi.fn();

    runObserver({ mode: "dry-run", runId: "30157827347" }, { collect, read });

    expect(collect).toHaveBeenCalledWith("30157827347", expect.anything());
    expect(read).not.toHaveBeenCalled();
  });
});

describe("command line surface", () => {
  it("defaults to dry-run and rejects an unknown mode", () => {
    expect(parseObserverOptions([])).toMatchObject({ mode: "dry-run" });
    expect(parseObserverOptions(["--mode", "enforce"])).toMatchObject({ mode: "enforce" });
    expect(() => parseObserverOptions(["--mode", "force"])).toThrow(/--mode must be/u);
  });

  it("reads every option it supports", () => {
    const options = parseObserverOptions([
      "--run-id",
      "7",
      "--input",
      "bundle.json",
      "--summary",
      "summary.md",
      "--github-output",
      "out.txt",
    ]);

    expect(options).toMatchObject({
      runId: "7",
      input: "bundle.json",
      summary: "summary.md",
      output: "out.txt",
    });
  });

  it("writes the decision to the job summary and to the step outputs", () => {
    const append = vi.fn();
    const log = vi.fn();
    const setExitCode = vi.fn();

    executeInfraFailureCli({
      argv: ["--mode", "enforce", "--summary", "s.md", "--github-output", "o.txt"],
      run: () => ({ decision: classifyRun(infraRun), acted: true }),
      append,
      log,
      setExitCode,
    });

    expect(setExitCode).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("infra-failure-signature: infra / rerun");
    expect(append.mock.calls[0][0]).toBe(resolve("s.md"));
    expect(append.mock.calls[0][1]).toContain("- classification: infra");
    expect(append.mock.calls[1][1]).toContain("rerun_requested=true");
    expect(append.mock.calls[1][1]).toContain("run_id=30157827347");
  });

  it("writes nothing when no destination is requested", () => {
    const append = vi.fn();

    executeInfraFailureCli({
      argv: [],
      run: () => ({ decision: classifyRun(genuineRun), acted: false }),
      append,
      log: vi.fn(),
      setExitCode: vi.fn(),
    });

    expect(append).not.toHaveBeenCalled();
  });

  it("reports a wiring defect on stderr and exits non-zero without ever re-running", () => {
    const error = vi.fn();
    const setExitCode = vi.fn();

    executeInfraFailureCli({
      argv: ["--mode", "enforce"],
      run: () => {
        throw new Error("a positive integer run id is required");
      },
      error,
      log: vi.fn(),
      setExitCode,
    });

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(
      "infra-failure-signature: FAIL - a positive integer run id is required",
    );
  });

  it("reports a non-Error rejection without crashing", () => {
    const error = vi.fn();

    executeInfraFailureCli({
      argv: [],
      run: () => {
        throw "broken";
      },
      error,
      log: vi.fn(),
      setExitCode: vi.fn(),
    });

    expect(error).toHaveBeenCalledWith("infra-failure-signature: FAIL - broken");
  });
});

describe("decision evidence redaction", () => {
  it("reports counts, ids, the workflow path and signature names only", () => {
    const summary = renderDecisionSummary(classifyRun(infraRun), "enforce", true);

    expect(summary).toContain("- run id: 30157827347");
    expect(summary).toContain("- failed jobs: 1");
    expect(summary).toContain("- matched signatures: runner-internal-error");
    expect(summary).toContain("- action: re-run requested");
    expect(summary).not.toContain("internal error when running your job");
    expect(summary).not.toContain("Evaluate quality aggregate");
  });

  it("never leaks annotation text of a genuine run into the decision record", () => {
    const summary = renderDecisionSummary(classifyRun(genuineRun), "enforce", false);
    const messages = Object.values(genuineRun.annotations).flat();

    expect(messages.length).toBeGreaterThan(0);
    for (const annotation of messages) expect(summary).not.toContain(annotation.message);
    expect(summary).toContain("- matched signatures: none");
    expect(summary).toContain("- action: no action");
  });

  it("renders an unknown run without inventing values", () => {
    const summary = renderDecisionSummary(classifyRun(undefined), "dry-run", false);

    expect(summary).toContain("- run id: unknown");
    expect(summary).toContain("- workflow path: unknown");
    expect(summary).toContain("- run attempt: unknown");
    expect(summary).toContain("- classification: genuine");
  });

  it("never reports a job count it did not measure", () => {
    // A lane, attempt or payload rejection short-circuits before any job is counted. Printing "0"
    // there would assert something the observer never looked at.
    for (const run of [
      { path: ".github/workflows/nightly-perf-evidence.yml" },
      { path: OBSERVER_WORKFLOW_PATH },
      { run_attempt: 3 },
    ]) {
      const decision = classifyRun(withRun(infraRun, run));
      expect(decision).toMatchObject({
        failedJobCount: null,
        infraJobCount: null,
        signatures: null,
      });

      const summary = renderDecisionSummary(decision, "enforce", false);
      expect(summary).toContain("- failed jobs: not evaluated");
      expect(summary).toContain("- infrastructure-signature jobs: not evaluated");
      expect(summary).toContain("- matched signatures: not evaluated");
    }
  });

  it("reports the measured counts once the jobs were actually classified", () => {
    const summary = renderDecisionSummary(classifyRun(mixedRun), "enforce", false);

    expect(summary).toContain("- failed jobs: 2");
    expect(summary).toContain("- infrastructure-signature jobs: 1");
    expect(summary).toContain("- matched signatures: runner-internal-error");
  });
});

describe("observer workflow wiring", () => {
  const workflow = readFileSync(OBSERVER_WORKFLOW, "utf8");

  // The `workflows:` trigger keys on display names while the classifier keys on file paths. Reading
  // both out of the committed files is what stops a rename from silently unhooking a lane.
  const observedWorkflowNames = [
    ...(/\n {4}workflows:\n((?: {6}(?:#[^\n]*|- [^\n]+)\n)+)/u.exec(workflow)?.[1] ?? "").matchAll(
      /^ {6}- (.+)$/gmu,
    ),
  ].map((match) => match[1]);

  function displayNameOf(path) {
    const declared = /^name:\s*(.+)$/mu.exec(readFileSync(resolve(repoRoot, path), "utf8"));
    return declared?.[1];
  }

  it("declares the deny-all default and elevates only actions: write on the one job", () => {
    const grants = workflow.split("\n").filter((line) => /^\s+[a-z-]+: (write|read)$/u.test(line));

    expect(workflow).toContain("\npermissions: {}\n");
    // `checks: read` is not optional: the annotations the classifier matches live on the Checks API,
    // which `actions: *` does not reach. Without it every job classifies `genuine` for want of a
    // signature it could not see - fail-closed, and still a defect. `actions: write` stays the only
    // write grant.
    expect(grants).toEqual([
      "      actions: write",
      "      checks: read",
      "      contents: read",
      "      pull-requests: read",
      "      contents: read",
      "      actions: read",
    ]);
    expect(grants.filter((line) => line.endsWith(": write"))).toHaveLength(1);
  });

  it("observes completed runs and skips its own file path with the classifier's own key", () => {
    expect(workflow).toMatch(/^ {2}workflow_run:$/mu);
    expect(workflow).toContain("    types:\n      - completed\n");
    expect(workflow).toContain(`github.event.workflow_run.path != '${OBSERVER_WORKFLOW_PATH}'`);
    expect(workflow).toContain("github.event.workflow_run.conclusion == 'failure'");
  });

  it("observes every allowlisted lane, matching the display name its file declares", () => {
    for (const path of RERUN_ELIGIBLE_WORKFLOW_PATHS) {
      expect(observedWorkflowNames).toContain(displayNameOf(path));
    }
  });

  it("records exclusions for measurements and live external inputs", () => {
    for (const path of [
      ".github/workflows/nightly-perf-evidence.yml",
      ".github/workflows/mutation-security.yml",
      ".github/workflows/osv-scanner.yml",
      ".github/workflows/sonar-dev-analysis.yml",
    ]) {
      expect(observedWorkflowNames).toContain(displayNameOf(path));
      expect(RERUN_ELIGIBLE_WORKFLOW_PATHS.has(path)).toBe(false);
      expect(classifyRun(withRun(infraRun, { path }))).toMatchObject({
        classification: CLASSIFICATION.excludedLane,
        decision: "no-action",
      });
    }
  });

  it("names only workflows that exist, so a rename cannot leave a dangling trigger", () => {
    const declared = new Map(
      readdirSync(resolve(repoRoot, ".github", "workflows"))
        .filter((file) => file.endsWith(".yml"))
        .map((file) => [displayNameOf(`.github/workflows/${file}`), file]),
    );

    expect(observedWorkflowNames.length).toBeGreaterThan(0);
    for (const name of observedWorkflowNames) expect(declared.has(name)).toBe(true);
  });

  it("runs the classifier in enforce mode and dispatches in dry-run mode by default", () => {
    expect(workflow).toContain("node scripts/check-infra-failure-signature.mjs");
    expect(workflow).toContain("|| 'enforce' }}");
    expect(workflow).toContain("        default: dry-run\n");
  });

  it("checks out the default branch rather than the observed run's head", () => {
    expect(workflow).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(workflow).not.toMatch(/^\s*ref:\s*\$\{\{[^}]*head_sha/mu);
    expect(workflow).toContain("persist-credentials: false");
  });

  it("pins every action to a full commit SHA and bounds the job", () => {
    const uses = [...workflow.matchAll(/uses:\s*(\S+)/gu)].map((match) => match[1]);

    expect(uses.length).toBeGreaterThan(0);
    for (const reference of uses) expect(reference).toMatch(/@[0-9a-f]{40}$/u);
    expect(workflow).toMatch(/^ {4}timeout-minutes: \d+$/mu);
  });

  it("passes the run id and mode through env indirection, never into the run body", () => {
    expect(workflow).toContain('--run-id "$OBSERVED_RUN_ID"');
    expect(workflow).toContain('--mode "$OBSERVER_MODE"');
    for (const job of Object.values(parse(workflow).jobs)) {
      for (const step of job.steps) expect(step.run ?? "").not.toContain("${{");
    }
  });

  it("keeps the allowlisted lanes pointing at workflow files that exist", () => {
    for (const path of RERUN_ELIGIBLE_WORKFLOW_PATHS) {
      expect(() => readFileSync(resolve(repoRoot, path), "utf8")).not.toThrow();
    }
    expect(RERUN_ELIGIBLE_WORKFLOW_PATHS.has(OBSERVER_WORKFLOW_PATH)).toBe(false);
  });
});

describe("the observer's concurrency group", () => {
  // The sweep and every observer of a Portable assets run except a pull-request build's share
  // "portable": such a build is never re-run, so its observer there could only displace a waiting one.
  it("keeps PR and nightly reports out of the shared portable group", () => {
    const { concurrency } = parse(
      readFileSync(resolve(repoRoot, ".github/workflows/infra-failure-retry.yml"), "utf8"),
    );
    expect(concurrency).toEqual({
      group:
        "infra-failure-retry-${{ github.event_name == 'workflow_dispatch' && inputs.run_id || (github.event_name == 'schedule' || github.event.workflow_run.path == '.github/workflows/portable-assets.yml' && github.event.workflow_run.event == 'push') && 'portable' || github.event.workflow_run.id }}",
      "cancel-in-progress": false,
    });
  });
});
