// Which package a customer case installs, decided in one place for every case. A candidate usually
// carries the version of the last release, so a case that installed that release instead would look
// right by its version. Only the archive's SHA-256 tells them apart.
import { assertNpmReleaseTarball } from "../../lib/customer-shape-evidence.mjs";
import { archiveVersion } from "./customer-receipts.mjs";
import { prepareArtifact } from "./prepare-artifact.mjs";

const COMMIT = /^[a-f0-9]{40}$/u;

/** The archive under test for every case of a staged run, else the published release of the case. */
function requestedPackage(test, stage) {
  return stage === undefined
    ? { from: "npm", source: test.version }
    : { from: "tarball", source: stage.archive, sha256: stage.sha256 };
}

/** A case on another package is not measured; its answer must never count for the requested one. */
function assertRequestedPackage(artifact, test, stage) {
  const { from, sha256 = artifact.tarballSha256 } = requestedPackage(test, stage);
  if (
    artifact.from !== from ||
    artifact.productVersion !== test.version ||
    artifact.tarballSha256 !== sha256
  ) {
    throw new Error("not measured: the installed package is not the requested one");
  }
  if (stage !== undefined && !COMMIT.test(stage.buildCommit)) {
    throw new Error("not measured: the archive names no commit it was built from");
  }
}

function prepareChecked(options) {
  if (options.from === "tarball") assertNpmReleaseTarball(options.source, options.sha256);
  return prepareArtifact(options);
}

export function installRequestedPackage(out, test, stage, prepare = prepareChecked) {
  const artifact = prepare({ out, ...requestedPackage(test, stage) });
  assertRequestedPackage(artifact, test, stage);
  const { from, productVersion, tarballSha256 } = artifact;
  process.stdout.write(
    `installed ${from} ${productVersion} sha256 ${tarballSha256} commit ${stage?.buildCommit ?? "published"}\n`,
  );
  return artifact;
}

/** A measurement names its package on the command line: `npm VERSION` or `tarball PATH SHA256`. */
export function installFrom(out, [kind, source, sha256]) {
  if (kind === "npm") return installRequestedPackage(out, { version: source });
  if (kind !== "tarball") throw new Error("the package comes from npm or a tarball");
  const buildCommit = process.env.KEIKO_CUSTOMER_BUILD_COMMIT;
  const stage = { archive: source, sha256, buildCommit };
  return installRequestedPackage(out, { version: archiveVersion(source) }, stage);
}
