import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { FOLDER_RELEASE_TARGETS } from "../../../lib/folder-package-release.mjs";
import { check, failureCode, parsePrivateLabConfig, primaryCaseError } from "../desktop/proof.mjs";
import { privateModelProfile } from "../models/observed-model.mjs";
import {
  header,
  installed,
  repo,
  requireUnchangedInstallations,
  scratch,
  selectionReportIdentity,
} from "./installed.mjs";
import { selectionControl } from "./selection-probe.mjs";
import driverModules from "./driver-modules.generated.mjs";
import releasePlans from "./plans.json" with { type: "json" };

export const upgrades = ["LAB-0009", "LAB-0029", "LAB-0149", "LAB-0150", "LAB-0436"];
const folders = ["LAB-0141", "LAB-0113"];

const casePlans = releasePlans.cases;

export function cases() {
  return casePlans.map((plan) => ({ ...plan }));
}

function selectedPlans(ids) {
  return ids.map((id) => {
    const matches = casePlans.filter((plan) => plan.id === id);
    check(matches.length === 1, matches.length === 0 ? "unknown-case" : "ambiguous-case");
    return matches[0];
  });
}

const deferredReleaseCases = [
  "LAB-0003",
  "LAB-0007",
  "LAB-0023",
  "LAB-0038",
  "LAB-0128",
  "LAB-0129",
  "LAB-0131",
  "LAB-0132",
  "LAB-0147",
  "LAB-0180",
  "LAB-0181",
  "LAB-0183",
  "LAB-0184",
  "LAB-0384",
  "LAB-0388",
  "LAB-0412",
  "LAB-0424",
];

export function validateReleaseSelection(ids) {
  check(!ids.some((id) => deferredReleaseCases.includes(id)), "release-case-deferred-to-package-2");
}

const receipts = new Map([
  ["folders", (_, proof) => ({ asset: proof.asset })],
  ["publication", publicationOutcome],
  ["native-folders", nativeFolderOutcome],
  ["portable-release", (_, proof) => portableReleaseOutcome(proof)],
  ["native-portable-update", nativePortableUpdateOutcome],
  ["limited-browser-export", (_, { limitedExport }) => limitedBrowserExportOutcome(limitedExport)],
  [
    "cold-workbench-restore",
    (_, { coldWorkbenchRestore }, options) =>
      coldWorkbenchRestoreOutcome(coldWorkbenchRestore, options),
  ],
  ["files-creation-admission", (_, proof) => filesCreationAdmissionOutcome(proof)],
  ["workbench-retry-race", (_, proof) => workbenchRetryRaceOutcome(proof)],
  ["workbench-approval-reconnect", (_, proof) => workbenchApprovalReconnectOutcome(proof)],
  [
    "workbench-custom-agent-selection",
    (_, { agentSelections }) => {
      check(agentSelections === 2, "custom-agent-selection-count");
      return { agentSelections };
    },
  ],
  ["published-standalone", (_, proof) => standalonePublicationOutcome(proof)],
  ["published-npm-folders", (_, proof) => npmFolderPublicationOutcome(proof)],
  ["npm-closure", (_, proof) => npmClosureOutcome(proof)],
  ["desktop-platform-evidence", (_, proof) => desktopPlatformOutcome(proof)],
  ["linux-native-dialog", (_, proof) => linuxNativeDialogOutcome(proof)],
  ["checkout-gates", (_, proof) => checkoutToolsOutcome(proof)],
  ["npm-pr-resolver", (_, proof) => npmResolverOutcome(proof)],
  [
    "npm-prerelease-updater",
    (_, proof, { artifact, artifactPayloadSha256 }) =>
      npmUpdaterOutcome(proof, artifact, artifactPayloadSha256),
  ],
  ["speech-preparation", (_, proof) => speechPreparationOutcome(proof)],
  ["files-bind-admission", (_, proof) => filesBindOutcome(proof.bindAdmission, true)],
  [
    "customer-memory",
    (plan, proof, options) => memoryCaseOutcome(plan, proof.memoryAdmission, options, true),
  ],
  ["browser-opener", observedOpener],
]);

function outcome(plan, proof, options) {
  check(proof?.status === "passed" && proof.negativeControl === "passed", "incomplete-case");
  const project = receipts.get(plan.driver);
  if (project) return project(plan, proof, options);
  if (plan.model !== "local-profile") return {};
  check(/^[0-9a-f]{64}$/u.test(proof.modelSha256), "unidentified-model");
  return { modelSha256: proof.modelSha256 };
}

function workbenchRetryRaceOutcome(proof) {
  const expected = {
    retryRequests: 2,
    acceptedSuccessors: 1,
    retryConflicts: 1,
    nativeLeases: 1,
    terminalSuccesses: 1,
    fileEffects: 1,
  };
  const retryRace = Object.fromEntries(Object.keys(expected).map((field) => [field, proof[field]]));
  check(isDeepStrictEqual(retryRace, expected), "workbench-retry-race-evidence");
  return { retryRace };
}

function workbenchApprovalReconnectOutcome({ approvalReconnect } = {}) {
  const { decisions, approved, denied, changedFiles, reconnected } = approvalReconnect ?? {};
  check(
    decisions === 2 && approved === 1 && denied === 1 && changedFiles === 1 && reconnected === true,
    "workbench-approval-reconnect-evidence",
  );
  return { approvalReconnect: { decisions, approved, denied, changedFiles, reconnected } };
}

