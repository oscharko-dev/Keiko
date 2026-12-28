// PR correction evidence. The base checkout runs this selector. No code from the
// candidate is loaded. GitHub's run.pull_requests[].base follows the live PR,
// so we use the event SHA recorded in a successful step of Verified tree instead.
import { execFileSync } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { measuredPullRequest } from "./check-pull-request-base.mjs";
import { selectCorrections, receipt, recordsOf } from "./lib/ci-correction.mjs";
import { acceptCoverageArtifacts } from "./resolve-reusable-coverage.mjs";
import {
  api,
  CROSS_PLATFORM,
  correctionEntries,
  newestJobs,
  conclusionsOf,
  proofOf,
  provenGates,
  provenLegs,
} from "./resolve-verified-tree-evidence.mjs";

const SHA = /^[a-f0-9]{40}$/u;
const entries = correctionEntries();

function ownRepositories(run, repo) {
  return run.head_repository?.full_name === repo && run.repository?.full_name === repo;
}

export function samePull(run, pull) {
  const subject = measuredPullRequest(run);
  return (
    run.event === "pull_request" &&
    run.path === ".github/workflows/ci.yml" &&
    ownRepositories(run, pull.repo) &&
    subject?.number === String(pull.number) &&
    subject.base === "dev" &&
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    SHA.test(run.head_sha)
  );
}

