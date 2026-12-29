import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { EXPECTED_NODE_BASELINE } from "../check-runtime-toolchain.mjs";
import { CODING_RUNTIME_RELEASES_FILE } from "../lib/coding-runtime-releases.mjs";
import { npmRuntimeCandidateIdentity } from "../lib/customer-shape-evidence.mjs";
import * as macProof from "../lib/mac-proof/release.mjs";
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

function releaseJobs(now, conclusion) {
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

async function publicationControls(root, measured, admission) {
  const { proofs, now, ...signed } = admission;
  const replay = (phase) =>
    replayDispatch(root, releaseJobs(now, "success"), measured, signed, phase);
  const publisher = (bundle) =>
    writeFileSync(join(root, "publisher-mac-release.json"), JSON.stringify(bundle));
  await expect(replay("lost")).rejects.toThrow("ENOENT");
  publisher(proofs);
  const late = releaseJobs(now, "success");
  late.releaseJobs[1] = releaseJobs(now + 25 * 3600000, "success").releaseJobs[1];
  await expect(replayDispatch(root, late, measured, signed, "published")).rejects.toThrow(
    "too old",
  );
  const verified = await replay("identical");
  expect(() => rejectTreeReuse(verified, "9".repeat(40))).not.toThrow();
  expect(() => rejectTreeReuse(verified, verified.tree)).toThrow("changed release tree");
  await replay("lost");
  const actual = macProof.requireReleaseProofs;
  const broken = vi.spyOn(macProof, "requireReleaseProofs");
  try {
    broken.mockImplementation((input) =>
      Object.keys(input.proofs).length < 3 ? {} : actual(input),
    );
    await expect(replay("lost")).rejects.toThrow("invalid Mac admission accepted");
    broken.mockImplementation(() => ({}));
    expect(() => rejectTreeReuse(verified, "9".repeat(40))).toThrow(
      "invalid Mac admission accepted",
    );
    broken.mockImplementation(() => {
      throw new Error("unrelated");
    });
    expect(() => rejectTreeReuse(verified, "9".repeat(40))).toThrow("Mac refusal reason");
  } finally {
    broken.mockRestore();
  }
  const remaining = { ...proofs };
  delete remaining["release-mac-runtime-arm64"];
  publisher(remaining);
  await expect(replay("published")).rejects.toThrow("missing signed proof");
  await expect(replay("lost")).rejects.toThrow("missing signed proof");
  await expect(replay("identical")).rejects.toThrow("retained statements");
  await expect(
    replayDispatch(root, releaseJobs(now, "failure"), measured, signed, "published"),
  ).rejects.toThrow("Mac verification time");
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
    const jobs = releaseJobs(admission.now, "success");
    const trusted = { tree, register: bundle.register, read };
    await replayDispatch(root, jobs, measured, trusted);
    const invalid = { ...proofs, "release-mac-runtime-arm64": {} };
    writeFileSync(join(root, "mac-release.json"), JSON.stringify(invalid));
    await expect(replayDispatch(root, jobs, measured, trusted)).rejects.toThrow(
      "no registered key signed it",
    );
    writeFileSync(join(root, "mac-release.json"), JSON.stringify(proofs));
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
    for (const id of macProof.RELEASE_MAC_CHECKS) {
      const altered = { ...proofs, [id]: { ...proofs[id], text: proofs[id].text + " " } };
      await expect(
        verifyAdmission(source, [windows], { ...admission, proofs: altered }),
      ).rejects.toThrow(id + " — no registered key signed it");
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