function bindArmOutcome(row, arm) {
  const failed = row?.status === "failed";
  const expected = {
    arm,
    status: failed ? "failed" : "passed",
    negativeControl: failed ? "unproven" : "passed",
    ...(failed ? { failureCode: row.failureCode } : {}),
  };
  check(
    isDeepStrictEqual(row, expected) &&
      (!failed ||
        (typeof expected.failureCode === "string" &&
          /^[a-z][a-z0-9-]{1,63}$/u.test(expected.failureCode))),
    "files-bind-arm-receipt",
  );
  return expected;
}

async function filesBindOutcome(rows, passed) {
  const { bindArms } = await import("../files/intents.mjs");
  check(Array.isArray(rows) && rows.length === bindArms.length, "files-bind-arm-receipt");
  const bindAdmission = bindArms.map((arm, index) => bindArmOutcome(rows[index], arm));
  check(bindAdmission.every((row) => row.status === "passed") === passed, "files-bind-arm-receipt");
  return { bindAdmission };
}

function speechPreparationOutcome({ speechPreparation }) {
  const expected = [
    { grounded: false, strippedGroupCount: 0, keptGroupCount: 2 },
    { grounded: true, strippedGroupCount: 1, keptGroupCount: 1 },
  ];
  check(isDeepStrictEqual(speechPreparation, expected), "speech-preparation-receipt");
  return { speechPreparation };
}

function npmClosureOutcome({ npmClosure }) {
  const {
    archiveSha256,
    lockfileSha256,
    packageVersion,
    archiveRequests,
    controls,
    optionalReachability,
  } = npmClosure ?? {};
  const digests = [archiveSha256, controls?.physical, controls?.unresolvable];
  check(
    [...digests, lockfileSha256].every((digest) => /^[a-f0-9]{64}$/u.test(digest)) &&
      new Set(digests).size === 3 &&
      /^\d+\.\d+\.\d+$/u.test(packageVersion) &&
      Number.isSafeInteger(archiveRequests) &&
      archiveRequests >= 3,
    "npm-closure-receipt",
  );
  return {
    npmClosure: {
      archiveSha256,
      lockfileSha256,
      packageVersion,
      archiveRequests,
      controls: { physical: controls.physical, unresolvable: controls.unresolvable },
      optionalReachability: npmOptionalReachability(optionalReachability),
    },
  };
}

function npmOptionalReachability(observed) {
  const { project, globalOmit, globalInclude } = observed ?? {};
  check(
    project === "omitted" &&
      ["omitted", "native"].includes(globalOmit) &&
      globalInclude === "native",
    "npm-closure-optional-receipt",
  );
  return { project, globalOmit, globalInclude };
}

