import { readFileSync } from "node:fs";
import { isMainModule } from "./lib/is-main-module.mjs";

// A job which never acquired a runner has no step that can write its own summary.
// Read the completed attempt from an independent Linux job, including cancellations.
const targets = ["macos-arm64", "macos-x64"];

const requiredSteps = [
  "Run executable secure-read adversarial harness",
  "Stage stable unsigned runtime for Keiko release trust",
  "Functionally smoke the staged USearch addon",
  "Functionally smoke the staged ripgrep executable",
  "Smoke test the staged artifact",
  "Functionally smoke the unsigned secure-read helper",
];

function assigned(job, steps) {
  return Number.isSafeInteger(job.runner_id) && job.runner_id > 0 && steps.length > 0;
}

function measurement(job, release) {
  const absent = "not measured";
  if (job?.status !== "completed") return absent;
  const steps = job.steps ?? [];
  if (job.conclusion === "timed_out" || steps.some((step) => step.conclusion === "failure"))
    return "failed";
  if (!assigned(job, steps)) return absent;
  if (job.conclusion === "failure") return "failed";
  if (job.conclusion !== "success") return absent;
  return measuredAll(steps, release) ? "passed" : absent;
}

function measuredAll(steps, release) {
  const succeeded = new Set(
    steps.filter((step) => step.conclusion === "success").map((step) => step.name),
  );
  return (
    requiredSteps.every((name) => succeeded.has(name)) &&
    (!release || succeeded.has("Upload staged target artifact"))
  );
}

export function portableMacReport(attempt, { jobs, total_count }) {
  const complete = Array.isArray(jobs) && jobs.length === total_count;
  return targets.map((target) => {
    const matches = complete
      ? jobs.filter(
          (job) =>
            job.run_id === attempt.id &&
            job.run_attempt === attempt.run_attempt &&
            job.head_sha === attempt.head_sha &&
            job.name === "Stage and smoke portable asset (" + target + ")",
        )
      : [];
    return (
      target +
      ": " +
      measurement(matches.length === 1 ? matches[0] : undefined, attempt.event === "pull_request")
    );
  });
}

if (isMainModule(import.meta.url)) {
  const { workflow_run, pull_request } = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"),
  );
  const attempt = workflow_run ?? {
    id: Number(process.env.GITHUB_RUN_ID),
    run_attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    head_sha: pull_request.head.sha,
    event: "pull_request",
  };
  const lines = portableMacReport(attempt, JSON.parse(readFileSync(0, "utf8")));
  for (const line of lines) {
    if (!line.endsWith(": passed")) {
      console.error("::error::" + line);
      process.exitCode = 1;
    }
    console.log("- " + line);
  }
  if (attempt.event === "pull_request" && process.exitCode === 1) {
    console.log(
      "Do not merge. Check the missing Mac package and choose Re-run all jobs in Portable assets.",
    );
  }
}
