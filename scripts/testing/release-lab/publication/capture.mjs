import { URL } from "node:url";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { json, requireProof, single } from "../workbench/evidence.mjs";

export function workflow(name) {
  return parse(
    readFileSync(new URL("../../../../.github/workflows/" + name, import.meta.url), "utf8"),
  );
}

export function records(root) {
  const values = json(root, "api.json");
  const paths = new Map(values.map((entry) => [entry.path, entry]));
  requireProof(paths.size === values.length && paths.size > 0, "API snapshot");
  const read = (path) => {
    const record = paths.get(path);
    requireProof(record !== undefined && [200, 404].includes(record.status), "unrecorded read");
    return record;
  };
  return {
    read,
    runGh: ([command, path]) => {
      requireProof(command === "api" && path.startsWith("repos/"), "read only");
      const record = read(path);
      return record.status === 200
        ? { status: 0, stdout: JSON.stringify(record.body), stderr: "" }
        : { status: 1, stderr: "HTTP 404", stdout: "" };
    },
  };
}

export function listed(root, key, file = key) {
  const response = json(root, file + ".json");
  const records = response[key];
  requireProof(
    Array.isArray(records) && response.total_count === records.length,
    "incomplete listing",
  );
  requireProof(
    records.length > 0 && records.every((entry) => Number.isSafeInteger(entry.id) && entry.id > 0),
    "listing identity",
  );
  requireProof(
    new Set(records.map((entry) => entry.id)).size === records.length,
    "duplicate entry",
  );
  return records;
}

export function coordinates(run) {
  requireProof(
    Number.isSafeInteger(run.id) &&
      run.id > 0 &&
      Number.isSafeInteger(run.run_attempt) &&
      run.run_attempt > 0,
    "run identity",
  );
  requireProof(/^[a-f0-9]{40}$/u.test(run.head_sha), "run commit");
  const repository = run.repository.full_name;
  requireProof(
    repository === run.head_repository.full_name && /^[\w.-]+\/[\w.-]+$/u.test(repository),
    "repository",
  );
  return { repository, sha: run.head_sha };
}

export function capturedRun(run) {
  const { sha: commit } = coordinates(run);
  return { id: run.id, attempt: run.run_attempt, commit };
}

export function executed(job) {
  requireProof(job.status === "completed" && job.conclusion === "success", "successful job");
  requireProof(Date.parse(job.started_at) <= Date.parse(job.completed_at), "execution timestamps");
  requireProof(
    job.steps.some((step) => step.conclusion === "success"),
    "executed steps",
  );
}

export function exactJob(jobs, run, name, attempt) {
  return single(
    jobs.filter(
      (job) =>
        job.name === name &&
        job.run_attempt === attempt &&
        job.run_id === run.id &&
        job.head_sha === run.head_sha,
    ),
    "executing job",
  );
}
