import { createHash } from "node:crypto";
import { prepareLinuxQualifiedPayload } from "../linux-portable-signing.mjs";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  linkSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { URL } from "node:url";
import { dirname, join } from "node:path";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { stageStepNodeTool } from "../lib/portable-step-node.mjs";
import { fixtureStepNodeRuntime } from "./support/step-node-fixture.mjs";

import { afterEach, describe, expect, it } from "vitest";

import { qualificationReceiptFor as linuxQualificationReceiptFor } from "../qualify-linux-runtime-release.mjs";
import { qualificationReceiptFor as macosQualificationReceiptFor } from "../qualify-macos-runtime-release.mjs";

import {
  hashDirectoryTree,
  PORTABLE_MANIFEST_VALIDATION_CONTEXTS,
  LEGACY_PORTABLE_TARGETS,
  PORTABLE_RELEASE_IMPACT_CONTRACT,
  PORTABLE_TARGETS,
  portableRuntimeContractMatches,
  reviewedPortableTargetSet,
  reviewedStagingEntryMatches,
  PORTABLE_VERIFICATION_POLICIES,
  PORTABLE_VERIFICATION_STATUSES,
  WINDOWS_PORTABLE_SETUP_ASSET_NAME,
  createPortableVerificationChecks,
  findPortableMetadataRedactionFailures,
  isSafePortableRelativePath,
  portableVerificationSummaryForManifest,
  safeArchiveEntryPath,
  sha256File,
  portableManifestValidationFailuresForDeclaredLane,
  ripgrepApprovalForPortableTarget,
  validatePortableCandidateManifest,
  validatePortableEvaluationManifest,
  validatePortableManifest,
  validatePortablePublishedManifest,
  validatePortableReleaseTrustCandidateManifest,
  validatePortableStagingManifest,
  verifySha256File,
} from "../portable-runtime.mjs";
import {
  appSurfaceFailures,
  extractPackedRuntimePackage,
  assemblePortableStage,
  buildWindowsGenerationLauncher,
  isCrossDeviceError,
  moveStagedDirectory,
  ripgrepToolManifestEntry,
  stageWindowsPortableRootFiles,
  verifyWindowsNativeHelpers,
} from "../stage-portable-runtime.mjs";
import {
  assemblePortableReleaseAssets,
  validatePortableReleaseSet,
} from "../assemble-portable-release-assets.mjs";
import {
  readZipArchiveUncompressedSize,
  writeZipArchiveFromDirectory,
} from "../lib/zip-archive.mjs";
import {
  USEARCH_RUNTIME_MANIFEST,
  usearchRuntimeApproval,
  usearchRuntimeTargetKey,
} from "../../packages/keiko-local-knowledge/src/retrieval/usearch-runtime-manifest.ts";
import {
  RIPGREP_PORTABLE_LICENSE_PATH,
  ripgrepPortableExecutablePath,
} from "../../packages/keiko-server/src/coding-runtime/ripgrepRuntime.ts";
import { runtimeActivationManifest } from "../runtime-activation-manifest.mjs";
import { validatePortableTargetRoot } from "../portable-launch-setup-stage.mjs";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);
const DIGEST_D = "d".repeat(64);
const DIGEST_E = "e".repeat(64);
const DIGEST_F = "f".repeat(64);
const DIGEST_1 = "1".repeat(64);
const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";
const NODE_VERSION = "24.14.0";
const STAGE_COMMAND_TIMEOUT_MS = 300_000;
const VERIFY_SIGNING_SCRIPT = "scripts/verify-portable-runtime-signing.mjs";
const ROOT_MANIFEST = JSON.parse(readFileSync("package.json", "utf8"));
const APPROVED_SIDECAR = JSON.parse(readFileSync("portable-runtime-approvals.json", "utf8"))
  .sidecarRuntimes[0];
const ROOT_PACKAGE_VERSION = ROOT_MANIFEST.version;
const ROOT_RELEASE_TAG = `v${ROOT_PACKAGE_VERSION}`;
// DERIVED FROM THE PRODUCER, NOT RESTATED (AGENTS.md §7). The three vocabularies below are the
// frozen arrays `portable-runtime.mjs` itself validates against, and the per-context expectation is
// a single map the matrix reads. Restating them locally let a new lane join the producer while this
// matrix silently kept covering strictly less. "non-production" is excluded because its rule is a
// policy SET rather than one exact pair, and it carries its own dedicated assertions.
const LIFECYCLE_EXPECTATIONS = new Map([
  ["staging", ["staging", "unverified-staging"]],
  ["evaluation", ["evaluation", "evaluation-unqualified"]],
  ["published-release-trust", ["evaluation", "evaluation-unqualified"]],
  ["candidate", ["production", "verified-production"]],
  ["published", ["production", "verified-production"]],
  ["published-contract", ["production", "verified-production"]],
]);
const LIFECYCLE_CONTEXTS = PORTABLE_MANIFEST_VALIDATION_CONTEXTS.filter((context) =>
  LIFECYCLE_EXPECTATIONS.has(context),
);
const VERIFICATION_POLICIES = PORTABLE_VERIFICATION_POLICIES;
const VERIFICATION_STATUSES = PORTABLE_VERIFICATION_STATUSES;
const INVALID_LIFECYCLE_STATES = LIFECYCLE_CONTEXTS.flatMap((context) => {
  const expected = LIFECYCLE_EXPECTATIONS.get(context);
  return VERIFICATION_POLICIES.flatMap((policy) =>
    VERIFICATION_STATUSES.filter((status) => policy !== expected[0] || status !== expected[1]).map(
      (status) => [context, policy, status],
    ),
  );
});
// Derived from the catalog with the producer's own predicate rather than rebuilt from a date
// prefix: the id's date is the day the entry was written, which nothing constrains to match any
// earlier release's date. A restated formula here passes only until the next release adds its
// entry on a different day (AGENTS.md §7).
const PORTABLE_RELEASE_IMPACT_ENTRY_ID = JSON.parse(
  readFileSync("release-impact.catalog.json", "utf8"),
).entries.find(
  (entry) =>
    entry.packageName === ROOT_MANIFEST.name &&
    entry.packageVersion === ROOT_PACKAGE_VERSION &&
    entry.releaseTag === ROOT_RELEASE_TAG &&
    entry.review?.status === "reviewed" &&
    entry.review?.humanApproved === true &&
    entry.portableRuntimeArtifactContract !== undefined,
)?.id;
let packageSurfacePreparedForTest = false;

describe("findPortableMetadataRedactionFailures", () => {
  it.each([
    [{ password: "correct-horse-battery-staple" }],
    [{ passwd: "correct-horse-battery-staple" }],
    [{ secret: "correct-horse-battery-staple" }],
    [{ token: "sensitive-but-not-prefix-shaped" }],
    [{ "access-token": "sensitive-but-not-prefix-shaped" }],
    [{ "api-key": "sensitive-but-not-prefix-shaped" }],
    [{ Authorization: "Bearer sensitive-value" }],
    [{ authorization: "Basic c2Vuc2l0aXZlOnZhbHVl" }],
    [{ client_secret: "correct-horse-battery-staple" }],
    [{ privateKey: "correct-horse-battery-staple" }],
    [{ api_token: "opaque" }],
    [{ authToken: "opaque" }],
    [{ refresh_token: "opaque" }],
    [{ "proxy-authorization": "opaque" }],
    [{ "client-password": "opaque" }],
    [{ properties: [{ name: "api_token", value: "opaque" }] }],
    [{ properties: [{ key: "client-password", value: "opaque" }] }],
  ])("rejects credential-bearing metadata %#", (value) => {
    expect(findPortableMetadataRedactionFailures(value)).not.toEqual([]);
    expect(findPortableMetadataRedactionFailures(JSON.stringify(value))).not.toEqual([]);
  });

  it("allows benign documented evidence metadata", () => {
    const evidence = {
      bomFormat: "CycloneDX",
      component: { name: "@oscharko-dev/keiko", version: ROOT_PACKAGE_VERSION },
      descriptions: [
        "Basic authentication utilities for local testing",
        "The bearer must retain this notice.",
      ],
      subjectDigest: DIGEST_A,
    };

    expect(findPortableMetadataRedactionFailures(evidence)).toEqual([]);
    expect(findPortableMetadataRedactionFailures(JSON.stringify(evidence))).toEqual([]);
  });

  it("rejects embedded credential URLs and explicit authorization syntax", () => {
    expect(
      findPortableMetadataRedactionFailures("mirror https://user:password@example.invalid/npm/"),
    ).not.toEqual([]);
    expect(findPortableMetadataRedactionFailures("Authorization: Bearer opaque-value")).not.toEqual(
      [],
    );
    expect(
      findPortableMetadataRedactionFailures(
        "metadata auth=Bearer opaque-value proxy_authorization=Basic c2Vuc2l0aXZlOnZhbHVl",
      ),
    ).not.toEqual([]);
  });

  it.each([`github_pat_${"x".repeat(82)}`, `npm_${"a".repeat(36)}`])(
    "rejects unlabelled modern registry credentials",
    (value) => {
      expect(findPortableMetadataRedactionFailures(value)).not.toEqual([]);
      expect(
        findPortableMetadataRedactionFailures(JSON.stringify({ evidence: value })),
      ).not.toEqual([]);
    },
  );

  it.each([
    `sk-${"aA0_-".repeat(2)}`,
    `ghp_${"aA0_".repeat(2)}`,
    "-----BEGIN PRIVATE KEY-----",
    "metadata password=opaque",
    "metadata token=opaque",
  ])("retains every secret-text signature after matcher decomposition", (value) => {
    expect(findPortableMetadataRedactionFailures(value)).not.toEqual([]);
  });

  it.each([
    `sk-${"a".repeat(7)}`,
    `ghp_${"a".repeat(7)}`,
    `github_pat_${"a".repeat(81)}`,
    `npm_${"a".repeat(35)}_`,
    "xauthorization: Bearer opaque-value",
    "authorization: Digest opaque-value",
  ])("does not broaden secret-text signatures after matcher decomposition", (value) => {
    expect(findPortableMetadataRedactionFailures(value)).toEqual([]);
  });

  it("detects terminal credential labels and inline authorization syntax without rejecting qualified metadata", () => {
    for (const value of [
      "request header Authorization: Bearer opaque-value",
      "request Proxy-Authorization: Basic c2Vuc2l0aXZlOnZhbHVl",
      { apitoken: "opaque" },
      { authtoken: "opaque" },
      { refreshtoken: "opaque" },
      { clientPassword: "opaque" },
      { proxyAuthorization: "opaque" },
    ]) {
      expect(findPortableMetadataRedactionFailures(value)).not.toEqual([]);
    }

    for (const value of [
      { tokenCount: 123 },
      { authorizationPolicy: "release-owner-reviewed" },
      { authenticationMode: "mTLS" },
      { bearerDescription: "documents bearer semantics" },
      { packageVariable: "npm_package_name" },
      { documentation: "github_pat_ is the fine-grained PAT prefix" },
    ]) {
      expect(findPortableMetadataRedactionFailures(value)).toEqual([]);
    }
  });

  // SonarCloud S8786 regression: the credential-URL detector used to be an unanchored regex
  // whose scheme-continuation class re-tried at every letter of a long run before falling
  // through to an unbounded userinfo scan, and the credential-key word splitter used to pair
  // two overlapping uppercase-quantifier groups. Both were O(n^2) worst case; a 20,000-character
  // adversarial input took hundreds of milliseconds under the old patterns (measured before this
  // fix landed) and must now stay well under budget.
  it("stays fast scanning an adversarial credential-URL-shaped string", () => {
    const adversarial = `${"a".repeat(10_000)}://${"b".repeat(10_000)}`;
    const start = Date.now();
    const failures = findPortableMetadataRedactionFailures(adversarial);
    expect(Date.now() - start).toBeLessThan(300);
    expect(failures).toEqual([]);
    expect(isSafePortableRelativePath(adversarial)).toBe(false);
  });

  it("stays fast scanning an adversarial acronym-shaped credential key", () => {
    const adversarialKey = `${"A".repeat(10_000)}Key`;
    const start = Date.now();
    const failures = findPortableMetadataRedactionFailures({ [adversarialKey]: "opaque" });
    expect(Date.now() - start).toBeLessThan(300);
    expect(Array.isArray(failures)).toBe(true);
  });
});

const BASE_MANIFEST = {
  schemaVersion: 1,
  product: {
    name: "Keiko",
    packageName: "@oscharko-dev/keiko",
    packageVersion: ROOT_PACKAGE_VERSION,
  },
  release: {
    releaseId: 123456789,
    releaseTag: ROOT_RELEASE_TAG,
    stable: true,
    commitSha: COMMIT_SHA,
  },
  artifact: {
    platformTarget: "windows-x64",
    assetId: 123456789,
    assetName: "keiko-windows-x64.zip",
    archiveFormat: "zip",
    sizeBytes: 12345678,
    uncompressedSizeBytes: 23456789,
    sha256: DIGEST_A,
  },
  provenance: {
    sourceCommitSha: COMMIT_SHA,
    rootPackageVersion: ROOT_PACKAGE_VERSION,
    rootPackageTarballSha256: DIGEST_B,
    packagedAppTreeSha256: DIGEST_C,
    buildWorkflowRunId: 123456789,
    buildWorkflowAttempt: 1,
    provenanceStatementPath: "evidence/provenance.intoto.jsonl",
    provenanceStatementSha256: DIGEST_D,
  },
  runtime: {
    nodeVersion: "24.0.0",
    nodePlatform: "win32",
    nodeArchitecture: "x64",
    nodeDistribution: "official-nodejs-dist",
    nodeArchiveSha256: DIGEST_B,
  },
  runtimeActivation: {
    schemaVersion: 1,
    path: ".portable/runtime-activation.json",
    sha256: DIGEST_F,
    trustAnchor: "authenticode-attestor",
  },
  runtimeAttestation: {
    schemaVersion: 1,
    carrierKind: "authenticode-executable",
    executablePath: "runtime/native/keiko-runtime-attestation.exe",
    shippedSha256: DIGEST_1,
    sizeBytes: 12288,
    signing: {
      signatureKind: "authenticode",
      verificationStatus: "verified-production",
      signatureVerified: true,
      notarizationRequired: false,
      notarizationVerified: false,
    },
  },
  nativeHelpers: [
    {
      name: "keiko-secure-workspace-read",
      kind: "secure-workspace-text-read",
      platformTarget: "windows-x64",
      architecture: "x64",
      executablePath: "runtime/native/keiko-secure-workspace-read.exe",
      protocol: { schemaVersion: 1, requestMagic: "KSR1", responseMagic: "KSS1" },
      source: {
        commitSha: COMMIT_SHA,
        path: "native/secure-workspace-read",
        treeSha256: DIGEST_B,
      },
      unsignedSha256: DIGEST_C,
      shippedSha256: DIGEST_D,
      sizeBytes: 4096,
      sbomBomRef: `pkg:generic/keiko-secure-workspace-read@${ROOT_PACKAGE_VERSION}?platform=windows-x64`,
      signing: {
        signatureKind: "authenticode",
        verificationStatus: "verified-production",
        signatureVerified: true,
        notarizationRequired: false,
        notarizationVerified: false,
      },
    },
    {
      name: "keiko-runtime-supervisor",
      kind: "runtime-process-supervisor",
      platformTarget: "windows-x64",
      architecture: "x64",
      executablePath: "runtime/native/keiko-runtime-supervisor.exe",
      protocol: { schemaVersion: 1, requestMagic: "KRP1", responseMagic: "KRS1" },
      source: {
        commitSha: COMMIT_SHA,
        path: "native/runtime-supervisor/windows",
        treeSha256: DIGEST_E,
      },
      unsignedSha256: DIGEST_E,
      shippedSha256: DIGEST_F,
      sizeBytes: 8192,
      sbomBomRef: `pkg:generic/keiko-runtime-supervisor@${ROOT_PACKAGE_VERSION}?platform=windows-x64`,
      signing: {
        signatureKind: "authenticode",
        verificationStatus: "verified-production",
        signatureVerified: true,
        notarizationRequired: false,
        notarizationVerified: false,
      },
    },
  ],
  packageSurface: {
    source: "root-npm-package-surface",
    packageSurfaceGate: "npm run check:package-surface",
    publishManifestGate: "npm run check:publish-manifests",
    workspaceSupplyChainGate: "npm run check:workspace-supply-chain",
  },
  entrypoints: {
    primaryLauncher: "Keiko.exe",
    supportLaunchers: ["support/keiko-support.cmd"],
  },
  installLayout: {
    installMode: "portable-managed",
    bootstrapUpdateEligible: false,
    managedRootKind: "user-local-keiko-owned",
    sameVolumeStagingRequired: true,
    stateRootPolicy: "separate-local-runtime-state",
  },
  stateExclusion: {
    excludesDotKeiko: true,
    excludesCustomerData: true,
    excludesSecrets: true,
    excludesRawLogs: true,
    excludesRepositories: true,
  },
  security: {
    verificationPolicy: "production",
    verificationStatus: "verified-production",
    verificationReasonCodes: [],
    signatureKind: "authenticode",
    signatureVerified: true,
    notarizationRequired: false,
    notarizationVerified: false,
    verificationChecks: {
      publisherChainVerified: true,
      timestampVerified: true,
    },
    verificationSummaryPath: "evidence/signing-verification.json",
  },
  evidence: {
    checksumsPath: "evidence/SHA256SUMS.txt",
    sbomPath: "evidence/sbom.cdx.json",
    licenseNoticePath: "evidence/third-party-notices.txt",
  },
  releaseImpact: {
    catalogPath: "app/release-impact.catalog.json",
    entryId: "release-impact-entry-id",
    entryPackageVersion: ROOT_PACKAGE_VERSION,
    entryReleaseTag: ROOT_RELEASE_TAG,
    reviewedBinding: {
      releaseId: 123456789,
      releaseTag: ROOT_RELEASE_TAG,
      assetId: 123456789,
      assetName: "keiko-windows-x64.zip",
      assetSizeBytes: 12345678,
      platformTarget: "windows-x64",
      packageVersion: ROOT_PACKAGE_VERSION,
      nodeRuntimeIdentity: "node-v24.0.0-win32-x64",
      archiveSha256: DIGEST_A,
      provenanceStatementSha256: DIGEST_D,
      sbomPath: "evidence/sbom.cdx.json",
      licenseNoticePath: "evidence/third-party-notices.txt",
      checksumsPath: "evidence/SHA256SUMS.txt",
      verificationPolicy: "production",
      verificationStatus: "verified-production",
      verificationReasonCodes: [],
      platformSignatureLocallyVerified: true,
      signatureKind: "authenticode",
      signatureVerified: true,
      notarizationRequired: false,
      notarizationVerified: false,
      verificationChecks: {
        publisherChainVerified: true,
        timestampVerified: true,
      },
      nativeHelpers: [],
    },
  },
  updateEligibility: {
    stableOnly: true,
    rollbackSupported: false,
    eligibleAfterSetupOnly: true,
    requiredPredicates: {
      managedRootAttested: true,
      artifactShaVerified: true,
      platformSignatureLocallyVerified: true,
      manifestReleaseImpactBound: true,
      sameVolumeCrashSafePromotionAvailable: true,
      relaunchVersionVerificationAvailable: true,
    },
    manualOnlyWhen: [
      "managed-root-cannot-be-attested",
      "signature-or-notarization-cannot-be-verified",
      "crash-safe-promotion-unavailable",
      "admin-or-organization-managed-root",
      "prerelease-beta-downgrade-or-rollback",
    ],
  },
};

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

function manifest() {
  const value = JSON.parse(JSON.stringify(BASE_MANIFEST));
  value.releaseImpact.reviewedBinding.nativeHelpers = JSON.parse(
    JSON.stringify(value.nativeHelpers),
  );
  value.releaseImpact.reviewedBinding.runtimeAttestation = JSON.parse(
    JSON.stringify(value.runtimeAttestation),
  );
  return value;
}

function digestFor(text) {
  return createHash("sha256").update(text).digest("hex");
}

function digestBuffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function portableExecutable(marker = 0) {
  const bytes = Buffer.alloc(128, marker);
  bytes[0] = 0x4d;
  bytes[1] = 0x5a;
  bytes.writeUInt32LE(64, 0x3c);
  bytes.set([0x50, 0x45, 0x00, 0x00], 64);
  return bytes;
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "keiko-portable-runtime-test-"));
  tempDirs.push(dir);
  return dir;
}

function portableTarget(platformTarget) {
  const target = PORTABLE_TARGETS.find((candidate) => candidate.platformTarget === platformTarget);
  if (target === undefined) throw new Error(`unknown portable target: ${platformTarget}`);
  return target;
}

function createNodeArchiveFixture(dir, platformTarget, options = {}) {
  const target = portableTarget(platformTarget);
  const rootName = `node-v${NODE_VERSION}-${target.nodeArchiveTarget}`;
  const sourceParent = join(dir, `node-fixture-${platformTarget}`);
  const sourceRoot = join(sourceParent, rootName);
  mkdirSync(sourceRoot, { recursive: true });
  writeFileSync(join(sourceRoot, "LICENSE"), "Node.js fixture license\n");
  writeFixtureNodeLauncher(target, sourceRoot);
  if (options.unsafeSymlinkTarget !== undefined) {
    symlinkSync(options.unsafeSymlinkTarget, join(sourceRoot, "unsafe-link"));
  }
  const archivePath = join(dir, `${rootName}.${target.nodeArchiveExtension}`);
  packNodeFixtureArchive(target, archivePath, sourceParent, rootName, options);
  return { path: archivePath, sha256: digestBuffer(readFileSync(archivePath)) };
}

function writeFixtureNodeLauncher(target, sourceRoot) {
  if (target.nodePlatform === "win32") {
    writeFileSync(join(sourceRoot, "node.exe"), "fixture-node\n");
    return;
  }
  mkdirSync(join(sourceRoot, "bin"), { recursive: true });
  writeFileSync(join(sourceRoot, "bin", "node"), "fixture-node\n");
}

function packNodeFixtureArchive(target, archivePath, sourceParent, rootName, options) {
  if (target.nodeArchiveExtension === "zip") {
    writeZipArchiveFromDirectory(join(sourceParent, rootName), archivePath, {
      rootName,
      preserveSymlinks: options.preserveSymlinks === true,
    });
    return;
  }
  runFixtureCommand("tar", ["-czf", archivePath, "-C", sourceParent, rootName], sourceParent);
}

function runFixtureCommand(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}

function runStage(args) {
  return spawnSync(process.execPath, ["scripts/stage-portable-runtime.mjs", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: STAGE_COMMAND_TIMEOUT_MS,
  });
}

function runSigningVerify(args) {
  return spawnSync(process.execPath, [VERIFY_SIGNING_SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: STAGE_COMMAND_TIMEOUT_MS,
  });
}

function windowsVerificationChecks(overrides = {}) {
  return {
    publisherChainVerified: true,
    timestampVerified: true,
    ...overrides,
  };
}

function macVerificationChecks(overrides = {}) {
  return {
    developerIdVerified: true,
    notarizationVerified: true,
    stapleVerified: true,
    assessmentVerified: true,
    ...overrides,
  };
}

function defaultVerificationChecks(target) {
  if (target.nodePlatform === "win32") return windowsVerificationChecks();
  if (target.nodePlatform === "linux") return { provenanceVerified: true };
  return macVerificationChecks();
}

function macSignatureLocallyVerified(candidate, checks) {
  return (
    candidate.security.signatureVerified === true &&
    candidate.security.notarizationVerified === true &&
    checks.developerIdVerified === true &&
    checks.notarizationVerified === true &&
    checks.stapleVerified === true &&
    checks.assessmentVerified === true
  );
}

function platformSignatureLocallyVerified(candidate) {
  const target = portableTarget(candidate.artifact.platformTarget);
  const checks = candidate.security.verificationChecks;
  if (target.nodePlatform === "win32") {
    return (
      candidate.security.signatureVerified === true &&
      checks.publisherChainVerified === true &&
      checks.timestampVerified === true
    );
  }
  if (target.nodePlatform === "linux") {
    return candidate.security.signatureVerified === true && checks.provenanceVerified === true;
  }
  return macSignatureLocallyVerified(candidate, checks);
}