function positiveIdentity(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function commitIdentity(value) {
  return /^[a-f0-9]{40}$/u.test(value);
}

function digestIdentity(value) {
  return /^[a-f0-9]{64}$/u.test(value);
}

function desktopPlatformOutcome({ desktopPlatforms }) {
  const { captureSha256, releaseId, releaseRunId, tag, releaseSha, qualificationTree, nativeJobs } =
    desktopPlatforms ?? {};
  check(
    digestIdentity(captureSha256) &&
      [releaseId, releaseRunId].every(positiveIdentity) &&
      /^v\d+\.\d+\.\d+$/u.test(tag) &&
      [releaseSha, qualificationTree].every(commitIdentity) &&
      isDeepStrictEqual(
        nativeJobs?.map(({ target }) => target),
        FOLDER_RELEASE_TARGETS,
      ) &&
      nativeJobs.every(({ id }) => positiveIdentity(id)),
    "desktop-platform-receipt",
  );
  const {
    linuxSecureReadJobId,
    linuxCiRunId,
    linuxStageArtifactCount,
    publishedLinuxArchiveCount,
  } = desktopPlatforms;
  check(
    [linuxSecureReadJobId, linuxCiRunId].every(positiveIdentity) &&
      [linuxStageArtifactCount, publishedLinuxArchiveCount].every((count) => count === 0),
    "desktop-platform-linux-receipt",
  );
  return {
    desktopPlatforms: {
      captureSha256,
      releaseId,
      releaseRunId,
      tag,
      releaseSha,
      qualificationTree,
      nativeJobs: nativeJobs.map(({ id, target }) => ({ id, target })),
      linuxSecureReadJobId,
      linuxCiRunId,
      linuxStageArtifactCount,
      publishedLinuxArchiveCount,
      linuxUnsupportedUiAndCli: "open",
      changedFeatureParity: "open",
    },
  };
}

function linuxNativeDialogOutcome({ linuxNativeDialog }) {
  const { supported, modeCount, refusalStatus, refusalCode, manualFolderOpened } =
    linuxNativeDialog ?? {};
  check(
    supported === false &&
      modeCount === 0 &&
      refusalStatus === 501 &&
      refusalCode === "NATIVE_DIALOG_UNSUPPORTED" &&
      manualFolderOpened === true,
    "linux-native-dialog-receipt",
  );
  return {
    linuxNativeDialog: { supported, modeCount, refusalStatus, refusalCode, manualFolderOpened },
  };
}

function checkoutToolsOutcome({ checkoutGates }) {
  const { tree, ci, portable, hosted, native } = checkoutGates ?? {};
  check(
    [tree, ci?.sha, portable?.sha].every(commitIdentity) &&
      [ci?.id, portable?.id].every(positiveIdentity),
    "checkout-hosted-subject",
  );
  return {
    checkoutGates: {
      tree,
      ci: { id: ci.id, sha: ci.sha },
      portable: { id: portable.id, sha: portable.sha },
      ...checkedCheckoutTools(hosted, native),
    },
  };
}

function checkedCheckoutTools(hosted, native) {
  const { core, build, native: nativeJob, coverageShards, captureSha256 } = hosted ?? {};
  const { usearchSha256, ripgrepSha256 } = native ?? {};
  check(
    [core, build, nativeJob].every(positiveIdentity) &&
      coverageShards === 6 &&
      [usearchSha256, ripgrepSha256, captureSha256].every(digestIdentity),
    "checkout-hosted-native-receipt",
  );
  return {
    hosted: { core, build, native: nativeJob, coverageShards, captureSha256 },
    native: { usearchSha256, ripgrepSha256 },
  };
}

function npmResolverOutcome({ resolver }) {
  const { version, workflowSha256, boundary } = resolver ?? {};
  check(
    /^\d+\.\d+\.\d+$/u.test(version) &&
      digestIdentity(workflowSha256) &&
      boundary === "npm-and-gh-command-stand-ins",
    "npm-resolver-receipt",
  );
  return { resolver: { version, workflowSha256, boundary } };
}

function npmUpdaterOutcome({ npmPrereleaseUpdate }, artifact, artifactPayloadSha256) {
  const {
    version,
    installedFrom,
    updaterPayloadSha256,
    target,
    stableReleaseId,
    latestMetadataSha256,
    stableArchiveSha256,
    companionReleaseId,
    companionMetadataSha256,
    companionArchiveSha256,
  } = npmPrereleaseUpdate ?? {};
  check(
    artifact &&
      artifact.productVersion === version &&
      artifact.from === installedFrom &&
      updaterPayloadSha256 === artifactPayloadSha256 &&
      ["macos-arm64", "macos-x64"].includes(target) &&
      [stableReleaseId, companionReleaseId].every(positiveIdentity) &&
      [
        updaterPayloadSha256,
        latestMetadataSha256,
        stableArchiveSha256,
        companionMetadataSha256,
        companionArchiveSha256,
      ].every(digestIdentity),
    "npm-prerelease-updater-receipt",
  );
  return {
    npmPrereleaseUpdate: {
      version,
      installedFrom,
      updaterPayloadSha256,
      target,
      stableReleaseId,
      latestMetadataSha256,
      stableArchiveSha256,
      companionReleaseId,
      companionMetadataSha256,
      companionArchiveSha256,
    },
  };
}

function npmFolderPublicationOutcome({ npmFolderPublication }) {
  const { id, version, tag, publishedAt, runId, commit, targets } = npmFolderPublication ?? {};
  check(
    [id, runId].every((value) => Number.isSafeInteger(value) && value > 0) &&
      /^\d+\.\d+\.\d+$/u.test(version) &&
      tag === "npm-folder-" + version &&
      Number.isFinite(Date.parse(publishedAt)) &&
      /^[a-f0-9]{40}$/u.test(commit) &&
      isDeepStrictEqual(targets, FOLDER_RELEASE_TARGETS),
    "npm-folder-publication-receipt",
  );
  const {
    observedOwnerRun,
    observedAttestationStep,
    attestationVerification,
    unauthorizedOwnerRefusal,
  } = npmFolderPublication;
  check(
    [observedOwnerRun, observedAttestationStep].every((value) => value === true) &&
      [attestationVerification, unauthorizedOwnerRefusal].every((value) => value === "open"),
    "npm-folder-publication-receipt-scope",
  );
  return {
    npmFolderPublication: {
      id,
      version,
      tag,
      publishedAt,
      runId,
      commit,
      targets,
      observedOwnerRun,
      observedAttestationStep,
      attestationVerification,
      unauthorizedOwnerRefusal,
    },
  };
}

function publishedAssetOutcome({ id, size, sha256 }) {
  check(
    Number.isSafeInteger(id) &&
      id > 0 &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      /^[a-f0-9]{64}$/u.test(sha256),
    "standalone-publication-receipt-asset",
  );
  return { id, size, sha256 };
}

function standalonePublicationOutcome({ publishedStandalone }) {
  const {
    id,
    tag,
    version,
    commit,
    matrixSha256,
    latestMetadataSha256,
    pinnedMetadataSha256,
    pairs,
  } = publishedStandalone ?? {};
  check(
    Number.isSafeInteger(id) &&
      id > 0 &&
      /^\d+\.\d+\.\d+$/u.test(version) &&
      tag === "v" + version &&
      /^[a-f0-9]{40}$/u.test(commit) &&
      [matrixSha256, latestMetadataSha256, pinnedMetadataSha256].every((digest) =>
        /^[a-f0-9]{64}$/u.test(digest),
      ) &&
      isDeepStrictEqual(
        pairs?.map(({ target }) => target),
        FOLDER_RELEASE_TARGETS,
      ),
    "standalone-publication-receipt",
  );
  const assets = pairs.map(({ target, portable, standalone }) => ({
    target,
    portable: publishedAssetOutcome(portable),
    standalone: publishedAssetOutcome(standalone),
  }));
  check(
    new Set(assets.flatMap(({ portable, standalone }) => [portable.id, standalone.id])).size === 6,
    "standalone-publication-receipt-duplicate",
  );
  return {
    publishedStandalone: {
      id,
      tag,
      version,
      commit,
      matrixSha256,
      latestMetadataSha256,
      pinnedMetadataSha256,
      pairs: assets,
    },
  };
}

function boundedMemoryRange({ min, max }, physical) {
  check(
    Number.isSafeInteger(min) &&
      Number.isSafeInteger(max) &&
      min > 0 &&
      min <= max &&
      max <= physical,
    "customer-memory-receipt-range",
  );
  return { min, max };
}

function memoryHostWindow(host, physical) {
  const { count, pressure, hostPhysicalBytes } = host;
  check(
    Number.isSafeInteger(count) &&
      count >= 2 &&
      ["normal", "warning"].includes(pressure) &&
      Number.isSafeInteger(hostPhysicalBytes) &&
      hostPhysicalBytes >= physical,
    "customer-memory-receipt-window",
  );
  return {
    count,
    pressure,
    hostPhysicalBytes,
    available: boundedMemoryRange(host.available, physical),
    osAvailable: boundedMemoryRange(host.osAvailable, hostPhysicalBytes),
    free: boundedMemoryRange(host.free, hostPhysicalBytes),
    ideResident: boundedMemoryRange(host.ideResident, hostPhysicalBytes),
  };
}

function completedMemoryTurn({ remoteRequests, remoteResponses, memoryQueued }) {
  check(
    Number.isSafeInteger(remoteRequests) &&
      Number.isSafeInteger(remoteResponses) &&
      remoteResponses >= 1 &&
      remoteRequests >= remoteResponses,
    "customer-memory-receipt-provider",
  );
  check(typeof memoryQueued === "boolean", "customer-memory-receipt-queue-history");
  return { remoteRequests, remoteResponses, memoryQueued };
}

function memoryBffReceipt({ reads, available, pressureReads, pressure }, physical) {
  check(
    Number.isSafeInteger(reads) &&
      reads > 0 &&
      ((pressureReads === 0 && pressure === undefined) ||
        (pressureReads === reads && ["normal", "warning"].includes(pressure))),
    "customer-memory-receipt-bff-readings",
  );
  return { reads, available: boundedMemoryRange(available, physical), pressureReads, pressure };
}

function memoryReceiptTrial(sample, physical) {
  const { state } = sample;
  const host = memoryHostWindow(sample.host, physical);
  const admission = memoryBffReceipt(sample.admission, physical);
  if (state === "succeeded") return { state, host, admission, ...completedMemoryTurn(sample) };
  check(
    state === "queued-memory-pressure" &&
      sample.recovery?.state === "succeeded" &&
      sample.recovery.memoryQueued === true,
    "customer-memory-receipt-state",
  );
  return {
    state,
    host,
    admission,
    recovery: {
      state: "succeeded",
      host: memoryHostWindow(sample.recovery.host, physical),
      admission: memoryBffReceipt(sample.recovery.admission, physical),
      ...completedMemoryTurn(sample.recovery),
    },
  };
}

function memoryReceiptLane(lane, physical) {
  const { version, modelSha256, runtime, observations } = lane;
  check(
    /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version) &&
      /^[a-f0-9]{64}$/u.test(modelSha256) &&
      ["portable-release", "npm-runtime-package"].includes(runtime.origin) &&
      /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(runtime.version),
    "customer-memory-receipt-subject",
  );
  return {
    version,
    modelSha256,
    runtime: { origin: runtime.origin, version: runtime.version },
    observations: Object.fromEntries(
      ["baseline", "low-available", "pressurized"].map((phase) => [
        phase,
        memoryReceiptTrial(observations[phase], physical),
      ]),
    ),
  };
}

