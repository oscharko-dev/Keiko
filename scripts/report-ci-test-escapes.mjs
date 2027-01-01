#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { permittedDirectoryPath, permittedRoots } from "./lib/json-argument.mjs";

const SHA = /^[a-f0-9]{40}$/u;
const SKIP_ARTIFACT = "ci-skipped-tests-v1";
const CONTROL_ARTIFACT = "ci-green-test-control-v1";
// One stalled GitHub request must not hold an already red run until the job is killed.
const GH_TIMEOUT_MS = 60_000;
// Retained records are read one by one, so their total time is bounded as well.
const LOOKUP_BUDGET_MS = 20 * 60_000;

function json(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function validPaths(paths) {
  return (
    Array.isArray(paths) &&
    paths.every(
      (path) =>
        typeof path === "string" &&
        /^(?:packages|scripts|tests)\/[\w.[\]@()/ -]+$/u.test(path) &&
        path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    )
  );
}

export function matchEscapes(failed, records) {
  const matches = new Map();
  for (const { pr, head, run, kind, paths } of records) {
    const missed = paths.filter((path) => failed.has(path));
    for (const path of missed) {
      const key = `${pr}:${head}:${path}`;
      // Artifact order is arbitrary, so the stronger attribution wins whatever arrives first.
      const known = matches.get(key);
      if (known === undefined || (known.kind !== "confirmed" && kind === "confirmed")) {
        matches.set(key, { pr, run, kind, path });
      }
    }
  }
  return [...matches.values()];
}

export function controlMatch(record, pull, control, gitEvidence) {
  if (pull.head?.sha !== record.head) return null;
  if (control.pr === record.pr && control.head === record.head) {
    return sameCandidate(record, control) ? "confirmed" : null;
  }
  if (
    pull.merged !== true ||
    !SHA.test(pull.merge_commit_sha) ||
    !gitEvidence.isAncestor(pull.merge_commit_sha, control.commit)
  ) {
    return null;
  }
  // An unchanged merged tree shows what the PR's skipped test would have done.
  // Descendants can carry other changes, so their failures need investigation.
  return control.tree === record.tree ? "confirmed" : "candidate";
}

export function settledByGreenControl(record, pull, receipts, gitEvidence, control) {
  return receipts.some((receipt) => {
    if (receipt.at < record.at) return false;
    if (receipt.pr !== undefined && (receipt.pr !== record.pr || receipt.head !== record.head)) {
      return false;
    }
    // A previous control's temporary merge commit may be unavailable in this checkout.
    // Only positive evidence on the current line of history can retire an attribution.
    try {
      return (
        controlMatch(record, pull, receipt, gitEvidence) !== null &&
        gitEvidence.isAncestor(receipt.commit, control.commit)
      );
    } catch {
      console.warn("Ignoring full-control evidence with unverifiable history");
      return false;
    }
  });
}

function sameCandidate(record, control) {
  return control.tree === record.tree && control.base === record.base;
}

function gitAncestor(ancestor, descendant) {
  const result = spawnSync(resolveHostExecutable("git"), [
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ]);
  if (result.status === 0 || result.status === 1) return result.status === 0;
  throw new Error("Cannot verify whether the recorded pull request is in the control tree");
}

function gh(args, options) {
  try {
    return execFileSync(resolveHostExecutable("gh"), args, { ...options, timeout: GH_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof Error) error.lookup = true;
    throw error;
  }
}

// An unreadable record is counted, never silently dropped; invalid evidence still fails at once.
function lookupBudget() {
  const deadline = Date.now() + LOOKUP_BUDGET_MS;
  const budget = {
    unread: 0,
    read(lookup, otherwise) {
      if (Date.now() < deadline) {
        try {
          return lookup();
        } catch (error) {
          if (!(error instanceof Error) || error.lookup !== true) throw error;
        }
      }
      budget.unread += 1;
      return otherwise;
    },
  };
  return budget;
}

function ghJson(...args) {
  return JSON.parse(gh(args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
}

function retainedArtifacts(repo, name) {
  const pages = ghJson(
    "api",
    "--paginate",
    "--slurp",
    `repos/${repo}/actions/artifacts?name=${name}&per_page=100`,
  );
  return pages
    .flatMap(({ artifacts }) => artifacts)
    .filter(
      (artifact) =>
        artifact.name === name &&
        artifact.expired === false &&
        Number.isSafeInteger(artifact.workflow_run?.id),
    );
}

function artifactJson(repo, run, name, filename, scratch) {
  const directory = join(scratch, name, String(run));
  gh(["run", "download", String(run), "--repo", repo, "--name", name, "--dir", directory], {
    stdio: "pipe",
  });
  return json(join(directory, filename));
}

function readSkipRecord(repo, run, scratch) {
  const record = artifactJson(repo, run, SKIP_ARTIFACT, "skipped.json", scratch);
  if (
    !Number.isSafeInteger(record.pr) ||
    record.pr <= 0 ||
    ![record.head, record.tree, record.base].every((sha) => SHA.test(sha)) ||
    !validPaths(record.paths)
  ) {
    throw new Error(`Invalid skipped-test evidence from run ${String(run)}`);
  }
  return record;
}

function readAdmittedRecord(repo, run, scratch, failed) {
  const source = ghJson("api", `repos/${repo}/actions/runs/${String(run)}`);
  if (
    source.event !== "pull_request" ||
    source.path !== ".github/workflows/ci.yml" ||
    source.conclusion !== "success"
  )
    return null;
  const record = readSkipRecord(repo, run, scratch);
  return record.head === source.head_sha && record.paths.some((path) => failed.has(path))
    ? { ...record, run }
    : null;
}

function validReceipt(receipt, source) {
  if (!SHA.test(receipt.commit) || !SHA.test(receipt.tree)) return false;
  if (source.event === "pull_request") {
    const associatedPull = source.pull_requests?.some(
      ({ number, head, base }) =>
        number === receipt.pr && head?.sha === receipt.head && base?.sha === receipt.base,
    );
    return associatedPull === true && receipt.head === source.head_sha;
  }
  return receipt.pr === undefined && receipt.commit === source.head_sha;
}

function greenReceipt(repo, artifact, currentRun, cutoff, scratch) {
  const run = artifact.workflow_run.id;
  const recorded = Date.parse(artifact.created_at);
  if (String(run) === currentRun || !Number.isFinite(recorded) || recorded >= cutoff) return null;
  const source = ghJson("api", `repos/${repo}/actions/runs/${String(run)}`);
  if (
    source.status !== "completed" ||
    source.event === "workflow_dispatch" ||
    ![".github/workflows/ci.yml", ".github/workflows/nightly-test-control.yml"].includes(
      source.path,
    )
  ) {
    return null;
  }
  const receipt = artifactJson(repo, run, CONTROL_ARTIFACT, "control.json", scratch);
  if (!validReceipt(receipt, source)) {
    console.warn(`Ignoring unbound full-control evidence from run ${String(run)}`);
    return null;
  }
  return { ...receipt, at: artifact.created_at };
}

// An unread receipt settles nothing, so the attribution it might have retired stays reported.
function greenReceipts(repo, currentRun, scratch, budget) {
  const active = ghJson("api", `repos/${repo}/actions/runs/${currentRun}`);
  const cutoff = Date.parse(active.created_at);
  if (!Number.isFinite(cutoff))
    throw new Error("Cannot determine the failing control's admission time");
  return retainedArtifacts(repo, CONTROL_ARTIFACT).flatMap(
    (artifact) =>
      budget.read(() => greenReceipt(repo, artifact, currentRun, cutoff, scratch), null) ?? [],
  );
}

function matchingRecords(failed, repo, control, currentRun) {
  const scratch = mkdtempSync(join(tmpdir(), "keiko-ci-test-escapes-"));
  const pulls = new Map();
  const evidence = { isAncestor: gitAncestor };
  const budget = lookupBudget();
  let receipts;
  const attribute = (artifact) => {
    const record = readAdmittedRecord(repo, artifact.workflow_run.id, scratch, failed);
    if (record === null) return null;
    if (!pulls.has(record.pr)) {
      pulls.set(record.pr, ghJson("api", `repos/${repo}/pulls/${String(record.pr)}`));
    }
    const pull = pulls.get(record.pr);
    const kind = controlMatch(record, pull, control, evidence);
    if (kind === null) return null;
    const timedRecord = { ...record, at: artifact.created_at };
    receipts ??= budget.read(() => greenReceipts(repo, currentRun, scratch, budget), []);
    return settledByGreenControl(timedRecord, pull, receipts, evidence, control)
      ? null
      : { ...record, kind };
  };
  try {
    const records = retainedArtifacts(repo, SKIP_ARTIFACT).flatMap(
      (artifact) => budget.read(() => attribute(artifact), null) ?? [],
    );
    return { records, unread: budget.unread };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function reportedFailures(directory) {
  const reports = readdirSync(directory).filter((name) =>
    /^(?:packages-[1-6]|scripts-[1-3]|ui)\.json$/u.test(name),
  );

  const failed = new Set();
  for (const report of reports) {
    const paths = json(join(directory, report));
    if (!validPaths(paths)) throw new Error("Invalid full-run test failure report");
    for (const path of paths) failed.add(path);
  }
  return { count: reports.length, failed };
}

function controlIdentity(event) {
  return {
    pr: event.number,
    head: event.pull_request?.head?.sha,
    base: event.pull_request?.base?.sha,
    commit: gitSha("HEAD"),
    tree: gitSha("HEAD^{tree}"),
  };
}

function expectedInventories(env) {
  const packages = env.KEIKO_CI_REPORT_PACKAGES === "false" ? 0 : 6;
  const ui = env.KEIKO_CI_REPORT_UI === "false" ? 0 : 1;
  return packages + ui + 3;
}

function summaryText({ count, expected, escapes, unread }) {
  const lines = [
    `Test-selection control: evaluated ${String(count)} failure inventories. Matches: ${String(escapes.length)}.`,
    ...escapes.map(
      ({ pr, path, run, kind }) =>
        `- ${kind} escape, PR #${String(pr)}, scoped run ${String(run)}: \`${path}\``,
    ),
  ];
  if (count < expected) lines.push("Failure inventory incomplete. Check the coverage job results.");
  if (unread > 0) {
    lines.push(`Audit evidence incomplete: ${String(unread)} retained records could not be read.`);
  }
  return lines.join("\n");
}

export function reportEscapes(directory, env) {
  const { count, failed } = reportedFailures(directory);
  const control = controlIdentity(json(env.GITHUB_EVENT_PATH));
  const expected = expectedInventories(env);
  const { records, unread } =
    failed.size === 0
      ? { records: [], unread: 0 }
      : matchingRecords(failed, env.GITHUB_REPOSITORY, control, env.GITHUB_RUN_ID);
  const escapes = matchEscapes(failed, records);
  const output = summaryText({ count, expected, escapes, unread });
  console.log(output);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${output}\n`);
  if (escapes.length > 0) console.error("::error::CI test-selection escape or candidate detected");
  if (count === expected && failed.size === 0) {
    writeFileSync(join(env.RUNNER_TEMP, "control.json"), JSON.stringify(control));
  }
  return escapes.length > 0 || unread > 0 || count !== expected ? 1 : 0;
}

// A self-hosted runner may keep `RUNNER_TEMP` outside the home and temporary folders.
function inventoryRoots(env) {
  const folders = [process.cwd(), homedir(), tmpdir(), env.RUNNER_TEMP];
  return permittedRoots(folders.filter((folder) => folder !== undefined && folder !== ""));
}

/**
 * The command-line entry: the failure-inventory folder is untrusted input and must be a folder in
 * the working directory, the home folder, the temporary folder or the runner's temporary folder
 * (SonarCloud jssecurity:S8707).
 */
export function runReportEscapes(argv, env, io = console) {
  const argument = argv[2];
  if (argument === undefined || argument === "") {
    io.error("report-ci-test-escapes: FAIL usage: node scripts/report-ci-test-escapes.mjs <dir>");
    return 2;
  }
  let directory;
  try {
    directory = permittedDirectoryPath(argument, inventoryRoots(env));
  } catch (error) {
    io.error(
      `report-ci-test-escapes: FAIL cannot read the failure inventory folder (${failureCode(error) ?? "error"})`,
    );
    return 1;
  }
  if (directory === undefined) {
    io.error(
      "report-ci-test-escapes: FAIL the failure inventory must be a folder in the working directory, the home folder or a temporary folder",
    );
    return 1;
  }
  try {
    return reportEscapes(directory, env);
  } catch (error) {
    // The raw error carries the command line and a stack; one bounded line names the class.
    io.error(
      `report-ci-test-escapes: FAIL the escape report could not be completed (${failureClass(error)})`,
    );
    return 1;
  }
}

function failureCode(error) {
  if (!(error instanceof Error)) return undefined;
  const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/u.test(code) ? code : undefined;
}

function failureClass(error) {
  if (!(error instanceof Error)) return "error";
  const code = failureCode(error);
  if (code !== undefined) return code;
  if (Number.isInteger(error.status)) return `exit ${String(error.status)}`;
  return "error";
}

function gitSha(ref) {
  const commit = execFileSync(resolveHostExecutable("git"), ["rev-parse", ref], {
    encoding: "utf8",
  }).trim();
  if (!SHA.test(commit)) throw new Error("Cannot identify the full-run checkout");
  return commit;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runReportEscapes(process.argv, process.env);
}