function syncReviewedBinding(candidate) {
  candidate.releaseImpact.reviewedBinding = {
    ...candidate.releaseImpact.reviewedBinding,
    assetId: candidate.artifact.assetId,
    assetName: candidate.artifact.assetName,
    assetSizeBytes: candidate.artifact.sizeBytes,
    platformTarget: candidate.artifact.platformTarget,
    archiveSha256: candidate.artifact.sha256,
    packageVersion: candidate.product.packageVersion,
    nodeRuntimeIdentity: `node-v${candidate.runtime.nodeVersion}-${portableTarget(candidate.artifact.platformTarget).runtimeTarget}`,
    provenanceStatementSha256: candidate.provenance.provenanceStatementSha256,
    checksumsPath: candidate.evidence.checksumsPath,
    licenseNoticePath: candidate.evidence.licenseNoticePath,
    sbomPath: candidate.evidence.sbomPath,
    verificationPolicy: candidate.security.verificationPolicy,
    verificationStatus: candidate.security.verificationStatus,
    verificationReasonCodes: [...candidate.security.verificationReasonCodes],
    platformSignatureLocallyVerified: platformSignatureLocallyVerified(candidate),
    signatureKind: candidate.security.signatureKind,
    signatureVerified: candidate.security.signatureVerified,
    notarizationRequired: candidate.security.notarizationRequired,
    notarizationVerified: candidate.security.notarizationVerified,
    verificationChecks: { ...candidate.security.verificationChecks },
  };
  if (Array.isArray(candidate.sidecarRuntimes) && candidate.sidecarRuntimes.length > 0) {
    candidate.releaseImpact.reviewedBinding.sidecarRuntimes = JSON.parse(
      JSON.stringify(candidate.sidecarRuntimes),
    );
  } else {
    delete candidate.releaseImpact.reviewedBinding.sidecarRuntimes;
  }
  if (Array.isArray(candidate.nativeHelpers)) {
    candidate.releaseImpact.reviewedBinding.nativeHelpers = JSON.parse(
      JSON.stringify(candidate.nativeHelpers),
    );
  }
  // The contract binds nativeAddons the same way it binds nativeHelpers; mirroring only the
  // helpers left a production candidate carrying an addon it had never reviewed.
  if (Array.isArray(candidate.nativeAddons)) {
    candidate.releaseImpact.reviewedBinding.nativeAddons = JSON.parse(
      JSON.stringify(candidate.nativeAddons),
    );
  }
  // Pinned third-party tools (ripgrep) are bound exactly like the addon: a production candidate
  // must not carry a tool it never reviewed.
  if (Array.isArray(candidate.nativeTools)) {
    candidate.releaseImpact.reviewedBinding.nativeTools = JSON.parse(
      JSON.stringify(candidate.nativeTools),
    );
  }
  if (candidate.runtimeAttestation === undefined) {
    delete candidate.releaseImpact.reviewedBinding.runtimeAttestation;
  } else {
    candidate.releaseImpact.reviewedBinding.runtimeAttestation = JSON.parse(
      JSON.stringify(candidate.runtimeAttestation),
    );
  }
  if (candidate.runtimeQualification === undefined) {
    delete candidate.releaseImpact.reviewedBinding.runtimeQualification;
  } else {
    candidate.releaseImpact.reviewedBinding.runtimeQualification = JSON.parse(
      JSON.stringify(candidate.runtimeQualification),
    );
  }
  if (candidate.windowsGeneration === undefined) {
    delete candidate.provenance.windowsGeneration;
    delete candidate.releaseImpact.reviewedBinding.windowsGeneration;
  } else {
    candidate.provenance.windowsGeneration = structuredClone(candidate.windowsGeneration);
    candidate.releaseImpact.reviewedBinding.windowsGeneration = structuredClone(
      candidate.windowsGeneration,
    );
  }
  candidate.updateEligibility.requiredPredicates.platformSignatureLocallyVerified =
    platformSignatureLocallyVerified(candidate);
}

function setManifestTarget(candidate, platformTarget) {
  const target = portableTarget(platformTarget);
  candidate.artifact.platformTarget = target.platformTarget;
  candidate.artifact.assetName = target.assetName;
  candidate.runtime.nodePlatform = target.nodePlatform;
  candidate.runtime.nodeArchitecture = target.nodeArchitecture;
  candidate.runtimeActivation.trustAnchor =
    target.nodePlatform === "win32"
      ? "authenticode-attestor"
      : target.nodePlatform === "linux"
        ? "sigstore-qualification-receipt"
        : "developer-id-app-resource-seal";
  for (const helper of candidate.nativeHelpers) {
    const suffix = target.nodePlatform === "win32" ? ".exe" : "";
    helper.platformTarget = target.platformTarget;
    helper.architecture = target.nodeArchitecture;
    helper.executablePath = `runtime/native/${helper.name}${suffix}`;
    helper.sbomBomRef = `pkg:generic/${helper.name}@${ROOT_PACKAGE_VERSION}?platform=${target.platformTarget}`;
    helper.signing.signatureKind = target.signatureKind;
    helper.signing.notarizationRequired = target.nodePlatform === "darwin";
    helper.signing.notarizationVerified = target.nodePlatform === "darwin";
    if (helper.name === "keiko-runtime-supervisor") {
      if (target.nodePlatform === "linux") {
        helper.protocol = { schemaVersion: 1, requestMagic: "KRP1", responseMagic: "KRS1" };
        helper.source.path = "native/runtime-supervisor";
      } else {
        helper.protocol = { schemaVersion: 1, requestMagic: "KRP1", responseMagic: "KRS1" };
        helper.source.path = `native/runtime-supervisor/${target.nodePlatform === "win32" ? "windows" : "macos"}`;
      }
    }
  }
  candidate.entrypoints.primaryLauncher = target.primaryLauncher;
  candidate.entrypoints.supportLaunchers =
    target.nodePlatform === "win32" ? ["support/keiko-support.cmd"] : ["support/keiko-support.sh"];
  candidate.security.signatureKind = target.signatureKind;
  candidate.security.notarizationRequired = target.nodePlatform === "darwin";
  candidate.security.notarizationVerified = target.nodePlatform !== "darwin";
  candidate.security.verificationChecks = defaultVerificationChecks(target);
  syncReviewedBinding(candidate);
}

function setVerificationState(candidate, options = {}) {
  const target = portableTarget(candidate.artifact.platformTarget);
  const checks = options.verificationChecks ?? defaultVerificationChecks(target);
  setRootVerificationState(candidate, target, checks, options);
  setTargetRuntimeEvidence(candidate, target);
  syncNativeHelperVerification(candidate, target);
  syncReviewedBinding(candidate);
}

function signatureVerified(target, checks) {
  if (target.nodePlatform === "win32") {
    return checks.publisherChainVerified === true && checks.timestampVerified === true;
  }
  return target.nodePlatform === "linux"
    ? checks.provenanceVerified === true
    : checks.developerIdVerified === true;
}

function activationTrustAnchor(target, policy) {
  if (policy === "staging") return "unverified-staging";
  if (target.nodePlatform === "win32") return "authenticode-attestor";
  return target.nodePlatform === "linux"
    ? "sigstore-qualification-receipt"
    : "developer-id-app-resource-seal";
}

function setRootVerificationState(candidate, target, checks, options) {
  candidate.security.verificationPolicy = options.verificationPolicy ?? "production";
  candidate.security.verificationStatus = options.verificationStatus ?? "verified-production";
  candidate.security.verificationReasonCodes = options.verificationReasonCodes ?? [];
  candidate.security.verificationChecks = checks;
  candidate.security.signatureVerified = signatureVerified(target, checks);
  candidate.security.notarizationRequired = target.nodePlatform === "darwin";
  candidate.security.notarizationVerified =
    target.nodePlatform === "darwin" ? checks.notarizationVerified === true : false;
  candidate.runtimeActivation.trustAnchor = activationTrustAnchor(
    target,
    candidate.security.verificationPolicy,
  );
}

function setTargetRuntimeEvidence(candidate, target) {
  if (target.nodePlatform === "darwin") {
    delete candidate.runtimeAttestation;
    candidate.runtimeQualification = {
      schemaVersion: 1,
      path: ".portable/runtime-qualification.json",
      sha256: DIGEST_1,
      backend: "macos-endpoint-security",
    };
  } else if (target.nodePlatform === "linux") {
    delete candidate.runtimeAttestation;
    candidate.runtimeQualification = {
      schemaVersion: 1,
      path: ".portable/runtime-qualification.json",
      sha256: DIGEST_1,
      backend: "linux-namespace-gateway",
    };
  } else {
    delete candidate.runtimeQualification;
  }
}

function syncNativeHelperVerification(candidate, target) {
  for (const helper of candidate.nativeHelpers ?? []) {
    helper.signing.signatureKind = target.signatureKind;
    helper.signing.verificationStatus = candidate.security.verificationStatus;
    helper.signing.signatureVerified = candidate.security.signatureVerified;
    helper.signing.notarizationRequired = candidate.security.notarizationRequired;
    helper.signing.notarizationVerified = candidate.security.notarizationVerified;
  }
  for (const tool of candidate.nativeTools ?? []) {
    tool.signing.signatureKind = target.signatureKind;
    tool.signing.verificationStatus = candidate.security.verificationStatus;
    tool.signing.signatureVerified = candidate.security.signatureVerified;
    tool.signing.notarizationRequired = candidate.security.notarizationRequired;
    tool.signing.notarizationVerified = candidate.security.notarizationVerified;
  }
  if (candidate.runtimeAttestation !== undefined) {
    candidate.runtimeAttestation.signing.signatureKind = target.signatureKind;
    candidate.runtimeAttestation.signing.verificationStatus = candidate.security.verificationStatus;
    candidate.runtimeAttestation.signing.signatureVerified = candidate.security.signatureVerified;
    candidate.runtimeAttestation.signing.notarizationRequired = false;
    candidate.runtimeAttestation.signing.notarizationVerified = false;
  }
}

function writeManifestFixture(candidate, dir) {
  candidate.release.releaseId = 0;
  candidate.artifact.assetId = 0;
  syncReviewedBinding(candidate);
  candidate.releaseImpact.reviewedBinding.releaseId = 0;
  const stageRoot = join(dir, "portable-runtime");
  const manifestPath = join(stageRoot, "manifest", "portable-manifest.json");
  mkdirSync(join(stageRoot, "manifest"), { recursive: true });
  mkdirSync(join(stageRoot, "evidence"), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(candidate, null, 2) + "\n");
  return { manifestPath, stageRoot };
}