function git(...args) {
  return execFileSync(resolveHostExecutable("git"), args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Every intervening commit matters, including both sides of renames and reverts.
// A force push without the producer in its ancestry has no usable history.
export function changedSince(earlier, head) {
  git("merge-base", "--is-ancestor", earlier, head);
  const files = git(
    "log",
    "--no-renames",
    "--diff-merges=first-parent",
    "--name-only",
    "--format=",
    "-z",
    earlier + ".." + head,
    "--",
  );
  return files.split("\0").filter(Boolean);
}

async function candidate(run, pull, changes) {
  const paths = changes(run.head_sha, pull.headSha);
  if (!paths.length) return null;
  const jobs = await newestJobs(pull.repo, run.id, pull.token);
  if (!recordsOf(jobs).includes("CI base " + pull.base)) return null;
  return { run, paths, results: windowsResults(jobs, process.env.KEIKO_WINDOWS === "true") };
}
export function windowsResults(jobs, requiresNative) {
  const results = conclusionsOf(jobs);
  const target = "Portable secure-read smoke (windows-x64)";
  if (
    requiresNative &&
    results.get(target) === "success" &&
    !jobs
      .get(target)
      ?.steps?.some(
        (step) =>
          step.name === "Verify productive native sources on Windows" &&
          step.conclusion === "success",
      )
  )
    results.delete(target);
  return results;
}

async function priorHeads(pull, read, changes) {
  const { workflow_runs: runs } = await read(
    "/actions/workflows/ci.yml/runs?event=pull_request&per_page=100",
  );
  if (!Array.isArray(runs)) throw new TypeError("Unreadable CI runs");
  const candidates = [];
  for (const run of runs.toSorted((a, b) => b.id - a.id)) {
    if (run.id >= pull.id || !samePull(run, pull) || run.head_sha === pull.headSha) continue;
    if (!["success", "failure", "cancelled"].includes(run.conclusion))
      throw new Error("Unsettled run");
    const source = await candidate(run, pull, changes);
    if (!source) break;
    candidates.push(source);
    if (candidates.length === 5) break;
  }
  return candidates;
}

function report(entry) {
  return entry.job === "coverage-ui"
    ? "coverage-report-ui"
    : "coverage-blob-packages-" + entry.leg.shard;
}

// The existing download actions take one run's blobs. Never mix plans, or
// borrow a suite with no downloadable report. The current head owns Sonar.
export async function bindReports(sources, read) {
  const shards = entries.filter(
    (entry) => entry.job.startsWith("coverage-") && sources.has(entry.name),
  );
  const first = shards[0];
  if (!first) return;
  const run = sources.get(first.name);
  if (!run) return;
  const payload = await read("/actions/runs/" + String(run.id) + "/artifacts?per_page=100");
  if (payload.total_count !== payload.artifacts.length)
    throw new Error("Incomplete artifact inventory");
  for (const entry of shards) {
    if (
      sources.get(entry.name) !== run ||
      !acceptCoverageArtifacts(payload, [
        "ci-test-plan-full",
        report(entry),
        report(entry)
          .replace("coverage-blob-packages-", "ci-test-failures-packages-")
          .replace("coverage-report-ui", "ci-test-failures-ui"),
      ]).reusable
    )
      sources.delete(entry.name);
  }
}

function shardPattern(all, shards) {
  if (all) return "[123456]";
  return shards.length ? "[" + shards.join("") + "]" : "";
}

export function outputs(sources) {
  const states = new Map([...sources.keys()].map((name) => [name, "success"]));
  // Mac proof is always judged on this head, even when every Windows leg is green.
  states.set(CROSS_PLATFORM.legs[0].name, "pending");
  const proof = proofOf(states);
  const packages = proof.legs["coverage-packages"]?.map(({ shard }) => shard) ?? [];
  const all = proof.gates.includes("coverage-packages");
  const pattern = shardPattern(all, packages);
  const ui = proof.gates.includes("coverage-ui");
  const producer = [...sources].find(([name]) => name.startsWith("Coverage "))?.[1];
  const gates = provenGates(proof, false);
  const secure = [
    { platform_target: "linux-x64", runner: "ubuntu-latest" },
    { platform_target: "windows-x64", runner: "windows-latest" },
    { platform_target: "macos-arm64", runner: "macos-26" },
  ].filter((row) => !gates.includes(",portable-secure-read/" + row.platform_target + ","));

  return {
    "secure-rows": gates ? JSON.stringify(secure) : "",
    "proven-gates": gates,
    "proven-legs": JSON.stringify(provenLegs(proof)),
    "proven-package-shards": JSON.stringify(proof.legs["coverage-packages"] ?? []),
    "package-blobs": pattern ? "coverage-blob-packages-" + pattern : "",
    "coverage-pr-ui": String(ui),
    "evidence-run-id": producer?.id ?? "",
    sources: receipt(entries, sources),
    "failure-reports": pattern ? "ci-test-failures-packages-" + pattern : "",
  };
}

export async function resolveCorrection(pull) {
  const read = (path) => api("/repos/" + pull.repo + path, pull.token);
  git("merge-base", "--is-ancestor", pull.base, pull.headSha);
  git("diff", "--quiet", pull.base, pull.headSha, "--", ".github/workflows/ci.yml");
  const candidates = await priorHeads(pull, read, changedSince);
  const available =
    process.env.KEIKO_WINDOWS === "true" ? entries : entries.filter((entry) => !entry.leg?.os);
  const sources = selectCorrections(available, candidates);
  await bindReports(sources, read);
  const lines = [...sources].map(([job, run]) => job + " — run " + run.id + " on " + run.head_sha);
  console.log(lines.join("\n"));
  return { ...outputs(sources), summary: lines.join("; ") };
}

async function main() {
  const full = process.env.KEIKO_CI_FULL_TESTS;
  if (full && full !== "false") return;
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const { number, base, head } = event.pull_request;
  const repo = process.env.GITHUB_REPOSITORY;
  if (
    head.repo.full_name !== repo ||
    base.ref !== "dev" ||
    !SHA.test(base.sha) ||
    !SHA.test(head.sha)
  )
    return;
  const decision = await resolveCorrection({
    repo,
    number,
    base: base.sha,
    headSha: head.sha,
    id: Number(process.env.GITHUB_RUN_ID),
    token: process.env.KEIKO_TOKEN,
  });
  const lines = Object.entries(decision).map(([key, value]) => key + "=" + value);
  await appendFile(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(() => console.log("Correction evidence unavailable. Run every selected job."));
}
