// The ordinary observer needs only public facts. A specific mismatch may
// consult the protected publisher's immutable, short-lived, signed artifact.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEIKO_PORTABLE_RELEASE_TRUSTED_KEYS } from "@oscharko-dev/keiko-security/portable-release-trust";
import { requirePredecessor, verifyHandoff } from "./portable-handoff.mjs";

const workflow = ".github/workflows/release.yml";
const safeId = (id) => Number.isSafeInteger(id) && id > 0;
const publishing = "Publish only the verified complete portable release";
const checking = new Set([
  "Identify the independent portable tag build",
  "Wait for the independent portable tag build",
  "Retain the publisher-signed draft receipt",
  "Resolve successful stable portable-assets workflow run",
  "Download reviewed portable asset bundle",
  "Resolve portable assets manifest",
  publishing,
]);

function decoded(response) {
  if (response?.status !== 0 || response.error)
    throw new Error("unavailable portable delivery evidence");
  return JSON.parse(response.stdout);
}

function activePublisher({ repository, tag, sha, read }) {
  const listing = read(
    "actions/workflows/release.yml/runs?event=workflow_dispatch&head_sha=" + sha + "&per_page=10",
  );
  const runs = listing.workflow_runs;
  if (!Array.isArray(runs) || runs.length !== listing.total_count)
    throw new Error("incomplete publisher list");
  const active = runs.filter(
    (run) =>
      run.head_branch === tag &&
      run.head_sha === sha &&
      run.event === "workflow_dispatch" &&
      run.status === "in_progress" &&
      run.conclusion === null &&
      run.path.split("@")[0] === workflow &&
      run.repository?.full_name === repository &&
      run.head_repository?.full_name === repository,
  );
  if (active.length !== 1 || !safeId(active[0].id) || !safeId(active[0].run_attempt))
    throw new Error("no unique active release attempt");
  return active[0];
}

function publisherStep(read, base) {
  const view = read(base + "/jobs?filter=latest&per_page=10");
  if (view.total_count !== view.jobs.length) return undefined;
  const jobs = view.jobs.filter(
    (job) => job.name === "Publish to npm" && job.status === "in_progress",
  );
  if (jobs.length !== 1) return undefined;
  const steps = jobs[0].steps;
  if (!steps.some((s) => s.name === "Publish package" && s.conclusion === "success"))
    return undefined;
  const active = steps.filter((s) => s.status === "in_progress" && s.conclusion === null);
  return active.length === 1 && checking.has(active[0].name) ? active[0].name : undefined;
}

function readHandoff({ repository, run, runGh }) {
  const temp = mkdtempSync(join(tmpdir(), "portable-admission-"));
  try {
    const result = runGh([
      "run",
      "download",
      String(run.id),
      "--repo",
      repository,
      "--name",
      "portable-handoff-" + String(run.run_attempt),
      "--dir",
      temp,
    ]);
    if (result.status !== 0) throw new Error("missing release receipt");
    return JSON.parse(readFileSync(join(temp, "portable-handoff.json"), "utf8"));
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}

function registryMatches(input, record) {
  const { packageName, latest, registry, runNpm } = input;
  const dist = decoded(
    runNpm([
      "view",
      packageName + "@" + latest,
      "dist.integrity",
      "--json",
      "--prefer-online",
      "--registry",
      registry,
    ]),
  );
  return (
    record.packageName === packageName &&
    /^sha512-[A-Za-z0-9+/]{86}==$/u.test(dist) &&
    record.integrity === dist
  );
}

function assertPublisher(signed, { repository, tag, sha, run }) {
  if (
    signed.tag !== tag ||
    signed.repository !== repository ||
    signed.commit !== sha ||
    signed.runId !== run.id ||
    signed.attempt !== run.run_attempt
  )
    throw new Error("portable handoff belongs to another request");
}

function matchesDraft(release, signed) {
  return (
    release?.id === signed.release.releaseId &&
    release.tag_name === signed.tag &&
    release.target_commitish === signed.commit &&
    release.draft === true &&
    release.prerelease === false
  );
}

function expectedAssets(release, drafts, step) {
  if (drafts === undefined && !Array.isArray(release.assets)) return false;
  const count = drafts === undefined ? release.assets.length : release.assetCount;
  return count === 0 || (step === publishing && safeId(count));
}

function recordedDraft(read, signed, drafts, step) {
  const id = signed.release.releaseId;
  if (!safeId(id)) throw new Error("invalid draft identity");
  const release =
    drafts === undefined
      ? read("releases/" + String(id))
      : JSON.parse(drafts).find((draft) => draft.id === id);
  if (!matchesDraft(release, signed) || !expectedAssets(release, drafts, step))
    throw new Error("missing or changed private draft");
}

function requireMatchingPublication(input, signed, prior) {
  const { previous } = input;
  if (
    signed.previous?.tag !== previous ||
    signed.previous.id !== prior.id ||
    prior.tag !== previous ||
    !registryMatches(input, signed)
  )
    throw new Error("portable receipt does not match this publication");
}

function measuredRelease(input, read, sha, run, step) {
  const { repository, tag } = input;
  const current = read("releases/latest");
  const prior = requirePredecessor(current, tag);
  const statement = (input.readReceipt ?? readHandoff)({ repository, run, runGh: input.runGh });
  const signed = verifyHandoff(
    statement,
    input.trust ?? KEIKO_PORTABLE_RELEASE_TRUSTED_KEYS,
    input.now ?? new Date(),
  );
  recordedDraft(read, signed, input.drafts, step);
  assertPublisher(signed, { repository, tag, sha, run });
  requireMatchingPublication(input, signed, prior);
  // The registry or draft read can finish after the verified observation window closed.
  if ((input.now ?? new Date()).valueOf() >= Date.parse(signed.waitUntil))
    throw new Error("portable observation window expired");
  return signed.waitUntil;
}

export function pendingDeadline(input) {
  const { repository, tag, runGh, runGit } = input;
  const read = (path) => decoded(runGh(["api", "repos/" + repository + "/" + path]));
  const ref = runGit(["rev-parse", "--verify", "refs/tags/" + tag + "^{commit}"]);
  const sha = String(ref.stdout).trim();
  if (ref.status !== 0 || !/^[a-f0-9]{40}$/u.test(sha) || input.deploymentSha !== sha)
    throw new Error("wrong npm deployment commit");
  const run = activePublisher({ ...input, read, sha });
  const step = publisherStep(read, "actions/runs/" + String(run.id));
  if (!step) throw new Error("release is not waiting for portable builders");
  return measuredRelease(input, read, sha, run, step);
}