function crc32Zeros(size) {
  let crc = 0xffffffff;
  for (let index = 0; index < size; index += 1) {
    crc ^= 0;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedZipFixture(payloadSize) {
  const name = Buffer.from("payload.bin");
  const crc = crc32Zeros(payloadSize);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(payloadSize, 18);
  local.writeUInt32LE(payloadSize, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(payloadSize, 20);
  central.writeUInt32LE(payloadSize, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + payloadSize, 16);
  return Buffer.concat([local, Buffer.alloc(payloadSize), central, end]);
}

function writeAssemblerAttestationFixture(candidate, target, resourceRoot) {
  if (target.nodePlatform !== "win32") return;
  const attestationPath = join(
    resourceRoot,
    ...candidate.runtimeAttestation.executablePath.split("/"),
  );
  mkdirSync(dirname(attestationPath), { recursive: true });
  writeFileSync(attestationPath, "signed runtime attestation windows-x64\n");
  candidate.runtimeAttestation.shippedSha256 = digestFor(readFileSync(attestationPath));
  candidate.runtimeAttestation.sizeBytes = statSync(attestationPath).size;
}

function writeAssemblerSidecarFixture(candidate, target, resourceRoot, fixtureKind, evaluation) {
  const overrides = evaluation ? { signing: evaluationSidecarSigning(target) } : {};
  addSidecarRuntime(candidate, target.platformTarget, overrides);
  const sidecar = candidate.sidecarRuntimes[0];
  const sidecarRoot = join(resourceRoot, sidecar.payloadRootPath);
  const executablePath = join(resourceRoot, sidecar.executablePath);
  mkdirSync(join(sidecarRoot, "evidence"), { recursive: true });
  mkdirSync(dirname(executablePath), { recursive: true });
  writeFileSync(executablePath, "sidecar executable\n");
  writeFileSync(
    join(sidecarRoot, "LICENSE.txt"),
    fixtureKind === "license" ? "token=forbidden-secret\n" : "Sidecar license.\n",
  );
  writeFileSync(
    join(sidecarRoot, "evidence", "sbom.cdx.json"),
    fixtureKind === "sbom"
      ? '{"bomFormat":"CycloneDX","rawOutput":"secret"}\n'
      : '{"bomFormat":"CycloneDX"}\n',
  );
  rebindAssemblerSidecar(sidecar, sidecarRoot, executablePath);
}

function rebindAssemblerSidecar(sidecar, sidecarRoot, executablePath) {
  sidecar.executableSha256 = digestFor(readFileSync(executablePath));
  const relativeExecutable = sidecar.executablePath.slice(sidecar.payloadRootPath.length + 1);
  sidecar.executableTreeSha256 = digestFor(`${relativeExecutable}\0${sidecar.executableSha256}\0`);
  sidecar.signing.shippedExecutableSha256 = sidecar.executableSha256;
  sidecar.signing.shippedExecutableTreeSha256 = sidecar.executableTreeSha256;
  sidecar.licenseEvidence.sha256 = digestFor(readFileSync(join(sidecarRoot, "LICENSE.txt")));
  sidecar.license.sha256 = sidecar.licenseEvidence.sha256;
  sidecar.sbomEvidence.sha256 = digestFor(
    readFileSync(join(sidecarRoot, "evidence", "sbom.cdx.json")),
  );
  sidecar.payloadSha256 = hashDirectoryTree(sidecarRoot);
  sidecar.sizeBytes =
    statSync(executablePath).size +
    statSync(join(sidecarRoot, "LICENSE.txt")).size +
    statSync(join(sidecarRoot, "evidence", "sbom.cdx.json")).size;
}

// Derived from the producer that writes the receipt, never restated. The old copy pinned
// schemaVersion 1 without runtimeComponents while the Linux producer moved to schemaVersion 2 in
// #3455, so it kept the assembler tests green over a consumer that rejected every stable Linux
// bundle. Deriving makes the next shape change fail here instead of in a release.
function writeAssemblerQualificationFixture(candidate, target, resourceRoot) {
  if (target.nodePlatform !== "darwin" && target.nodePlatform !== "linux") return;
  // Mirrors the consumer: assemble reads this receipt only for a production-lane artifact, and
  // the producers refuse an activation manifest that is not verified-production.
  if (candidate.security.verificationPolicy !== "production") return;
  writeQualificationRuntimeComponents(candidate, target, resourceRoot);
  const input = {
    activationPath: join(resourceRoot, ".portable", "runtime-activation.json"),
    resourceRoot,
    sourceCommitSha: candidate.release.commitSha,
  };
  const receipt =
    target.nodePlatform === "linux"
      ? linuxQualificationReceiptFor(input)
      : macosQualificationReceiptFor({ ...input, target: target.platformTarget });
  const qualificationBytes = `${JSON.stringify(receipt, null, 2)}\n`;
  writeFileSync(join(resourceRoot, ".portable", "runtime-qualification.json"), qualificationBytes);
  candidate.runtimeQualification.sha256 = digestFor(qualificationBytes);
}

// The Linux receipt digests the primary launcher, the Node runtime and the USearch addon straight
// off the tree (RUNTIME_COMPONENTS + usearchComponent), so the fixture has to ship them as real
// files. fileDigest refuses a symlink, a hard link or an empty file.
function writeQualificationRuntimeComponents(candidate, target, resourceRoot) {
  if (target.nodePlatform !== "linux") return;
  for (const relativePath of ["Keiko", "runtime/node/bin/node"]) {
    const path = join(resourceRoot, ...relativePath.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `fixture ${relativePath} for ${target.platformTarget}\n`);
  }
  const [addon] = writeUsearchAddonFixture(target, resourceRoot);
  // writeUsearchAddonFixture records the APPROVED upstream digest, which is what the staging
  // provenance tests need. The qualification receipt digests the bytes actually on disk, so the
  // shipped digest has to describe the fixture file. source.binarySha256 keeps the approval.
  const addonPath = join(resourceRoot, ...addon.executablePath.split("/"));
  addon.shippedSha256 = digestFor(readFileSync(addonPath));
  addon.unsignedSha256 = addon.shippedSha256;
  addon.sizeBytes = statSync(addonPath).size;
  // The addon joins a production-lane candidate, so its signing state follows the candidate the
  // way syncNativeHelperVerification does it for the native helpers, and the reviewed binding is
  // re-synced before the activation manifest is regenerated from it.
  addon.signing.signatureKind = target.signatureKind;
  addon.signing.verificationStatus = candidate.security.verificationStatus;
  addon.signing.signatureVerified = candidate.security.signatureVerified;
  addon.signing.notarizationRequired = candidate.security.notarizationRequired;
  addon.signing.notarizationVerified = candidate.security.notarizationVerified;
  candidate.nativeAddons = [addon];
  syncReviewedBinding(candidate);
  candidate.runtimeActivation.sha256 = refreshAssemblerActivationFixture(candidate, resourceRoot);
}

// nativeAddons is part of the activation manifest, so adding the addon moves the activation bytes
// and their digest with it.
function refreshAssemblerActivationFixture(candidate, resourceRoot) {
  const activationPath = join(resourceRoot, ".portable", "runtime-activation.json");
  const activationBytes = `${JSON.stringify(runtimeActivationManifest(candidate), null, 2)}\n`;
  writeFileSync(activationPath, activationBytes);
  return digestFor(activationBytes);
}

// A stable-tag build stages every target as a release-trust candidate; markProduction then signs Linux
// into the production lane and flips only the platform-signature predicate, so Linux keeps the
// release-build update eligibility the other targets carry.
function applyReleaseBuildEligibility(candidate) {
  candidate.updateEligibility.requiredPredicates.releaseTrustRequired = true;
  candidate.updateEligibility.manualOnlyWhen = candidate.updateEligibility.manualOnlyWhen.map(
    (reason) =>
      reason === "signature-or-notarization-cannot-be-verified"
        ? "release-trust-cannot-be-verified"
        : reason,
  );
}

function stableLaneCandidate(target) {
  if (target.nodePlatform !== "linux") return assemblerCandidate(target, true);
  const candidate = assemblerCandidate(target, false);
  applyReleaseBuildEligibility(candidate);
  return candidate;
}

function assemblerCandidate(target, evaluation) {
  if (evaluation) {
    const candidate = evaluationManifest(target.platformTarget);
    candidate.updateEligibility.requiredPredicates.platformSignatureLocallyVerified = false;
    candidate.updateEligibility.requiredPredicates.releaseTrustRequired = true;
    candidate.updateEligibility.manualOnlyWhen = candidate.updateEligibility.manualOnlyWhen.map(
      (reason) =>
        reason === "signature-or-notarization-cannot-be-verified"
          ? "release-trust-cannot-be-verified"
          : reason,
    );
    return candidate;
  }
  const candidate = manifest();
  setManifestTarget(candidate, target.platformTarget);
  setVerificationState(candidate);
  return candidate;
}

function assemblerArchiveSize(index, largeArchive) {
  return largeArchive && index === 0 ? 17 * 1024 * 1024 : 1;
}

// A windows-x64 handoff carries ripgrep followed by the step Node.js; every other target carries
// no tool set in this fixture.
function assemblerFixtureCandidate(target, evaluation, stableLanes) {
  const candidate = stableLanes
    ? stableLaneCandidate(target)
    : assemblerCandidate(target, evaluation);
  return target.platformTarget === "windows-x64"
    ? withStepNodeTool(withRipgrepTool(candidate))
    : candidate;
}

function writeAssemblerFixture(
  bundleRoot,
  largeArchive = false,
  unsafeSidecarKind,
  evaluation = false,
  stableLanes = false,
) {
  const artifactsRoot = join(bundleRoot, "artifacts");
  for (const [index, target] of PORTABLE_TARGETS.entries()) {
    const stageRoot = join(artifactsRoot, `portable-stage-${target.platformTarget}`);
    mkdirSync(join(stageRoot, "manifest"), { recursive: true });
    mkdirSync(join(stageRoot, "evidence"), { recursive: true });
    const archivePath = join(stageRoot, target.assetName);
    writeFileSync(archivePath, storedZipFixture(assemblerArchiveSize(index, largeArchive)));
    if (target.platformTarget === "windows-x64") {
      writeFileSync(join(stageRoot, WINDOWS_PORTABLE_SETUP_ASSET_NAME), portableExecutable(42));
    }
    const candidate = assemblerFixtureCandidate(target, evaluation, stableLanes);
    const targetEvaluation = candidate.security.verificationPolicy === "evaluation";
    candidate.release.releaseId = 0;
    candidate.artifact.assetId = 0;
    candidate.artifact.sizeBytes = statSync(archivePath).size;
    candidate.artifact.uncompressedSizeBytes = readZipArchiveUncompressedSize(archivePath);
    candidate.artifact.sha256 = digestFor(readFileSync(archivePath));
    const resourceRoot =
      target.nodePlatform === "darwin"
        ? join(stageRoot, "payload", "Keiko", "Keiko.app", "Contents", "Resources")
        : join(stageRoot, "payload", "Keiko");
    for (const helper of candidate.nativeHelpers) {
      const helperPath = join(resourceRoot, ...helper.executablePath.split("/"));
      mkdirSync(dirname(helperPath), { recursive: true });
      writeFileSync(helperPath, `signed ${helper.name} ${target.platformTarget}\n`);
      helper.shippedSha256 = digestFor(readFileSync(helperPath));
      helper.sizeBytes = statSync(helperPath).size;
    }
    writeAssemblerAttestationFixture(candidate, target, resourceRoot);
    const fixtureKind = index === 0 ? unsafeSidecarKind : undefined;
    writeAssemblerSidecarFixture(candidate, target, resourceRoot, fixtureKind, targetEvaluation);
    const activationPath = join(resourceRoot, ...candidate.runtimeActivation.path.split("/"));
    mkdirSync(dirname(activationPath), { recursive: true });
    const activationBytes = `${JSON.stringify(runtimeActivationManifest(candidate), null, 2)}\n`;
    writeFileSync(activationPath, activationBytes);
    candidate.runtimeActivation.sha256 = digestFor(activationBytes);
    writeAssemblerQualificationFixture(candidate, target, resourceRoot);
    const provenance = `${JSON.stringify({
      artifact: target.assetName,
      buildWorkflowAttempt: 1,
      buildWorkflowRunId: 123456789,
      packageVersion: ROOT_PACKAGE_VERSION,
      sourceCommitSha: COMMIT_SHA,
      nativeHelpers: candidate.nativeHelpers.map((helper) => ({
        architecture: helper.architecture,
        executablePath: helper.executablePath,
        name: helper.name,
        shippedSha256: helper.shippedSha256,
        signatureKind: helper.signing.signatureKind,
        signatureVerified: helper.signing.signatureVerified,
        notarizationVerified: helper.signing.notarizationVerified,
        sourceTreeSha256: helper.source.treeSha256,
        unsignedSha256: helper.unsignedSha256,
      })),
      subjectDigest: candidate.artifact.sha256,
      target: target.platformTarget,
    })}\n`;
    candidate.provenance.provenanceStatementSha256 = digestFor(provenance);
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 0;
    writeFileSync(
      join(stageRoot, "manifest", "portable-manifest.json"),
      `${JSON.stringify(candidate, null, 2)}\n`,
    );
    writeFileSync(
      join(stageRoot, "evidence", "SHA256SUMS.txt"),
      `${candidate.artifact.sha256}  ${target.assetName}\n`,
    );
    const sbomComponents = candidate.nativeHelpers.map((helper) => ({
      "bom-ref": helper.sbomBomRef,
      hashes: [{ alg: "SHA-256", content: helper.shippedSha256 }],
    }));
    if (candidate.runtimeAttestation !== undefined) {
      sbomComponents.push({
        "bom-ref": `pkg:generic/keiko-runtime-attestation@${candidate.product.packageVersion}?platform=windows-x64`,
        hashes: [{ alg: "SHA-256", content: candidate.runtimeAttestation.shippedSha256 }],
      });
    }
    writeFileSync(
      join(stageRoot, "evidence", "sbom.cdx.json"),
      `${JSON.stringify({ bomFormat: "CycloneDX", components: sbomComponents })}\n`,
    );
    writeFileSync(join(stageRoot, "evidence", "third-party-notices.txt"), "Notices.\n");
    writeFileSync(
      join(stageRoot, "evidence", "signing-verification.json"),
      `${JSON.stringify(portableVerificationSummaryForManifest(candidate))}\n`,
    );
    writeFileSync(join(stageRoot, "evidence", "provenance.intoto.jsonl"), provenance);
  }
}

function writeVerificationInput(dir, input) {
  const path = join(dir, "verification-input.json");
  writeFileSync(path, JSON.stringify(input, null, 2) + "\n");
  return path;
}

function completeWindowsVerificationInput(input) {
  return {
    ...input,
    peInventorySha256: "a".repeat(64),
    ...(input.sidecarRuntimes === undefined
      ? {}
      : {
          sidecarRuntimes: input.sidecarRuntimes.map((sidecar) => ({
            ...sidecar,
            payloadSha256: "b".repeat(64),
          })),
        }),
  };
}

// The suite runs after `npm run build`: `npm test` and every coverage script build first. A rebuild
// here rewrote every `packages/*/dist` file in place while other workers loaded them, and Vitest kept
// a module it read empty for the rest of the run (dev CI, 2026-12-04). `prepare:bin` only sets the
// bin mode and fails closed when the build output is missing.
function preparePackageSurfaceForTest() {
  if (packageSurfacePreparedForTest) return;
  runFixtureCommand("npm", ["run", "prepare:bin"], process.cwd());
  packageSurfacePreparedForTest = true;
}

async function assembleStageForTest(
  target,
  nodeArchive,
  outDir,
  dir,
  sidecarRuntimeSpecs = [],
  evaluation = false,
  windowsGenerationProduction = false,
  release = false,
) {
  return assemblePortableStage(
    {
      commitSha: COMMIT_SHA,
      dryRun: false,
      evaluation,
      release,
      appleTeamId: target.startsWith("macos-") ? "AB12CD34EF" : undefined,
      nodeArchive: nodeArchive.path,
      nodeArchiveUrl: undefined,
      nodeCacheDir: join(dir, "cache"),
      nodeSha256: nodeArchive.sha256,
      nodeVersion: NODE_VERSION,
      outDir,
      releaseId: 0,
      releaseTag: ROOT_RELEASE_TAG,
      sidecarRuntimeSpecs,
      target,
      workflowRunAttempt: 1,
      workflowRunId: 123456789,
      windowsGenerationProduction,
    },
    {
      buildPrimaryLauncher: writePrimaryLauncherFixture,
      buildRuntimeSupervisor: writeRuntimeSupervisorFixture,
      buildSecureReadHelper: writeSecureReadHelperFixture,
      preparePackageSurface: preparePackageSurfaceForTest,
      sealMacosAppBundle: writeMacosSealFixture,
      resolveStepNodeRuntime: () => fixtureStepNodeRuntime(),
      stageRipgrepTool: writeRipgrepToolFixture,
      stageUsearchAddon: writeUsearchAddonFixture,
      verifyMacosAppBundleSeal: verifyMacosSealFixture,
      verifyWindowsNativeHelpers: verifyWindowsNativeHelpersForTest,
    },
  );
}

const windowsHelperVerifications = [];

// The real verifier, handed the pins the fixture helpers below were written to match: a staging that
// stopped verifying its Windows helpers, or verified other bytes than it staged, fails the Windows
// stage tests (#4068).
async function verifyWindowsNativeHelpersForTest(target, nativeHelpers) {
  windowsHelperVerifications.push(target.platformTarget);
  await verifyWindowsNativeHelpers(target, nativeHelpers, {
    loadApproval: async () => fixtureWindowsHelperApproval(target),
  });
}

function secureReadHelperFixtureText(target) {
  return `fixture secure read helper for ${target.platformTarget}\n`;
}

function runtimeSupervisorFixtureText(target) {
  return `fixture runtime supervisor for ${target.platformTarget}\n`;
}

function fixtureWindowsHelperApproval(target) {
  const helper = Buffer.from(secureReadHelperFixtureText(target));
  const supervisor = Buffer.from(runtimeSupervisorFixtureText(target));
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  return {
    helperSha256: digest(helper),
    helperSizeBytes: helper.length,
    runtimeSupervisor: { sha256: digest(supervisor), sizeBytes: supervisor.length },
  };
}

// The fixture mirrors what the real ad-hoc seal leaves behind: a `_CodeSignature/CodeResources`
// inside the bundle. Its verify counterpart fails exactly like `codesign --verify` would when the
// seal is missing, so a staging reorder that drops or skips the seal fails these tests too.
function writeMacosSealFixture(appRoot) {
  const sealDir = join(appRoot, "Contents", "_CodeSignature");
  mkdirSync(sealDir, { recursive: true });
  writeFileSync(join(sealDir, "CodeResources"), "fixture ad-hoc seal\n");
}

function verifyMacosSealFixture(appRoot) {
  if (!existsSync(join(appRoot, "Contents", "_CodeSignature", "CodeResources"))) {
    throw new Error("fixture seal verification failed: bundle carries no seal");
  }
}

function writePrimaryLauncherFixture(target, destination) {
  writeFileSync(destination, `fixture native launcher for ${target.platformTarget}\n`);
}

function writeSecureReadHelperFixture(target, destination) {
  writeFileSync(destination, secureReadHelperFixtureText(target));
}

// The hook mirrors the real `stageUsearchAddon` signature so the lane it is handed is the lane it
// writes; a hard-coded staging status here would make the producer double-run pin below vacuous.
function writeUsearchAddonFixture(target, resourceRoot, { evaluation = false } = {}) {
  const targetKey = usearchRuntimeTargetKey(target.nodePlatform, target.nodeArchitecture);
  if (targetKey === undefined) throw new Error("missing USearch fixture target");
  const approved = usearchRuntimeApproval(targetKey);
  if (approved === undefined) throw new Error("missing USearch fixture approval");
  const executablePath = "runtime/native/usearch.node";
  const licensePath = "runtime/licenses/usearch/LICENSE";
  const destination = join(resourceRoot, ...executablePath.split("/"));
  const licenseDestination = join(resourceRoot, ...licensePath.split("/"));
  mkdirSync(dirname(destination), { recursive: true });
  mkdirSync(dirname(licenseDestination), { recursive: true });
  writeFileSync(destination, "fixture USearch addon");
  writeFileSync(licenseDestination, "fixture USearch license");
  return [
    {
      name: "usearch",
      kind: "node-native-addon",
      version: approved.version,
      platformTarget: target.platformTarget,
      architecture: target.nodeArchitecture,
      executablePath,
      licensePath,
      source: {
        commitSha: approved.sourceCommit,
        tarballUrl: approved.tarballUrl,
        tarballSha256: approved.tarballSha256,
        binarySha256: approved.binarySha256,
        licenseSha256: approved.licenseSha256,
      },
      unsignedSha256: approved.binarySha256,
      shippedSha256: approved.binarySha256,
      sizeBytes: statSync(destination).size,
      sbomBomRef: `pkg:npm/usearch@${approved.version}?platform=${target.platformTarget}`,
      signing: {
        signatureKind: target.signatureKind,
        verificationStatus: evaluation ? "evaluation-unqualified" : "unverified-staging",
        signatureVerified: false,
        notarizationRequired: target.nodePlatform === "darwin",
        notarizationVerified: false,
      },
    },
  ];
}

// The hook mirrors the real `stageRipgrepTool` signature. The entry itself comes from the producer's
// own builder, so the identity, the digests and the signing lane are the producer's, and only the
// bytes on disk are a fixture.
function writeRipgrepToolFixture(target, resourceRoot, { evaluation = false } = {}) {
  const approved = ripgrepApprovalForPortableTarget(target);
  if (approved === undefined) throw new Error("missing ripgrep fixture approval");
  const executablePath = ripgrepPortableExecutablePath(approved.targetKey);
  const destination = join(resourceRoot, ...executablePath.split("/"));
  const licenseDestination = join(resourceRoot, ...RIPGREP_PORTABLE_LICENSE_PATH.split("/"));
  mkdirSync(dirname(destination), { recursive: true });
  mkdirSync(dirname(licenseDestination), { recursive: true });
  writeFileSync(destination, "fixture ripgrep");
  writeFileSync(licenseDestination, "fixture ripgrep license");
  return [
    ripgrepToolManifestEntry(
      target,
      approved,
      { destination, executablePath, licensePath: RIPGREP_PORTABLE_LICENSE_PATH },
      evaluation,
    ),
  ];
}

function withRipgrepTool(candidate) {
  const target = portableTarget(candidate.artifact.platformTarget);
  candidate.nativeTools = writeRipgrepToolFixture(target, tempDir());
  syncNativeHelperVerification(candidate, target);
  syncReviewedBinding(candidate);
  return candidate;
}

function writeRuntimeSupervisorFixture(target, destination) {
  writeFileSync(destination, runtimeSupervisorFixtureText(target));
  if (target.nodePlatform !== "darwin") return;
  const appRoot = join(dirname(destination), "..", "..", "..", "..");
  writeFileSync(
    join(appRoot, "Contents", "MacOS", "KeikoSystemExtensionManager"),
    "fixture system extension manager\n",
  );
  const extensionRoot = join(
    appRoot,
    "Contents",
    "Library",
    "SystemExtensions",
    "com.oscharko.keiko.runtime-monitor.systemextension",
    "Contents",
  );
  mkdirSync(join(extensionRoot, "MacOS"), { recursive: true });
  writeFileSync(join(extensionRoot, "MacOS", "KeikoRuntimeMonitor"), "fixture ES monitor\n");
  writeFileSync(join(extensionRoot, "Info.plist"), "fixture extension plist\n");
}

function runtimeSupervisorHelper(platformTarget = "windows-x64") {
  const target = portableTarget(platformTarget);
  return {
    name: "keiko-runtime-supervisor",
    kind: "runtime-process-supervisor",
    platformTarget: target.platformTarget,
    architecture: target.nodeArchitecture,
    executablePath: `runtime/native/keiko-runtime-supervisor${target.nodePlatform === "win32" ? ".exe" : ""}`,
    protocol: { schemaVersion: 1, requestMagic: "KRP1", responseMagic: "KRS1" },
    source: {
      commitSha: COMMIT_SHA,
      path: `native/runtime-supervisor/${target.nodePlatform === "win32" ? "windows" : "macos"}`,
      treeSha256: DIGEST_E,
    },
    unsignedSha256: DIGEST_E,
    shippedSha256: DIGEST_F,
    sizeBytes: 8192,
    sbomBomRef: `pkg:generic/keiko-runtime-supervisor@${ROOT_PACKAGE_VERSION}?platform=${target.platformTarget}`,
    signing: {
      signatureKind: target.signatureKind,
      verificationStatus: "verified-production",
      signatureVerified: true,
      notarizationRequired: target.nodePlatform === "darwin",
      notarizationVerified: target.nodePlatform === "darwin",
    },
  };
}

describe("portable native helper manifest", () => {
  it("keeps legacy schema-v1 manifests parseable while secure read remains unavailable", () => {
    const legacy = manifest();
    delete legacy.nativeHelpers;
    delete legacy.releaseImpact.reviewedBinding.nativeHelpers;
    expect(validatePortableManifest(legacy)).toEqual([]);
    expect(validatePortableCandidateManifest(legacy)).toContain(
      "nativeHelpers: must contain secure-read and runtime-supervisor helpers for newly produced artifacts",
    );
  });

  it("requires an exact helper identity, target, fixed path, protocol, and reviewed binding", () => {
    const candidate = manifest();
    candidate.nativeHelpers[1] = candidate.nativeHelpers[0];
    expect(validatePortableManifest(candidate)).toContain("nativeHelpers[1].name: must be unique");
  });

  it("accepts the native Linux owner with its complete shared source tree binding", () => {
    const candidate = assemblerCandidate(portableTarget("linux-x64"), false);
    const helper = candidate.nativeHelpers.find(
      (entry) => entry.name === "keiko-runtime-supervisor",
    );
    helper.executablePath = "runtime/native/keiko-runtime-supervisor";
    helper.protocol = { schemaVersion: 1, requestMagic: "KRP1", responseMagic: "KRS1" };
    helper.source.path = "native/runtime-supervisor";
    syncReviewedBinding(candidate);
    expect(validatePortableManifest(candidate)).toEqual([]);
  });

  it("keeps the exact legacy Linux identity parseable but refuses mixed native identities", () => {
    const candidate = assemblerCandidate(portableTarget("linux-x64"), false);
    const helper = candidate.nativeHelpers.find(
      (entry) => entry.name === "keiko-runtime-supervisor",
    );
    helper.executablePath = "app/node_modules/@oscharko-dev/keiko-sandbox/dist/runtime.js";
    helper.protocol = { schemaVersion: 1, requestMagic: "none", responseMagic: "none" };
    helper.source.path = "packages/keiko-sandbox/src";
    syncReviewedBinding(candidate);
    expect(validatePortableManifest(candidate)).toEqual([]);
    expect(validatePortableCandidateManifest(candidate)).toContain(
      "nativeHelpers[1]: new Linux artifacts must bind the native runtime supervisor",
    );
    helper.protocol = { schemaVersion: 1, requestMagic: "KRP1", responseMagic: "KRS1" };
    syncReviewedBinding(candidate);
    expect(validatePortableManifest(candidate)).not.toEqual([]);
  });

  it("accepts exactly the secure-read and release supervisor helpers for a new artifact", () => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    candidate.release.releaseId = 0;
    candidate.artifact.assetId = 0;
    candidate.releaseImpact.reviewedBinding.releaseId = 0;
    candidate.releaseImpact.reviewedBinding.assetId = 0;
    candidate.nativeHelpers[1] = runtimeSupervisorHelper();
    candidate.releaseImpact.reviewedBinding.nativeHelpers = JSON.parse(
      JSON.stringify(candidate.nativeHelpers),
    );

    expect(validatePortableCandidateManifest(candidate)).toEqual([]);
  });
});

describe("portable native tool manifest", () => {
  it("keeps manifests produced before the tool shipped parseable but requires it from a producer", () => {
    const legacy = manifest();
    expect(validatePortableManifest(legacy)).toEqual([]);
    expect(validatePortableManifest(legacy, { requireNativeTools: true })).toContain(
      "nativeTools: must contain the pinned ripgrep tool for newly produced artifacts",
    );
    expect(validatePortableManifest(withRipgrepTool(legacy), { requireNativeTools: true })).toEqual(
      [],
    );
  });

  it.each(PORTABLE_TARGETS.map((target) => target.platformTarget))(
    "accepts exactly the pinned ripgrep tool in the production lane for %s",
    (platformTarget) => {
      const candidate = withRipgrepTool(setManifestTargetCopy(platformTarget));
      expect(validatePortableManifest(candidate, { requireNativeTools: true })).toEqual([]);
    },
  );

  it("keeps the tool explicitly unverified in the staging lane and refuses a signed claim", () => {
    const candidate = manifest();
    setVerificationState(candidate, {
      verificationChecks: windowsVerificationChecks({
        publisherChainVerified: false,
        timestampVerified: false,
      }),
      verificationPolicy: "staging",
      verificationReasonCodes: ["staging-unverified"],
      verificationStatus: "unverified-staging",
    });
    addSidecarRuntime(candidate, "windows-x64", {
      signing: stagingSidecarSigning(portableTarget("windows-x64")),
    });
    candidate.release.releaseId = 0;
    candidate.artifact.assetId = 0;
    withRipgrepTool(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 0;
    expect(validatePortableStagingManifest(candidate, { requireNativeTools: true })).toEqual([]);

    candidate.nativeTools[0].signing.verificationStatus = "verified-production";
    candidate.nativeTools[0].signing.signatureVerified = true;
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 0;
    expect(validatePortableStagingManifest(candidate).join("\n")).toContain(
      "nativeTools[0].signing: must remain explicitly unverified during staging",
    );
  });

  it("holds the tool to the evaluation lane exactly like the other native components", () => {
    const candidate = withRipgrepTool(evaluationManifest());
    expect(validatePortableEvaluationManifest(candidate, { requireNativeTools: true })).toEqual([]);
    candidate.nativeTools[0].signing.verificationStatus = "unverified-staging";
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 0;
    expect(validatePortableEvaluationManifest(candidate).join("\n")).toContain(
      "nativeTools[0].signing: must remain explicitly unverified during evaluation",
    );
  });

  it.each([
    [
      "an unsigned tool in the production lane",
      (tool) => {
        tool.signing.verificationStatus = "unverified-staging";
        tool.signing.signatureVerified = false;
      },
      "nativeTools[0].signing: must be verified for production",
    ],
    ["a foreign name", (tool) => (tool.name = "grep"), "nativeTools[0].name: must be ripgrep"],
    [
      "a foreign kind",
      (tool) => (tool.kind = "node-native-addon"),
      "nativeTools[0].kind: must be native-tool",
    ],
    [
      "a different release",
      (tool) => (tool.version = "15.0.0"),
      "nativeTools[0].version: must be 15.1.0",
    ],
    [
      "another platform",
      (tool) => (tool.platformTarget = "linux-x64"),
      "nativeTools[0].platformTarget: must be windows-x64",
    ],
    [
      "another architecture",
      (tool) => (tool.architecture = "arm64"),
      "nativeTools[0].architecture: must be x64",
    ],
    [
      "a foreign executable path",
      (tool) => (tool.executablePath = "runtime/native/usearch.node"),
      "nativeTools[0].executablePath: must be runtime/native/rg.exe",
    ],
    [
      "a traversing executable path",
      (tool) => (tool.executablePath = "../rg.exe"),
      "nativeTools[0].executablePath: must be runtime/native/rg.exe",
    ],
    [
      "a foreign license path",
      (tool) => (tool.licensePath = "runtime/licenses/rg/LICENSE"),
      "nativeTools[0].licensePath: must be runtime/licenses/ripgrep/LICENSE-MIT",
    ],
    [
      "a foreign SBOM reference",
      (tool) => (tool.sbomBomRef = "pkg:generic/rg"),
      "nativeTools[0].sbomBomRef: must be pkg:github/burntsushi/ripgrep@15.1.0?platform=windows-x64",
    ],
    [
      "a different source commit",
      (tool) => (tool.source.commitSha = "0".repeat(40)),
      "nativeTools[0].source.commitSha: must be af60c2de9d85e7f3d81c78601669468cf02dabab",
    ],
    [
      "a different archive URL",
      (tool) => (tool.source.archiveUrl = "https://example.test/rg.zip"),
      "nativeTools[0].source.archiveUrl: must be https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/ripgrep-15.1.0-x86_64-pc-windows-msvc.zip",
    ],
    [
      "a different archive digest",
      (tool) => (tool.source.archiveSha256 = DIGEST_A),
      "nativeTools[0].source.archiveSha256: must be 124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a",
    ],
    [
      "a different upstream executable digest",
      (tool) => (tool.source.binarySha256 = DIGEST_A),
      "nativeTools[0].source.binarySha256: must be decdd4992f3f1b9a5ef9898f1b40ab16886d579d6516b4efd3d5eaa19364e408",
    ],
    [
      "a different license digest",
      (tool) => (tool.source.licenseSha256 = DIGEST_A),
      "nativeTools[0].source.licenseSha256: must be 970813655a1bf777d2ead189cef71ab73ab92ce04dc864027d61a45de03e6728",
    ],
    [
      "a relabelled unsigned digest",
      (tool) => (tool.unsignedSha256 = DIGEST_A),
      "nativeTools[0].unsignedSha256: must be decdd4992f3f1b9a5ef9898f1b40ab16886d579d6516b4efd3d5eaa19364e408",
    ],
    [
      "a malformed shipped digest",
      (tool) => (tool.shippedSha256 = "not-a-digest"),
      "nativeTools[0].shippedSha256: must be a SHA-256 digest",
    ],
    [
      "an empty executable",
      (tool) => (tool.sizeBytes = 0),
      "nativeTools[0].sizeBytes: must be greater than 0",
    ],
    [
      "an undeclared key",
      (tool) => (tool.homepage = "https://example.test"),
      "nativeTools[0].homepage: is not allowed",
    ],
    [
      "an undeclared source key",
      (tool) => (tool.source.mirror = "https://example.test"),
      "nativeTools[0].source.mirror: is not allowed",
    ],
    [
      "a missing signing section",
      (tool) => delete tool.signing,
      "nativeTools[0].signing: is required",
    ],
  ])("refuses %s", (_label, mutate, expected) => {
    const candidate = withRipgrepTool(manifest());
    mutate(candidate.nativeTools[0]);
    syncReviewedBinding(candidate);
    expect(validatePortableManifest(candidate).join("\n")).toContain(expected);
  });

  it.each([
    [
      "two tools",
      (candidate) => (candidate.nativeTools = [candidate.nativeTools[0], candidate.nativeTools[0]]),
    ],
    ["no tools", (candidate) => (candidate.nativeTools = [])],
    ["a non-array", (candidate) => (candidate.nativeTools = { name: "ripgrep" })],
    ["a null section", (candidate) => (candidate.nativeTools = null)],
  ])("refuses a tool section that is %s", (_label, mutate) => {
    const candidate = withRipgrepTool(manifest());
    mutate(candidate);
    expect(validatePortableManifest(candidate)).toContain(
      "nativeTools: must contain exactly one tool when present",
    );
  });

  it("refuses a tool entry that is not an object", () => {
    const candidate = withRipgrepTool(manifest());
    candidate.nativeTools = ["ripgrep"];
    expect(validatePortableManifest(candidate)).toContain("nativeTools[0]: must be an object");
  });

  it("binds the tool in the reviewed binding so a release cannot ship an unreviewed executable", () => {
    const candidate = withRipgrepTool(manifest());
    candidate.releaseImpact.reviewedBinding.nativeTools[0].shippedSha256 = DIGEST_A;
    expect(validatePortableManifest(candidate).join("\n")).toContain("nativeTools");
    delete candidate.releaseImpact.reviewedBinding.nativeTools;
    expect(validatePortableManifest(candidate).join("\n")).toContain("nativeTools");
    syncReviewedBinding(candidate);
    expect(validatePortableManifest(candidate)).toEqual([]);
  });

  it("reports the tool in the signing verification summary only when the manifest carries one", () => {
    const candidate = manifest();
    expect(Object.keys(portableVerificationSummaryForManifest(candidate))).not.toContain(
      "nativeTools",
    );
    withRipgrepTool(candidate);
    const [summary] = portableVerificationSummaryForManifest(candidate).nativeTools;
    expect(summary).toEqual({
      name: "ripgrep",
      version: "15.1.0",
      platformTarget: "windows-x64",
      architecture: "x64",
      executablePath: "runtime/native/rg.exe",
      shippedSha256: candidate.nativeTools[0].shippedSha256,
      signingStatus: "verified-production",
      signatureKind: "authenticode",
      signatureVerified: true,
      notarizationRequired: false,
      notarizationVerified: false,
    });
  });
});

// The producer's own entry, appended after ripgrep; the signing lanes never touch it, so no helper
// that syncs every tool's signing state to the lane may run after this.
function withStepNodeTool(candidate) {
  const target = portableTarget(candidate.artifact.platformTarget);
  const [stepNode] = stageStepNodeTool(target, tempDir(), {
    resolveRuntime: () => fixtureStepNodeRuntime(),
  });
  candidate.nativeTools = [...candidate.nativeTools, stepNode];
  syncReviewedBinding(candidate);
  return candidate;
}

describe("portable step Node.js manifest entry", () => {
  const REQUIRE = { requireNativeTools: true, requireStepNode: true };

  it("accepts ripgrep followed by the step Node.js in the production lane", () => {
    const candidate = withStepNodeTool(withRipgrepTool(manifest()));
    expect(validatePortableManifest(candidate, REQUIRE)).toEqual([]);
  });

  it("keeps a manifest produced before the step Node.js shipped parseable but requires it from a producer", () => {
    const candidate = withRipgrepTool(manifest());
    expect(validatePortableManifest(candidate, { requireNativeTools: true })).toEqual([]);
    expect(validatePortableManifest(candidate, REQUIRE)).toContain(
      "nativeTools: must contain the pinned step Node.js for newly produced Windows artifacts",
    );
  });

  it.each(PORTABLE_TARGETS.filter((target) => target.platformTarget !== "windows-x64"))(
    "never asks for the step Node.js on $platformTarget and refuses one there",
    (target) => {
      const candidate = withRipgrepTool(setManifestTargetCopy(target.platformTarget));
      expect(validatePortableManifest(candidate, REQUIRE)).toEqual([]);
      const stepNode = withStepNodeTool(withRipgrepTool(manifest())).nativeTools[1];
      candidate.nativeTools = [...candidate.nativeTools, { ...stepNode }];
      syncReviewedBinding(candidate);
      expect(validatePortableManifest(candidate)).toContain(
        "nativeTools: must contain exactly one tool when present",
      );
    },
  );

  it("holds the entry to the same fixed state in the staging and evaluation lanes", () => {
    const staging = manifest();
    setVerificationState(staging, {
      verificationChecks: windowsVerificationChecks({
        publisherChainVerified: false,
        timestampVerified: false,
      }),
      verificationPolicy: "staging",
      verificationReasonCodes: ["staging-unverified"],
      verificationStatus: "unverified-staging",
    });
    addSidecarRuntime(staging, "windows-x64", {
      signing: stagingSidecarSigning(portableTarget("windows-x64")),
    });
    staging.release.releaseId = 0;
    staging.artifact.assetId = 0;
    withStepNodeTool(withRipgrepTool(staging));
    staging.releaseImpact.reviewedBinding.releaseId = 0;
    expect(validatePortableStagingManifest(staging, REQUIRE)).toEqual([]);

    const evaluation = withStepNodeTool(withRipgrepTool(evaluationManifest()));
    expect(validatePortableEvaluationManifest(evaluation, REQUIRE)).toEqual([]);
  });

  it.each([
    [
      "a foreign name",
      (tool) => (tool.name = "node"),
      "nativeTools: must contain exactly one tool",
    ],
    ["a foreign kind", (tool) => (tool.kind = "node-native-addon"), "nativeTools[1].kind"],
    ["another version", (tool) => (tool.version = "26.13.1"), "nativeTools[1].version"],
    [
      "another platform",
      (tool) => (tool.platformTarget = "linux-x64"),
      "nativeTools[1].platformTarget: must be windows-x64",
    ],
    [
      "another executable path",
      (tool) => (tool.executablePath = "runtime/step-node/other.exe"),
      "nativeTools[1].executablePath: must be runtime/step-node/node.exe",
    ],
    [
      "another license path",
      (tool) => (tool.licensePath = "runtime/licenses/node/LICENSE"),
      "nativeTools[1].licensePath: must be runtime/licenses/node-step/LICENSE",
    ],
    [
      "another SBOM reference",
      (tool) => (tool.sbomBomRef = "pkg:generic/node"),
      "nativeTools[1].sbomBomRef",
    ],
    [
      "a shipped digest that is not the unsigned digest",
      (tool) => (tool.shippedSha256 = DIGEST_A),
      "nativeTools[1].shippedSha256: must be",
    ],
    [
      "an upstream digest that is not the entry's digest",
      (tool) => (tool.source.binarySha256 = DIGEST_A),
      "nativeTools[1].source.binarySha256: must be",
    ],
    [
      "another source URL",
      (tool) => (tool.source.sourceUrl = "https://example.test/node.tgz"),
      "nativeTools[1].source.sourceUrl: must be https://nodejs.org/dist/v26.13.1/node-v26.13.1.tar.gz",
    ],
    [
      "another license digest",
      (tool) => (tool.source.licenseSha256 = DIGEST_A),
      "nativeTools[1].source.licenseSha256: must be",
    ],
    [
      "no patch digests",
      (tool) => (tool.source.patchSha256s = []),
      "nativeTools[1].source.patchSha256s: must be a non-empty list",
    ],
    [
      "a malformed patch digest",
      (tool) => (tool.source.patchSha256s = ["nope"]),
      "nativeTools[1].source.patchSha256s: must be a non-empty list",
    ],
    [
      "a signed claim",
      (tool) => {
        tool.signing.verificationStatus = "verified-production";
        tool.signing.signatureVerified = true;
      },
      "nativeTools[1].signing.verificationStatus: must be unsigned-non-production",
    ],
    [
      "an undeclared key",
      (tool) => (tool.homepage = "https://example.test"),
      "nativeTools[1].homepage: is not allowed",
    ],
    [
      "an undeclared source key",
      (tool) => (tool.source.mirror = "https://example.test"),
      "nativeTools[1].source.mirror: is not allowed",
    ],
    [
      "an undeclared signing key",
      (tool) => (tool.signing.note = "x"),
      "nativeTools[1].signing.note: is not allowed",
    ],
    ["an empty executable", (tool) => (tool.sizeBytes = 0), "nativeTools[1].sizeBytes"],
  ])("refuses an entry with %s", (_label, mutate, expected) => {
    const candidate = withStepNodeTool(withRipgrepTool(manifest()));
    mutate(candidate.nativeTools[1]);
    syncReviewedBinding(candidate);
    expect(validatePortableManifest(candidate, REQUIRE).join("\n")).toContain(expected);
  });

  it("refuses the step Node.js in front of ripgrep", () => {
    const candidate = withStepNodeTool(withRipgrepTool(manifest()));
    candidate.nativeTools.reverse();
    syncReviewedBinding(candidate);
    expect(validatePortableManifest(candidate)).toContain(
      "nativeTools: must contain exactly one tool when present",
    );
  });

  it("binds the entry in the reviewed binding and lists it in the verification summary", () => {
    const candidate = withStepNodeTool(withRipgrepTool(manifest()));
    candidate.releaseImpact.reviewedBinding.nativeTools[1].shippedSha256 = DIGEST_A;
    expect(validatePortableManifest(candidate).join("\n")).toContain("nativeTools");
    syncReviewedBinding(candidate);
    expect(validatePortableManifest(candidate, REQUIRE)).toEqual([]);
    const summary = portableVerificationSummaryForManifest(candidate).nativeTools;
    expect(summary.map((tool) => tool.name)).toEqual(["ripgrep", "step-node"]);
    expect(summary[1]).toMatchObject({
      executablePath: "runtime/step-node/node.exe",
      signatureVerified: false,
      signingStatus: "unsigned-non-production",
    });
  });
});

function stagedMacAppRoot(outDir, platformTarget) {
  return join(outDir, platformTarget, "payload", "Keiko", "Keiko.app");
}

function stagedMacResourcesRoot(outDir, platformTarget) {
  return join(stagedMacAppRoot(outDir, platformTarget), "Contents", "Resources");
}

function readPortableStageSource() {
  return readFileSync("scripts/stage-portable-runtime.mjs", "utf8");
}

function expectIconAssetHeaders() {
  const macIcon = readFileSync("native/portable-launcher/keiko.icns");
  const windowsIcon = readFileSync("native/portable-launcher/keiko.ico");
  expect(macIcon.subarray(0, 4).toString("ascii")).toBe("icns");
  expect(windowsIcon.subarray(0, 4)).toEqual(Buffer.from([0, 0, 1, 0]));
  expect(windowsIcon.readUInt16LE(4)).toBeGreaterThan(0);
}

function sidecarRuntimeFor(platformTarget, overrides = {}) {
  const target = portableTarget(platformTarget);
  const name = overrides.name ?? "opencode-compatible";
  const payloadRootPath = `runtime/sidecars/${name}`;
  return {
    approvalSchemaVersion: 2,
    name,
    kind: "coding-runtime",
    upstream: { ...APPROVED_SIDECAR.upstream },
    adapterCompatibility: { ...APPROVED_SIDECAR.adapterCompatibility },
    protocolSchema: { ...APPROVED_SIDECAR.protocolSchema, sha256: DIGEST_A },
    releaseApproval: {
      redistribution: {
        status: "approved",
        reviewReference: "https://github.com/oscharko-dev/Keiko/issues/2253",
      },
      subscriptionAuth: {
        status: "not-applicable",
        reviewReference: "https://github.com/oscharko-dev/Keiko/issues/2253",
      },
    },
    license: {
      spdxId: "MIT",
      url: APPROVED_SIDECAR.license.url,
      sha256: DIGEST_F,
    },
    archive: {
      platformTarget,
      url: APPROVED_SIDECAR.archives[platformTarget].url,
      sizeBytes: 123456,
      sha256: DIGEST_B,
    },
    executableTreeAlgorithm: "keiko-directory-tree-sha256-v1",
    executableTreeSha256: DIGEST_C,
    executableSha256: DIGEST_D,
    platformTarget,
    payloadRootPath,
    executablePath: sidecarExecutablePath(payloadRootPath, target),
    payloadSha256: DIGEST_E,
    sizeBytes: 1234,
    licenseEvidence: { path: `${payloadRootPath}/LICENSE.txt`, sha256: DIGEST_F },
    sbomEvidence: { path: `${payloadRootPath}/evidence/sbom.cdx.json`, sha256: DIGEST_1 },
    signing: verifiedSidecarSigning(target),
    ...overrides,
  };
}

function sidecarExecutablePath(payloadRootPath, target) {
  return target.nodePlatform === "win32"
    ? `${payloadRootPath}/opencode.cmd`
    : `${payloadRootPath}/bin/opencode`;
}

function verifiedSidecarSigning(target) {
  const verificationChecks = defaultVerificationChecks(target);
  return {
    verificationPolicy: "production",
    verificationStatus: "verified-production",
    verificationReasonCodes: [],
    signatureKind: target.signatureKind,
    signatureVerified: true,
    notarizationRequired: target.nodePlatform === "darwin",
    notarizationVerified: target.nodePlatform === "darwin",
    verificationChecks,
    shippedExecutableSha256: DIGEST_D,
    shippedExecutableTreeAlgorithm: "keiko-directory-tree-sha256-v1",
    shippedExecutableTreeSha256: DIGEST_C,
  };
}

/**
 * The evaluation sibling of `stagingSidecarSigning`. It differs ONLY in the declared lane: every
 * shipped-executable digest field is present and identical, which is what the schema pins below
 * assert stays mandatory.
 */
function evaluationSidecarSigning(target) {
  return {
    ...stagingSidecarSigning(target),
    verificationPolicy: "evaluation",
    verificationStatus: "evaluation-unqualified",
    verificationReasonCodes: ["evaluation-artifact", "evaluation-unsigned-allowed"],
  };
}

function evaluationManifest(platformTarget = "windows-x64") {
  const candidate = manifest();
  setManifestTarget(candidate, platformTarget);
  setVerificationState(candidate, {
    verificationChecks: createPortableVerificationChecks(platformTarget, false),
    verificationPolicy: "evaluation",
    verificationReasonCodes: ["evaluation-artifact", "evaluation-unsigned-allowed"],
    verificationStatus: "evaluation-unqualified",
  });
  candidate.runtimeActivation.trustAnchor = "evaluation-unqualified";
  candidate.release.releaseId = 0;
  candidate.artifact.assetId = 0;
  addSidecarRuntime(candidate, platformTarget, {
    signing: evaluationSidecarSigning(portableTarget(platformTarget)),
  });
  candidate.releaseImpact.reviewedBinding.releaseId = 0;
  return candidate;
}

function stagingSidecarSigning(target) {
  return {
    verificationPolicy: "staging",
    verificationStatus: "unverified-staging",
    verificationReasonCodes: ["staging-unverified"],
    signatureKind: target.signatureKind,
    signatureVerified: false,
    notarizationRequired: target.nodePlatform === "darwin",
    notarizationVerified: false,
    verificationChecks:
      target.nodePlatform === "win32"
        ? windowsVerificationChecks({ publisherChainVerified: false, timestampVerified: false })
        : target.nodePlatform === "linux"
          ? { provenanceVerified: false }
          : macVerificationChecks({
              assessmentVerified: false,
              developerIdVerified: false,
              notarizationVerified: false,
              stapleVerified: false,
            }),
    shippedExecutableSha256: DIGEST_D,
    shippedExecutableTreeAlgorithm: "keiko-directory-tree-sha256-v1",
    shippedExecutableTreeSha256: DIGEST_C,
  };
}

function addSidecarRuntime(candidate, platformTarget, overrides = {}) {
  candidate.sidecarRuntimes = [sidecarRuntimeFor(platformTarget, overrides)];
  syncReviewedBinding(candidate);
}

function createSidecarFixture(dir, platformTarget, overrides = {}) {
  const target = portableTarget(platformTarget);
  const sourceRoot = join(dir, `sidecar-${platformTarget}`);
  const executablePath = target.nodePlatform === "win32" ? "opencode.cmd" : "bin/opencode";
  mkdirSync(join(sourceRoot, "bin"), { recursive: true });
  mkdirSync(join(sourceRoot, "evidence"), { recursive: true });
  writeFileSync(join(sourceRoot, executablePath), `fixture opencode for ${platformTarget}\n`);
  writeFileSync(join(sourceRoot, "LICENSE.txt"), "OpenCode-compatible fixture license\n");
  return sidecarFixtureSpec(platformTarget, sourceRoot, executablePath, overrides);
}

function sidecarFixtureSpec(platformTarget, sourceRoot, executablePath, overrides) {
  const executableSha256 = digestBuffer(readFileSync(join(sourceRoot, executablePath)));
  const executableTreeSha256 = digestFor(`${executablePath}\0${executableSha256}\0`);
  const licenseSha256 = digestBuffer(readFileSync(join(sourceRoot, "LICENSE.txt")));
  const archive = {
    platformTarget,
    url: APPROVED_SIDECAR.archives[platformTarget].url,
    sizeBytes: 123456,
    sha256: DIGEST_B,
  };
  writeFileSync(
    join(sourceRoot, "evidence", "sbom.cdx.json"),
    `${JSON.stringify({
      bomFormat: "CycloneDX",
      metadata: {
        component: {
          type: "application",
          name: "opencode-compatible",
          version: APPROVED_SIDECAR.upstream.version,
        },
      },
      components: [
        {
          type: "application",
          name: "opencode",
          version: APPROVED_SIDECAR.upstream.version,
          purl: `pkg:github/anomalyco/opencode@${APPROVED_SIDECAR.upstream.tag}`,
          licenses: [{ license: { id: "MIT" } }],
          hashes: [{ alg: "SHA-256", content: executableSha256 }],
          externalReferences: [
            {
              type: "distribution",
              url: archive.url,
              hashes: [{ alg: "SHA-256", content: archive.sha256 }],
            },
          ],
        },
      ],
    })}\n`,
  );
  const spec = {
    approvalSchemaVersion: 2,
    name: "opencode-compatible",
    kind: "coding-runtime",
    upstream: { ...APPROVED_SIDECAR.upstream },
    adapterCompatibility: { ...APPROVED_SIDECAR.adapterCompatibility },
    protocolSchema: { ...APPROVED_SIDECAR.protocolSchema, sha256: DIGEST_A },
    releaseApproval: {
      redistribution: {
        status: "approved",
        reviewReference: "https://github.com/oscharko-dev/Keiko/issues/2253",
      },
      subscriptionAuth: {
        status: "not-applicable",
        reviewReference: "https://github.com/oscharko-dev/Keiko/issues/2253",
      },
    },
    license: {
      spdxId: "MIT",
      url: APPROVED_SIDECAR.license.url,
      sha256: licenseSha256,
    },
    archive,
    platformTarget,
    sourceRoot,
    executablePath,
    licenseEvidencePath: "LICENSE.txt",
    sbomEvidencePath: "evidence/sbom.cdx.json",
    executableTreeAlgorithm: "keiko-directory-tree-sha256-v1",
    expectedExecutableTreeSha256: executableTreeSha256,
    expectedPayloadSha256: hashDirectoryTree(sourceRoot),
    ...overrides,
  };
  return spec;
}

function stageArgs(dir, platformTarget, nodeArchive, sidecarSpec) {
  return [
    "--target",
    platformTarget,
    "--node-archive",
    nodeArchive.path,
    "--node-sha256",
    nodeArchive.sha256,
    "--node-version",
    NODE_VERSION,
    "--commit-sha",
    COMMIT_SHA,
    "--release-id",
    "0",
    "--release-tag",
    ROOT_RELEASE_TAG,
    "--node-cache-dir",
    join(dir, "cache"),
    "--out-dir",
    join(dir, "out"),
    "--sidecar-runtime-spec",
    JSON.stringify(sidecarSpec),
  ];
}

describe("portable runtime target contract", () => {
  it("defines exactly the first-class portable release targets", () => {
    expect(
      PORTABLE_TARGETS.map((target) => ({
        assetName: target.assetName,
        platformTarget: target.platformTarget,
      })),
    ).toEqual([
      { assetName: "keiko-linux-x64.zip", platformTarget: "linux-x64" },
      { assetName: "keiko-windows-x64.zip", platformTarget: "windows-x64" },
      { assetName: "keiko-macos-arm64.zip", platformTarget: "macos-arm64" },
      { assetName: "keiko-macos-x64.zip", platformTarget: "macos-x64" },
    ]);
  });
});

describe("safeArchiveEntryPath", () => {
  it("accepts contained Keiko archive entries", () => {
    expect(safeArchiveEntryPath("Keiko/app/package.json")).toBe("Keiko/app/package.json");
  });

  it("rejects traversal, absolute, drive-relative, UNC, and wrong-root entries", () => {
    expect(safeArchiveEntryPath("../Keiko/app/package.json")).toBeUndefined();
    expect(safeArchiveEntryPath("/Keiko/app/package.json")).toBeUndefined();
    expect(safeArchiveEntryPath("C:Keiko/app/package.json")).toBeUndefined();
    expect(safeArchiveEntryPath("\\\\server\\share\\Keiko\\app")).toBeUndefined();
    expect(safeArchiveEntryPath("Other/app/package.json")).toBeUndefined();
  });
});

describe("verifySha256File", () => {
  it("passes for the expected file digest and rejects mismatches", async () => {
    const dir = tempDir();
    const path = join(dir, "node.zip");
    writeFileSync(path, "node-runtime");

    await expect(verifySha256File(path, digestFor("node-runtime"))).resolves.toBe(
      digestFor("node-runtime"),
    );
    await expect(verifySha256File(path, DIGEST_A)).rejects.toThrow("SHA-256 mismatch");
  });
});

describe("validatePortableManifest", () => {
  it("accepts only the closed Windows generation binding in schema 2", () => {
    const candidate = manifest();
    const fixture = JSON.parse(
      readFileSync("scripts/__tests__/fixtures/windows-generation-v2.json", "utf8"),
    );
    candidate.schemaVersion = fixture.schemaVersion;
    candidate.windowsGeneration = fixture.windowsGeneration;
    syncReviewedBinding(candidate);

    expect(candidate.provenance.windowsGeneration).toEqual(fixture.provenance.windowsGeneration);
    expect(candidate.releaseImpact.reviewedBinding.windowsGeneration).toEqual(
      fixture.releaseImpact.reviewedBinding.windowsGeneration,
    );
    expect(fixture.setupManifest.windowsGeneration).toEqual(candidate.windowsGeneration);

    expect(validatePortableManifest(candidate)).toEqual([]);

    for (const mutate of [
      (value) => {
        value.windowsGeneration.resourceRoot = `.portable/generations/${DIGEST_C}`;
      },
      (value) => {
        value.windowsGeneration.treeHashSchema = "KHA1";
      },
      (value) => {
        value.windowsGeneration.launcherPath = "launcher.exe";
      },
      (value) => {
        value.provenance.windowsGeneration.launcherSha256 = DIGEST_C;
      },
      (value) => {
        value.releaseImpact.reviewedBinding.windowsGeneration.extra = true;
      },
    ]) {
      const malformed = structuredClone(candidate);
      mutate(malformed);
      expect(validatePortableManifest(malformed).length).toBeGreaterThan(0);
    }

    const macos = structuredClone(candidate);
    setManifestTarget(macos, "macos-arm64");
    expect(validatePortableManifest(macos)).toContain("schemaVersion: must be 1");
    const legacy = manifest();
    expect(validatePortableManifest(legacy)).toEqual([]);
  });

  it("requires a complete setup-asset binding for published Windows manifests", () => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    const setupAsset = {
      assetId: 789,
      assetName: WINDOWS_PORTABLE_SETUP_ASSET_NAME,
      sha256: DIGEST_A,
      sizeBytes: 12_345,
    };
    const apiIdentity = { assetId: 456, releaseId: 123, setupAsset };
    candidate.release.releaseId = apiIdentity.releaseId;
    candidate.artifact.assetId = apiIdentity.assetId;
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = apiIdentity.releaseId;

    expect(validatePortablePublishedManifest(candidate, apiIdentity)).toContain(
      "releaseImpact.reviewedBinding.setupAsset: is required",
    );

    candidate.releaseImpact.reviewedBinding.setupAsset = setupAsset;
    expect(validatePortablePublishedManifest(candidate, apiIdentity)).toEqual([]);
    expect(
      validatePortablePublishedManifest(candidate, {
        assetId: apiIdentity.assetId,
        releaseId: apiIdentity.releaseId,
      }),
    ).toContain(
      "validation.apiIdentity.setupAsset: must be a verified GitHub setup asset snapshot",
    );

    const nonObject = structuredClone(candidate);
    nonObject.releaseImpact.reviewedBinding.setupAsset = [];
    expect(validatePortablePublishedManifest(nonObject, apiIdentity)).toContain(
      "releaseImpact.reviewedBinding.setupAsset: must be an object",
    );

    const extraField = structuredClone(candidate);
    extraField.releaseImpact.reviewedBinding.setupAsset.downloadUrl = "https://example.invalid";
    expect(validatePortablePublishedManifest(extraField, apiIdentity)).toContain(
      "releaseImpact.reviewedBinding.setupAsset.downloadUrl: is not allowed",
    );

    for (const [field, value, expected] of [
      ["assetId", 0, "assetId: must be greater than 0"],
      ["assetName", "wrong.exe", `assetName: must be ${WINDOWS_PORTABLE_SETUP_ASSET_NAME}`],
      ["sha256", "not-a-digest", "sha256: must be a SHA-256 digest"],
      ["sizeBytes", 0, "sizeBytes: must be greater than 0"],
    ]) {
      const malformed = structuredClone(candidate);
      malformed.releaseImpact.reviewedBinding.setupAsset[field] = value;
      expect(validatePortablePublishedManifest(malformed, apiIdentity).join("\n")).toContain(
        expected,
      );
    }

    const substituted = structuredClone(candidate);
    substituted.releaseImpact.reviewedBinding.setupAsset.assetId += 1;
    expect(validatePortablePublishedManifest(substituted, apiIdentity)).toContain(
      "releaseImpact.reviewedBinding.setupAsset: does not match the verified GitHub setup asset snapshot",
    );

    const macos = structuredClone(candidate);
    setManifestTarget(macos, "macos-arm64");
    setVerificationState(macos);
    macos.releaseImpact.reviewedBinding.setupAsset = setupAsset;
    expect(
      validatePortablePublishedManifest(macos, {
        assetId: apiIdentity.assetId,
        releaseId: apiIdentity.releaseId,
      }),
    ).toContain("releaseImpact.reviewedBinding.setupAsset: is supported only for Windows x64");
    expect(validatePortablePublishedManifest(macos, apiIdentity)).toContain(
      "validation.apiIdentity.setupAsset: is supported only for Windows x64",
    );
  });

  it("separates staging, unpublished candidate, and API-bound published identities", () => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    candidate.release.releaseId = 0;
    candidate.artifact.assetId = 0;
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 0;

    expect(validatePortableCandidateManifest(candidate)).toEqual([]);
    expect(validatePortablePublishedManifest(candidate, { assetId: 456, releaseId: 123 })).toEqual(
      expect.arrayContaining([
        "release.releaseId: must be greater than 0",
        "artifact.assetId: must be greater than 0",
      ]),
    );

    candidate.release.releaseId = 123;
    candidate.artifact.assetId = 456;
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 123;
    candidate.releaseImpact.reviewedBinding.setupAsset = {
      assetId: 789,
      assetName: WINDOWS_PORTABLE_SETUP_ASSET_NAME,
      sha256: DIGEST_A,
      sizeBytes: 12_345,
    };
    expect(validatePortableCandidateManifest(candidate).join("\n")).toContain(
      "artifact.assetId: must be 0 before GitHub Release upload",
    );
    expect(
      validatePortablePublishedManifest(candidate, {
        assetId: 456,
        releaseId: 123,
        setupAsset: candidate.releaseImpact.reviewedBinding.setupAsset,
      }),
    ).toEqual([]);
    expect(validatePortablePublishedManifest(candidate, undefined)).toContain(
      "validation.apiIdentity: must be a positive GitHub API snapshot",
    );
    expect(
      validatePortablePublishedManifest(candidate, { assetId: 999, releaseId: 123 }),
    ).toContain("artifact.assetId: does not match the GitHub API snapshot");

    setVerificationState(candidate, {
      verificationChecks: windowsVerificationChecks({
        publisherChainVerified: false,
        timestampVerified: false,
      }),
      verificationPolicy: "staging",
      verificationReasonCodes: ["staging-unverified"],
      verificationStatus: "unverified-staging",
    });
    candidate.sidecarRuntimes[0].signing = stagingSidecarSigning(portableTarget("windows-x64"));
    candidate.release.releaseId = 0;
    candidate.artifact.assetId = 0;
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 0;
    expect(validatePortableStagingManifest(candidate)).toEqual([]);
  });

  it.each([
    ["staging", "production", "verified-production"],
    ["candidate", "pull-request", "verified-non-production"],
    ["published", "pull-request", "verified-non-production"],
  ])("rejects %s manifests with %s/%s verification", (context, policy, status) => {
    const candidate = manifest();
    if (context === "staging") {
      candidate.release.releaseId = 0;
      candidate.artifact.assetId = 0;
    } else if (context === "candidate") {
      candidate.release.releaseId = 0;
      candidate.artifact.assetId = 0;
      setVerificationState(candidate, {
        verificationPolicy: policy,
        verificationReasonCodes: ["non-production-artifact"],
        verificationStatus: status,
      });
    } else {
      setVerificationState(candidate, {
        verificationPolicy: policy,
        verificationReasonCodes: ["non-production-artifact"],
        verificationStatus: status,
      });
    }
    syncReviewedBinding(candidate);
    if (context !== "published") candidate.releaseImpact.reviewedBinding.releaseId = 0;

    const failures =
      context === "staging"
        ? validatePortableStagingManifest(candidate)
        : context === "candidate"
          ? validatePortableCandidateManifest(candidate)
          : validatePortablePublishedManifest(candidate, { assetId: 456, releaseId: 123 });
    expect(failures.join("\n")).toContain(`verification must match ${context} lifecycle context`);
  });

  it.each(INVALID_LIFECYCLE_STATES)(
    "rejects invalid root lifecycle state %s/%s/%s",
    (context, policy, status) => {
      const candidate = manifest();
      candidate.security.verificationPolicy = policy;
      candidate.security.verificationStatus = status;
      syncReviewedBinding(candidate);

      expect(validatePortableManifest(candidate, { context }).join("\n")).toContain(
        `verification must match ${context} lifecycle context`,
      );
    },
  );

  it.each(INVALID_LIFECYCLE_STATES)(
    "rejects invalid sidecar lifecycle state %s/%s/%s",
    (context, policy, status) => {
      const candidate = manifest();
      addSidecarRuntime(candidate, "windows-x64");
      candidate.sidecarRuntimes[0].signing.verificationPolicy = policy;
      candidate.sidecarRuntimes[0].signing.verificationStatus = status;
      syncReviewedBinding(candidate);

      expect(validatePortableManifest(candidate, { context }).join("\n")).toContain(
        `sidecarRuntimes[0].signing.verificationStatus: verification must match ${context} lifecycle context`,
      );
    },
  );

  it("accepts a complete production manifest", () => {
    expect(validatePortableManifest(manifest())).toEqual([]);
  });

  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 2 ** 31 + 1])(
    "rejects an expanded archive size that the installed reader refuses: %s",
    (uncompressedSizeBytes) => {
      const candidate = manifest();
      candidate.artifact.uncompressedSizeBytes = uncompressedSizeBytes;
      expect(validatePortableManifest(candidate).join("\n")).toContain(
        "artifact.uncompressedSizeBytes",
      );
    },
  );

  it("accepts manifests with absent or empty sidecar runtimes", () => {
    expect(validatePortableManifest(manifest())).toEqual([]);
    const candidate = manifest();
    candidate.sidecarRuntimes = [];

    expect(validatePortableManifest(candidate)).toEqual([]);
  });

  it.each([
    ["missing", (candidate) => delete candidate.sidecarRuntimes],
    ["empty", (candidate) => (candidate.sidecarRuntimes = [])],
    ["multiple", (candidate) => candidate.sidecarRuntimes.push(sidecarRuntimeFor("windows-x64"))],
    ["wrong name", (candidate) => (candidate.sidecarRuntimes[0].name = "other-runtime")],
    ["wrong kind", (candidate) => (candidate.sidecarRuntimes[0].kind = "tool-runtime")],
  ])("rejects %s OpenCode runtime sets in every new artifact lifecycle", (_label, mutate) => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    mutate(candidate);
    syncReviewedBinding(candidate);

    const expected =
      "sidecarRuntimes: must contain exactly one approved OpenCode runtime for newly produced artifacts";
    expect(validatePortableStagingManifest(candidate)).toContain(expected);
    expect(validatePortableCandidateManifest(candidate)).toContain(expected);
    expect(
      validatePortablePublishedManifest(candidate, { assetId: 123456789, releaseId: 123456789 }),
    ).toContain(expected);
  });

  it("accepts generic sidecar runtime metadata for every portable target", () => {
    for (const platformTarget of ["linux-x64", "windows-x64", "macos-arm64", "macos-x64"]) {
      const candidate = manifest();
      setManifestTarget(candidate, platformTarget);
      setVerificationState(candidate);
      addSidecarRuntime(candidate, platformTarget);

      expect(validatePortableManifest(candidate)).toEqual([]);
    }
  });

  it("rejects sidecar platform drift, missing evidence, and production signing gaps", () => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "macos-arm64");
    delete candidate.sidecarRuntimes[0].licenseEvidence;
    candidate.sidecarRuntimes[0].signing.signatureVerified = false;

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("sidecarRuntimes[0].platformTarget: must match artifact");
    expect(failures).toContain("sidecarRuntimes[0].licenseEvidence: is required");
    expect(failures).toContain("sidecarRuntimes[0].signing.signatureVerified: must be true");
  });

  it("requires schema-v2 sidecar provenance and rejects the fictional protocol claim", () => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    candidate.sidecarRuntimes[0].adapterCompatibility.protocolVersion = "coding-sidecar-v1";
    delete candidate.sidecarRuntimes[0].protocolSchema.digestInput;
    candidate.sidecarRuntimes[0].releaseApproval.redistribution.status = "pending";

    const failures = validatePortableManifest(candidate);

    expect(failures).toContain(
      "sidecarRuntimes[0].adapterCompatibility.protocolVersion: is not allowed",
    );
    expect(failures).toContain("sidecarRuntimes[0].protocolSchema.digestInput: is required");
    expect(failures).toContain(
      "sidecarRuntimes[0].releaseApproval.redistribution.status: must be approved",
    );
  });

  it("requires exact lowercase shipped executable evidence for production sidecars", () => {
    const missing = manifest();
    addSidecarRuntime(missing, "windows-x64");
    delete missing.sidecarRuntimes[0].signing.shippedExecutableTreeSha256;
    expect(validatePortableCandidateManifest(missing)).toContain(
      "sidecarRuntimes[0].signing.shippedExecutableTreeSha256: is required",
    );

    const malformed = manifest();
    addSidecarRuntime(malformed, "windows-x64");
    malformed.sidecarRuntimes[0].signing.shippedExecutableSha256 = "A".repeat(64);
    expect(validatePortableCandidateManifest(malformed)).toContain(
      "sidecarRuntimes[0].signing.shippedExecutableSha256: must be a SHA-256 digest",
    );

    const unknown = manifest();
    addSidecarRuntime(unknown, "windows-x64");
    unknown.sidecarRuntimes[0].signing.nativeProof = true;
    expect(validatePortableCandidateManifest(unknown)).toContain(
      "sidecarRuntimes[0].signing.nativeProof: is not allowed",
    );
  });

  it("rejects sidecar runtimes without production signing metadata", () => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    delete candidate.sidecarRuntimes[0].signing;
    syncReviewedBinding(candidate);

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("sidecarRuntimes[0].signing: is required");
  });

  it.each([
    [
      "adapter-v1",
      (runtime) => {
        runtime.adapterCompatibility = { ...runtime.adapterCompatibility, adapterVersion: "1" };
      },
    ],
    [
      "foreign-host",
      (runtime) => {
        runtime.archive.url = runtime.archive.url.replace("opencode.ai", "example.com");
      },
    ],
    [
      "wrong-target",
      (runtime) => {
        runtime.archive.url = APPROVED_SIDECAR.archives["linux-x64"].url;
      },
    ],
    [
      "query",
      (runtime) => {
        runtime.archive.url += "?download=1";
      },
    ],
    [
      "path-traversal",
      (runtime) => {
        runtime.upstream = { ...runtime.upstream, version: "../2.0.10", tag: "v../2.0.10" };
        runtime.archive.url = "https://opencode.ai/files/bin/../2.0.10/opencode-windows-x64.zip";
      },
    ],
    [
      "tag-drift",
      (runtime) => {
        runtime.upstream = { ...runtime.upstream, tag: "v2.0.0" };
      },
    ],
  ])("rejects an invalid OpenCode V2 manifest identity: %s", (_name, mutate) => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    expect(validatePortableManifest(candidate)).toEqual([]);
    mutate(candidate.sidecarRuntimes[0]);
    syncReviewedBinding(candidate);
    expect(
      validatePortableManifest(candidate).some((failure) =>
        failure.startsWith("sidecarRuntimes[0]."),
      ),
    ).toBe(true);
  });

  it("rejects sidecar path traversal and release-impact binding drift", () => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64", {
      executablePath: "../opencode.cmd",
    });
    candidate.releaseImpact.reviewedBinding.sidecarRuntimes[0].payloadSha256 = DIGEST_A;

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("sidecarRuntimes[0].executablePath");
    expect(failures).toContain("releaseImpact.reviewedBinding.sidecarRuntimes");
  });

  it("rejects sidecar metadata that carries private or forbidden payload references", () => {
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    candidate.sidecarRuntimes[0].upstream.name = "/Users/customer/opencode";
    candidate.sidecarRuntimes[0].sbomEvidence.path =
      "runtime/sidecars/opencode-compatible/.keiko/sbom.cdx.json";
    syncReviewedBinding(candidate);

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("sidecarRuntimes[0].upstream.name");
    expect(failures).toContain("contains forbidden payload reference .keiko");
  });

  it("rejects target and asset mismatches", () => {
    const candidate = manifest();
    candidate.artifact.platformTarget = "macos-arm64";

    expect(validatePortableManifest(candidate).join("\n")).toContain(
      "artifact.assetName: must be keiko-macos-arm64.zip",
    );
  });

  it("rejects secrets, private paths, credential URLs, and state payload references", () => {
    const candidate = manifest();
    candidate.evidence.checksumsPath = "\\\\server\\share\\SHA256SUMS.txt";
    candidate.evidence.sbomPath = "https://user:pass@example.com/sbom.json";
    candidate.releaseImpact.entryId = "/private/var/folders/customer/capsules.db";

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("evidence.checksumsPath: must be a relative contained path");
    expect(failures).toContain("evidence.sbomPath: must be a relative contained path");
    expect(failures).toContain("releaseImpact.entryId: contains secret-like or private-path text");
    expect(failures).toContain("releaseImpact.entryId: contains forbidden payload reference");
  });

  it("rejects raw log and package-manager output fields", () => {
    const candidate = manifest();
    candidate.evidence.rawLogsPath = "logs/session.log";
    candidate.releaseImpact.packageManagerOutput = "npm ERR! raw install output";

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("evidence.rawLogsPath: uses a forbidden manifest key");
    expect(failures).toContain("releaseImpact.packageManagerOutput: uses a forbidden manifest key");
  });

  it("accepts public catalog store descriptions while rejecting private data in that catalog", () => {
    const candidate = manifest();
    candidate.releaseImpact.catalog = {
      schemaVersion: 1,
      entries: [
        {
          id: "public-local-knowledge-update",
          affectedStateStores: ["local-knowledge", "task-workspaces"],
          releaseNoteBullets: ["Updates the documented keiko.config.json settings."],
        },
      ],
    };
    expect(validatePortableManifest(candidate)).toEqual([]);
    const entry = candidate.releaseImpact.catalog.entries[0];
    for (const value of [
      "sk-testCredential123456789",
      "/Users/customer/private.json",
      ".keiko/provider-credentials.vault",
      "config/provider-credentials.vault",
      "config\\provider-credentials.vault",
      "config/provider-credentials.vault,",
      "(config\\provider-credentials.vault).",
      "config/provider-credentials.vault-backup",
      "https://user:pass@example.com/config",
    ]) {
      entry.releaseNoteBullets = [value];
      expect(validatePortableManifest(candidate).join("\n")).toMatch(
        /contains (?:secret-like|forbidden)/u,
      );
    }
    entry.releaseNoteBullets = [];
    entry.rawPayload = "local-knowledge";
    expect(validatePortableManifest(candidate).join("\n")).toContain("forbidden payload reference");
  });

  it("rejects rollback eligibility and unverified platform signatures", () => {
    const candidate = manifest();
    candidate.updateEligibility.rollbackSupported = true;
    setVerificationState(candidate, {
      verificationChecks: windowsVerificationChecks({ publisherChainVerified: false }),
      verificationReasonCodes: ["windows-publisher-chain-unverified"],
      verificationStatus: "verification-failed",
    });

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("updateEligibility.rollbackSupported: must be false");
    expect(failures).toContain("security.signatureVerified: must be true");
    expect(failures).toContain("platformSignatureLocallyVerified");
  });

  it("accepts unsigned manifests only in explicit unverified staging mode", () => {
    const candidate = manifest();
    setVerificationState(candidate, {
      verificationChecks: windowsVerificationChecks({
        publisherChainVerified: false,
        timestampVerified: false,
      }),
      verificationPolicy: "staging",
      verificationReasonCodes: ["staging-unverified"],
      verificationStatus: "unverified-staging",
    });
    addSidecarRuntime(candidate, "windows-x64", {
      signing: stagingSidecarSigning(portableTarget("windows-x64")),
    });

    expect(validatePortableManifest(candidate).join("\n")).toContain(
      "security.signatureVerified: must be true",
    );
    candidate.release.releaseId = 0;
    candidate.artifact.assetId = 0;
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 0;
    expect(validatePortableStagingManifest(candidate)).toEqual([]);
  });

  it("reserves missing release asset ids for explicit unverified staging mode", () => {
    const candidate = manifest();
    candidate.artifact.assetId = 0;
    setVerificationState(candidate, {
      verificationChecks: windowsVerificationChecks({
        publisherChainVerified: false,
        timestampVerified: false,
      }),
      verificationPolicy: "staging",
      verificationReasonCodes: ["staging-unverified"],
      verificationStatus: "unverified-staging",
    });
    addSidecarRuntime(candidate, "windows-x64", {
      signing: stagingSidecarSigning(portableTarget("windows-x64")),
    });

    expect(validatePortableManifest(candidate).join("\n")).toContain(
      "artifact.assetId: must be greater than 0",
    );
    candidate.release.releaseId = 0;
    syncReviewedBinding(candidate);
    candidate.releaseImpact.reviewedBinding.releaseId = 0;
    expect(validatePortableStagingManifest(candidate)).toEqual([]);
  });

  // SIBLINGS, NOT EDITS: the two pins above keep their assertions verbatim; the evaluation lane
  // gets its own copies so a future change cannot satisfy one lane by loosening the other.
  it("accepts unsigned manifests in the explicitly declared evaluation lane", () => {
    const candidate = evaluationManifest();

    expect(validatePortableManifest(candidate).join("\n")).toContain(
      "security.signatureVerified: must be true",
    );
    expect(validatePortableEvaluationManifest(candidate)).toEqual([]);
  });

  it("reserves missing release asset ids for the evaluation lane too", () => {
    const candidate = evaluationManifest();

    expect(validatePortableManifest(candidate).join("\n")).toContain(
      "artifact.assetId: must be greater than 0",
    );
    expect(validatePortableEvaluationManifest(candidate)).toEqual([]);
  });

  /**
   * THE PIN THAT PREVENTS THE "REUSE THE NON-PRODUCTION LANE" MISTAKE. Before this change,
   * `validateShippedExecutableEvidence` returned early for every policy that is not production, so
   * a new lane would have written those three fields and never checked them while the server still
   * demanded them — a lane that validates in CI and fails at activation.
   */
  it.each([
    ["shippedExecutableSha256", (signing) => delete signing.shippedExecutableSha256],
    ["shippedExecutableTreeSha256", (signing) => delete signing.shippedExecutableTreeSha256],
    ["shippedExecutableTreeAlgorithm", (signing) => delete signing.shippedExecutableTreeAlgorithm],
  ])("requires sidecar %s in the evaluation lane", (field, mutate) => {
    const candidate = evaluationManifest();
    mutate(candidate.sidecarRuntimes[0].signing);
    syncReviewedBinding(candidate);

    expect(validatePortableEvaluationManifest(candidate).join("\n")).toContain(
      `sidecarRuntimes[0].signing.${field}`,
    );
  });

  it.each([
    ["shippedExecutableSha256", "not-a-digest"],
    ["shippedExecutableTreeSha256", "0".repeat(63)],
  ])("rejects a non-digest sidecar %s in the evaluation lane", (field, value) => {
    const candidate = evaluationManifest();
    candidate.sidecarRuntimes[0].signing[field] = value;
    syncReviewedBinding(candidate);

    expect(validatePortableEvaluationManifest(candidate).join("\n")).toContain(
      `sidecarRuntimes[0].signing.${field}`,
    );
  });

  // `verified === false` is ASSERTED on the evaluation lane, never merely skipped. The SCHEMA
  // answers "does this manifest claim a verified platform signature?"; a Windows manifest with one
  // of its two checks asserted and signatureVerified false is schema-consistent and is refused one
  // layer up, by the RUNTIME lane predicate that requires every platform boolean present AND false
  // (pinned in packages/keiko-server/src/coding-runtime/portableRuntimeLane.test.ts).
  it.each([
    [
      "root security claims a verified platform signature",
      (candidate) => {
        candidate.security.signatureVerified = true;
        candidate.security.verificationChecks = windowsVerificationChecks();
      },
    ],
    [
      "root security declares both asserted Windows platform checks",
      (candidate) => {
        candidate.security.verificationChecks = windowsVerificationChecks();
      },
    ],
    [
      "the sidecar signing block claims a verified signature",
      (candidate) => {
        candidate.sidecarRuntimes[0].signing.signatureVerified = true;
      },
    ],
    [
      "a native helper claims a verified signature",
      (candidate) => {
        candidate.nativeHelpers[0].signing.signatureVerified = true;
      },
    ],
    [
      "a native helper claims the production status",
      (candidate) => {
        candidate.nativeHelpers[0].signing.verificationStatus = "verified-production";
      },
    ],
    [
      "the sidecar omits an evaluation reason code",
      (candidate) => {
        candidate.sidecarRuntimes[0].signing.verificationReasonCodes = ["evaluation-artifact"];
      },
    ],
  ])("rejects an evaluation manifest where %s", (_name, mutate) => {
    const candidate = evaluationManifest();
    mutate(candidate);
    syncReviewedBinding(candidate);

    expect(validatePortableEvaluationManifest(candidate)).not.toEqual([]);
  });

  it.each(["developer-id-app-resource-seal", "authenticode-attestor", "unverified-staging"])(
    "rejects the %s trust anchor on an evaluation manifest",
    (trustAnchor) => {
      const candidate = evaluationManifest();
      candidate.runtimeActivation.trustAnchor = trustAnchor;

      expect(validatePortableEvaluationManifest(candidate).join("\n")).toContain(
        "runtimeActivation.trustAnchor: must be evaluation-unqualified",
      );
    },
  );

  it("keeps the evaluation lane isolated from every other lifecycle validator", () => {
    const candidate = evaluationManifest();

    expect(validatePortableStagingManifest(candidate)).not.toEqual([]);
    expect(validatePortableCandidateManifest(candidate)).not.toEqual([]);
    expect(
      validatePortablePublishedManifest(candidate, { assetId: 456, releaseId: 123 }),
    ).not.toEqual([]);
    // ...and the staging lane is equally isolated from the evaluation validator.
    const staging = manifest();
    setVerificationState(staging, {
      verificationChecks: windowsVerificationChecks({
        publisherChainVerified: false,
        timestampVerified: false,
      }),
      verificationPolicy: "staging",
      verificationReasonCodes: ["staging-unverified"],
      verificationStatus: "unverified-staging",
    });
    expect(validatePortableEvaluationManifest(staging)).not.toEqual([]);
  });

  it("routes a staged manifest to the validator for the lane it declares", () => {
    const evaluation = evaluationManifest();
    expect(portableManifestValidationFailuresForDeclaredLane(evaluation)).toEqual([]);
    expect(portableManifestValidationFailuresForDeclaredLane(evaluation)).toEqual(
      validatePortableEvaluationManifest(evaluation),
    );
    // A production declaration keeps routing to the candidate validator, verbatim.
    const production = manifest();
    expect(portableManifestValidationFailuresForDeclaredLane(production)).toEqual(
      validatePortableCandidateManifest(production),
    );
    const staging = manifest();
    setVerificationState(staging, {
      verificationChecks: windowsVerificationChecks({
        publisherChainVerified: false,
        timestampVerified: false,
      }),
      verificationPolicy: "staging",
      verificationReasonCodes: ["staging-unverified"],
      verificationStatus: "unverified-staging",
    });
    expect(portableManifestValidationFailuresForDeclaredLane(staging)).toEqual(
      validatePortableStagingManifest(staging),
    );
    // An undeclared or unsupported lane fails closed with a named failure instead of defaulting.
    expect(portableManifestValidationFailuresForDeclaredLane({}).join("\n")).toContain(
      "declares no stageable lifecycle lane",
    );
    const nonProduction = manifest();
    nonProduction.security.verificationPolicy = "pull-request";
    expect(portableManifestValidationFailuresForDeclaredLane(nonProduction).join("\n")).toContain(
      "declares no stageable lifecycle lane",
    );
  });

  it("requires explicit verification policy metadata for production manifests", () => {
    const candidate = manifest();
    delete candidate.security.verificationPolicy;

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("security.verificationPolicy: is required");
  });

  it("requires equal macOS verification checks for both macOS targets", () => {
    for (const platformTarget of ["macos-arm64", "macos-x64"]) {
      const candidate = manifest();
      setManifestTarget(candidate, platformTarget);
      setVerificationState(candidate, {
        verificationChecks: macVerificationChecks({ stapleVerified: false }),
        verificationReasonCodes: ["macos-staple-unverified"],
        verificationStatus: "verification-failed",
      });

      const failures = validatePortableManifest(candidate).join("\n");
      expect(failures).toContain(
        "updateEligibility.requiredPredicates.platformSignatureLocallyVerified",
      );
    }
  });

  it("rejects reviewed binding drift from the manifest", () => {
    const candidate = manifest();
    candidate.releaseImpact.reviewedBinding.releaseId = 999;
    candidate.releaseImpact.reviewedBinding.checksumsPath = "evidence/other.txt";
    candidate.releaseImpact.reviewedBinding.signatureKind = "bogus";

    const failures = validatePortableManifest(candidate).join("\n");
    expect(failures).toContain("releaseImpact.reviewedBinding.releaseId");
    expect(failures).toContain("releaseImpact.reviewedBinding.checksumsPath");
    expect(failures).toContain("releaseImpact.reviewedBinding.signatureKind");
  });
});