function checkMemoryArtifacts(reference, candidate, options, verified) {
  const { previousArtifact = {}, artifact = {} } = options;
  check(
    reference.version === previousArtifact.productVersion &&
      verified.reference(previousArtifact, options.previousArtifactIntegrity) &&
      typeof artifact.bin === "string" &&
      typeof previousArtifact.bin === "string" &&
      artifact.bin !== previousArtifact.bin &&
      candidate.version === artifact.productVersion &&
      verified.candidate(artifact, options.artifactIntegrity) &&
      reference.modelSha256 === candidate.modelSha256,
    "customer-memory-receipt-artifacts",
  );
}

function checkMemoryObservation(sample, version, phase, proof, assertWorkbenchMemoryWindow) {
  check(sample.host.hostPhysicalBytes === proof.hostPhysicalBytes, "customer-memory-receipt-host");
  assertWorkbenchMemoryWindow(sample.host, phase);
  const measured = version === "1.7.1" ? sample.host.pressure : undefined;
  check(sample.admission.pressure === measured, "customer-memory-receipt-bff-pressure");
  assertWorkbenchMemoryWindow(
    {
      ...sample.host,
      available: sample.admission.available,
      osAvailable: undefined,
    },
    phase,
  );
}

async function checkMemoryLanes(reference, candidate, options, proof, passed) {
  const {
    admittedWithoutWorkbenchMemoryWait,
    assertComparableBffMemory,
    assertComparableWorkbenchPressure,
    assertWorkbenchMemoryWindow,
    isOfficialWorkbenchMemoryReference,
    isOfficialWorkbenchMemoryCandidate,
    correctWorkbenchMemoryLanes,
  } = await import("../workbench/modes.mjs");
  checkMemoryArtifacts(reference, candidate, options, {
    reference: isOfficialWorkbenchMemoryReference,
    candidate: isOfficialWorkbenchMemoryCandidate,
  });
  for (const { observations, version } of [reference, candidate]) {
    const baseline = observations.baseline;
    check(admittedWithoutWorkbenchMemoryWait(baseline), "customer-memory-receipt-baseline");
    for (const [phase, sample] of Object.entries(observations)) {
      checkMemoryObservation(sample, version, phase, proof, assertWorkbenchMemoryWindow);
      if (sample.recovery) {
        checkMemoryObservation(
          sample.recovery,
          version,
          "recovered",
          proof,
          assertWorkbenchMemoryWindow,
        );
      }
    }
  }
  for (const phase of ["low-available", "pressurized"]) {
    const observed = reference.observations[phase];
    const current = candidate.observations[phase];
    check(observed.state === "queued-memory-pressure", "customer-memory-receipt-reference-control");
    assertComparableWorkbenchPressure(observed.host, current.host);
    assertComparableBffMemory(observed.admission, current.admission);
  }
  check(
    correctWorkbenchMemoryLanes(candidate.observations) === passed,
    "customer-memory-receipt-candidate-outcome",
  );
}

