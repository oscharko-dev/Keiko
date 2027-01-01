import { spawnSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import { control, directory, json, requireProof, single } from "../workbench/evidence.mjs";
import { capturedRun, coordinates, exactJob, executed, listed, workflow } from "./capture.mjs";

const SCRIPT = fileURLToPath(new URL("advance-attempt.mjs", import.meta.url));
const evaluatorJob = "Start the requested release once it is built and green";
const evaluatorStep = "Start the publish once the requested release is ready";
const activeTrigger =
  "github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'workflow_dispatch'";
const sharedGroup = `\${{ (${activeTrigger}) && 'release-advance' || format('release-advance-ignored-{0}', github.run_id) }}`;

export function requireAdvanceConcurrency(concurrency, jobCondition) {
  requireProof(
    concurrency?.["cancel-in-progress"] === false &&
      concurrency.group?.replace(/\s+/gu, " ").trim() === sharedGroup &&
      jobCondition?.replace(/\s+/gu, " ").trim() === activeTrigger,
    "advance concurrency",
  );
}

export function requireActionCounts(actions) {
  requireProof(actions.filter((action) => action === "dispatch").length === 1, "dispatch count");
  requireProof(actions.filter((action) => action === "rerun").length === 1, "retry count");
  requireProof(actions.length === 2 && actions[0] === "dispatch", "action order");
}

function evaluationStep(cwd, run) {
  const job = exactJob(listed(cwd, "jobs"), run, evaluatorJob, run.run_attempt);
  executed(job);
  const step = single(
    job.steps.filter(({ name }) => name === evaluatorStep),
    "advance step",
  );
  requireProof(
    step.status === "completed" &&
      step.conclusion === "success" &&
      Date.parse(job.started_at) <= Date.parse(step.started_at) &&
      Date.parse(step.started_at) <= Date.parse(step.completed_at) &&
      Date.parse(step.completed_at) <= Date.parse(job.completed_at),
    "advance step execution",
  );
  return step;
}

function attempt(root, phase) {
  const cwd = directory(root, phase);
  const run = json(cwd, "run.json");
  const { repository } = coordinates(run);
  requireProof(
    run.event === "workflow_run" &&
      run.path === ".github/workflows/release-advance.yml" &&
      run.status === "completed" &&
      run.conclusion === "success",
    "advance workflow",
  );
  const step = evaluationStep(cwd, run);
  const replay = spawnSync(process.execPath, ["--permission", "--allow-fs-read=*", SCRIPT], {
    cwd,
    env: { SystemRoot: process.env.SystemRoot },
    encoding: "utf8",
    timeout: 10 * 60_000,
  });
  requireProof(replay.status === 0, "advance observation");
  return { ...JSON.parse(replay.stdout), run, step, repository };
}

function overlapping(root, first, second) {
  const triggers = ["first", "second"].map(
    (item) => json(directory(root, item), "event.json").workflow_run,
  );
  const [a, b] = triggers;
  requireProof(
    a.id !== b.id && a.name !== b.name && triggers.some((run) => run.name === "npm qualification"),
    "completion triggers",
  );
  requireProof(
    triggers.every(
      (run) =>
        ["push", "workflow_dispatch"].includes(run.event) &&
        run.head_sha === first.sha &&
        run.status === "completed" &&
        run.conclusion === "success",
    ),
    "trigger head",
  );
  requireProof(
    Date.parse(first.run.created_at) <= Date.parse(second.run.created_at) &&
      Date.parse(second.run.created_at) <= Date.parse(first.run.updated_at),
    "overlapping completions",
  );
  requireProof(
    Date.parse(first.run.updated_at) <= Date.parse(second.run.run_started_at),
    "serialized execution",
  );
  requireProof(
    first.run.id !== second.run.id && first.repository === second.repository,
    "separate runners",
  );
}

function checkRetryDecisions(retry, again, started) {
  requireProof(
    retry.action === "rerun" && retry.attempt === 1 && retry.ranStep === false,
    "permitted retry",
  );
  requireProof(
    again.attempt === 2 && again.failed && again.runId === retry.runId && again.action === "idle",
    "retry limit",
  );
  requireProof(
    started.attempt === 1 && started.ranStep && started.action === "idle",
    "executed step",
  );
}

export function requireActionTiming(action, emitter, observer) {
  const accepted = Date.parse(action.accepted_at);
  const visible = Date.parse(action.visible_at);
  const read = Date.parse(observer.observedAt);
  requireProof(
    Date.parse(emitter.started_at) <= accepted && accepted <= Date.parse(emitter.completed_at),
    "action outside runner",
  );
  requireProof(
    Date.parse(observer.step.started_at) <= read && read <= Date.parse(observer.step.completed_at),
    "publish read outside runner",
  );
  requireProof(accepted <= visible && visible <= read, "action visibility");
}

function requireActionSubject(action, emitter, target) {
  requireProof(
    action.runner === emitter.run.id &&
      action.tag === emitter.tag &&
      action.target === target.runId,
    "durable action subject",
  );
}

function verifiedActions(root, first, second, retry, again) {
  const observed = json(root, "dry-actions.json");
  requireActionCounts(observed.map((record) => record.action));
  const [dispatch, rerun] = observed;
  requireActionSubject(dispatch, first, second);
  requireActionSubject(rerun, retry, again);
  requireActionTiming(dispatch, first.step, second);
  requireActionTiming(rerun, retry.step, again);
  requireProof(
    Date.parse(dispatch.accepted_at) < Date.parse(dispatch.visible_at),
    "dispatch delay",
  );
  control("action outside runner", () =>
    requireActionTiming(
      {
        ...dispatch,
        accepted_at: new Date(Date.parse(first.step.started_at) - 1).toISOString(),
      },
      first.step,
      second,
    ),
  );
  control("action visibility", () =>
    requireActionTiming(
      { ...rerun, visible_at: new Date(Date.parse(again.observedAt) + 1).toISOString() },
      retry.step,
      again,
    ),
  );
  control("durable action subject", () =>
    requireActionSubject({ ...rerun, target: again.runId + 1 }, retry, again),
  );
}

function distinctEvaluations(captures) {
  requireProof(
    new Set(captures.map(({ run }) => run.id)).size === captures.length &&
      new Set(captures.map(({ repository }) => repository)).size === 1,
    "distinct advance evaluations",
  );
}

export function advance(root) {
  const { concurrency, jobs } = workflow("release-advance.yml");
  requireAdvanceConcurrency(concurrency, jobs?.advance?.if);
  control("advance concurrency", () =>
    requireAdvanceConcurrency(
      { ...concurrency, group: "${{ format('release-advance-{0}', github.run_id) }}" },
      jobs.advance.if,
    ),
  );
  const first = attempt(root, "first");
  const second = attempt(root, "second");
  overlapping(root, first, second);
  const retry = attempt(root, "retry");
  const again = attempt(root, "again");
  const started = attempt(root, "started");
  requireProof(
    [second, retry, again].every(
      (item) => item.request === first.request && item.sha === first.sha && item.tag === first.tag,
    ),
    "owner request changed",
  );
  requireProof(
    first.action === "dispatch" && second.action === "idle" && second.runId === retry.runId,
    "dispatch race",
  );
  checkRetryDecisions(retry, again, started);
  const captures = [first, second, retry, again, started];
  distinctEvaluations(captures);
  control("distinct advance evaluations", () =>
    distinctEvaluations([first, second, retry, retry, started]),
  );
  requireActionCounts(captures.flatMap((record) => record.actions));
  verifiedActions(root, first, second, retry, again);
  return {
    releaseCommit: first.sha,
    runs: captures.map(({ run }) => capturedRun(run)),
  };
}