describe("validatePortableReleaseSet", () => {
  function candidateSet() {
    return PORTABLE_TARGETS.map((target) => {
      const candidate = manifest();
      setManifestTarget(candidate, target.platformTarget);
      setVerificationState(candidate);
      addSidecarRuntime(candidate, target.platformTarget);
      candidate.release.releaseId = 0;
      candidate.artifact.assetId = 0;
      syncReviewedBinding(candidate);
      candidate.releaseImpact.reviewedBinding.releaseId = 0;
      return candidate;
    });
  }

  const expected = {
    commitSha: COMMIT_SHA,
    releaseTag: ROOT_RELEASE_TAG,
    runAttempt: 1,
    runId: 123456789,
    version: ROOT_PACKAGE_VERSION,
  };

  it("accepts exactly the four canonical verified candidates", () => {
    expect(validatePortableReleaseSet(candidateSet(), expected)).toEqual([]);
  });

  function stableLaneSet() {
    return candidateSet().map((candidate, index) => {
      const target = PORTABLE_TARGETS[index];
      if (target.nodePlatform !== "linux") return assemblerCandidate(target, true);
      applyReleaseBuildEligibility(candidate);
      syncReviewedBinding(candidate);
      return candidate;
    });
  }

  it("assembles targets whose root package tarballs were packed on their own runners", () => {
    // Each native runner builds and packs the root package itself, so the tarball digest is
    // per-target provenance. These are the four digests of the v1.0.0 tag run 34813644666
    // (2026-09-14); assembling its real artifacts failed on them with "portable targets do not
    // share one release identity", while the fixture above gave every target the same digest.
    const packedOnItsRunner = {
      "linux-x64": "c72d75879208c5b2a67357e531acbfa93aceb6c5df94bd54c858b3ae85b0f43c",
      "macos-arm64": "3b55da3334c9425f1ca44be01fde6bc32c674db288acfa8f379bc5ed15c00056",
      "macos-x64": "5e4ffd2b27db2f7a91875a3924136f40dba0a436b69ace05f86127255444e89a",
      "windows-x64": "ca9282ba40667a7a194a5463aacea60d6bb3f4af323e688924a9377dbcce8c1e",
    };
    const set = stableLaneSet();
    for (const candidate of set) {
      candidate.provenance.rootPackageTarballSha256 =
        packedOnItsRunner[candidate.artifact.platformTarget];
    }

    expect(validatePortableReleaseSet(set, expected)).toEqual([]);
  });

  it("accepts the stable lanes: a production Linux target beside release-trust candidates", () => {
    // Before, the release identity demanded one shared security state, so this set - the only
    // shape a stable-tag run produces - could never assemble.
    expect(validatePortableReleaseSet(stableLaneSet(), expected)).toEqual([]);
  });

  it.each([
    [
      "the release-impact entry",
      (candidate) => {
        candidate.releaseImpact.entryId = "2026-01-01-another-release";
      },
    ],
    [
      "a lane-independent update predicate",
      (candidate) => {
        candidate.updateEligibility.stableOnly = false;
      },
    ],
  ])("still binds every stable lane to one release identity through %s", (_label, mutate) => {
    const set = stableLaneSet();
    mutate(set[1]);

    expect(validatePortableReleaseSet(set, expected).join("\n")).toContain(
      "portable targets do not share one release identity",
    );
  });

  it("holds every non-Linux target to the production or release-trust lane", () => {
    const set = candidateSet();
    setVerificationState(set[1], {
      verificationPolicy: "pull-request",
      verificationReasonCodes: ["non-production-artifact"],
      verificationStatus: "verified-non-production",
    });

    expect(validatePortableReleaseSet(set, expected).join("\n")).toContain(
      "windows-x64.security.verificationPolicy must be production or evaluation in a stable release (pull-request)",
    );
  });

  it("rejects a verified non-production target during assembly qualification", () => {
    const set = candidateSet();
    setVerificationState(set[0], {
      verificationPolicy: "pull-request",
      verificationReasonCodes: ["non-production-artifact"],
      verificationStatus: "verified-non-production",
    });

    expect(validatePortableReleaseSet(set, expected).join("\n")).toContain(
      "verification must match candidate lifecycle context",
    );
  });

  it.each([
    ["missing", (set) => set.slice(1), "exactly four"],
    ["extra", (set) => [...set, manifest()], "exactly four"],
    ["duplicate", (set) => [...set.slice(0, 2), set[0]], "duplicate portable target"],
    [
      "case collision",
      (set) => {
        set[0].artifact.platformTarget = "Windows-X64";
        return set;
      },
      "unsupported or relabelled",
    ],
    [
      "relabelled",
      (set) => {
        set[0].artifact.platformTarget = "solaris-x64";
        return set;
      },
      "unsupported or relabelled",
    ],
    [
      "architecture drift",
      (set) => {
        set[3].runtime.nodeArchitecture = "arm64";
        return set;
      },
      "runtime.nodeArchitecture",
    ],
    [
      "SHA drift",
      (set) => {
        set[2].release.commitSha = "f".repeat(40);
        return set;
      },
      "release.commitSha",
    ],
    [
      "version drift",
      (set) => {
        set[2].product.packageVersion = "9.9.9";
        return set;
      },
      "product.packageVersion",
    ],
    [
      "tag drift",
      (set) => {
        set[2].release.releaseTag = "v9.9.9";
        return set;
      },
      "release.releaseTag",
    ],
    [
      "run id drift",
      (set) => {
        set[2].provenance.buildWorkflowRunId = 222;
        return set;
      },
      "buildWorkflowRunId",
    ],
    [
      "run drift",
      (set) => {
        set[2].provenance.buildWorkflowAttempt = 2;
        return set;
      },
      "buildWorkflowAttempt",
    ],
  ])("rejects %s target sets", (_name, mutate, message) => {
    expect(validatePortableReleaseSet(mutate(candidateSet()), expected).join("\n")).toContain(
      message,
    );
  });
});