function validMeasuredMemoryCapacity(kind, physicalBytes, hostPhysicalBytes) {
  return (
    physicalBytes === 32 * 1024 ** 3 &&
    (kind === "simulated-macos"
      ? hostPhysicalBytes > physicalBytes
      : hostPhysicalBytes === physicalBytes)
  );
}

function memoryReceiptHost(plan, proof) {
  const {
    platform,
    arch,
    theme,
    hostKind,
    physicalBytes,
    hostPhysicalBytes,
    simulatedWorkload,
    provider,
  } = proof ?? {};
  const simulated = hostKind === "simulated-macos";
  check(
    platform === "darwin" &&
      ["arm64", "x64"].includes(arch) &&
      theme === plan.theme &&
      ["physical", "verified-vm", "simulated-macos"].includes(hostKind) &&
      validMeasuredMemoryCapacity(hostKind, physicalBytes, hostPhysicalBytes) &&
      provider === "remote-litellm-observed-tls",
    "customer-memory-receipt-shape",
  );
  if (simulated)
    check(
      isDeepStrictEqual(simulatedWorkload, {
        intellij: 2 * 1024 ** 3,
        browser: 1024 ** 3,
        teams: 1024 ** 3,
      }),
      "customer-memory-receipt-workload",
    );
  return {
    platform,
    arch,
    theme,
    hostKind,
    physicalBytes,
    hostPhysicalBytes,
    ...(simulated ? { simulatedWorkload } : {}),
    provider,
  };
}

async function memoryCaseOutcome(plan, proof, options, passed) {
  const host = memoryReceiptHost(plan, proof);
  const reference = memoryReceiptLane(proof.reference, host.physicalBytes);
  const candidate = memoryReceiptLane(proof.candidate, host.physicalBytes);
  await checkMemoryLanes(reference, candidate, options, host, passed);
  return {
    memoryAdmission: { ...host, reference, candidate },
  };
}

function portableStageOutcome(unsigned) {
  const { appleSignature, candidateSha256, candidateManifestSha256, metadataVersion } =
    unsigned ?? {};
  check(
    unsigned?.staged === true &&
      unsigned.transport === "captured-release-assets" &&
      ["unsigned", "ad-hoc"].includes(appleSignature) &&
      [candidateSha256, candidateManifestSha256].every((digest) =>
        /^[0-9a-f]{64}$/u.test(digest),
      ) &&
      Number.isSafeInteger(metadataVersion),
    "portable-release-incomplete",
  );
  return {
    appleSignature,
    candidateSha256,
    candidateManifestSha256,
    metadataVersion,
    transport: unsigned.transport,
  };
}

function portableReleaseOutcome(proof) {
  const { nativeCopies, appleSignature, currentManifestSha256 } = proof;
  const { target, version, archiveSha256 } = proof.asset ?? {};
  check(
    nativeCopies === 2 &&
      /^macos-(?:arm64|x64)$/u.test(target) &&
      typeof version === "string" &&
      /^[0-9a-f]{64}$/u.test(archiveSha256) &&
      /^[0-9a-f]{64}$/u.test(currentManifestSha256) &&
      ["unsigned", "ad-hoc", "team-identified"].includes(appleSignature),
    "portable-release-incomplete",
  );
  return {
    asset: { target, version, archiveSha256 },
    portable: {
      nativeCopies,
      appleSignature,
      currentManifestSha256,
      unsigned: portableStageOutcome(proof.unsigned),
    },
  };
}

function portableUpdaterAsset(proof) {
  const { releaseId, target, candidateAssetId, candidateSha256, transport } = proof;
  check(
    releaseId === 490479042 &&
      target === "macos-arm64" &&
      Number.isSafeInteger(candidateAssetId) &&
      candidateAssetId > 0 &&
      /^[a-f0-9]{64}$/u.test(candidateSha256) &&
      transport === "live-github-release",
    "native-portable-update-asset",
  );
  return { releaseId, target, candidateAssetId, candidateSha256, transport };
}

function nativePortableUpdateOutcome(plan, proof) {
  const {
    theme,
    currentVersion,
    successorVersion,
    nativeReceiptCount,
    applePosture,
    browserOpener,
  } = proof;
  check(
    theme === plan.theme &&
      currentVersion === "1.7.0" &&
      successorVersion === "1.7.1" &&
      nativeReceiptCount === 14 &&
      ["unsigned", "ad-hoc"].includes(applePosture) &&
      browserOpener === "observed-local-file-handoff",
    "native-portable-update-identity",
  );
  const { succeeded, sameVolumeDirectoryReplaced, refusedBeforeCommit, oldGenerationPreserved } =
    proof;
  check(
    [succeeded, sameVolumeDirectoryReplaced, refusedBeforeCommit, oldGenerationPreserved].every(
      (witness) => witness === true,
    ),
    "native-portable-update-outcome",
  );
  return {
    portableUpdate: {
      ...portableUpdaterAsset(proof),
      theme,
      currentVersion,
      successorVersion,
      nativeReceiptCount,
      applePosture,
      browserOpener,
      succeeded,
      sameVolumeDirectoryReplaced,
      refusedBeforeCommit,
      oldGenerationPreserved,
    },
  };
}

