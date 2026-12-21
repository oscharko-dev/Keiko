#!/usr/bin/env node
// Resolve whether the exact tree this integration run was handed has ALREADY been proven green by
// a pull-request run, so the required matrix is never charged twice for identical bytes.
//
// Why a tree and not a commit: `dev` is protected with linear history and signed SQUASH merges, and
// branch protection only integrates a head that is up to date with its base. The squash commit that
// lands on `dev` therefore carries a DIFFERENT commit sha but the IDENTICAL tree sha as the pull
// request head the required matrix already measured. A tree sha is the recursive content hash of
// the whole worktree — every source file, every lockfile, every workflow file under `.github/`.
// Two commits that share it cannot differ in a single byte a gate could read. Re-running the matrix
// on that tree cannot discover anything the pull-request run did not already see; it can only
// re-roll the dice on flaky infrastructure and paint a verified tree red (Issue: 15 of the last 100
// `dev` runs failed this way, at 48 minutes each).
//
// This is evidence REUSE, not evidence loss, and it fails closed on every uncertainty:
//   * anything other than a `push` to a protected integration branch or a `merge_group` -> no reuse
//   * no merged pull request whose `merge_commit_sha` is exactly this commit -> no reuse
//   * the pull-request head tree differs from this commit's tree by one byte -> no reuse
//   * no completed `pull_request` CI run on that head, or it did not conclude `success` -> no reuse
//   * the candidate run SKIPPED any job whose result would now be reused -> no reuse
//   * any API error, malformed payload, or unreadable field -> no reuse
// Because a workflow file lives inside the tree, editing CI itself changes the tree and forces a
// full run by construction. There is no path by which reuse can outlive the evidence it cites.
//
// One pull-request event may reuse evidence too (ADR-0178 D6): an `edited` event that changed only
// the title or the body. It changes no byte a gate reads except the metadata the review-bot
// suppression gate checks, and the `Verified tree` job runs that gate itself before this resolver.
// The binding is the candidate MERGE tree, not the head commit: `dev` may have moved since the
// earlier run, and a merge candidate built on another base is another tree. Every pull-request run
// records its merge tree and its base as the name of an artifact, so a later edit run reuses an
// earlier run only when that run measured exactly the tree, on the base, this run would measure:
//   * any other pull-request action, a base retarget or an unreadable payload -> no reuse
//   * no completed green `pull_request` run on this head that executed every reused job -> no reuse
//   * that run recorded a different candidate merge tree or base, or none -> no reuse

import { readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { assertVerifiedDevTree, codeqlTreeReceipt } from "./lib/verified-dev-tree.mjs";
import { TREE_PROVEN_RELEASE_JOBS } from "./lib/release-tree-proof.mjs";

import { HOTFIX_LANE_JOB_NAME, HOTFIX_SKIPPED_JOB_NAMES } from "./lib/hotfix-lane.mjs";

/** Jobs whose verdict this run reuses. A candidate that skipped one of them is not evidence. */
export const REUSED_JOB_NAMES = Object.freeze([
  "Secret scan",
  "Semantic duplication",
  "Core quality",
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
  "Coverage shard (scripts 1/3)",
  "Coverage shard (scripts 2/3)",
  "Coverage shard (scripts 3/3)",
  "Portable secure-read smoke (linux-x64)",
  "Portable secure-read smoke (windows-x64)",
  "Portable secure-read smoke (macos-arm64)",
  "Portable secure-read smoke (macos-x64)",
  "Firefox smoke (shard 1/2)",
  "Firefox smoke (shard 2/2)",
  "WebKit smoke (shard 1/2)",
  "WebKit smoke (shard 2/2)",
  "ui",
]);

/** Job-name prefixes whose verdict this run reuses (matrix legs carry a suffix). */
export const REUSED_JOB_PREFIXES = Object.freeze(["Cross-platform smoke"]);

const API_ROOT = "https://api.github.com";

/** Prefix of the artifact whose name records the candidate merge tree a pull-request run measured. */
export const CANDIDATE_TREE_ARTIFACT_PREFIX = "ci-candidate-tree-";

/** The only `changes` keys of an `edited` event whose evidence a pull-request run may reuse. */
const METADATA_ONLY_CHANGES = new Set(["title", "body"]);
const SHA = /^[0-9a-f]{40}$/u;

/** @typedef {{ verified: false, reason: string }} NotVerified */
/** @typedef {{ verified: true, runId: number, headSha: string, treeSha: string, lane?: "full" | "hotfix" }} Verified */

/**
 * Read a required environment variable, failing closed when it is absent or blank.
 * @param {string} name
 * @returns {string}
 */
export function requireEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`missing required environment variable: ${name}`);
  }
  return value.trim();
}