describe("portable qualification producers", () => {
  it("keeps the macOS producer able to read the activation manifest it is handed", () => {
    // runtimeActivationManifest always emits nativeAddons (#3455). The macOS producer's exactKeys
    // list predates it, so it refused every real activation manifest.
    const macos = readFileSync("scripts/qualify-macos-runtime-release.mjs", "utf8");
    const emitted = Object.keys(
      runtimeActivationManifest(setManifestTargetCopy("macos-arm64")),
    ).sort();
    const declared = macos
      .slice(macos.indexOf("function activationIdentityIsValid"))
      .match(/exactKeys\(activation, \[([\s\S]*?)\]\)/u)[1]
      .match(/"([a-zA-Z]+)"/gu)
      .map((key) => key.replaceAll('"', ""))
      .sort();
    expect(declared).toEqual(emitted);
  });
});

describe("portable qualification producers and the pinned tool section", () => {
  it("emits the tool section into the activation manifest only for a manifest that carries tools", () => {
    // Complements the pin above, which fixes the closed key set for a manifest without tools. The
    // section is the single optional key a producer accepts, so its name is pinned here too.
    const candidate = setManifestTargetCopy("macos-arm64");
    const closedKeys = Object.keys(runtimeActivationManifest(candidate)).sort();
    const withTools = Object.keys(runtimeActivationManifest(withRipgrepTool(candidate))).sort();
    expect(withTools).toEqual([...closedKeys, "nativeTools"].sort());
    for (const producer of ["macos", "windows"]) {
      const source = readFileSync(`scripts/qualify-${producer}-runtime-release.mjs`, "utf8");
      expect(source).toContain('key !== "nativeTools"');
    }
  });
});

