import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { EXPECTED_NODE_BASELINE } from "../check-runtime-toolchain.mjs";
import { CODING_RUNTIME_RELEASES_FILE } from "../lib/coding-runtime-releases.mjs";
import { npmRuntimeCandidateIdentity } from "../lib/customer-shape-evidence.mjs";
import { RELEASE_MAC_CHECKS } from "../lib/mac-proof/release.mjs";
import { verifyAdmission } from "../testing/release-lab/publication/archives.mjs";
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

it("replays Windows and the signed Mac guest against the same staged release", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-admission-"));
  try {
    const tree = "e".repeat(40);
    const mac = receipt("macos-arm64", "darwin", "arm64", "f".repeat(40));
    const windows = receipt("windows-x64", "win32", "x64", source.commit);
    const bundle = signedReleaseFixture(root, tree, source.productSha256, {}, mac);
    const proofs = JSON.parse(read(bundle.path));
    const admission = { proofs, tree, register: bundle.register, read, now: Date.now() };
    await verifyAdmission(source, [windows], admission);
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
