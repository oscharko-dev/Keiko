#!/usr/bin/env node

// A dev push can reuse complete coverage, supplement the proving PR's scoped
// reports with only its omitted tests, or run only the suites and shards whose
// job did not succeed there or whose file is gone (ADR-0178 D9). Coverage and
// SonarCloud still judges one complete branch report. Unreadable evidence sends
// the run to full coverage.

import { execFileSync } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { api, requireEnv } from "./resolve-verified-tree-evidence.mjs";
import { coverageSelection, testPlanScope } from "./lib/ci-test-selection.mjs";
import { collectWorkspacePackages } from "./workspace-graph.mjs";

/** Every artifact `Coverage and SonarCloud` downloads, as the coverage jobs name them. */
const PACKAGE_SHARDS = [1, 2, 3, 4, 5, 6];
const SCRIPT_SHARDS = [1, 2, 3];
const PACKAGE_ARTIFACTS = PACKAGE_SHARDS.map((shard) => `coverage-blob-packages-${String(shard)}`);
const UI_ARTIFACT = "coverage-report-ui";
const SKIP_ARTIFACT = "ci-skipped-tests-v1";
const FULL_PLAN_ARTIFACT = "ci-test-plan-full";
/** The job that uploads each artifact, so that a file of a failed job is never evidence. */
const PRODUCERS = new Map([
  ...PACKAGE_SHARDS.map((shard) => [
    `coverage-blob-packages-${String(shard)}`,
    `Coverage shard (packages ${String(shard)}/6)`,
  ]),
  ...SCRIPT_SHARDS.map((shard) => [
    `coverage-blob-scripts-${String(shard)}`,
    `Coverage shard (scripts ${String(shard)}/3)`,
  ]),
  [UI_ARTIFACT, "Coverage suite (keiko-ui)"],
]);

export const REUSABLE_COVERAGE_ARTIFACTS = Object.freeze([
  ...PACKAGE_ARTIFACTS,
  ...SCRIPT_SHARDS.map((shard) => `coverage-blob-scripts-${String(shard)}`),
  UI_ARTIFACT,
]);

const RUN_ID = /^[1-9]\d{0,19}$/u;

/**
 * Decide from the run's artifact list whether every expected artifact can still be downloaded.
 * Pure, so each refusal is provable: a missing, expired, duplicated or malformed entry refuses.
 * @param {unknown} payload the `GET /actions/runs/{id}/artifacts` answer
 * @param {readonly string[]} [names] the evidence this run may consume
 * @returns {{ reusable: true } | { reusable: false, reason: string }}
 */