function setManifestTargetCopy(platformTarget) {
  const candidate = manifest();
  setManifestTarget(candidate, platformTarget);
  setVerificationState(candidate);
  return candidate;
}

describe("assemblePortableReleaseAssets bounds", () => {
  const args = (bundleRoot) => [
    "--bundle-root",
    bundleRoot,
    "--commit-sha",
    COMMIT_SHA,
    "--release-tag",
    ROOT_RELEASE_TAG,
    "--run-attempt",
    "1",
    "--run-id",
    "123456789",
    "--version",
    ROOT_PACKAGE_VERSION,
  ];

  it("assembles a valid ZIP larger than the evidence limit", async () => {
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot, true);

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).resolves.toMatchObject({
      schemaVersion: 1,
    });
    const bundle = JSON.parse(readFileSync(join(bundleRoot, "portable-assets.json"), "utf8"));
    const copiedSetup = readFileSync(
      join(bundleRoot, "artifacts", "windows-x64", WINDOWS_PORTABLE_SETUP_ASSET_NAME),
    );
    const windows = bundle.artifacts.find((artifact) => artifact.platformTarget === "windows-x64");
    expect(windows).toMatchObject({
      platformTarget: "windows-x64",
      setupPath: `artifacts/windows-x64/${WINDOWS_PORTABLE_SETUP_ASSET_NAME}`,
      setupSha256: createHash("sha256").update(copiedSetup).digest("hex"),
      setupSizeBytes: copiedSetup.length,
    });
  });

  it("emits a compact publisher bundle without the staged runtime payloads", async () => {
    const stagingContainer = tempDir();
    const bundleRoot = tempDir();
    writeAssemblerFixture(stagingContainer, false, undefined, false, true);
    const stagesRoot = join(stagingContainer, "artifacts");

    await assemblePortableReleaseAssets([...args(bundleRoot), "--stages-root", stagesRoot]);

    for (const target of PORTABLE_TARGETS) {
      const finalRoot = join(bundleRoot, "artifacts", target.platformTarget);
      expect(existsSync(join(finalRoot, target.assetName))).toBe(true);
      expect(existsSync(join(finalRoot, "manifest", "portable-manifest.json"))).toBe(true);
      const resourceRoot =
        target.nodePlatform === "darwin"
          ? join(finalRoot, "payload", "Keiko", "Keiko.app", "Contents", "Resources")
          : join(finalRoot, "payload", "Keiko");
      expect(existsSync(join(resourceRoot, "runtime", "sidecars", "opencode-compatible"))).toBe(
        true,
      );
      expect(existsSync(join(resourceRoot, "runtime", "native"))).toBe(false);
      expect(
        existsSync(join(stagesRoot, `portable-stage-${target.platformTarget}`, "payload")),
      ).toBe(true);
    }
    expect(existsSync(join(bundleRoot, "artifacts", "portable-stage-linux-x64"))).toBe(false);
  });

  it("assembles evaluation helpers under the manifest-level trust policy", async () => {
    // The stable lanes as a stable-tag run produces them: the three release-trust candidates carry
    // the evaluation helpers this pins, and Linux is the production-signed target. An all-evaluation
    // set is no longer a stable release - see the Linux lane test below.
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot, false, undefined, false, true);

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).resolves.toMatchObject({
      schemaVersion: 1,
    });
  });

  const linuxStage = (bundleRoot) => join(bundleRoot, "artifacts", "portable-stage-linux-x64");
  const readStagedManifest = (stageRoot) =>
    JSON.parse(readFileSync(join(stageRoot, "manifest", "portable-manifest.json"), "utf8"));
  const writeStagedManifest = (stageRoot, value) =>
    writeFileSync(
      join(stageRoot, "manifest", "portable-manifest.json"),
      `${JSON.stringify(value, null, 2)}\n`,
    );

  it("refuses a stable release whose Linux target is only a release-trust candidate", async () => {
    // The runtime qualification evidence is asserted for non-evaluation artifacts only, so a Linux
    // release-trust candidate would ship without it. It passed before, as an all-evaluation set.
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot, false, undefined, true);

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).rejects.toThrow(
      "linux-x64.security.verificationPolicy must be production in a stable release (evaluation)",
    );
  });

  it.each([
    ["without the step Node.js", (staged) => staged.nativeTools.pop()],
    [
      "without any tool",
      (staged) => {
        delete staged.nativeTools;
        delete staged.releaseImpact.reviewedBinding.nativeTools;
      },
    ],
  ])("refuses a windows-x64 handoff %s", async (_name, mutate) => {
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot);
    const stageRoot = join(bundleRoot, "artifacts", "portable-stage-windows-x64");
    const staged = readStagedManifest(stageRoot);
    mutate(staged);
    syncReviewedBinding(staged);
    writeStagedManifest(stageRoot, staged);

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).rejects.toThrow(
      "windows-x64 native tool set is incomplete",
    );
  });

  it("fails closed when a production Linux target carries no qualification binding", async () => {
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot, false, undefined, false, true);
    const stageRoot = linuxStage(bundleRoot);
    const staged = readStagedManifest(stageRoot);
    delete staged.runtimeQualification;
    writeStagedManifest(stageRoot, staged);

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).rejects.toThrow(
      "linux-x64 production artifact carries no runtime qualification binding",
    );
  });

  it("rejects a production Linux receipt that restates an older receipt shape", async () => {
    // The consumer used to hold a schemaVersion 1 copy of this receipt while the producer emitted
    // schemaVersion 2 with runtimeComponents. Rebind the digest so only the shape is wrong.
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot, false, undefined, false, true);
    const stageRoot = linuxStage(bundleRoot);
    const receiptPath = join(
      stageRoot,
      "payload",
      "Keiko",
      ".portable",
      "runtime-qualification.json",
    );
    const { runtimeComponents, ...stale } = JSON.parse(readFileSync(receiptPath, "utf8"));
    expect(runtimeComponents.length).toBeGreaterThan(0);
    const staleBytes = `${JSON.stringify({ ...stale, schemaVersion: 1 }, null, 2)}\n`;
    writeFileSync(receiptPath, staleBytes);
    const staged = readStagedManifest(stageRoot);
    staged.runtimeQualification.sha256 = digestFor(staleBytes);
    staged.releaseImpact.reviewedBinding.runtimeQualification.sha256 = digestFor(staleBytes);
    writeStagedManifest(stageRoot, staged);

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).rejects.toThrow(
      "linux-x64 runtime qualification binding is invalid",
    );
  });

  it("fails closed when a production Windows target carries no attestation binding", async () => {
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot);
    const stageRoot = join(bundleRoot, "artifacts", "portable-stage-windows-x64");
    const staged = readStagedManifest(stageRoot);
    delete staged.runtimeAttestation;
    writeStagedManifest(stageRoot, staged);

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).rejects.toThrow(
      "windows-x64 production artifact carries no runtime attestation binding",
    );
  });

  it("records setup metadata from the copied companion bytes", async () => {
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot);
    const stagedSetup = join(
      bundleRoot,
      "artifacts",
      "portable-stage-windows-x64",
      WINDOWS_PORTABLE_SETUP_ASSET_NAME,
    );
    const copiedBytes = portableExecutable(42);
    const mutatedSourceBytes = portableExecutable(43);

    const bundle = await assemblePortableReleaseAssets(args(bundleRoot), {
      afterTargetCopy: ({ sourceRoot, target }) => {
        if (target.platformTarget === "windows-x64") {
          writeFileSync(join(sourceRoot, WINDOWS_PORTABLE_SETUP_ASSET_NAME), mutatedSourceBytes);
        }
      },
    });

    expect(readFileSync(stagedSetup)).toEqual(mutatedSourceBytes);
    const windows = bundle.artifacts.find((artifact) => artifact.platformTarget === "windows-x64");
    expect(windows).toMatchObject({
      setupSha256: createHash("sha256").update(copiedBytes).digest("hex"),
      setupSizeBytes: copiedBytes.length,
    });
  });

  it("rejects a Windows setup companion whose bytes are not a PE file", async () => {
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot);
    writeFileSync(
      join(
        bundleRoot,
        "artifacts",
        "portable-stage-windows-x64",
        WINDOWS_PORTABLE_SETUP_ASSET_NAME,
      ),
      "not a PE file",
    );

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).rejects.toThrow(
      "windows-x64 setup companion must be a PE file",
    );
  });

  it("rejects evidence larger than 16 MiB", async () => {
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot);
    truncateSync(
      join(
        bundleRoot,
        "artifacts",
        "portable-stage-windows-x64",
        "evidence",
        "third-party-notices.txt",
      ),
      16 * 1024 * 1024 + 1,
    );

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).rejects.toThrow(
      "license evidence has an invalid bounded size",
    );
  });

  it.each(["license", "sbom"])("rejects unsafe sidecar %s evidence", async (kind) => {
    const bundleRoot = tempDir();
    writeAssemblerFixture(bundleRoot, false, kind);

    await expect(assemblePortableReleaseAssets(args(bundleRoot))).rejects.toThrow(
      "sidecar evidence contains forbidden metadata",
    );
  });
});

describe("portable runtime package scripts", () => {
  it("wires manifest checks into package and publish gates", () => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));

    expect(scripts["check:portable-manifest"]).toContain("check-portable-runtime-manifest.mjs");
    expect(scripts["portable:stage"]).toContain("stage-portable-runtime.mjs");
    expect(scripts["portable:verify-signing"]).toContain("verify-portable-runtime-signing.mjs");
    for (const scriptName of ["prepack", "prepublishOnly"]) {
      const script = scripts[scriptName];
      expect(script.indexOf("npm run check:publish-manifests")).toBeLessThan(
        script.indexOf("npm run check:portable-manifest"),
      );
      expect(script.indexOf("npm run check:portable-manifest")).toBeLessThan(
        script.indexOf("npm run check:release-impact"),
      );
    }
  });

  it("packs the prepared package surface without recursively running lifecycle scripts", () => {
    const source = readFileSync("scripts/stage-portable-runtime.mjs", "utf8");

    expect(source).toContain('"--ignore-scripts"');
    expect(source).toContain('"--pack-destination"');
    expect(source).toContain('["run", "check:package-surface"]');
    expect(
      source.indexOf("(hooks.preparePackageSurface ?? preparePackageSurface)();"),
    ).toBeLessThan(source.indexOf("const tarball = packRoot(dirname(paths.extractRoot));"));
    expect(source).toContain("await assemblePortableStage(options);");
    expect(source).not.toContain('["install"');
  });

  it("seals the macOS bundle after the activation manifest and verifies it after the final write", () => {
    // Ordering is the whole guarantee: a seal created before the activation write ships a bundle
    // whose seal does not cover the manifest, and a shipped ZIP created before the seal ships the
    // beta.0 "damaged" bundle again. The final platform verification must stay the last
    // payload-affecting step so any later mutation fails staging instead of the customer journey.
    const source = readFileSync("scripts/stage-portable-runtime.mjs", "utf8");
    const firstActivationWrite = source.indexOf(
      "const firstActivation = writeRuntimeActivationManifest(",
    );
    const seal = source.indexOf("sealMacosAppBundle(target, paths.payloadRoot, hooks);");
    const shippedArchive = source.indexOf(
      "const manifestInput = await manifestInputFor(options, target, paths, tarball, staged);",
    );
    const finalActivationWrite = source.indexOf(
      "const finalActivation = writeRuntimeActivationManifest(",
    );
    const sealVerification = source.indexOf(
      "verifyMacosAppBundleSeal(target, paths.payloadRoot, hooks);",
    );

    expect(firstActivationWrite).toBeGreaterThan(-1);
    expect(firstActivationWrite).toBeLessThan(seal);
    expect(seal).toBeLessThan(shippedArchive);
    expect(shippedArchive).toBeLessThan(finalActivationWrite);
    expect(finalActivationWrite).toBeLessThan(sealVerification);
    expect(source).toContain(
      'fail("runtime activation manifest changed after the app bundle was sealed");',
    );
    expect(source).toContain('run("/usr/bin/codesign", ["--force", "--sign", "-", appRoot]);');
    expect(source).toContain(
      'run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appRoot]);',
    );
    // Nested code signs before the outer seal (inside-out): x86_64 Mach-Os are NOT linker-signed,
    // and codesign refuses to seal a bundle over unsigned subcomponents (measured on
    // macos-15-intel). The order below is what makes the seal possible on Intel at all.
    const systemExtensionSign = source.indexOf(
      "SystemExtensions",
      source.indexOf("function sealMacosAppBundle"),
    );
    const managerSign = source.indexOf('"KeikoSystemExtensionManager"', systemExtensionSign);
    const outerSeal = source.indexOf(
      'run("/usr/bin/codesign", ["--force", "--sign", "-", appRoot]);',
    );
    expect(systemExtensionSign).toBeGreaterThan(-1);
    expect(systemExtensionSign).toBeLessThan(managerSign);
    expect(managerSign).toBeLessThan(outerSeal);
  });

  it("validates the staged app package surface before archive assembly", () => {
    const dir = tempDir();
    const appRoot = join(dir, "app");
    mkdirSync(appRoot, { recursive: true });
    writeFileSync(join(appRoot, "package.json"), JSON.stringify({ name: "@oscharko-dev/keiko" }));

    expect(appSurfaceFailures(appRoot)).toContain("dist/cli/index.js is required");
    expect(appSurfaceFailures(appRoot)).toContain("package.json version must match root");
  });

  it("wires native launcher icons for Windows and both macOS artifact targets", () => {
    expectIconAssetHeaders();
    expect(readFileSync("native/portable-launcher/keiko-portable-launcher.rc", "utf8")).toContain(
      "native/portable-launcher/keiko.ico",
    );
    const source = readPortableStageSource();
    expect(source).toContain("CFBundleIconFile");
    expect(source).toContain("Keiko.icns");
    expect(source).toContain("NSSystemExtensionUsageDescription");
    expect(source).toContain(
      "Keiko uses its runtime monitor to contain Coding Workbench processes",
    );
    // The resource compiler is resolved to an absolute path from the imported vcvars PATH and
    // spawned directly — never looked up implicitly by a bare `run("rc", ...)` (#3075).
    expect(source).toContain('windowsToolFromPath(env.PATH, "rc.exe")');
    expect(source).toContain("windowsLauncherResourceSource()");
  });

  it("dispatches validated native update plans through the finite coordinator engine", () => {
    const source = readFileSync("native/portable-launcher/keiko-portable-launcher.c", "utf8");

    expect(source).toContain(
      "int result = keiko_coordinator_execute_windows(coordinator) ? 0 : 74;",
    );
    expect(source).toContain("result = keiko_coordinator_execute_posix(&coordinator) ? 0 : 74;");
  });
});

