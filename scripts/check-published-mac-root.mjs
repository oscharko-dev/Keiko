#!/usr/bin/env node
// Post-publication monitoring only. A historical signature identifies package
// bytes for comparison, never a current admission result or a native Intel run.
import { readFileSync } from "node:fs";
import { sha256FileChunked } from "./lib/digest.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { git, fetchProof, proofRef, REGISTER_PATH } from "./verify-mac-proof.mjs";
import { releaseSignature } from "./lib/mac-proof/release.mjs";
import { spawnHostExecutable } from "./lib/host-command.mjs";
import { SIGNED_ADMISSION_JOB } from "./lib/mac-evidence.mjs";
import { releasedPull } from "./lib/release-prebuild.mjs";
import { assertRootAttested } from "./lib/release-prebuild-files.mjs";

const runtime = "release-mac-runtime-arm64";

export function reviewedDigest({ register, tree, proof, measured }) {
  if (!proof || !releaseSignature(register, proof))
    throw new Error("no authenticated reference for the published npm package");
  return referenceDigest(JSON.parse(proof.text), tree, measured);
}

function referenceDigest(receipt, tree, measured) {
  if (
    receipt.tree !== tree ||
    receipt.check !== runtime ||
    receipt.schema !== 3 ||
    receipt.result !== "success" ||
    receipt.productSha256 !== measured ||
    receipt.receipt?.productSha256 !== measured ||
    receipt.receipt.target !== "macos-arm64"
  )
    throw new Error("published npm bytes differ from the operator's reviewed Mac archive");
  return measured;
}

const unreadable = "the release run of this tag cannot be read";

function answer(runGh, path) {
  const result = runGh(["api", path]);
  if (result?.status !== 0) throw new Error(unreadable);
  return JSON.parse(String(result.stdout));
}

const PUBLISHER_JOB = "Publish to npm";
const NPM_STEP = "Publish package";

const wroteToNpm = (job) =>
  job.name === PUBLISHER_JOB &&
  (job.steps ?? []).some((step) => step.name === NPM_STEP && step.conclusion === "success");

// The admission as the attempt that wrote to npm saw it: its own, or the one it carried over. An
// earlier red attempt on the signed route does not bind a later release on the hosted one.
function admissionOfPublication(jobs) {
  const writers = jobs.filter(wroteToNpm).sort((a, b) => a.run_attempt - b.run_attempt);
  if (writers.length === 0) return undefined;
  return jobs
    .filter((job) => job.name === SIGNED_ADMISSION_JOB && job.run_attempt <= writers[0].run_attempt)
    .sort((a, b) => b.run_attempt - a.run_attempt)[0];
}

// A missing statement alone proves nothing: the release of this tag has to show that it left the
// signed route aside. A release that took it and lost its statement stays refused.
function releaseTookHostedRoute({ runGh, repository, sha, tag }) {
  const base = `repos/${repository}/actions`;
  const runs = answer(
    runGh,
    `${base}/workflows/release.yml/runs?event=workflow_dispatch&head_sha=${sha}&per_page=100`,
  ).workflow_runs.filter((run) => run.head_branch === tag && run.head_sha === sha);
  const published = runs
    .map((run) =>
      admissionOfPublication(
        answer(runGh, `${base}/runs/${String(run.id)}/jobs?filter=all&per_page=100`).jobs,
      ),
    )
    .filter((admission) => admission !== undefined);
  return published.length > 0 && published.every((job) => job.conclusion === "skipped");
}

/** The reference for a release on the hosted route: these bytes, attested by its own PR build. */
export function hostedDigest({ runGh, repository, sha, tag, path, measured }) {
  if (!releaseTookHostedRoute({ runGh, repository, sha, tag }))
    throw new Error("no authenticated reference for the published npm package");
  const pull = releasedPull({ runGh, repository, sha });
  assertRootAttested({
    runGh,
    repository,
    path,
    number: pull.number,
    headSha: pull.head.sha,
    releasedSha: sha,
  });
  return measured;
}

function liveGh(args) {
  return spawnHostExecutable("gh", args, { env: process.env });
}

if (isMainModule(import.meta.url)) {
  const [tag, archive] = process.argv.slice(2);
  if (!/^v\d+\.\d+\.\d+$/u.test(tag)) throw new Error("expected a stable npm version");
  const root = process.cwd();
  const sha = git(["rev-parse", "--verify", "refs/tags/" + tag + "^{commit}"], root).trim();
  if (process.env.RELEASE_SHA && process.env.RELEASE_SHA !== sha)
    throw new Error("published version names another commit");
  const tree = git(["rev-parse", sha + "^{tree}"], root).trim();
  const register = JSON.parse(readFileSync(REGISTER_PATH, "utf8"));
  const proof = fetchProof(proofRef(tree, runtime), root);
  const measured = sha256FileChunked(archive);
  const repository = process.env.GITHUB_REPOSITORY;
  console.log(
    proof
      ? reviewedDigest({ register, tree, proof, measured })
      : hostedDigest({ runGh: liveGh, repository, sha, tag, path: archive, measured }),
  );
}