function limitedBrowserExportOutcome({ offline, unpaired }) {
  check(
    offline === "service-unavailable" && unpaired === "session-unavailable",
    "browser-report-receipt-dispositions",
  );
  return { limitedExport: { offline, unpaired } };
}

function filesCreationAdmissionOutcome({
  creationCommitted,
  pendingScopeWrites,
  pendingEdgePublished,
  sameChatBound,
  settledScopeWrites,
  oppositeVerdictRejected,
  readinessInferences,
  admissionInferences,
}) {
  check(
    creationCommitted === true &&
      pendingScopeWrites === 0 &&
      pendingEdgePublished === false &&
      sameChatBound === true &&
      settledScopeWrites === 1 &&
      oppositeVerdictRejected === true &&
      readinessInferences === 1 &&
      admissionInferences === 0,
    "files-creation-admission-receipt",
  );
  return {
    creationAdmission: {
      creationCommitted,
      pendingScopeWrites,
      pendingEdgePublished,
      sameChatBound,
      settledScopeWrites,
      oppositeVerdictRejected,
      readinessInferences,
      admissionInferences,
    },
  };
}

function coldWorkbenchReleasePair(
  { previousVersion, currentVersion },
  { previousArtifact, artifact },
) {
  check(
    previousArtifact?.from === "npm" &&
      artifact?.from === "npm" &&
      previousVersion === previousArtifact.productVersion &&
      currentVersion === artifact.productVersion &&
      previousArtifact.bin !== artifact.bin,
    "workbench-cold-restore-releases",
  );
  return { previousVersion, currentVersion };
}

function coldWorkbenchRestoreOutcome(proof, options) {
  const {
    restoredWindows,
    draftReads,
    originReports,
    sameStore,
    changedRepositoryRejected,
    changedDraftRejected,
    metadataRequests,
    inferenceRequests,
  } = proof;
  check(
    restoredWindows === 2 &&
      draftReads === 4 &&
      originReports === 4 &&
      sameStore === true &&
      changedRepositoryRejected === true &&
      changedDraftRejected === true &&
      Number.isSafeInteger(metadataRequests) &&
      metadataRequests >= 0 &&
      inferenceRequests === 0,
    "workbench-cold-restore-witnesses",
  );
  return {
    coldWorkbenchRestore: {
      ...coldWorkbenchReleasePair(proof, options),
      restoredWindows,
      draftReads,
      originReports,
      sameStore,
      changedRepositoryRejected,
      changedDraftRejected,
      metadataRequests,
      inferenceRequests,
    },
  };
}

function nativeFolderOutcome(plan, { asset, native }) {
  check(
    asset &&
      native?.platform === process.platform &&
      native.arch === process.arch &&
      native.theme === plan.theme,
    "native-folder-receipt",
  );
  return { asset, native };
}

const publicationSizes = new Map([
  ["LAB-0128", [5, 0, 0]],
  // A published release counts twice: its tag build and the dispatch that qualified it.
  ["LAB-0129", [2, 4, 1]],
  ["LAB-0131", [6, 0, 0]],
  ["LAB-0132", [6, 12, 3]],
]);

function publicationHex(value, digits) {
  return typeof value === "string" && value.length === digits && /^[a-f0-9]+$/u.test(value);
}

function publicationRunReceipt({ id, attempt, commit }) {
  check(Number.isSafeInteger(id) && id > 0, "publication-run-id");
  check(Number.isSafeInteger(attempt) && attempt > 0, "publication-run-attempt");
  check(publicationHex(commit, 40), "publication-run-commit");
  return { id, attempt, commit };
}

function publicationArtifactReceipt({ id, sha256 }) {
  check(Number.isSafeInteger(id) && id > 0 && publicationHex(sha256, 64), "publication-artifact");
  return { id, sha256 };
}

function publicationRegistryReceipt({ attempts, delayMs, campaigns } = {}) {
  check(attempts === 80 && delayMs === 60_000 && campaigns === 4, "publication-registry-policy");
  return { registryReplay: { attempts, delayMs, campaigns } };
}

function publishedRunEvidence(id, { runs, artifacts = [], packages = [] }) {
  const [runCount, assetCount, packageCount] = publicationSizes.get(id);
  check(
    runs?.length === runCount &&
      artifacts.length === assetCount &&
      packages.length === packageCount,
    "publication-receipt-shape",
  );
  check(
    packages.every((sha256) => publicationHex(sha256, 64)),
    "publication-tarball-digest",
  );
  return {
    runs: runs.map(publicationRunReceipt),
    artifacts: artifacts.map(publicationArtifactReceipt),
    packages,
  };
}

function publicationOutcome({ id }, { publication }) {
  check(publication, "publication-receipt-missing");
  if (id === "LAB-0130")
    return { publication: publicationRegistryReceipt(publication.registryReplay) };
  const { producers, releaseCommit } = publication;
  const observed = publishedRunEvidence(id, publication);
  if (id === "LAB-0128") {
    check(publicationHex(releaseCommit, 40), "publication-release-commit");
    observed.releaseCommit = releaseCommit;
  }
  if (id === "LAB-0129") {
    check(
      producers?.length === 3 &&
        producers.includes(2) &&
        producers.filter((attempt) => attempt === 1).length === 2,
      "publication-producing-attempts",
    );
    observed.producers = producers;
  }
  return { publication: observed };
}

function observedOpener(plan, proof) {
  const { platform, theme, opener, launches, uiReconnects, control } = proof;
  check(
    platform === "darwin" &&
      theme === plan.theme &&
      opener === plan.evidenceKind &&
      launches === 3 &&
      uiReconnects === 2 &&
      control === "opener-refused",
    "desktop-opener-receipt",
  );
  return { observedOpener: { launches, uiReconnects, control } };
}

