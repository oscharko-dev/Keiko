// The other PR workflows read one completed Change scope operation. No
// candidate artifact or PR-authored entry point executes on a deciding runner.
import { setTimeout as pause } from "node:timers/promises";

export function admissionId(env) {
  return `Version reproduction ${env.KEIKO_CHANGE_BASE_SHA} ${env.KEIKO_CANDIDATE_SHA}`;
}

function correctWorkflow(run, repo) {
  return (
    Number.isSafeInteger(run?.id) &&
    run.id > 0 &&
    run.path === ".github/workflows/ci.yml" &&
    run.head_repository?.full_name === repo &&
    run.repository?.full_name === repo
  );
}

function matches(run, env) {
  return (
    correctWorkflow(run, env.GITHUB_REPOSITORY) &&
    run.event === "pull_request" &&
    run.head_sha === env.KEIKO_CHANGE_HEAD_SHA &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0
  );
}

async function actionData(url, token) {
  const result = await globalThis.fetch("https://api.github.com" + url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    redirect: "error",
    signal: globalThis.AbortSignal.timeout(15_000),
  });
  if (!result.ok) throw new Error(`admission status ${result.status}`);
  return result.json();
}

function verifiedOwner(job, run, env) {
  return (
    job.status === "completed" &&
    job.conclusion === "success" &&
    job.run_id === run.id &&
    job.run_attempt === run.run_attempt &&
    job.head_sha === run.head_sha &&
    job.steps?.some(
      (step) =>
        step.name === admissionId(env) &&
        step.status === "completed" &&
        step.conclusion === "success",
    ) === true
  );
}

async function readOnce(env, read) {
  const path = `/repos/${env.GITHUB_REPOSITORY}/actions`;
  const page = await read(
    `${path}/workflows/ci.yml/runs?event=pull_request&head_sha=${env.KEIKO_CHANGE_HEAD_SHA}&per_page=1`,
  );
  const [run] = page.workflow_runs;
  if (!run) return undefined;
  if (!matches(run, env)) return false;
  if (run.conclusion && run.conclusion !== "success") return false;
  const result = await read(`${path}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (result.jobs.length !== result.total_count) return false;
  const scopes = result.jobs.filter((job) => job.name === "Change scope");
  if (!scopes.length || scopes[0].status !== "completed") return undefined;
  return scopes.length === 1 && verifiedOwner(scopes[0], run, env);
}

export async function versionReceipt(
  env,
  _cwd,
  read = (path) => actionData(path, env.GITHUB_TOKEN),
  wait = pause,
) {
  // A sibling workflow can start first. Missing information falls back to
  // its ordinary checks. A terminal refusal is final for this attempt.
  async function poll(remaining) {
    const proven = await readOnce(env, read);
    if (proven !== undefined)
      return { cut: proven, reason: proven ? "successful CI reproduction" : "no release proof" };
    if (remaining === 1) return { cut: false, reason: "no completed producer" };
    await wait(10_000);
    return poll(remaining - 1);
  }
  return poll(12);
}