describe("verify-portable-runtime-signing", () => {
  it("fails closed for production artifacts when Windows publisher-chain verification fails", () => {
    const dir = tempDir();
    const candidate = manifest();
    const { manifestPath } = writeManifestFixture(candidate, dir);
    const verificationInput = writeVerificationInput(
      dir,
      completeWindowsVerificationInput({
        reasonCodes: ["credential-unavailable"],
        verificationChecks: {
          publisherChainVerified: false,
          timestampVerified: true,
        },
      }),
    );

    const result = runSigningVerify([
      "--manifest",
      manifestPath,
      "--policy",
      "production",
      "--verification-input",
      verificationInput,
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("portable-signing verify failed");
    expect(result.stderr).toContain("windows-publisher-chain-unverified");
    const manifestAfter = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifestAfter.security.verificationStatus).toBe("verification-failed");
    expect(manifestAfter.security.verificationReasonCodes).toContain(
      "windows-publisher-chain-unverified",
    );
    expect(
      manifestAfter.updateEligibility.requiredPredicates.platformSignatureLocallyVerified,
    ).toBe(false);
  });

  it("allows unsigned pull-request artifacts but marks them as non-production", () => {
    const dir = tempDir();
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64", {
      signing: stagingSidecarSigning(portableTarget("windows-x64")),
    });
    const { manifestPath, stageRoot } = writeManifestFixture(candidate, dir);

    const result = runSigningVerify(["--manifest", manifestPath, "--policy", "pull-request"]);

    expect(result.status, result.stderr).toBe(0);
    const manifestAfter = JSON.parse(readFileSync(manifestPath, "utf8"));
    const summary = JSON.parse(
      readFileSync(join(stageRoot, "evidence", "signing-verification.json"), "utf8"),
    );
    expect(manifestAfter.security.verificationPolicy).toBe("pull-request");
    expect(manifestAfter.security.verificationStatus).toBe("unsigned-non-production");
    expect(manifestAfter.security.verificationReasonCodes).toEqual([
      "non-production-artifact",
      "non-production-unsigned-allowed",
      "windows-publisher-chain-unverified",
      "windows-timestamp-unverified",
    ]);
    expect(summary.status).toBe("unsigned-non-production");
    expect(summary.policy).toBe("pull-request");
    expect(summary.platformSignatureLocallyVerified).toBe(false);
    expect(manifestAfter.sidecarRuntimes[0].signing.verificationStatus).toBe(
      "unsigned-non-production",
    );
    expect(manifestAfter.sidecarRuntimes[0].signing.verificationReasonCodes).toEqual([
      "non-production-artifact",
      "non-production-unsigned-allowed",
      "windows-publisher-chain-unverified",
      "windows-timestamp-unverified",
    ]);
    expect(manifestAfter.releaseImpact.reviewedBinding.sidecarRuntimes).toEqual(
      manifestAfter.sidecarRuntimes,
    );
  });

  it("rejects verification input that tries to persist certificate internals or raw logs", () => {
    const dir = tempDir();
    const candidate = manifest();
    const { manifestPath } = writeManifestFixture(candidate, dir);
    const verificationInput = writeVerificationInput(dir, {
      rawLog: "codesign output",
      verificationChecks: {
        publisherChainVerified: true,
        timestampVerified: true,
      },
    });

    const result = runSigningVerify([
      "--manifest",
      manifestPath,
      "--policy",
      "production",
      "--verification-input",
      verificationInput,
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("verification input contains unsupported keys");
    expect(result.stderr).not.toContain("rawLog");
    expect(result.stderr).not.toContain("codesign output");
  });

  it("applies the same production notarization checks to both macOS architectures", () => {
    for (const platformTarget of ["macos-arm64", "macos-x64"]) {
      const dir = tempDir();
      const candidate = manifest();
      setManifestTarget(candidate, platformTarget);
      const { manifestPath } = writeManifestFixture(candidate, dir);
      const verificationInput = writeVerificationInput(dir, {
        verificationChecks: {
          developerIdVerified: true,
          notarizationVerified: true,
          stapleVerified: false,
          assessmentVerified: true,
        },
      });

      const result = runSigningVerify([
        "--manifest",
        manifestPath,
        "--policy",
        "production",
        "--verification-input",
        verificationInput,
      ]);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("macos-staple-unverified");
      const manifestAfter = JSON.parse(readFileSync(manifestPath, "utf8"));
      expect(manifestAfter.security.verificationStatus).toBe("verification-failed");
      expect(manifestAfter.security.verificationChecks).toEqual({
        assessmentVerified: true,
        developerIdVerified: true,
        notarizationVerified: true,
        stapleVerified: false,
      });
    }
  });

  it("upgrades the mandatory OpenCode runtime signing record during production verification", () => {
    const dir = tempDir();
    const candidate = manifest();
    candidate.sidecarRuntimes = [
      sidecarRuntimeFor("windows-x64", {
        name: "opencode-compatible",
        signing: stagingSidecarSigning(portableTarget("windows-x64")),
      }),
    ];
    syncReviewedBinding(candidate);
    const { manifestPath, stageRoot } = writeManifestFixture(candidate, dir);
    const verificationInput = writeVerificationInput(
      dir,
      completeWindowsVerificationInput({
        verificationChecks: windowsVerificationChecks(),
        sidecarRuntimes: [
          { name: "opencode-compatible", verificationChecks: windowsVerificationChecks() },
        ],
      }),
    );

    const result = runSigningVerify([
      "--manifest",
      manifestPath,
      "--policy",
      "production",
      "--verification-input",
      verificationInput,
    ]);

    expect(result.status).toBe(0);
    const manifestAfter = JSON.parse(readFileSync(manifestPath, "utf8"));
    const summary = JSON.parse(
      readFileSync(join(stageRoot, "evidence", "signing-verification.json"), "utf8"),
    );
    expect(
      manifestAfter.sidecarRuntimes.map((runtime) => runtime.signing.verificationStatus),
    ).toEqual(["verified-production"]);
    expect(manifestAfter.releaseImpact.reviewedBinding.sidecarRuntimes).toEqual(
      manifestAfter.sidecarRuntimes,
    );
    expect(summary.sidecarRuntimes.map((runtime) => runtime.signingStatus)).toEqual([
      "verified-production",
    ]);
    expect(validatePortableCandidateManifest(manifestAfter)).toEqual([]);
  });

  it("fails production verification when a sidecar remains unverifiable", () => {
    const dir = tempDir();
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64", {
      signing: stagingSidecarSigning(portableTarget("windows-x64")),
    });
    const { manifestPath } = writeManifestFixture(candidate, dir);
    const verificationInput = writeVerificationInput(
      dir,
      completeWindowsVerificationInput({
        verificationChecks: windowsVerificationChecks(),
        sidecarRuntimes: [
          {
            name: "opencode-compatible",
            verificationChecks: windowsVerificationChecks({ publisherChainVerified: false }),
          },
        ],
      }),
    );

    const result = runSigningVerify([
      "--manifest",
      manifestPath,
      "--policy",
      "production",
      "--verification-input",
      verificationInput,
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("opencode-compatible:windows-publisher-chain-unverified");
    const manifestAfter = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifestAfter.security.verificationStatus).toBe("verified-production");
    expect(manifestAfter.sidecarRuntimes[0].signing.verificationStatus).toBe("verification-failed");
    expect(validatePortableCandidateManifest(manifestAfter).join("\n")).toContain(
      "sidecarRuntimes[0].signing.signatureVerified: must be true",
    );
  });

  it("fails production verification when sidecar verification input is missing", () => {
    const dir = tempDir();
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64", {
      signing: stagingSidecarSigning(portableTarget("windows-x64")),
    });
    const { manifestPath } = writeManifestFixture(candidate, dir);
    const verificationInput = writeVerificationInput(
      dir,
      completeWindowsVerificationInput({
        verificationChecks: windowsVerificationChecks(),
      }),
    );

    const result = runSigningVerify([
      "--manifest",
      manifestPath,
      "--policy",
      "production",
      "--verification-input",
      verificationInput,
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("opencode-compatible:verification-input-missing");
  });

  it("rejects unknown and duplicate sidecar verification inputs", () => {
    const dir = tempDir();
    const candidate = manifest();
    addSidecarRuntime(candidate, "windows-x64");
    const { manifestPath } = writeManifestFixture(candidate, dir);
    const duplicateInput = writeVerificationInput(
      dir,
      completeWindowsVerificationInput({
        verificationChecks: windowsVerificationChecks(),
        sidecarRuntimes: [
          { name: "opencode-compatible", verificationChecks: windowsVerificationChecks() },
          { name: "opencode-compatible", verificationChecks: windowsVerificationChecks() },
        ],
      }),
    );
    expect(
      runSigningVerify([
        "--manifest",
        manifestPath,
        "--policy",
        "production",
        "--verification-input",
        duplicateInput,
      ]).stderr,
    ).toContain("sidecar verification input is duplicated");
    const unknownInput = writeVerificationInput(
      dir,
      completeWindowsVerificationInput({
        verificationChecks: windowsVerificationChecks(),
        sidecarRuntimes: [
          { name: "unknown-sidecar", verificationChecks: windowsVerificationChecks() },
        ],
      }),
    );
    expect(
      runSigningVerify([
        "--manifest",
        manifestPath,
        "--policy",
        "production",
        "--verification-input",
        unknownInput,
      ]).stderr,
    ).toContain("sidecar verification input is unknown");
  });

  it("redacts secret-shaped keys, values, malformed JSON excerpts, and private paths", () => {
    const dir = tempDir();
    const candidate = manifest();
    const { manifestPath } = writeManifestFixture(candidate, dir);
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz123456";
    const privateDir = join(dir, `private-${secret}`);
    mkdirSync(privateDir, { recursive: true });
    const malformedPath = join(privateDir, "verification-input.json");
    writeFileSync(malformedPath, `{"${secret}":`);

    const malformed = runSigningVerify([
      "--manifest",
      manifestPath,
      "--policy",
      "production",
      "--verification-input",
      malformedPath,
    ]);
    expect(malformed.status).not.toBe(0);
    expect(malformed.stderr).toContain("verification input could not be read");
    expect(malformed.stderr).not.toContain(secret);
    expect(malformed.stderr).not.toContain(privateDir);

    const nestedInput = writeVerificationInput(dir, {
      verificationChecks: {
        publisherChainVerified: true,
        timestampVerified: true,
        [secret]: false,
      },
    });
    const nested = runSigningVerify([
      "--manifest",
      manifestPath,
      "--policy",
      "production",
      "--verification-input",
      nestedInput,
    ]);
    expect(nested.stderr).toContain("verification checks contain unsupported keys");
    expect(nested.stderr).not.toContain(secret);

    const topLevelInput = writeVerificationInput(dir, {
      [secret]: `value-${secret}`,
      verificationChecks: windowsVerificationChecks(),
    });
    const topLevel = runSigningVerify([
      "--manifest",
      manifestPath,
      "--policy",
      "production",
      "--verification-input",
      topLevelInput,
    ]);
    expect(topLevel.stderr).toContain("verification input contains unsupported keys");
    expect(topLevel.stderr).not.toContain(secret);

    const sidecarDir = tempDir();
    const sidecarManifest = manifest();
    addSidecarRuntime(sidecarManifest, "windows-x64");
    const { manifestPath: sidecarManifestPath } = writeManifestFixture(sidecarManifest, sidecarDir);
    const sidecarInput = writeVerificationInput(sidecarDir, {
      verificationChecks: windowsVerificationChecks(),
      sidecarRuntimes: [
        {
          name: "opencode-compatible",
          [secret]: `value-${secret}`,
          verificationChecks: windowsVerificationChecks(),
        },
      ],
    });
    const sidecarResult = runSigningVerify([
      "--manifest",
      sidecarManifestPath,
      "--policy",
      "production",
      "--verification-input",
      sidecarInput,
    ]);
    expect(sidecarResult.stderr).toContain("sidecar verification input contains unsupported keys");
    expect(sidecarResult.stderr).not.toContain(secret);
  });
});

// Portable v1 staging is stable-only by contract: stage-portable-runtime.mjs fails closed when
// the root package version carries a prerelease suffix, so these end-to-end staging tests can
// only run while the repository is on a stable version (dev). During release-branch beta
// stabilization the suite is skipped and the always-on prerelease-guard test below pins the
// fail-closed behavior instead.
const REPO_VERSION_IS_PRERELEASE = ROOT_PACKAGE_VERSION.includes("-");

describe("stage-portable-runtime prerelease guard", () => {
  it("builds and publishes only the closed Windows root contract", () => {
    const dir = tempDir();
    const fixture = JSON.parse(
      readFileSync("scripts/__tests__/fixtures/windows-generation-v2.json", "utf8"),
    );
    const launcher = join(dir, "Keiko.exe");
    let compiledGeneration;
    buildWindowsGenerationLauncher(launcher, fixture.windowsGeneration.treeSha256, {
      compile: (_target, destination, generationId) => {
        compiledGeneration = generationId;
        writeFileSync(destination, portableExecutable(7));
      },
    });
    stageWindowsPortableRootFiles(dir, fixture.windowsGeneration);

    expect(compiledGeneration).toBe(fixture.windowsGeneration.treeSha256);
    expect(readFileSync(launcher)).toEqual(portableExecutable(7));
    expect(
      JSON.parse(readFileSync(join(dir, ".portable", "setup-manifest.json"), "utf8")),
    ).toMatchObject(fixture.setupManifest);
    expect(readFileSync(join(dir, "support", "keiko-support.cmd"), "utf8")).toContain(
      '"%SCRIPT_DIR%..\\Keiko.exe" %*',
    );
  });

  it("fails closed when the release tag does not match a stable root package version", () => {
    const result = runStage([
      "--target",
      "macos-arm64",
      "--node-version",
      "26.13.1",
      "--node-archive-url",
      "https://nodejs.org/dist/v26.13.1/node-v26.13.1-darwin-arm64.tar.gz",
      "--node-sha256",
      "0".repeat(64),
      "--release-tag",
      "v9.9.9-beta.1",
      "--release-id",
      "0",
      "--commit-sha",
      "a".repeat(40),
    ]);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain(
      "--release-tag must match the stable package version",
    );
  });
});

describe.skipIf(REPO_VERSION_IS_PRERELEASE)("stage-portable-runtime", () => {
  it(
    "stages the native Linux supervisor and retains the packaged namespace gateway",
    async () => {
      const dir = tempDir();
      const nodeArchive = createNodeArchiveFixture(dir, "linux-x64");
      const sidecarSpec = createSidecarFixture(dir, "linux-x64");
      const outDir = join(dir, "out");
      const stage = await assembleStageForTest("linux-x64", nodeArchive, outDir, dir, [
        sidecarSpec,
      ]);
      const root = join(outDir, "linux-x64");
      const helper = stage.manifest.nativeHelpers.find(
        (entry) => entry.name === "keiko-runtime-supervisor",
      );
      expect(helper).toMatchObject({
        executablePath: "runtime/native/keiko-runtime-supervisor",
        protocol: { schemaVersion: 1, requestMagic: "KRP1", responseMagic: "KRS1" },
        source: {
          path: "native/runtime-supervisor",
          treeSha256: hashDirectoryTree("native/runtime-supervisor"),
        },
      });
      const payload = join(root, "payload", "Keiko");
      expect(await sha256File(join(payload, helper.executablePath))).toBe(helper.shippedSha256);
      expect(
        existsSync(join(payload, "app/node_modules/@oscharko-dev/keiko-sandbox/dist/runtime.js")),
      ).toBe(true);
      const sbom = JSON.parse(readFileSync(join(root, "evidence", "sbom.cdx.json"), "utf8"));
      expect(
        sbom.components.find((entry) => entry.name === "keiko-runtime-supervisor").hashes,
      ).toContainEqual({ alg: "SHA-256", content: helper.shippedSha256 });
      prepareLinuxQualifiedPayload({ "stage-root": root });
      const prepared = JSON.parse(
        readFileSync(join(root, "manifest", "portable-manifest.json"), "utf8"),
      );
      expect(prepared.runtimeActivation.trustAnchor).toBe("sigstore-qualification-receipt");
      expect(prepared.releaseImpact.catalog).toEqual(stage.manifest.releaseImpact.catalog);
    },
    STAGE_COMMAND_TIMEOUT_MS,
  );

  it("stages macOS resources under the app bundle and binds the sidecar manifest to ZIP bytes", async () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "macos-arm64");
    const sidecarSpec = createSidecarFixture(dir, "macos-arm64");
    const outDir = join(dir, "out");

    await assembleStageForTest("macos-arm64", nodeArchive, outDir, dir, [sidecarSpec]);
    const root = join(outDir, "macos-arm64");
    const assetPath = join(root, "keiko-macos-arm64.zip");
    const manifestPath = join(root, "manifest", "portable-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    // v0.3.0-beta.0 regression: an app bundle without a resource seal is what Gatekeeper reports
    // as "damaged" — with no "Open Anyway" path at all. The staged bundle must carry its seal.
    expect(
      existsSync(
        join(root, "payload", "Keiko", "Keiko.app", "Contents", "_CodeSignature", "CodeResources"),
      ),
    ).toBe(true);
    expect(manifest.nativeAddons).toMatchObject([
      {
        name: "usearch",
        kind: "node-native-addon",
        version: USEARCH_RUNTIME_MANIFEST.version,
        platformTarget: "macos-arm64",
        executablePath: "runtime/native/usearch.node",
        licensePath: "runtime/licenses/usearch/LICENSE",
      },
    ]);
    expect(
      existsSync(
        join(stagedMacResourcesRoot(outDir, "macos-arm64"), "runtime", "native", "usearch.node"),
      ),
    ).toBe(true);
    const sbom = JSON.parse(readFileSync(join(root, "evidence", "sbom.cdx.json"), "utf8"));
    const helperBuildScripts = Object.fromEntries(
      sbom.components
        .filter((component) => component.name.startsWith("keiko-"))
        .map((component) => [
          component.name,
          component.properties.find((property) => property.name === "keiko:build-script")?.value,
        ]),
    );
    expect(helperBuildScripts).toMatchObject({
      "keiko-runtime-supervisor": "scripts/build-runtime-supervisor.mjs",
      "keiko-secure-workspace-read": "scripts/build-secure-workspace-read.mjs",
    });
    const identityModule = readFileSync(
      join(
        root,
        "payload",
        "Keiko",
        "Keiko.app",
        "Contents",
        "Resources",
        "app",
        "node_modules",
        "@oscharko-dev",
        "keiko-server",
        "dist",
        "coding-runtime",
        "macosPortableCodeIdentity.js",
      ),
      "utf8",
    );

    expect(manifest.artifact.sha256).toBe(await sha256File(assetPath));
    expect(identityModule).toContain('const MACOS_RELEASE_TEAM_IDENTIFIER = "AB12CD34EF";');
    expect(identityModule).not.toContain("__KEIKO_APPLE_TEAM_ID__");
    expect(manifest.artifact.sizeBytes).toBe(statSync(assetPath).size);
    expect(manifest.runtime.nodeVersion).toBe(NODE_VERSION);
    expect(manifest.releaseImpact.reviewedBinding.nodeRuntimeIdentity).toBe(
      `node-v${NODE_VERSION}-darwin-arm64`,
    );
    expect(manifest.sidecarRuntimes).toHaveLength(1);
    expect(manifest.sidecarRuntimes[0]).toMatchObject({
      approvalSchemaVersion: 2,
      name: "opencode-compatible",
      kind: "coding-runtime",
      platformTarget: "macos-arm64",
      payloadRootPath: "runtime/sidecars/opencode-compatible",
      executablePath: "runtime/sidecars/opencode-compatible/bin/opencode",
      executableTreeAlgorithm: "keiko-directory-tree-sha256-v1",
      upstream: {
        owner: "anomalyco",
        repository: "opencode",
        version: APPROVED_SIDECAR.upstream.version,
        commit: APPROVED_SIDECAR.upstream.commit,
      },
      protocolSchema: {
        hashAlgorithm: "sha256",
        hashEncoding: "lowercase-hex",
        digestInput: "upstream-raw-bytes",
        transport: "http-sse",
      },
      releaseApproval: {
        redistribution: { status: "approved" },
        subscriptionAuth: { status: "not-applicable" },
      },
    });
    expect(manifest.sidecarRuntimes[0].sourceRoot).toBeUndefined();
    expect(manifest.releaseImpact.reviewedBinding.sidecarRuntimes).toEqual(
      manifest.sidecarRuntimes,
    );
    expect(manifest.security.signatureVerified).toBe(false);
    expect(manifest.security.notarizationVerified).toBe(false);
    expect(manifest.security.verificationPolicy).toBe("staging");
    expect(manifest.security.verificationStatus).toBe("unverified-staging");
    expect(manifest.security.verificationReasonCodes).toEqual(["staging-unverified"]);
    expect(manifest.security.verificationChecks).toEqual({
      assessmentVerified: false,
      developerIdVerified: false,
      notarizationVerified: false,
      stapleVerified: false,
    });
    expect(manifest.artifact.assetId).toBe(0);
    expect(manifest.releaseImpact.reviewedBinding.assetId).toBe(0);
    expect(manifest.releaseImpact.entryId).toBe(PORTABLE_RELEASE_IMPACT_ENTRY_ID);
    expect(manifest.updateEligibility.requiredPredicates.platformSignatureLocallyVerified).toBe(
      false,
    );
    expect(readFileSync(join(root, "evidence", "SHA256SUMS.txt"), "utf8")).toContain(
      `${manifest.artifact.sha256}  keiko-macos-arm64.zip`,
    );
    expect(
      JSON.parse(readFileSync(join(root, "evidence", "signing-verification.json"), "utf8")).status,
    ).toBe("unverified-staging");
    expect(
      JSON.parse(readFileSync(join(root, "evidence", "signing-verification.json"), "utf8"))
        .sidecarRuntimes[0].signingStatus,
    ).toBe("unverified-staging");
    expect(
      JSON.parse(readFileSync(join(root, "evidence", "signing-verification.json"), "utf8")).policy,
    ).toBe("staging");
    expect(
      existsSync(join(root, "payload", "Keiko", "Keiko.app", "Contents", "Resources", "app")),
    ).toBe(true);
    const macAppRoot = stagedMacAppRoot(outDir, "macos-arm64");
    const macResourcesRoot = stagedMacResourcesRoot(outDir, "macos-arm64");
    const infoPlist = readFileSync(join(macAppRoot, "Contents", "Info.plist"), "utf8");
    expect(infoPlist).toContain("<key>CFBundleIconFile</key>");
    expect(infoPlist).toContain("<string>Keiko.icns</string>");
    expect(statSync(join(macResourcesRoot, "Keiko.icns")).size).toBeGreaterThan(0);
    expect(
      existsSync(
        join(
          root,
          "payload",
          "Keiko",
          "Keiko.app",
          "Contents",
          "Resources",
          "app",
          "dist",
          "cli",
          "index.js",
        ),
      ),
    ).toBe(true);
    const catalog = JSON.parse(
      readFileSync(
        join(
          root,
          "payload",
          "Keiko",
          "Keiko.app",
          "Contents",
          "Resources",
          "app",
          "release-impact.catalog.json",
        ),
        "utf8",
      ),
    );
    const releaseImpactEntry = catalog.entries.find(
      (entry) => entry.id === manifest.releaseImpact.entryId,
    );
    const reviewedContract = releaseImpactEntry?.portableRuntimeArtifactContract;
    // The reviewed staging contract is derived from the producer, never restated here. ADR-0121,
    // amended for the production-qualified Linux x64 archive (Issue #3451, 2026-09-10), makes the
    // four platform targets release-blocking as a set; a hand-copied triple let linux-x64 fall out
    // of the contract while PORTABLE_TARGETS already carried it, and stage-portable-runtime.mjs
    // refused the stable Linux staging run for tag v1.0.0 with "release-impact catalog must
    // contain exactly one reviewed portable runtime staging entry". Deriving means the next
    // platform cannot repeat that. Targets are compared as a sorted set so the catalog is not
    // chained to the producer's array order, while toEqual still rejects any extra key.
    expect({
      ...reviewedContract,
      targets: [...(reviewedContract?.targets ?? [])].toSorted(),
    }).toEqual({
      programEpic: 1944,
      parentEpic: 1942,
      issue: 1948,
      stagingOnly: true,
      // The explicit signing scope the portable-assets release-scope gate reads (ADR-0121).
      signingScope: "evaluation",
      targets: PORTABLE_TARGETS.map((entry) => entry.platformTarget).toSorted(),
    });
    expect(
      existsSync(join(root, "payload", "Keiko", "Keiko.app", "Contents", "Resources", "runtime")),
    ).toBe(true);
    expect(
      existsSync(
        join(
          root,
          "payload",
          "Keiko",
          "Keiko.app",
          "Contents",
          "Resources",
          "runtime",
          "sidecars",
          "opencode-compatible",
          "bin",
          "opencode",
        ),
      ),
    ).toBe(true);
    const setupManifest = JSON.parse(
      readFileSync(
        join(
          root,
          "payload",
          "Keiko",
          "Keiko.app",
          "Contents",
          "Resources",
          ".portable",
          "setup-manifest.json",
        ),
        "utf8",
      ),
    );
    expect(setupManifest).toMatchObject({
      schemaVersion: 1,
      platformTarget: "macos-arm64",
      packageName: "@oscharko-dev/keiko",
      packageVersion: ROOT_PACKAGE_VERSION,
      primaryLauncher: "Keiko.app",
      bootstrapUpdateEligible: false,
    });
    expect(
      existsSync(
        join(
          root,
          "payload",
          "Keiko",
          "Keiko.app",
          "Contents",
          "Resources",
          "runtime",
          "node",
          "bin",
          "node",
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(
          root,
          "payload",
          "Keiko",
          "Keiko.app",
          "Contents",
          "Resources",
          "runtime",
          "node",
          "LICENSE",
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(
          root,
          "payload",
          "Keiko",
          "Keiko.app",
          "Contents",
          "Resources",
          "runtime",
          "node",
          "NOTICE",
        ),
      ),
    ).toBe(true);
    const supportScript = readFileSync(
      join(root, "payload", "Keiko", "support", "keiko-support.sh"),
      "utf8",
    );
    expect(supportScript).toContain('SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)');
    expect(supportScript).toContain('exec "$SCRIPT_DIR/../Keiko.app/Contents/MacOS/Keiko" "$@"');
    expect(existsSync(join(root, "payload", "Keiko", "app"))).toBe(false);
  }, 360_000);

  /**
   * THE "ONLY SIGNATURES ARE WAIVED" PIN. The same fixture is staged twice by the SAME producer —
   * once plain, once with the evaluation opt-in — and every integrity fact is compared field by
   * field. Both sides are derived from the production entry point, so this is the one test that can
   * detect a future edit quietly widening the waiver past the platform-signature lane.
   */
  it("waives only the declared verification lane between a plain and an evaluation stage", async () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64");

    const plain = await assembleStageForTest(
      "windows-x64",
      nodeArchive,
      join(dir, "out-plain"),
      dir,
      [sidecarSpec],
    );
    const evaluation = await assembleStageForTest(
      "windows-x64",
      nodeArchive,
      join(dir, "out-evaluation"),
      dir,
      [sidecarSpec],
      true,
    );
    const release = await assembleStageForTest(
      "windows-x64",
      nodeArchive,
      join(dir, "out-release"),
      dir,
      [sidecarSpec],
      true,
      false,
      true,
    );

    const plainSidecar = plain.manifest.sidecarRuntimes[0];
    const evaluationSidecar = evaluation.manifest.sidecarRuntimes[0];
    for (const field of [
      "payloadSha256",
      "sizeBytes",
      "payloadRootPath",
      "executablePath",
      "executableTreeSha256",
      "executableTreeAlgorithm",
    ]) {
      expect(evaluationSidecar[field]).toEqual(plainSidecar[field]);
    }
    for (const field of [
      "shippedExecutableSha256",
      "shippedExecutableTreeAlgorithm",
      "shippedExecutableTreeSha256",
    ]) {
      expect(evaluationSidecar.signing[field]).toEqual(plainSidecar.signing[field]);
    }
    expect(evaluationSidecar.licenseEvidence).toEqual(plainSidecar.licenseEvidence);
    expect(evaluationSidecar.sbomEvidence).toEqual(plainSidecar.sbomEvidence);
    // `artifact.sha256` is deliberately NOT compared: the archive contains
    // `.portable/runtime-activation.json`, which carries the declared lane, so the two archives are
    // genuinely different bytes. The claim under test is that every SHIPPED PAYLOAD digest — the
    // sidecar tree, the sidecar executable, both native helpers, the license and SBOM evidence —
    // is identical, which is what the comparisons here and above assert.
    expect(evaluation.manifest.nativeHelpers.map((helper) => helper.shippedSha256)).toEqual(
      plain.manifest.nativeHelpers.map((helper) => helper.shippedSha256),
    );
    expect(evaluation.manifest.nativeHelpers.map((helper) => helper.sizeBytes)).toEqual(
      plain.manifest.nativeHelpers.map((helper) => helper.sizeBytes),
    );

    // The ONLY differences are the declared lane and the trust anchor derived from it. Neither run
    // may ever assert a platform proof.
    for (const source of [plain.manifest, evaluation.manifest]) {
      expect(source.security.signatureVerified).toBe(false);
      expect(source.security.notarizationVerified).toBe(false);
      expect(Object.values(source.security.verificationChecks)).not.toContain(true);
      expect(source.sidecarRuntimes[0].signing.signatureVerified).toBe(false);
    }
    expect(plain.manifest.security.verificationPolicy).toBe("staging");
    expect(plain.manifest.security.verificationStatus).toBe("unverified-staging");
    expect(plain.manifest.runtimeActivation.trustAnchor).toBe("unverified-staging");
    expect(evaluation.manifest.security.verificationPolicy).toBe("evaluation");
    expect(evaluation.manifest.security.verificationStatus).toBe("evaluation-unqualified");
    expect(evaluation.manifest.security.verificationReasonCodes).toEqual([
      "evaluation-artifact",
      "evaluation-unsigned-allowed",
    ]);
    expect(evaluation.manifest.runtimeActivation.trustAnchor).toBe("evaluation-unqualified");
    expect(release.manifest.security).toEqual(evaluation.manifest.security);
    expect(release.manifest.updateEligibility.requiredPredicates.releaseTrustRequired).toBe(true);
    expect(release.manifest.updateEligibility.manualOnlyWhen).toContain(
      "release-trust-cannot-be-verified",
    );
    expect(release.manifest.updateEligibility.manualOnlyWhen).not.toContain(
      "signature-or-notarization-cannot-be-verified",
    );

    // All FOUR writers move together, and the staging vocabulary appears nowhere in the evaluation
    // manifest or in the activation document the runtime reads at discovery.
    for (const helper of evaluation.manifest.nativeHelpers) {
      expect(helper.signing.verificationStatus).toBe("evaluation-unqualified");
    }
    expect(evaluation.manifest.nativeAddons[0].signing.verificationStatus).toBe(
      "evaluation-unqualified",
    );
    expect(JSON.stringify(evaluation.manifest)).not.toContain("unverified-staging");
    const evaluationRoot = join(dir, "out-evaluation", "windows-x64", "payload", "Keiko");
    const activation = readFileSync(
      join(evaluationRoot, ".portable", "runtime-activation.json"),
      "utf8",
    );
    expect(activation).not.toContain("unverified-staging");
    expect(JSON.parse(activation).security.verificationStatus).toBe("evaluation-unqualified");

    // The lane the producer emits is the lane the manifest validates against, and only that one.
    expect(validatePortableEvaluationManifest(evaluation.manifest)).toEqual([]);
    expect(validatePortableEvaluationManifest(release.manifest)).toEqual([]);
    expect(validatePortableReleaseTrustCandidateManifest(release.manifest)).toEqual([]);
    expect(validatePortableReleaseTrustCandidateManifest(evaluation.manifest)).toContain(
      "updateEligibility.requiredPredicates.releaseTrustRequired: must be true for a stable release-trust candidate",
    );
    expect(validatePortableStagingManifest(evaluation.manifest)).not.toEqual([]);
    expect(validatePortableStagingManifest(plain.manifest)).toEqual([]);
    expect(validatePortableEvaluationManifest(plain.manifest)).not.toEqual([]);
    expect(existsSync(join(evaluationRoot, "Keiko.exe"))).toBe(true);
    expect(existsSync(join(evaluationRoot, ".portable", "setup-manifest.json"))).toBe(true);
    expect(existsSync(join(evaluationRoot, "support", "keiko-support.cmd"))).toBe(true);
    expect(existsSync(join(evaluationRoot, ".portable", "generation-staging"))).toBe(false);
    expect(
      validatePortableTargetRoot(join(dir, "out-evaluation", "windows-x64"), "windows-x64", {
        context: "staging",
      }),
    ).toMatchObject({
      primaryLauncher: "Keiko.exe",
      signatureStatus: "evaluation-unqualified",
      bundledRuntimePresent: true,
    });
  }, 720_000);

  it("stages Windows resources with an extracted bundled Node runtime", async () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64");
    const outDir = join(dir, "out");

    windowsHelperVerifications.length = 0;
    await assembleStageForTest("windows-x64", nodeArchive, outDir, dir, [sidecarSpec], false, true);
    expect(windowsHelperVerifications).toEqual(["windows-x64"]);

    const payloadRoot = join(outDir, "windows-x64", "payload", "Keiko");
    const generationRoot = join(payloadRoot, ".portable", "generation-staging");
    const runtimeRoot = join(generationRoot, "runtime", "node");
    const sidecarRoot = join(
      outDir,
      "windows-x64",
      "payload",
      "Keiko",
      ".portable",
      "generation-staging",
      "runtime",
      "sidecars",
      "opencode-compatible",
    );
    expect(existsSync(join(runtimeRoot, "node.exe"))).toBe(true);
    expect(existsSync(join(runtimeRoot, "LICENSE"))).toBe(true);
    expect(existsSync(join(runtimeRoot, "NOTICE"))).toBe(true);
    expect(existsSync(join(sidecarRoot, "opencode.cmd"))).toBe(true);
    // The macOS bundle seal must never touch a Windows stage: a seal hook invoked here would
    // conjure a phantom Keiko.app into the payload.
    expect(existsSync(join(outDir, "windows-x64", "payload", "Keiko", "Keiko.app"))).toBe(false);
    expect(existsSync(join(payloadRoot, "Keiko.exe"))).toBe(false);
    expect(existsSync(join(payloadRoot, ".portable", "setup-manifest.json"))).toBe(false);
    expect(existsSync(join(payloadRoot, "support"))).toBe(false);
    const manifestPath = join(outDir, "windows-x64", "manifest", "portable-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.security.verificationChecks).toEqual({
      publisherChainVerified: false,
      timestampVerified: false,
    });
    expect(manifest.sidecarRuntimes[0]).toMatchObject({
      platformTarget: "windows-x64",
      executablePath: "runtime/sidecars/opencode-compatible/opencode.cmd",
      signing: {
        signatureKind: "authenticode",
        signatureVerified: false,
      },
    });
  }, 360_000);

  it("stages an OpenCode-compatible sidecar fixture for macOS x64", async () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "macos-x64");
    const sidecarSpec = createSidecarFixture(dir, "macos-x64");
    const outDir = join(dir, "out");

    await assembleStageForTest("macos-x64", nodeArchive, outDir, dir, [sidecarSpec]);

    const macAppRoot = stagedMacAppRoot(outDir, "macos-x64");
    const infoPlist = readFileSync(join(macAppRoot, "Contents", "Info.plist"), "utf8");
    expect(infoPlist).toContain("<string>Keiko.icns</string>");
    expect(existsSync(join(stagedMacResourcesRoot(outDir, "macos-x64"), "Keiko.icns"))).toBe(true);
    const manifest = JSON.parse(
      readFileSync(join(outDir, "macos-x64", "manifest", "portable-manifest.json"), "utf8"),
    );
    const approval = usearchRuntimeApproval("darwin-x64");
    if (approval === undefined) throw new Error("missing macOS x64 USearch approval");
    expect(manifest.nativeAddons).toMatchObject([
      {
        name: "usearch",
        kind: "node-native-addon",
        version: approval.version,
        platformTarget: "macos-x64",
        executablePath: "runtime/native/usearch.node",
      },
    ]);
    expect(manifest.sidecarRuntimes[0]).toMatchObject({
      platformTarget: "macos-x64",
      executablePath: "runtime/sidecars/opencode-compatible/bin/opencode",
      signing: {
        signatureKind: "developer-id-notarized",
        notarizationRequired: true,
      },
    });
  }, 360_000);

  it("fails closed when a sidecar spec points at the wrong platform", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "macos-arm64");

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sidecar platformTarget must match --target");
  });

  it("fails closed when a sidecar executable path traverses out of the source root", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64", {
      executablePath: "../opencode.cmd",
    });

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sidecar executablePath must be a contained relative path");
  });

  it("fails closed when a sidecar executable is missing", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64", {
      executablePath: "missing-opencode.cmd",
    });

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sidecar executablePath is missing");
  });

  it("fails closed when a sidecar expected digest does not match the payload", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64", {
      expectedPayloadSha256: DIGEST_A,
    });

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sidecar expected digest does not match payload");
  });

  it("fails closed when the executable tree differs from its independent approval pin", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64", {
      expectedExecutableTreeSha256: DIGEST_A,
    });

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "sidecar executable tree digest does not match independent approval",
    );
  });

  it("fails closed when SBOM identity and executable hashes do not match the payload", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64");
    const sbomPath = join(sidecarSpec.sourceRoot, sidecarSpec.sbomEvidencePath);
    const sbom = JSON.parse(readFileSync(sbomPath, "utf8"));
    sbom.components[0].version = "9.9.9";
    writeFileSync(sbomPath, `${JSON.stringify(sbom)}\n`);
    sidecarSpec.expectedPayloadSha256 = hashDirectoryTree(sidecarSpec.sourceRoot);

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sidecar SBOM identity, version, license");
  });

  it("rejects caller-supplied signing booleans instead of treating them as native proof", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64");
    sidecarSpec.signing = verifiedSidecarSigning(portableTarget("windows-x64"));

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sidecar spec contains unsupported key signing");
  });

  it("fails closed when sidecar license or SBOM evidence is incomplete", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64", {
      sbomEvidencePath: "evidence/missing-sbom.cdx.json",
    });

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sidecar sbomEvidencePath is missing");
  });

  it("fails closed when a sidecar source root is a symlink", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64");
    const symlinkRoot = join(dir, "sidecar-source-link");
    symlinkSync(sidecarSpec.sourceRoot, symlinkRoot, "dir");
    sidecarSpec.sourceRoot = symlinkRoot;

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sidecar sourceRoot must be a real directory");
  });

  it("fails closed when a sidecar source tree contains forbidden Keiko state paths", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");
    const sidecarSpec = createSidecarFixture(dir, "windows-x64");
    mkdirSync(join(sidecarSpec.sourceRoot, ".keiko"), { recursive: true });
    writeFileSync(join(sidecarSpec.sourceRoot, ".keiko", "memory.db"), "forbidden\n");

    const result = runStage(stageArgs(dir, "windows-x64", nodeArchive, sidecarSpec));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("forbidden portable payload paths");
  });

  it("fails closed when a local Node archive name does not match the target runtime", () => {
    const dir = tempDir();
    const nodeArchive = join(dir, `node-v${NODE_VERSION}-darwin-arm64.tar.gz`);
    const nodeBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00]);
    writeFileSync(nodeArchive, nodeBytes);

    const result = runStage([
      "--target",
      "windows-x64",
      "--node-archive",
      nodeArchive,
      "--node-sha256",
      digestBuffer(nodeBytes),
      "--node-version",
      NODE_VERSION,
      "--commit-sha",
      COMMIT_SHA,
      "--release-id",
      "0",
      "--release-tag",
      ROOT_RELEASE_TAG,
      "--node-cache-dir",
      join(dir, "cache"),
      "--out-dir",
      join(dir, "out"),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`Node archive must be named node-v${NODE_VERSION}-win-x64.zip`);
  });

  it("fails closed when a correctly named Node archive has the wrong byte signature", () => {
    const dir = tempDir();
    const nodeArchive = join(dir, `node-v${NODE_VERSION}-win-x64.zip`);
    const nodeBytes = Buffer.from("not-a-zip-archive");
    writeFileSync(nodeArchive, nodeBytes);

    const result = runStage([
      "--target",
      "windows-x64",
      "--node-archive",
      nodeArchive,
      "--node-sha256",
      digestBuffer(nodeBytes),
      "--node-version",
      NODE_VERSION,
      "--commit-sha",
      COMMIT_SHA,
      "--release-id",
      "0",
      "--release-tag",
      ROOT_RELEASE_TAG,
      "--node-cache-dir",
      join(dir, "cache"),
      "--out-dir",
      join(dir, "out"),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Node archive bytes do not match zip");
  });

  it("fails closed when the Node archive contains an escaping symlink", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "macos-arm64", {
      unsafeSymlinkTarget: "/etc/passwd",
    });

    const result = runStage([
      "--target",
      "macos-arm64",
      "--node-archive",
      nodeArchive.path,
      "--node-sha256",
      nodeArchive.sha256,
      "--node-version",
      NODE_VERSION,
      "--commit-sha",
      COMMIT_SHA,
      "--release-id",
      "0",
      "--release-tag",
      ROOT_RELEASE_TAG,
      "--node-cache-dir",
      join(dir, "cache"),
      "--out-dir",
      join(dir, "out"),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("archive symlink target escapes expected root");
  }, 120_000);

  it("fails closed when a ZIP Node archive stores a symlink entry", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64", {
      preserveSymlinks: true,
      unsafeSymlinkTarget: "/etc/passwd",
    });

    const result = runStage([
      "--target",
      "windows-x64",
      "--node-archive",
      nodeArchive.path,
      "--node-sha256",
      nodeArchive.sha256,
      "--node-version",
      NODE_VERSION,
      "--commit-sha",
      COMMIT_SHA,
      "--release-id",
      "0",
      "--release-tag",
      ROOT_RELEASE_TAG,
      "--node-cache-dir",
      join(dir, "cache"),
      "--out-dir",
      join(dir, "out"),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("archive contains unsupported special-file entries");
  }, 120_000);

  it("fails closed when the release tag is not the stable package version", () => {
    const dir = tempDir();
    const nodeArchive = createNodeArchiveFixture(dir, "windows-x64");

    const result = runStage([
      "--target",
      "windows-x64",
      "--node-archive",
      nodeArchive.path,
      "--node-sha256",
      nodeArchive.sha256,
      "--node-version",
      NODE_VERSION,
      "--commit-sha",
      COMMIT_SHA,
      "--release-id",
      "0",
      "--release-tag",
      `${ROOT_RELEASE_TAG}-beta.1`,
      "--node-cache-dir",
      join(dir, "cache"),
      "--out-dir",
      join(dir, "out"),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--release-tag must match the stable package version");
  });
});

describe("moveStagedDirectory (cross-device promote)", () => {
  it("classifies EXDEV/ENOTSUP as cross-device and other codes or non-errors as not", () => {
    expect(isCrossDeviceError({ code: "EXDEV" })).toBe(true);
    expect(isCrossDeviceError({ code: "ENOTSUP" })).toBe(true);
    expect(isCrossDeviceError({ code: "ENOENT" })).toBe(false);
    expect(isCrossDeviceError(null)).toBe(false);
    expect(isCrossDeviceError("EXDEV")).toBe(false);
  });

  it("promotes via the same-device rename fast path", () => {
    const root = tempDir();
    const source = join(root, "stage");
    const dest = join(root, "final");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "manifest.json"), "{}");
    moveStagedDirectory(source, dest);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(join(dest, "manifest.json"), "utf8")).toBe("{}");
  });

  it("falls back to copy + remove when rename fails EXDEV (Windows C: -> D:)", () => {
    const root = tempDir();
    const source = join(root, "stage");
    const dest = join(root, "final");
    mkdirSync(join(source, "nested"), { recursive: true });
    writeFileSync(join(source, "nested", "opencode"), "binary");
    const renameAcrossDevices = () => {
      throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    };
    moveStagedDirectory(source, dest, renameAcrossDevices);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(join(dest, "nested", "opencode"), "utf8")).toBe("binary");
  });

  it("rethrows non-cross-device rename errors instead of silently copying", () => {
    const root = tempDir();
    const source = join(root, "stage");
    mkdirSync(source, { recursive: true });
    const renameDenied = () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    };
    expect(() => moveStagedDirectory(source, join(root, "final"), renameDenied)).toThrow("EACCES");
  });
});