const drivers = {
  "customer-memory": async (options) => customerMemory(options),
  publication: async ({ id, evidence }) =>
    (await import("../publication/index.mjs")).run({ id, root: evidence }),
  workbench: async ({ id, evidence }) =>
    (await import("../workbench/index.mjs")).run({ id, root: evidence }),
  "selected-outcomes": selectionControl,
};

async function invoke(plan, options) {
  const bindings = releasePlans.drivers;
  if (Object.hasOwn(bindings, plan.driver)) {
    const { source, entry } = bindings[plan.driver];
    check(Object.hasOwn(driverModules, source), "unregistered-driver-module");
    const module = await driverModules[source]();
    check(
      Object.hasOwn(module, entry) && typeof module[entry] === "function",
      "unregistered-driver-entry",
    );
    return module[entry](options);
  }
  check(Object.hasOwn(drivers, plan.driver), "unregistered-driver");
  return drivers[plan.driver](options);
}

function customerHost(evidence) {
  check(process.platform === "darwin", "workbench-memory-skip-host-unsupported");
  const stat = typeof evidence === "string" && lstatSync(evidence, { throwIfNoEntry: false });
  check(
    stat?.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
    "workbench-memory-skip-host-evidence-private-directory",
  );
  const directory = realpathSync(evidence);
  const fromRepo = relative(realpathSync(repo), directory);
  check(
    isAbsolute(fromRepo) || fromRepo === ".." || fromRepo.startsWith(".." + sep),
    "workbench-memory-skip-host-evidence-outside-checkout",
  );
  const source = readOwnerPrivateFile(join(directory, "memory-host.json"), { maxBytes: 4096 });
  check(source, "workbench-memory-skip-host-not-configured");
  const memoryHost = parsePrivateLabConfig(source, "workbench-memory-skip-host-json");
  if (memoryHost.kind !== "simulated-macos")
    check(totalmem() === 32 * 1024 ** 3, "workbench-memory-skip-requires-32-gib");
  return { directory, memoryHost };
}