/**
 * Call the GitHub REST API and parse the JSON body, failing closed on any non-2xx status.
 * @param {string} path
 * @param {string} token
 * @returns {Promise<unknown>}
 */
export async function api(path, token) {
  const response = await globalThis.fetch(`${API_ROOT}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API ${response.status} for ${path}`);
  }
  return response.json();
}

/**
 * Resolve the tree sha a commit points at.
 * @param {string} repo
 * @param {string} sha
 * @param {string} token
 * @returns {Promise<string>}
 */
export async function resolveTreeSha(repo, sha, token) {
  const commit = await api(`/repos/${repo}/commits/${sha}`, token);
  const treeSha = /** @type {{ commit?: { tree?: { sha?: unknown } } }} */ (commit).commit?.tree
    ?.sha;
  if (typeof treeSha !== "string" || !SHA.test(treeSha)) {
    throw new Error(`commit ${sha} returned no usable tree sha`);
  }
  return treeSha;
}

/**
 * Find the merged pull request this exact integration commit came from.
 * @param {string} repo
 * @param {string} sha
 * @param {string} token
 * @returns {Promise<{ number: number, headSha: string } | null>}
 */
export async function resolveMergedPullRequest(repo, sha, token) {
  const pulls = await api(`/repos/${repo}/commits/${sha}/pulls?per_page=100`, token);
  if (!Array.isArray(pulls)) {
    return null;
  }
  for (const pull of pulls) {
    const accepted = acceptMergedPullCandidate(pull, sha);
    if (accepted !== null) {
      return accepted;
    }
  }
  return null;
}

/**
 * Decide whether ONE candidate from the commit-association endpoint is the merged pull request this
 * exact integration commit came from. Pure, so every rejection is directly provable.
 *
 * Each condition closes a specific way a non-candidate could pass:
 *   * `merged_at` must be a non-empty STRING — a `=== null` test alone admits an absent or
 *     non-string field, letting an unmerged pull request satisfy it;
 *   * `merge_commit_sha` must be THIS commit — the endpoint also returns pull requests that merely
 *     CONTAIN the commit, whose green run would then stand in as evidence for a different tree;
 *   * `number` and `head.sha` must be usable, or there is nothing to look evidence up with.
 * @param {unknown} pull
 * @param {string} sha
 * @returns {{ number: number, headSha: string } | null}
 */
export function acceptMergedPullCandidate(pull, sha) {
  const candidate =
    /** @type {{ number?: unknown, merged_at?: unknown, merge_commit_sha?: unknown, head?: { sha?: unknown } }} */ (
      pull
    );
  if (typeof candidate?.merged_at !== "string" || candidate.merged_at.length === 0) {
    return null;
  }
  if (typeof candidate.merge_commit_sha !== "string" || candidate.merge_commit_sha !== sha) {
    return null;
  }
  const number = candidate.number;
  const headSha = candidate.head?.sha;
  if (typeof number !== "number" || typeof headSha !== "string" || headSha.length === 0) {
    return null;
  }
  return { number, headSha };
}

/**
 * Find a completed, successful pull-request CI run on the given head that skipped none of the jobs
 * whose verdict would be reused.
 * @param {string} repo
 * @param {string} headSha
 * @param {string} workflowFile
 * @param {string} token
 * @param {(runId: number) => Promise<boolean>} [alsoRequired] a further binding the run must prove
 * @param {readonly string[]} [omittedJobs] jobs intentionally absent from an identical scoped plan
 * @param {boolean} [separateDevCoverage] dev's coverage job independently requires complete artifacts
 * @returns {Promise<{ runId: number } | null>}
 */