export function acceptCoverageArtifacts(payload, names = REUSABLE_COVERAGE_ARTIFACTS) {
  const artifacts = /** @type {{ artifacts?: unknown } | null | undefined} */ (payload)?.artifacts;
  if (!Array.isArray(artifacts)) return { reusable: false, reason: "artifact list unreadable" };
  for (const name of names) {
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

async function readScopedSelection(repo, runId, token) {
  const directory = await mkdtemp(join(tmpdir(), "keiko-coverage-scope-"));
  try {
    execFileSync(
      resolveHostExecutable("gh"),
      ["run", "download", runId, "--repo", repo, "--name", SKIP_ARTIFACT, "--dir", directory],
      { env: { ...process.env, GH_TOKEN: token }, stdio: "pipe" },
    );
    return JSON.parse(await readFile(join(directory, "skipped.json"), "utf8"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function remainingCoverage(record, proof, workspaces, artifacts) {
  if (record.head !== proof.head || record.tree !== proof.tree || !Array.isArray(record.packages))
    return null;
  const selected = coverageSelection(JSON.stringify(record.packages));
  if (selected.some((name) => !workspaces.includes(name))) return null;
  const ui = selected.includes("keiko-ui");
  const required = [...PACKAGE_ARTIFACTS, `ci-test-plan-${testPlanScope(selected)}`];
  if (ui) required.push(UI_ARTIFACT);
  if (!acceptCoverageArtifacts({ artifacts }, required).reusable) return null;
  const packages = workspaces.filter((name) => name !== "keiko-ui" && !selected.includes(name));
  return { packages, ui };
}

async function resolveScopedCoverage({ repo, runId, token, artifacts, readScope }) {
  if (!acceptCoverageArtifacts({ artifacts }, PACKAGE_ARTIFACTS).reusable) return null;
  const proof = {
    head: requireEnv("KEIKO_EVIDENCE_HEAD_SHA"),
    tree: requireEnv("KEIKO_EVIDENCE_TREE_SHA"),
  };
  const path = `/repos/${repo}/actions/runs/${runId}/artifacts?name=${SKIP_ARTIFACT}&per_page=100`;
  if (!acceptCoverageArtifacts(await api(path, token), [SKIP_ARTIFACT]).reusable) return null;
  const record = await readScope(repo, runId, token);
  if (!Array.isArray(record?.packages)) return null;
  const plan = `ci-test-plan-${testPlanScope(record.packages)}`;
  const proofArtifacts = await api(
    `/repos/${repo}/actions/runs/${runId}/artifacts?name=${plan}&per_page=100`,
    token,
  );
  if (!Array.isArray(proofArtifacts?.artifacts)) return null;
  const workspaces = await collectWorkspacePackages(process.cwd());
  return remainingCoverage(
    record,
    proof,
    workspaces.map(({ dir }) => basename(dir)),
    [...artifacts, ...proofArtifacts.artifacts],
  );
}

/**
 * The suites and shards whose own files are still there, when the whole set is not.
 * @param {unknown[]} artifacts
 * @returns {{ packages: number[], scripts: number[], ui: boolean }}
 */
function reusableParts(artifacts) {
  const present = (name) => acceptCoverageArtifacts({ artifacts }, [name]).reusable;
  return {
    packages: PACKAGE_SHARDS.filter((shard) => present(`coverage-blob-packages-${String(shard)}`)),
    scripts: SCRIPT_SHARDS.filter((shard) => present(`coverage-blob-scripts-${String(shard)}`)),
    ui: present(UI_ARTIFACT),
  };
}

/** Whether the run measured every test. The files of a scoped run hold only the selected packages. */
async function measuredFullPlan(repo, runId, token) {
  const listed = async (name) => {
    const payload = await api(
      `/repos/${repo}/actions/runs/${runId}/artifacts?name=${name}&per_page=100`,
      token,
    );
    if (!Array.isArray(payload?.artifacts)) throw new Error(`${name}: artifact list unreadable`);
    return payload.artifacts.length;
  };
  return (await listed(FULL_PLAN_ARTIFACT)) === 1 && (await listed(SKIP_ARTIFACT)) === 0;
}

/** The jobs of the proving run without a success, as resolve-verified-tree-evidence.mjs names them. */
function unprovenJobs() {
  const names = JSON.parse(requireEnv("KEIKO_UNPROVEN_JOBS"));
  if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) {
    throw new Error("the list of unproven jobs is malformed");
  }
  return names;
}

/**
 * @typedef {{ packages: number[], scripts: number[], ui: boolean }} Parts
 * @returns {Promise<{ reusable: boolean, reason?: string, runId?: string, parts?: Parts, remainder?: {packages: string[], ui: boolean} }>}
 */
export async function resolveReusableCoverage(readScope = readScopedSelection) {
  if (process.env.KEIKO_EVENT_NAME !== "push" || process.env.KEIKO_REF !== "refs/heads/dev") {
    return { reusable: false, reason: "only a push to dev reuses coverage" };
  }
  if (process.env.KEIKO_TREE_VERIFIED !== "true") {
    return { reusable: false, reason: "the tree was not proven" };
  }
  const runId = requireEnv("KEIKO_EVIDENCE_RUN_ID");
  if (!RUN_ID.test(runId)) return { reusable: false, reason: "evidence run id malformed" };
  const repo = requireEnv("KEIKO_REPOSITORY");
  const token = requireEnv("KEIKO_TOKEN");
  const unproven = unprovenJobs();
  // One query per name, as `runRecordedArtifact` does: a run carries trace, SBOM and evidence
  // artifacts too, so an unfiltered first page could cut a coverage artifact off and silently
  // re-run the suites. A name query answers every artifact of that name, duplicates included.
  const artifacts = [];
  for (const name of REUSABLE_COVERAGE_ARTIFACTS) {
    const payload = /** @type {{ artifacts?: unknown }} */ (
      await api(`/repos/${repo}/actions/runs/${runId}/artifacts?name=${name}&per_page=100`, token)
    );
    if (!Array.isArray(payload?.artifacts)) {
      return { reusable: false, reason: `${name}: artifact list unreadable` };
    }
    if (!unproven.includes(PRODUCERS.get(name))) artifacts.push(...payload.artifacts);
  }
  return resolveAvailableCoverage({ repo, runId, token, artifacts, readScope });
}

async function resolveAvailableCoverage({ repo, runId, token, artifacts, readScope }) {
  const verdict = acceptCoverageArtifacts({ artifacts });
  if (verdict.reusable) return { reusable: true, runId };
  if (!process.env.KEIKO_EVIDENCE_HEAD_SHA || !process.env.KEIKO_EVIDENCE_TREE_SHA) return verdict;
  const remainder = await resolveScopedCoverage({ repo, runId, token, artifacts, readScope });
  if (remainder !== null) return { reusable: false, runId, remainder };
  if (!(await measuredFullPlan(repo, runId, token))) return verdict;
  return { ...verdict, runId, parts: reusableParts(artifacts) };
}

/** The outputs that leave out the reusable suites and shards and name their files. */
function partOutputs({ packages, scripts, ui }) {
  const suites = [
    ...(packages.length === PACKAGE_SHARDS.length ? ["coverage-packages"] : []),
    ...(scripts.length === SCRIPT_SHARDS.length ? ["coverage-scripts"] : []),
    ...(ui ? ["coverage-ui"] : []),
  ];
  const legs = (shards) => JSON.stringify(shards.map((shard) => ({ shard })));
  const files = (suite, shards) =>
    shards.length === 0 ? "" : `coverage-blob-${suite}-[${shards.join("")}]`;
  const listed = suites.map((suite) => `,${suite},`).join("");
  return [
    `proven-suites=${listed}`,
    `coverage-partial=${String(packages.length + scripts.length > 0 || ui)}`,
    `coverage-pr-ui=${String(ui)}`,
    `proven-package-shards=${legs(packages)}`,
    `proven-script-shards=${legs(scripts)}`,
    `package-blobs=${files("packages", packages)}`,
    `script-blobs=${files("scripts", scripts)}`,
  ];
}

/**
 * @param {{ reusable: boolean, reason?: string, runId?: string, parts?: Parts, remainder?: {packages: string[], ui: boolean} }} verdict
 * @returns {Promise<void>}
 */
export async function publishCoverage(verdict) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (typeof outputPath === "string" && outputPath !== "") {
    const outputs = [`coverage-reusable=${String(verdict.reusable)}`];
    if (verdict.reusable) {
      outputs.push("proven-suites=,coverage-packages,coverage-scripts,coverage-ui,");
    }
    if (verdict.parts !== undefined) outputs.push(...partOutputs(verdict.parts));
    if (verdict.remainder !== undefined) {
      outputs.push(
        "coverage-pr-packages=true",
        `coverage-pr-ui=${String(verdict.remainder.ui)}`,
        `coverage-complement=${JSON.stringify(verdict.remainder.packages)}`,
      );
    }
    await appendFile(outputPath, `${outputs.join("\n")}\n`, "utf8");
  }
  if (verdict.reusable) {
    console.log(`coverage of run ${String(verdict.runId)} is reused for the identical tree`);
  } else if (verdict.remainder !== undefined) {
    console.log(
      `scoped run ${String(verdict.runId)} supplies measured tests; only omitted tests run`,
    );
  } else if (verdict.parts !== undefined) {
    const { packages, scripts, ui } = verdict.parts;
    console.log(
      `coverage of run ${String(verdict.runId)} is reused for package shards [${packages.join(" ")}], script shards [${scripts.join(" ")}], keiko-ui ${String(ui)}; the rest runs`,
    );
  } else {
    console.log(`coverage suites run: ${String(verdict.reason)}`);
  }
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