async function customerHostPhase(directory, theme, phase, { trial, productVersion, signal }) {
  const nonce = randomUUID();
  const path = join(directory, "phase-" + nonce);
  writeFileSync(
    path + ".request.json",
    JSON.stringify({ nonce, theme, phase, trial, productVersion }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  while (!signal.aborted) {
    const acknowledgement = readOwnerPrivateFile(path + ".ready", { maxBytes: 128 });
    if (acknowledgement?.trim() === nonce) return;
    await wait(250, undefined, { signal });
  }
  signal.throwIfAborted();
}

async function customerMemory(options) {
  const { evidence, theme } = options;
  const host = customerHost(evidence);
  const { installedWorkbenchMemoryAdmission } = await import("../workbench/modes.mjs");
  return installedWorkbenchMemoryAdmission({
    ...options,
    remoteProfile: await options.remoteProfileReady(),
    memoryHost: host.memoryHost,
    awaitHostPhase: (phase, context) => customerHostPhase(host.directory, theme, phase, context),
  });
}

function bindCustomerModel({ configPath, modelCredentials }) {
  let factory;
  return () => {
    factory ??= import("../models/transport.mjs").then(({ pinRemoteLiteLlmProfile }) =>
      pinRemoteLiteLlmProfile(configPath, modelCredentials),
    );
    return factory;
  };
}

function driverOptions(plan, options, root, theme) {
  const { configPath, modelCredentials, recordFailure: _recordFailure, ...provided } = options;
  const selected = { ...provided, id: plan.id, root, theme };
  if (plan.model !== "local-profile") return selected;
  const profile = privateModelProfile(configPath, root, modelCredentials);
  return {
    ...selected,
    configPath: profile.configPath,
    modelCredentials: profile.credentials,
    env: plan.id === "LAB-0023" ? undefined : profile.credentials,
  };
}

const skipPrefixes = new Map([
  ["LAB-0388", "windows-project-recorder-skip"],
  ["LAB-0405", "workbench-recovery-skip-"],
  ["LAB-0005", "workbench-recovery-skip-"],
  ["LAB-0412", "workbench-memory-skip-"],
  ["LAB-0419", "npm-closure-skip-"],
  ["LAB-0424", "linux-dialog-skip-host"],
]);

async function failedFilesBind(result, error, recordFailure) {
  const rows = primaryCaseError(error)?.bindAdmission;
  if (rows === undefined) return result;
  try {
    return { ...result, ...(await filesBindOutcome(rows, false)) };
  } catch (receiptError) {
    recordFailure?.({ id: result.id, theme: result.theme }, receiptError);
    return { ...result, failureCode: "files-bind-arm-receipt" };
  }
}

async function failedCase(row, error, options) {
  const code = failureCode(error);
  const skipPrefix = skipPrefixes.get(row.id);
  // A failed cleanup may have left a process behind, so it is never reported as a skip.
  const skipped =
    skipPrefix !== undefined && code.startsWith(skipPrefix) && primaryCaseError(error) === error;
  const result = {
    ...row,
    status: skipped ? "skipped" : "failed",
    negativeControl: "unproven",
    failureCode: code,
  };
  if (row.id === "LAB-0431") return failedFilesBind(result, error, options.recordFailure);
  if (
    row.id === "LAB-0412" &&
    ["workbench-memory-admission-still-queued", "workbench-memory-warning-did-not-hold"].includes(
      code,
    )
  ) {
    try {
      const { memoryAdmission } = primaryCaseError(error);
      return { ...result, ...(await memoryCaseOutcome(row, memoryAdmission, options, false)) };
    } catch (receiptError) {
      options.recordFailure?.({ id: row.id, theme: row.theme }, receiptError);
      return { ...result, failureCode: "customer-memory-receipt-invalid" };
    }
  }
  return result;
}

async function execute(plan, options, exercise) {
  const prepared =
    plan.driver === "customer-memory"
      ? { ...options, remoteProfileReady: bindCustomerModel(options) }
      : options;
  const results = [];
  for (const theme of plan.ui ? ["light", "dark"] : [undefined]) {
    const row = { ...plan, theme };
    try {
      const proof = await scratch((root) =>
        exercise(plan, driverOptions(plan, prepared, root, theme)),
      );
      results.push({
        ...row,
        ...(await outcome(row, proof, options)),
        status: "passed",
        negativeControl: "passed",
      });
    } catch (error) {
      options.recordFailure?.({ id: plan.id, theme }, error);
      results.push(await failedCase(row, error, options));
    }
  }
  return results;
}

export async function runCases(ids, options, exercise = invoke) {
  check(ids.length > 0 && new Set(ids).size === ids.length, "invalid-selection");
  return collectCases(selectedPlans(ids), options, exercise);
}

async function collectCases(plans, options, exercise) {
  const rows = [];
  for (const plan of plans) rows.push(...(await execute(plan, options, exercise)));
  return { passed: rows.every((row) => row.status === "passed"), rows };
}

export async function nativeFolderCases(ids, evidence, exercise = invoke, recordFailure) {
  check(
    Array.isArray(ids) &&
      ids.length > 0 &&
      new Set(ids).size === ids.length &&
      ids.every((id) => folders.includes(id)) &&
      typeof evidence === "string" &&
      evidence.length > 0,
    "invalid-native-folder-selection",
  );
  const plans = ids.map(nativeFolderPlan);
  const { rows } = await collectCases(plans, { evidence, recordFailure }, exercise);
  checkNativeSubjects(ids, rows);
  return { rows, passed: rows.every(({ status }) => status === "passed") };
}

export function nativeFolderPlan(id) {
  return folders.includes(id)
    ? { id, driver: "native-folders", model: "none", ui: true, evidenceKind: "native-folders" }
    : undefined;
}

function checkNativeSubjects(ids, rows) {
  for (const id of ids) {
    const [light, dark] = rows.filter((row) => row.id === id);
    if (light.asset && dark.asset && !isDeepStrictEqual(light.asset, dark.asset)) {
      dark.status = "failed";
      dark.negativeControl = "unproven";
      dark.failureCode = "native-folder-custody-changed";
    }
  }
}

export async function nativeFoldersReport(values, { recordFailure }) {
  const version = header("native-folder-controls", "release-lab-native-folders");
  return {
    ...version,
    ...(await nativeFolderCases(values.case, values.evidence, invoke, recordFailure)),
  };
}

export function validateInputs(values, { release = false } = {}) {
  const ids = values.case;
  check(
    Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length,
    "invalid-selection",
  );
  if (release) validateReleaseSelection(ids);
  const plans = selectedPlans(ids);
  validateModelSelection(ids, plans);
  const need = inputRequirements(ids, plans);
  for (const [key, required] of Object.entries(need)) {
    check(required ? Boolean(values[key]) : values[key] === undefined, "invalid-" + key);
  }
}

function validateModelSelection(ids, plans) {
  const installedRun = plans.some((plan) => plan.ui);
  check(
    plans.every((plan) => plan.ui === installedRun),
    "mixed-evidence",
  );
  check(
    !ids.includes("LAB-0009") ||
      plans.filter((plan) => plan.model === "local-profile").length === 1,
    "mixed-model-profiles",
  );
  check(!ids.includes("LAB-0412") || ids.length === 1, "mixed-customer-memory");
}

function inputRequirements(ids, plans) {
  const customer = ids.includes("LAB-0412");
  return {
    artifact: plans.some(
      (plan) =>
        (plan.ui && plan.driver !== "native-portable-update") ||
        plan.driver === "npm-prerelease-updater",
    ),
    previous: customer || ids.some((id) => upgrades.includes(id)),
    profile: customer || plans.some((plan) => plan.model === "local-profile"),
    evidence: plans.some((plan) =>
      [
        "publication",
        "workbench",
        "folders",
        "portable-release",
        "native-portable-update",
        "customer-memory",
        "published-standalone",
        "published-npm-folders",
        "npm-closure",
        "desktop-platform-evidence",
        "checkout-gates",
        "npm-prerelease-updater",
      ].includes(plan.driver),
    ),
  };
}

export async function caseReport(values, { modelCredentials, recordFailure }) {
  validateInputs(values, { release: true });
  const { kind, instrumentId } = selectionReportIdentity(values.case);
  const version = header(kind, instrumentId);
  const candidate = values.artifact && installed(values.artifact);
  const previous = values.previous && installed(values.previous);
  const { artifact, subject = {} } = candidate || {};
  const result = await runCases(values.case, {
    evidence: values.evidence,
    artifact,
    artifactIntegrity: subject.integrity,
    artifactDigest: subject.sha256,
    artifactPayloadSha256: subject.payloadSha256,
    previousArtifact: previous?.artifact,
    previousArtifactIntegrity: previous?.subject.integrity,
    configPath: values.profile,
    modelCredentials,
    recordFailure,
  });
  requireUnchangedInstallations(candidate, previous);
  return { ...version, candidate: candidate?.subject, previous: previous?.subject, ...result };
}