export async function resolveGreenPullRequestRun(
  repo,
  headSha,
  workflowFile,
  token,
  alsoRequired = async () => true,
  omittedJobs = [],
  separateDevCoverage = false,
) {
  const runs = await api(
    `/repos/${repo}/actions/workflows/${workflowFile}/runs?head_sha=${headSha}&event=pull_request&status=success&per_page=20`,
    token,
  );
  const candidates = /** @type {{ workflow_runs?: unknown }} */ (runs).workflow_runs;
  if (!Array.isArray(candidates)) {
    return null;
  }
  for (const candidate of candidates) {
    const run = /** @type {{ id?: unknown, conclusion?: unknown }} */ (candidate);
    if (typeof run.id !== "number" || run.conclusion !== "success") {
      continue;
    }
    if (
      (await candidateProvedEveryReusedJob(
        repo,
        run.id,
        token,
        omittedJobs,
        separateDevCoverage,
      )) &&
      (await alsoRequired(run.id))
    ) {
      return { runId: run.id };
    }
  }
  return null;
}

/**
 * A run only counts as evidence when every job this integration run is about to skip actually
 * EXECUTED there and concluded `success`. A skipped job in the candidate would otherwise let an
 * unmeasured gate pass itself off as proven.
 * @param {string} repo
 * @param {number} runId
 * @param {string} token
 * @param {readonly string[]} [omittedJobs]
 * @param {boolean} [separateDevCoverage]
 * @returns {Promise<boolean>}
 */
export async function candidateProvedEveryReusedJob(
  repo,
  runId,
  token,
  omittedJobs = [],
  separateDevCoverage = false,
) {
  const payload = await api(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, token);
  const jobs = /** @type {{ jobs?: unknown }} */ (payload).jobs;
  if (!Array.isArray(jobs)) {
    return false;
  }
  const succeeded = new Set(
    jobs
      .filter((job) => /** @type {{ conclusion?: unknown }} */ (job).conclusion === "success")
      .map((job) => /** @type {{ name?: unknown }} */ (job).name)
      .filter((name) => typeof name === "string"),
  );
  const missing = REUSED_JOB_NAMES.filter(
    (name) => !omittedJobs.includes(name) && !succeeded.has(name),
  );
  const everyPrefixedJobPassed = REUSED_JOB_PREFIXES.every(
    (prefix) =>
      omittedJobs.includes(prefix) || [...succeeded].some((name) => name.startsWith(prefix)),
  );
  if (!everyPrefixedJobPassed) return false;
  if (missing.length === 0) return true;
  if (separateDevCoverage && provedAsHotfix(succeeded, missing)) return true;
  if (!separateDevCoverage || !missing.every(isOptionalScopedCoverageJob)) return false;
  // An identical scoped tree proved its non-coverage checks. On a dev push the coverage
  // chain still checks for every full artifact and measures the full input if any are absent.
  return runRecordedArtifact(repo, runId, "ci-skipped-tests-v1", token);
}

/**
 * Whether the proving run was an admitted hotfix: its Hotfix lane job ran and succeeded.
 * @param {string} repo
 * @param {number} runId
 * @param {string} token
 * @returns {Promise<boolean>}
 */
export async function runProvedHotfixLane(repo, runId, token) {
  const payload = await api(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, token);
  const jobs = /** @type {{ jobs?: unknown }} */ (payload).jobs;
  return (
    Array.isArray(jobs) &&
    jobs.some(
      (job) =>
        /** @type {{ name?: unknown }} */ (job).name === HOTFIX_LANE_JOB_NAME &&
        /** @type {{ conclusion?: unknown }} */ (job).conclusion === "success",
    )
  );
}

/**
 * docs/qa/hotfix-lane.md: an admitted hotfix proved itself with the Hotfix lane job instead of the
 * coverage and browser-engine jobs. Only a dev push accepts that run; its verdict carries
 * `evidence-lane=hotfix`, so the merged tree is not measured a second time before the release.
 * @param {Set<unknown>} succeeded
 * @param {string[]} missing
 * @returns {boolean}
 */
