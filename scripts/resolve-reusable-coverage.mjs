#!/usr/bin/env node

// ADR-0178 D1 (amended for #4796). A push to `dev` whose tree `Verified tree` proved already has its
// coverage: the proving pull-request run executed every coverage shard on the byte-identical tree
// (the resolver refuses a run where any of them did not conclude `success`) and uploaded the blobs
// the whole-project SonarCloud analysis merges. This step decides whether `Coverage and SonarCloud`
// may merge THOSE blobs instead of re-running ten suites. It answers `true` only when every
// expected artifact is still present and unexpired on exactly the proving run; every other answer,
// an unreadable one included, is `false`, and the shards run as before. It never decides to skip a
// verdict: the merge, the per-file floors and the analysis still run on `dev`.

import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { api, requireEnv } from "./resolve-verified-tree-evidence.mjs";

/** Every artifact `Coverage and SonarCloud` downloads, as the coverage jobs name them. */
export const REUSABLE_COVERAGE_ARTIFACTS = Object.freeze([
  ...[1, 2, 3, 4, 5, 6].map((shard) => `coverage-blob-packages-${String(shard)}`),
  ...[1, 2, 3].map((shard) => `coverage-blob-scripts-${String(shard)}`),
  "coverage-report-ui",
]);

const RUN_ID = /^[1-9][0-9]{0,19}$/u;

/**
 * Decide from the run's artifact list whether every expected artifact can still be downloaded.
 * Pure, so each refusal is provable: a missing, expired, duplicated or malformed entry refuses.
 * @param {unknown} payload the `GET /actions/runs/{id}/artifacts` answer
 * @returns {{ reusable: true } | { reusable: false, reason: string }}
 */
export function acceptCoverageArtifacts(payload) {
  const artifacts = /** @type {{ artifacts?: unknown }} */ (payload ?? {}).artifacts;
  if (!Array.isArray(artifacts)) return { reusable: false, reason: "artifact list unreadable" };
  for (const name of REUSABLE_COVERAGE_ARTIFACTS) {
    const matches = artifacts.filter(
      (artifact) => /** @type {{ name?: unknown }} */ (artifact)?.name === name,
    );
    if (matches.length !== 1) {
      return { reusable: false, reason: `${name}: ${String(matches.length)} artifact(s)` };
    }
    const artifact = /** @type {{ expired?: unknown }} */ (matches[0]);
    if (artifact.expired !== false) return { reusable: false, reason: `${name}: expired` };
  }
  return { reusable: true };
}

/**
 * @returns {Promise<{ reusable: boolean, reason?: string, runId?: string }>}
 */
export async function resolveReusableCoverage() {
  if (process.env.KEIKO_EVENT_NAME !== "push" || process.env.KEIKO_REF !== "refs/heads/dev") {
    return { reusable: false, reason: "only a push to dev reuses coverage" };
  }
  if (process.env.KEIKO_TREE_VERIFIED !== "true") {
    return { reusable: false, reason: "the tree was not proven" };
  }
  const runId = requireEnv("KEIKO_EVIDENCE_RUN_ID");
  if (!RUN_ID.test(runId)) return { reusable: false, reason: "evidence run id malformed" };
  const repo = requireEnv("KEIKO_REPOSITORY");
  const payload = await api(
    `/repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`,
    requireEnv("KEIKO_TOKEN"),
  );
  const verdict = acceptCoverageArtifacts(payload);
  return verdict.reusable ? { reusable: true, runId } : verdict;
}

/**
 * @param {{ reusable: boolean, reason?: string, runId?: string }} verdict
 * @returns {Promise<void>}
 */
export async function publishCoverage(verdict) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (typeof outputPath === "string" && outputPath !== "") {
    await appendFile(outputPath, `coverage-reusable=${String(verdict.reusable)}\n`, "utf8");
  }
  console.log(
    verdict.reusable
      ? `coverage of run ${String(verdict.runId)} is reused for the identical tree`
      : `coverage suites run: ${String(verdict.reason)}`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    await publishCoverage(await resolveReusableCoverage());
  } catch (error) {
    // Fail toward running: an unreadable answer is never a reason to skip a suite.
    await publishCoverage({
      reusable: false,
      reason: `unresolved (${error instanceof Error ? error.message : "unknown error"})`,
    });
  }
}
