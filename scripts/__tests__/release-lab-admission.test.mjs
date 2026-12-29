import { writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { EXPECTED_NODE_BASELINE } from "../check-runtime-toolchain.mjs";
import { CODING_RUNTIME_RELEASES_FILE } from "../lib/coding-runtime-releases.mjs";
import { npmRuntimeCandidateIdentity } from "../lib/customer-shape-evidence.mjs";
import { RELEASE_MAC_CHECKS } from "../lib/mac-proof/release.mjs";
import {
  rejectTreeReuse,
  replayDispatch,
  verifyAdmission,
} from "../testing/release-lab/publication/archives.mjs";
import { signedReleaseFixture } from "./support/release-mac-fixture.mjs";

const read = (file) => readFileSync(file, "utf8");
const source = {
  manifest: JSON.parse(read("package.json")),
  lockfile: JSON.parse(read("package-lock.json")),
  register: JSON.parse(read(CODING_RUNTIME_RELEASES_FILE)),
  manifestSha256: "c".repeat(64),
  lockfileSha256: "d".repeat(64),
  productSha256: "b".repeat(64),
  commit: "a".repeat(40),
};

function receipt(target, platform, architecture, commit) {
  return {
    commit,
    target,
    platform,
    architecture,
    productSha256: source.productSha256,
    manifestSha256: source.manifestSha256,
    lockfileSha256: source.lockfileSha256,
    runtime: npmRuntimeCandidateIdentity({ ...source, target }),
    schemaVersion: 1,
    kind: "keiko-npm-runtime-qualification",
    productOrigin: "staged-release",
    nodeVersion: EXPECTED_NODE_BASELINE,
    admission: "succeeded",
  };
}

function releaseJobs(now, conclusion, recovery = false) {
  const releaseRun = { id: 21, run_attempt: 2, head_sha: source.commit };
  const job = (name, step, outcome, time) => {
    const started_at = new Date(time).toISOString();
    const completed_at = new Date(time + 1000).toISOString();
    const timing = { started_at, completed_at, conclusion: outcome, status: "completed" };
    return {
      ...timing,
      name,
      run_id: releaseRun.id,
      run_attempt: 2,
      head_sha: source.commit,
      steps: [{ name: step, ...timing }],
    };
  };
  const publisher = job("Publish to npm", "Publish package", conclusion, now + 2000);
  const draft = "Authenticate the new empty draft before writing to the registry";
  const step = publisher.steps[0];
  publisher.steps.unshift({ ...step, name: draft, conclusion: recovery ? "skipped" : conclusion });
  if (!recovery && conclusion === "failure") step.conclusion = "skipped";
  return {
    releaseRun,
    releaseJobs: [
      job(
        "Verify the three signed Mac release checks",
        "Verify the signed statements against the staged npm root",
        "success",
        now,
      ),
      publisher,
    ],
  };
}

// A failed publish alone cannot show why it stopped. Force the proof checker to distinguish each cause.
async function publicationControls(root, measured, admission) {
  const { proofs, now } = admission;
  const replay = (outcome, phase) =>
    replayDispatch(root, releaseJobs(now, outcome), measured, admission, phase);
  const publisher = (bundle) =>
    writeFileSync(join(root, "publisher-mac-release.json"), JSON.stringify(bundle));
  publisher(proofs);
  const verified = await replay("success", "identical");
  expect(() => rejectTreeReuse(verified, "9".repeat(40))).not.toThrow();
  expect(() => rejectTreeReuse(verified, verified.tree)).toThrow("changed release tree");
  await expect(replay("failure", "lost")).rejects.toThrow("one missing Mac proof");
  const remaining = { ...proofs };
  delete remaining["release-mac-runtime-arm64"];
  publisher(remaining);
  await replay("failure", "lost");
  await replayDispatch(root, releaseJobs(now, "failure", true), measured, admission, "lost");
  await expect(replay("success", "published")).rejects.toThrow("missing signed proof");
  await expect(replay("success", "lost")).rejects.toThrow("Mac verification time");
  publisher({ ...remaining, "release-mac-customer-shape": {} });
  await expect(replay("failure", "lost")).rejects.toThrow("Mac refusal reason");
  await expect(replay("success", "identical")).rejects.toThrow("retained statements");
  publisher({});
  await expect(replay("failure", "lost")).rejects.toThrow("one missing Mac proof");
}

it("replays Windows and the signed Mac guest against the same staged release", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-admission-"));
  try {
    const tree = "e".repeat(40);
    const mac = receipt("macos-arm64", "darwin", "arm64", "f".repeat(40));
    const windows = receipt("windows-x64", "win32", "x64", source.commit);
    const bundle = signedReleaseFixture(root, tree, source.productSha256, {}, mac);
    const proofs = JSON.parse(read(bundle.path));
    const admission = { proofs, tree, register: bundle.register, read, now: Date.now() };
    writeFileSync(join(root, "mac-release.json"), JSON.stringify(proofs));
    const measured = { source, receipts: [windows] };
    await replayDispatch(root, releaseJobs(admission.now, "success"), measured, admission);
    await publicationControls(root, measured, admission);
    const wrongGuest = { ...mac, lockfileSha256: "1".repeat(64) };
    const other = signedReleaseFixture(
      mkdtempSync(join(root, "bad-")),
      tree,
      source.productSha256,
      {},
      wrongGuest,
    );
    await expect(
      verifyAdmission(source, [windows], {
        ...admission,
        register: other.register,
        proofs: JSON.parse(read(other.path)),
      }),
    ).rejects.toThrow("exact staged release");
    await expect(verifyAdmission(source, [], admission)).rejects.toThrow("every npm target");
    await expect(
      verifyAdmission(source, [{ ...windows, commit: mac.commit }], admission),
    ).rejects.toThrow("exact staged release");
    await expect(
      verifyAdmission({ ...source, productSha256: "1".repeat(64) }, [windows], admission),
    ).rejects.toThrow("staged npm package digest differs");
    await expect(
      verifyAdmission(source, [windows], { ...admission, now: admission.now + 25 * 3600000 }),
    ).rejects.toThrow("too old");
    for (const id of RELEASE_MAC_CHECKS) {
      const altered = { ...proofs, [id]: { ...proofs[id], text: proofs[id].text + " " } };
      await expect(
        verifyAdmission(source, [windows], { ...admission, proofs: altered }),
      ).rejects.toThrow(id + " — no registered key signed it");
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
