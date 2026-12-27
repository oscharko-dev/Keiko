// Read-only child for one original runner invocation. The POST transport only returns its
// local action trace to the parent. There is no GitHub client or registry connection here.
import { isDeepStrictEqual } from "node:util";
import { runReleaseAdvance, gatherAdvanceFacts } from "../../../lib/release-automation.mjs";
import { releaseOwners } from "../../../lib/release-candidate.mjs";
import { parseRequiredChecks } from "../../../verify-release-required-checks.mjs";
import { json, requireProof, single } from "../workbench/evidence.mjs";
import { coordinates, records, workflow } from "./capture.mjs";

const root = process.cwd();
const { repository } = coordinates(json(root, "run.json"));
const capture = records(root);
const npm = json(root, "npm.json");
const env = {
  GITHUB_REPOSITORY: repository,
  RELEASE_REQUIRED_CHECKS: workflow("release-advance.yml").env.RELEASE_REQUIRED_CHECKS,
  KEIKO_RELEASE_OWNER_GITHUB_LOGINS: JSON.stringify(["oscharko"]),
};

function readNpm(args) {
  requireProof(
    isDeepStrictEqual(args, npm.args) && npm.status === 1 && npm.stderr.includes("E404"),
    "npm read",
  );
  return npm;
}

const releaseReads = [];
function readAdvance(args) {
  const [command, path] = args;
  if (
    command === "api" &&
    path.startsWith(`repos/${repository}/actions/workflows/release.yml/runs?`)
  )
    releaseReads.push(capture.read(path));
  return capture.runGh(args);
}

const facts = gatherAdvanceFacts({
  repository,
  runGh: capture.runGh,
  runNpm: readNpm,
  owners: releaseOwners(env.KEIKO_RELEASE_OWNER_GITHUB_LOGINS),
  requiredChecks: parseRequiredChecks(env.RELEASE_REQUIRED_CHECKS),
});
requireProof(
  facts.request?.head_sha === facts.remoteTagSha && facts.published === false,
  "owner request",
);
const actions = [];

function transport(args) {
  if (args[1] !== "--method") return readAdvance(args);
  requireProof(args[2] === "POST", "dry-run action");
  const prefix = "repos/" + repository + "/actions/";
  if (args[3] === prefix + "workflows/release.yml/dispatches") {
    requireProof(args[5] === "ref=" + facts.tag, "dispatch tag");
    actions.push("dispatch");
  } else {
    requireProof(
      args[3] === prefix + "runs/" + String(facts.publishAttempt.id) + "/rerun-failed-jobs",
      "retry id",
    );
    actions.push("rerun");
  }
  return { status: 0 };
}

const { plan } = runReleaseAdvance({ env, runGh: transport, runNpm: readNpm });
const attempt = facts.publishAttempt;
function observation() {
  if (!attempt) return undefined;
  requireProof(attempt.head_sha === facts.request.head_sha, "publication attempt commit");
  const read = single(
    releaseReads.filter(({ body }) =>
      body.workflow_runs?.some(
        (run) =>
          run.id === attempt.id &&
          run.run_attempt === attempt.run_attempt &&
          run.head_sha === attempt.head_sha &&
          run.head_branch === facts.tag,
      ),
    ),
    "publish attempt observation",
  );
  return read.observed_at;
}

const ranStep = facts.publishObservation?.jobs.some(
  (job) =>
    job.conclusion === "failure" && job.steps.some((step) => step.started_at && step.completed_at),
);
process.stdout.write(
  JSON.stringify({
    request: facts.request.id,
    sha: facts.request.head_sha,
    tag: facts.tag,
    action: plan.action,
    actions,
    runId: attempt?.id,
    attempt: attempt?.run_attempt,
    observedAt: observation(),
    failed: attempt?.conclusion === "failure",
    ranStep,
  }),
);