function provedAsHotfix(succeeded, missing) {
  return (
    succeeded.has(HOTFIX_LANE_JOB_NAME) &&
    missing.every((name) => HOTFIX_SKIPPED_JOB_NAMES.includes(name))
  );
}

function isOptionalScopedCoverageJob(name) {
  return name.startsWith("Coverage shard (scripts ") || name === "Coverage suite (keiko-ui)";
}

/**
 * Decide whether a pull-request event changed nothing but its title or body, and return the head
 * and base it binds. Pure, so every refusal is directly provable: any other action, a base
 * retarget, an empty or malformed `changes` object, or an unusable head or base yields `null`.
 * @param {unknown} event
 * @returns {{ headSha: string, baseSha: string } | null}
 */
export function acceptMetadataOnlyEdit(event) {
  const payload =
    /** @type {{ action?: unknown, changes?: unknown, pull_request?: { head?: { sha?: unknown }, base?: { sha?: unknown } } }} */ (
      event
    );
  if (payload?.action !== "edited" || !changesOnlyMetadata(payload.changes)) {
    return null;
  }
  const headSha = payload.pull_request?.head?.sha;
  const baseSha = payload.pull_request?.base?.sha;
  return isSha(headSha) && isSha(baseSha) ? { headSha, baseSha } : null;
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isSha(value) {
  return typeof value === "string" && SHA.test(value);
}

/**
 * @param {unknown} changes
 * @returns {boolean}
 */
function changesOnlyMetadata(changes) {
  if (changes === null || typeof changes !== "object" || Array.isArray(changes)) {
    return false;
  }
  const keys = Object.keys(changes);
  return keys.length > 0 && keys.every((key) => METADATA_ONLY_CHANGES.has(key));
}

/**
 * The artifact name that records a candidate merge tree and the base it was built on. The base is
 * part of the binding because some gates read the event's base sha (the changed-file ranges), so
 * an identical tree on another base is not the same measurement.
 * @param {string} treeSha
 * @param {string} baseSha
 * @returns {string}
 */
export function candidateTreeArtifactName(treeSha, baseSha) {
  if (!isSha(treeSha) || !isSha(baseSha)) {
    throw new TypeError("candidate tree and base sha must be 40 lowercase hex characters");
  }
  return `${CANDIDATE_TREE_ARTIFACT_PREFIX}${treeSha}-base-${baseSha}`;
}

/**
 * Whether a run recorded exactly this candidate merge tree on exactly this base.
 * @param {string} repo
 * @param {number} runId
 * @param {{ treeSha: string, baseSha: string }} candidate
 * @param {string} token
 * @returns {Promise<boolean>}
 */
export async function runRecordedCandidateTree(repo, runId, candidate, token) {
  return runRecordedArtifact(
    repo,
    runId,
    candidateTreeArtifactName(candidate.treeSha, candidate.baseSha),
    token,
  );
}

async function runRecordedArtifact(repo, runId, name, token) {
  const payload = await api(
    `/repos/${repo}/actions/runs/${runId}/artifacts?name=${name}&per_page=100`,
    token,
  );
  const artifacts = /** @type {{ artifacts?: unknown }} */ (payload).artifacts;
  if (!Array.isArray(artifacts)) {
    return false;
  }
  return artifacts.some(
    (artifact) =>
      /** @type {{ name?: unknown, workflow_run?: { id?: unknown } }} */ (artifact).name === name &&
      /** @type {{ workflow_run?: { id?: unknown } }} */ (artifact).workflow_run?.id === runId &&
      /** @type {{ expired?: unknown }} */ (artifact).expired !== true,
  );
}

function planForMetadataEdit(scope, { treeSha, baseSha }) {
  const scopedJobs =
    scope === "full"
      ? []
      : REUSED_JOB_NAMES.filter(
          (name) =>
            name.startsWith("Coverage shard (scripts ") ||
            (process.env.KEIKO_TEST_UI === "false" && name === "Coverage suite (keiko-ui)"),
        );
  const docsOnly = process.env.KEIKO_TEST_DOCUMENTATION_ONLY === "true";
  const hotfix = docsOnly && process.env.KEIKO_TEST_HOTFIX === "true";
  const customerReceipts =
    process.env.KEIKO_TEST_CUSTOMER_QUALIFICATION === "true"
      ? TREE_PROVEN_RELEASE_JOBS.map(
          ({ receiptWorkflow }) => `${receiptWorkflow}-candidate-${treeSha}-base-${baseSha}`,
        )
      : [];
  const omittedJobs = [
    ...scopedJobs,
    ...(docsOnly
      ? [
          ...REUSED_JOB_PREFIXES,
          ...REUSED_JOB_NAMES.filter((name) => name.startsWith("Portable secure-read smoke")),
        ]
      : []),
    ...(hotfix ? HOTFIX_SKIPPED_JOB_NAMES : []),
  ];
  return { hotfix, customerReceipts, omittedJobs };
}

/**
 * Decide whether a title- or body-only edit may reuse an earlier run's evidence for the same
 * candidate merge tree.
 * @param {string} repo
 * @param {string} token
 * @param {string} workflowFile
 * @returns {Promise<Verified | NotVerified>}
 */
export async function resolvePullRequestEditEvidence(repo, token, workflowFile) {
  const eventPath = process.env.GITHUB_EVENT_PATH?.trim() ?? "";
  if (eventPath === "") {
    return { verified: false, reason: "pull-request event payload is unavailable" };
  }
  const edit = acceptMetadataOnlyEdit(JSON.parse(readFileSync(eventPath, "utf8")));
  if (edit === null) {
    return {
      verified: false,
      reason: "only a title or body edit may reuse pull-request evidence",
    };
  }
  const treeSha = requireEnv("KEIKO_CANDIDATE_TREE_SHA");
  const candidate = { treeSha, baseSha: edit.baseSha };
  candidateTreeArtifactName(candidate.treeSha, candidate.baseSha);
  const scope = process.env.KEIKO_TEST_SCOPE ?? "";
  if (scope !== "full" && !/^[a-f0-9]{64}$/u.test(scope)) {
    return { verified: false, reason: "test plan is unavailable" };
  }
  const { hotfix, customerReceipts, omittedJobs } = planForMetadataEdit(scope, candidate);
  const green = await resolveGreenPullRequestRun(
    repo,
    edit.headSha,
    workflowFile,
    token,
    async (runId) =>
      (await runRecordedCandidateTree(repo, runId, candidate, token)) &&
      (await runRecordedArtifact(repo, runId, `ci-test-plan-${scope}`, token)) &&
      (
        await Promise.all(
          customerReceipts.map((name) => runRecordedArtifact(repo, runId, name, token)),
        )
      ).every(Boolean) &&
      (!hotfix || (await runProvedHotfixLane(repo, runId, token))),
    omittedJobs,
  );
  if (green === null) {
    return {
      verified: false,
      reason: `head ${edit.headSha} has no complete green CI run on candidate tree ${treeSha} and base ${edit.baseSha}`,
    };
  }
  return { verified: true, runId: green.runId, headSha: edit.headSha, treeSha };
}

/**
 * Decide whether this run may reuse pull-request evidence for its exact tree.
 * @returns {Promise<Verified | NotVerified>}
 */
export async function resolveEvidence() {
  const eventName = requireEnv("KEIKO_EVENT_NAME");
  const workflowFile = process.env.KEIKO_WORKFLOW_FILE?.trim() || "ci.yml";
  if (eventName === "pull_request") {
    return resolvePullRequestEditEvidence(
      requireEnv("KEIKO_REPOSITORY"),
      requireEnv("KEIKO_TOKEN"),
      workflowFile,
    );
  }
  if (eventName !== "push" && eventName !== "merge_group") {
    return { verified: false, reason: `event ${eventName} always runs the full matrix` };
  }
  const repo = requireEnv("KEIKO_REPOSITORY");
  const sha = requireEnv("KEIKO_HEAD_SHA");
  const token = requireEnv("KEIKO_TOKEN");

  const pull = await resolveMergedPullRequest(repo, sha, token);
  if (pull === null) {
    return { verified: false, reason: "no merged pull request resolves to this exact commit" };
  }
  const [integrationTree, candidateTree] = await Promise.all([
    resolveTreeSha(repo, sha, token),
    resolveTreeSha(repo, pull.headSha, token),
  ]);
  if (integrationTree !== candidateTree) {
    return {
      verified: false,
      reason: `tree differs from pull request #${pull.number} head (${integrationTree} != ${candidateTree})`,
    };
  }
  const separateDevCoverage = eventName === "push" && process.env.GITHUB_REF === "refs/heads/dev";
  return provenIntegration(repo, pull, workflowFile, token, separateDevCoverage, integrationTree);
}

/**
 * The verdict once the trees matched: the green pull-request run that proved them, and its lane.
 * @param {string} repo
 * @param {{ number: number, headSha: string }} pull
 * @param {string} workflowFile
 * @param {string} token
 * @param {boolean} separateDevCoverage
 * @param {string} treeSha
 * @returns {Promise<Verified | NotVerified>}
 */
async function provenIntegration(repo, pull, workflowFile, token, separateDevCoverage, treeSha) {
  const green = await resolveGreenPullRequestRun(
    repo,
    pull.headSha,
    workflowFile,
    token,
    undefined,
    [],
    separateDevCoverage,
  );
  if (green === null) {
    return {
      verified: false,
      reason: `pull request #${pull.number} head ${pull.headSha} has no complete green CI run`,
    };
  }
  const lane = await evidenceLane(repo, green.runId, token, separateDevCoverage);
  return { verified: true, runId: green.runId, headSha: pull.headSha, treeSha, lane };
}

/**
 * The lane of the proving run: `hotfix` only on a dev push whose evidence is an admitted hotfix.
 * @param {string} repo
 * @param {number} runId
 * @param {string} token
 * @param {boolean} devPush
 * @returns {Promise<"full" | "hotfix">}
 */
async function evidenceLane(repo, runId, token, devPush) {
  return devPush && (await runProvedHotfixLane(repo, runId, token)) ? "hotfix" : "full";
}

/**
 * Publish the verdict as step outputs and a human-readable line.
 * @param {Verified | NotVerified} evidence
 * @returns {Promise<void>}
 */
export async function publish(evidence) {
  const outputPath = process.env.GITHUB_OUTPUT;
  const lines = evidence.verified
    ? [
        "tree-verified=true",
        `evidence-run-id=${evidence.runId}`,
        `evidence-head-sha=${evidence.headSha}`,
        `evidence-tree-sha=${evidence.treeSha}`,
        `evidence-lane=${evidence.lane ?? "full"}`,
      ]
    : [
        "tree-verified=false",
        "evidence-run-id=",
        "evidence-head-sha=",
        "evidence-tree-sha=",
        "evidence-lane=",
      ];
  if (typeof outputPath === "string" && outputPath !== "") {
    await appendFile(outputPath, `${lines.join("\n")}\n`, "utf8");
  }
  if (evidence.verified) {
    console.log(
      `tree ${evidence.treeSha} already proven green by run ${evidence.runId} on head ${evidence.headSha} — reusing that evidence`,
    );
    return;
  }
  console.log(`full matrix required: ${evidence.reason}`);
}

// Only resolve when RUN as the workflow step. Importing this module — as the regression suite does
// to prove `acceptMergedPullCandidate` — must not perform lookups or publish a verdict.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    if (process.argv[2] === "--codeql-receipt") {
      console.log(codeqlTreeReceipt(requireEnv("CODEQL_LANGUAGE"), process.argv[3]));
    } else if (process.argv[2] === "--dev") {
      const proof = assertVerifiedDevTree({
        repository: requireEnv("KEIKO_REPOSITORY"),
        sha: requireEnv("KEIKO_HEAD_SHA"),
        token: requireEnv("KEIKO_TOKEN"),
      });
      console.log(
        `Verified dev tree ${proof.treeSha} from PR #${proof.number} at ${proof.headSha}.`,
      );
    } else {
      await publish(await resolveEvidence());
    }
  } catch (error) {
    if (process.argv[2] !== undefined) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      // Fail closed: an unreadable answer is never a reason to skip a gate.
      console.log(
        `full matrix required: evidence could not be resolved (${error instanceof Error ? error.message : "unknown error"})`,
      );
      await publish({ verified: false, reason: "unresolved" });
    }
  }
}