describe("reviewed portable staging contract", () => {
  const names = PORTABLE_TARGETS.map((target) => target.platformTarget);

  it("accepts the complete target list for every target it stages", () => {
    for (const target of names) expect(reviewedPortableTargetSet([...names], target)).toBe(true);
  });

  it.each([
    ["not a list", "linux-x64", () => "linux-x64"],
    ["a duplicate entry", "linux-x64", () => [...names, "linux-x64"]],
    ["an unknown target", "linux-x64", () => [...names, "solaris-x64"]],
    ["a missing legacy target", "linux-x64", () => names.filter((name) => name !== "macos-x64")],
    ["the requested target missing", "linux-x64", () => [...LEGACY_PORTABLE_TARGETS]],
  ])("refuses a target list with %s", (_label, requested, list) => {
    expect(reviewedPortableTargetSet(list(), requested)).toBe(false);
  });

  it("matches only the reviewed staging contract", () => {
    const contract = { ...PORTABLE_RELEASE_IMPACT_CONTRACT, targets: [...names] };
    expect(portableRuntimeContractMatches(contract, "linux-x64")).toBe(true);
    expect(portableRuntimeContractMatches(null, "linux-x64")).toBe(false);
    expect(portableRuntimeContractMatches("contract", "linux-x64")).toBe(false);
    for (const key of ["issue", "parentEpic", "programEpic"]) {
      expect(
        portableRuntimeContractMatches({ ...contract, [key]: contract[key] + 1 }, "linux-x64"),
      ).toBe(false);
    }
    expect(portableRuntimeContractMatches({ ...contract, stagingOnly: false }, "linux-x64")).toBe(
      false,
    );
  });
});

describe("reviewed staging entry", () => {
  const rootPackage = { name: "@oscharko-dev/keiko", version: "2.3.4" };
  const entry = (overrides = {}) => ({
    packageName: rootPackage.name,
    packageVersion: rootPackage.version,
    releaseTag: "v2.3.4",
    review: { status: "reviewed", humanApproved: true },
    portableRuntimeArtifactContract: {
      ...PORTABLE_RELEASE_IMPACT_CONTRACT,
      targets: PORTABLE_TARGETS.map((target) => target.platformTarget),
    },
    ...overrides,
  });

  it("matches the approved entry of the current package at its stable tag", () => {
    expect(reviewedStagingEntryMatches(entry(), rootPackage, "v2.3.4", "linux-x64")).toBe(true);
  });

  it.each([
    ["another package", { packageName: "@oscharko-dev/other" }],
    ["another version", { packageVersion: "2.3.3" }],
    ["another release tag", { releaseTag: "v2.3.3" }],
    ["a pending review", { review: { status: "pending", humanApproved: true } }],
    ["no human approval", { review: { status: "reviewed", humanApproved: false } }],
    ["no staging contract", { portableRuntimeArtifactContract: undefined }],
  ])("refuses an entry with %s", (_label, overrides) => {
    expect(reviewedStagingEntryMatches(entry(overrides), rootPackage, "v2.3.4", "linux-x64")).toBe(
      false,
    );
  });

  it("refuses a missing entry", () => {
    expect(reviewedStagingEntryMatches(undefined, rootPackage, "v2.3.4", "linux-x64")).toBe(false);
  });
});

describe("fixed runtime npm archive extraction", () => {
  // #4068: Git for Windows puts GNU tar first on PATH, and GNU tar reads `C:\…\package.tgz` as the
  // remote host `C`. The Windows runtime candidate is verified on a Windows host, so its own tarball
  // path must reach tar as a local file on every host.
  it("reads an archive named by an absolute host path", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-fixed-pack-test-"));
    try {
      const source = join(root, "source");
      mkdirSync(join(source, "package/runtime"), { recursive: true });
      writeFileSync(join(source, "package/runtime/program"), "fixed program");
      const packed = spawnSync("tar", ["-czf", "package.tgz", "-C", "source", "package"], {
        cwd: root,
        encoding: "utf8",
      });
      expect(packed.status).toBe(0);
      const output = join(root, "extracted");
      extractPackedRuntimePackage(join(root, "package.tgz"), output);
      expect(readFileSync(join(output, "runtime/program"), "utf8")).toBe("fixed program");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "retains ordinary nested bytes and executable permissions",
    () => {
      const root = mkdtempSync(join(tmpdir(), "keiko-fixed-pack-test-"));
      try {
        const source = join(root, "source");
        mkdirSync(join(source, "package/runtime"), { recursive: true });
        writeFileSync(join(source, "package/runtime/program"), "fixed program", { mode: 0o755 });
        const archive = join(root, "package.tgz");
        const packed = spawnSync("tar", ["-czf", archive, "-C", source, "package"], {
          encoding: "utf8",
        });
        expect(packed.status).toBe(0);
        const output = join(root, "extracted");
        extractPackedRuntimePackage(archive, output);
        expect(readFileSync(join(output, "runtime/program"), "utf8")).toBe("fixed program");
        expect(statSync(join(output, "runtime/program")).mode & 0o777).toBe(0o755);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses links through the existing strict archive owner",
    () => {
      const root = mkdtempSync(join(tmpdir(), "keiko-fixed-pack-test-"));
      try {
        const source = join(root, "source");
        mkdirSync(join(source, "package"), { recursive: true });
        writeFileSync(join(source, "package/program"), "fixed");
        symlinkSync("program", join(source, "package/link"));
        const archive = join(root, "package.tgz");
        expect(
          spawnSync("tar", ["-czf", archive, "-C", source, "package"], { encoding: "utf8" }).status,
        ).toBe(0);
        expect(() => extractPackedRuntimePackage(archive, join(root, "output"))).toThrow(
          "unsupported link or special-file entries",
        );
        expect(existsSync(join(root, "output"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

function packedCleanupArchive(root, kind) {
  const archive = join(root, "package.tgz");
  if (kind === "missing") return archive;
  if (kind === "malformed") {
    writeFileSync(archive, "not a gzip archive");
    return archive;
  }
  const source = join(root, "source");
  const name = kind === "wrong-root" ? "other" : "package";
  mkdirSync(join(source, name), { recursive: true });
  const program = join(source, name, "program");
  writeFileSync(program, "fixed program");
  if (kind === "symbolic-link") symlinkSync("program", join(source, name, "link"));
  if (kind === "hard-link") linkSync(program, join(source, name, "link"));
  const packed = spawnSync(resolveHostExecutable("tar"), ["-czf", archive, "-C", source, name], {
    encoding: "utf8",
    timeout: 120_000,
  });
  expect(packed.status).toBe(0);
  return archive;
}

function packedCleanupChild(root, archive) {
  const temp = join(root, "child-temp");
  mkdirSync(temp);
  const moduleURL = new URL("../stage-portable-runtime.mjs", import.meta.url).href;
  const script = `
    import {extractPackedRuntimePackage} from ${JSON.stringify(moduleURL)};
    import {mkdtempSync,readdirSync,rmSync} from "node:fs";
    import {tmpdir} from "node:os";
    import {join} from "node:path";
    const destination=mkdtempSync(join(tmpdir(),"keiko-runtime-packed-inspection-"));
    let caught=false,finallyRan=false;
    try { extractPackedRuntimePackage(${JSON.stringify(archive)},destination); }
    catch(error) { caught=error instanceof Error; }
    finally { rmSync(destination,{recursive:true,force:true}); finallyRan=true; }
    const leftovers=readdirSync(tmpdir()).filter(name=>name.startsWith("keiko-packed-runtime-")||name.startsWith("keiko-runtime-packed-inspection-"));
    process.stdout.write(JSON.stringify({caught,finallyRan,leftovers:leftovers.length}));
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
    timeout: 10_000,
  });
}

describe("packed runtime library caller cleanup", () => {
  it
    .skipIf(process.platform === "win32")
    .each(["ordinary", "symbolic-link", "hard-link", "wrong-root", "malformed", "missing"])(
    "keeps %s catchable and runs caller/helper cleanup",
    (kind) => {
      const root = mkdtempSync(join(tmpdir(), "keiko-pack-cleanup-control-"));
      try {
        const archive = packedCleanupArchive(root, kind);
        const result = packedCleanupChild(root, archive);
        expect(readdirSync(join(root, "child-temp"))).toEqual([]);
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({
          caught: kind !== "ordinary",
          finallyRan: true,
          leftovers: 0,
        });
        expect(readdirSync(join(root, "child-temp"))).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("packed runtime archive command binding", () => {
  it.skipIf(process.platform === "win32")(
    "binds all three actual tar commands to the trusted executable and prior deadline",
    () => {
      const root = mkdtempSync(join(tmpdir(), "keiko-packed-tar-boundary-"));
      try {
        const archive = packedCleanupArchive(root, "ordinary");
        const output = join(root, "output");
        const moduleURL = new URL("../stage-portable-runtime.mjs", import.meta.url).href;
        const trustedTar = resolveHostExecutable("tar");
        const script = `
          import childProcess from "node:child_process";
          import {syncBuiltinESMExports} from "node:module";
          const actualSpawn=childProcess.spawnSync;
          const facts=[];
          childProcess.spawnSync=(command,args,options)=>{
            facts.push({trusted:command===${JSON.stringify(trustedTar)},command:args[0],timeout:options.timeout??null});
            return actualSpawn(command,args,options);
          };
          syncBuiltinESMExports();
          const {extractPackedRuntimePackage}=await import(${JSON.stringify(moduleURL)});
          extractPackedRuntimePackage(${JSON.stringify(archive)},${JSON.stringify(output)});
          process.stdout.write(JSON.stringify(facts));
        `;
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
          encoding: "utf8",
          timeout: 10_000,
        });
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual(
          ["-tzf", "-tvzf", "-xzf"].map((command) => ({
            trusted: true,
            command,
            timeout: 120_000,
          })),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
