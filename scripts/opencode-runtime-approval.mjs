#!/usr/bin/env node
// The owner's side of the OpenCode update channel (#4679). An installed Keiko runs a newer OpenCode
// release without a rebuild when its runtime package carries an approval signed with the owner's
// key and the release keeps the protocol surface the build was qualified against
// (packages/keiko-server/src/coding-runtime/opencodeRuntimeAdmission.ts). This script makes the key,
// signs one runtime package and verifies the result. docs/coding-runtime/opencode-upgrade.md says
// when to use it.
//
//   keygen                 Creates the Ed25519 key in the macOS login keychain (create-only: an
//                          existing key is never replaced) and prints only its public half and key
//                          id, after checking that the keychain holds exactly that key.
//   qualify <package-dir> --upstream-version <v> --commit <sha> --raw-schema-sha256 <hex>
//        --protocol-surface-sha256 <hex> --receipt <file>
//                          Runs the shipping build's required suites for this package's native
//                          target. A successful body-free receipt names the host and suite evidence,
//                          exact candidate and payload digests, shipping pin and checkout commit.
//   sign <package-dir> --upstream-version <v> --commit <sha> --raw-schema-sha256 <hex>
//        --protocol-surface-sha256 <hex> --qualification <file>
//                          Signs the runtime package in <package-dir> (its own payload digests are
//                          read from the files) and writes runtime/opencode-runtime-approval.json,
//                          only when the qualification receipt names exactly this package, these
//                          payload bytes and this checkout's commit, so a rebuilt payload of the
//                          same version is never signed for one that was qualified. Run both from a
//                          build of the Keiko version installations run, never from the scratch
//                          checkout that staged the new release.
//   verify <package-dir> [--public-key <pem-file>]
//                          The publication check. Runs the shipping build's own package admission
//                          (judgeNpmLaneRuntimePackage, the one discovery runs) on the final package:
//                          the signature against the keys compiled into this build, the approval's
//                          qualification and version order, the OpenCode payload, license and SBOM,
//                          and the secure-read helper, Windows supervisor and native directory
//                          against this build's compiled pins. Run it from a build of the shipping
//                          Keiko version. `--public-key` only adds a diagnostic line about that
//                          key's signature; it never makes the check pass. The package must keep
//                          the packer's execute bits on OpenCode and the secure-read helper (macOS):
//                          an extracted copy with normalized modes is refused as
//                          payload-not-executable.
//
// The private key never leaves the keychain except into this process's memory while signing, and
// nothing here prints it.
import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { machine, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";

import { resolveHostExecutable } from "./lib/host-executable.mjs";

export const KEYCHAIN_SERVICE = "keiko-opencode-runtime-approval";
export const KEYCHAIN_ACCOUNT = "owner-signing-key";
const APPROVAL_PATH = ["runtime", "opencode-runtime-approval.json"];
const PAYLOAD = ["runtime", "opencode-compatible", "payload"];
const DIGEST = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const TARGET_BY_PACKAGE = {
  "@oscharko-dev/keiko-coding-runtime-darwin-arm64": "macos-arm64",
  "@oscharko-dev/keiko-coding-runtime-darwin-x64": "macos-x64",
  "@oscharko-dev/keiko-coding-runtime-win32-x64": "windows-x64",
};
const SILENT_SINK = Object.freeze({ write: () => undefined });
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const QUALIFICATION_KIND = "keiko-opencode-runtime-qualification";
const QUALIFICATION_SCHEMA = 3;
const MAX_QUALIFICATION_BYTES = 64 * 1024;
const QUALIFICATION_REPOSITORY = "oscharko-dev/Keiko";
const QUALIFICATION_WORKFLOW = `${QUALIFICATION_REPOSITORY}/.github/workflows/opencode-runtime-qualification.yml`;
// GHSA-wjmr-j3rp-mh2g and GHSA-4mq3-hpgx-9cx8 fix exact signer path and source-ref matching.
const MINIMUM_ATTESTATION_GH_VERSION = [2, 102, 0];
const SHIPPING_VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u;
const SERVER_ROOT = join(REPO_ROOT, "packages", "keiko-server");
const SUITE_ROOT = join(SERVER_ROOT, "src", "coding-runtime");
const WINDOWS_TARGET = "windows-x64";
const WINDOWS_RELAY_PROBE = "windows-relay-confinement";
const PORTABLE_SUITES = [
  "opencodeNativeSessionCrossRoot.real.test.ts",
  "opencodeNativeSessionResume.real.test.ts",
  "opencodeServiceInventory.real.test.ts",
];
const DARWIN_SUITES = [
  ...PORTABLE_SUITES,
  "opencodeNativeChildLifecycle.real.test.ts",
  "opencodeNativeDelivery.real.test.ts",
  "opencodeNativeFilesystem.real.test.ts",
  "opencodeNativeFormatter.real.test.ts",
  "opencodeNativeMediaInput.real.test.ts",
  "opencodeNativeProjectBoundary.real.test.ts",
  "opencodeNativePromptInputs.real.test.ts",
  "opencodeNativeQualification.real.test.ts",
  "opencodeNativeRepositoryItems.real.test.ts",
  "opencodeNativeRevert.real.test.ts",
  "opencodeNativeWorkspaceEdits.real.test.ts",
  "opencodeRipgrep.real.test.ts",
  "opencodeRuntime.real.test.ts",
].toSorted((left, right) => left.localeCompare(right, "en"));

// These optional controls use a previous runtime or a separately provisioned canary account.
// Every other assertion in a selected suite must run and pass.
const OPTIONAL_ASSERTIONS = new Map([
  [
    "opencodeRuntime.real.test.ts",
    ["starts under the current profile, answers info and exits cleanly on stdin EOF"],
  ],
  [
    "opencodeNativeQualification.real.test.ts",
    [
      "keeps the account's credential files and its home out of a shell's reach in every mode, while the account reads and writes them",
      "keeps a Keychain item out of a shell's reach in every mode, while the account itself reads it",
    ],
  ],
]);

/** This checkout's commit and whether its tracked and untracked files are unmodified. */
function shippingCheckout() {
  // The trusted Git binary, never one found through PATH (javascript:S4036).
  const executable = resolveHostExecutable("git");
  const git = (args) => {
    const run = spawnSync(executable, args, { cwd: REPO_ROOT, encoding: "utf8" });
    return run.status === 0 ? run.stdout.trim() : undefined;
  };
  return { commit: git(["rev-parse", "HEAD"]), clean: git(["status", "--porcelain"]) === "" };
}

function qualificationSuites(target) {
  return target === WINDOWS_TARGET ? PORTABLE_SUITES : DARWIN_SUITES;
}

function readMacCpuBrand() {
  const probe = spawnSync("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return probe.status === 0 ? probe.stdout.trim() : "";
}

function readWindowsCpuArchitecture(windowsSystem) {
  const systemRoot = windowsSystem.resolveWindowsSystemDirectory();
  const powershell = windowsSystem.resolveWindowsPowerShellExecutable({ SystemRoot: systemRoot });
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    "(Get-CimInstance -ClassName Win32_Processor).Architecture -join ','";
  const probe = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    env: {
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      PSModulePath: join(dirname(powershell), "Modules"),
    },
  });
  return probe.status === 0 ? probe.stdout.trim() : "";
}

function readNativeHost(windowsSystem) {
  const { platform, arch } = process;
  if (platform === "win32") {
    return { platform, arch, hardware: readWindowsCpuArchitecture(windowsSystem) };
  }
  if (platform === "darwin")
    return { platform, arch, machine: machine(), hardware: readMacCpuBrand() };
  return { platform, arch };
}

const MAC_HOSTS = new Map([
  ["arm64", { machine: "arm64", hardware: /Apple/u, target: "macos-arm64" }],
  ["x64", { machine: "x86_64", hardware: /Intel/u, target: "macos-x64" }],
]);

function nativeHostTarget(host) {
  if (host.platform === "win32") {
    return host.arch === "x64" && /^9(?:,9)*$/u.test(host.hardware) ? WINDOWS_TARGET : undefined;
  }
  if (host.platform !== "darwin") return undefined;
  const native = MAC_HOSTS.get(host.arch);
  if (
    native === undefined ||
    native.machine !== host.machine ||
    !native.hardware.test(host.hardware)
  )
    return undefined;
  return native.target;
}

function qualificationEnvironment(input) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      const canonical = name.toUpperCase();
      return !canonical.startsWith("KEIKO_WRITE_") && !canonical.startsWith("KEIKO_OPENCODE_");
    }),
  );
  return {
    ...env,
    KEIKO_OPENCODE_REAL_BINARY: input.binary,
    KEIKO_OPENCODE_REAL_RESOURCE_ROOT: input.resourceRoot,
    KEIKO_OPENCODE_REAL_CANDIDATE_VERSION: input.candidate.version,
    KEIKO_OPENCODE_REAL_CANDIDATE_COMMIT: input.candidate.commit,
    KEIKO_OPENCODE_REAL_CANDIDATE_RAW_SCHEMA_SHA256: input.candidate.rawSchemaSha256,
    ...(input.target === WINDOWS_TARGET ? { KEIKO_OPENCODE_REAL_TOOL_PROFILE: "direct" } : {}),
  };
}

/** Run the selected files and retain Vitest's report for the qualification verdict. */
function runRealSuites(input) {
  const scratch = mkdtempSync(join(tmpdir(), "keiko-qualify-"));
  const report = join(scratch, "report.json");
  try {
    const run = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${report}`,
        "--maxWorkers=4",
        ...input.suites.map((name) => join(SUITE_ROOT, name)),
      ],
      { cwd: SERVER_ROOT, stdio: "inherit", env: qualificationEnvironment(input) },
    );
    return {
      exitCode: run.status ?? 1,
      report: existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : undefined,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function suiteResult(file, name) {
  if (file.status !== "passed" || !Array.isArray(file.assertionResults)) return undefined;
  let passed = 0;
  const skipped = [];
  for (const assertion of file.assertionResults) {
    if (assertion?.status === "passed") {
      passed += 1;
    } else if (assertion?.status === "skipped" && typeof assertion.title === "string") {
      skipped.push(assertion.title);
    } else {
      return undefined;
    }
  }
  return { name, passed, skipped };
}

function requiredSuiteResults(result, names) {
  if (result.exitCode !== 0 || result.report?.success !== true) return undefined;
  const files = result.report.testResults;
  if (!Array.isArray(files) || files.length !== names.length) return undefined;
  const results = new Map(
    files.map((file) => {
      if (typeof file?.name !== "string" || !isAbsolute(file.name)) return [undefined, undefined];
      const name = relative(SUITE_ROOT, file.name);
      return [name, suiteResult(file, name)];
    }),
  );
  return names.map((name) => results.get(name));
}

function requiredSuiteEvidence(evidence, names) {
  return (
    Array.isArray(evidence) &&
    evidence.length === names.length &&
    names.every((name, index) => {
      const result = evidence[index];
      const optional = OPTIONAL_ASSERTIONS.get(name) ?? [];
      return (
        result?.name === name &&
        Number.isSafeInteger(result.passed) &&
        result.passed > 0 &&
        Array.isArray(result.skipped) &&
        new Set(result.skipped).size === result.skipped.length &&
        result.skipped.every((title) => optional.includes(title))
      );
    })
  );
}

function runWindowsConfinement(supervisor) {
  const run = spawnSync(
    process.execPath,
    [
      join(REPO_ROOT, "scripts", "testing", `test-${WINDOWS_RELAY_PROBE}.mjs`),
      "--helper",
      supervisor,
    ],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 120_000,
      maxBuffer: 64 * 1024,
    },
  );
  return run.status === 0 && /^windows-relay-confinement: PASS \(/mu.test(run.stdout);
}

function runWindowsCandidate(input) {
  const run = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./testing/qualify-opencode-windows-candidate.mjs", import.meta.url))],
    {
      cwd: REPO_ROOT,
      input: JSON.stringify(input),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 240_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    },
  );
  return run.status === 0 ? JSON.parse(run.stdout) : undefined;
}

/** Capture at most one byte beyond the expected size to detect a growing or replaced file. */
function readExactSnapshot(path, size) {
  const descriptor = openSync(path, "r");
  try {
    const held = fstatSync(descriptor);
    if (!held.isFile() || held.size !== size) return undefined;
    const bytes = Buffer.alloc(size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(descriptor, bytes, used, bytes.length - used, used);
      if (count === 0) break;
      used += count;
    }
    return used === size ? bytes.subarray(0, size) : undefined;
  } finally {
    closeSync(descriptor);
  }
}

function approvedWindowsSupervisor(packageDir, deps) {
  const pin = deps.compiledApprovals[WINDOWS_TARGET]?.runtimeSupervisor;
  const path = join(
    packageDir,
    "runtime",
    `${deps.runtime.DEV_LANE_RUNTIME_SUPERVISOR_RELATIVE_PATH}.exe`,
  );
  const status = lstatSync(path, { throwIfNoEntry: false });
  if (pin === undefined || !status?.isFile() || status.size !== pin.sizeBytes)
    throw new Error("the package needs the shipping Windows runtime supervisor");
  const bytes = readExactSnapshot(path, pin.sizeBytes);
  if (bytes === undefined || createHash("sha256").update(bytes).digest("hex") !== pin.sha256)
    throw new Error("the package needs the shipping Windows runtime supervisor");
  return { bytes, sha256: pin.sha256 };
}

function proveWindowsConfinement(packageDir, deps) {
  const supervisor = approvedWindowsSupervisor(packageDir, deps);
  const scratch = mkdtempSync(join(tmpdir(), "keiko-qualify-supervisor-"));
  try {
    const snapshot = join(scratch, "keiko-runtime-supervisor.exe");
    writeFileSync(snapshot, supervisor.bytes, { flag: "wx" });
    if (deps.runWindowsConfinement(snapshot) !== true)
      throw new Error("the shipped supervisor did not pass Windows confinement");
    approvedWindowsSupervisor(packageDir, deps);
    return { probe: WINDOWS_RELAY_PROBE, supervisorSha256: supervisor.sha256 };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function windowsCandidateMatches(evidence, payload, supervisorSha256) {
  return (
    evidence?.readiness === "ready" &&
    evidence.turn === "succeeded" &&
    evidence.candidateExecutableTreeSha256 === payload.executableTreeSha256 &&
    evidence.supervisorSha256 === supervisorSha256
  );
}

function proveWindowsQualification(packageDir, body, deps) {
  const windowsConfinement = proveWindowsConfinement(packageDir, deps);
  const { supervisorSha256 } = windowsConfinement;
  const windowsCandidateExecution = deps.runWindowsCandidate({
    packageDir,
    body,
    supervisorSha256,
  });
  if (!windowsCandidateMatches(windowsCandidateExecution, body.payload, supervisorSha256)) {
    throw new Error("the candidate did not complete the supervised Windows turn");
  }
  approvedWindowsSupervisor(packageDir, deps);
  const { candidateExecutableTreeSha256, readiness, turn } = windowsCandidateExecution;
  return {
    windowsConfinement,
    windowsCandidateExecution: { candidateExecutableTreeSha256, supervisorSha256, readiness, turn },
  };
}

function readQualificationFile(path) {
  const size = lstatSync(path, { throwIfNoEntry: false });
  if (!size?.isFile() || size.size === 0 || size.size > MAX_QUALIFICATION_BYTES)
    throw new Error("--qualification needs a bounded regular receipt file");
  const bytes = readExactSnapshot(path, size.size);
  if (bytes === undefined) throw new Error("the qualification file changed while it was read");
  return bytes;
}

function readQualificationDocument(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_QUALIFICATION_BYTES)
    return undefined;
  return JSON.parse(bytes.toString("utf8"));
}

export function qualificationProvenanceArguments(path, shippingCommit, sourceRef) {
  return [
    "attestation",
    "verify",
    path,
    "--hostname",
    "github.com",
    "--repo",
    QUALIFICATION_REPOSITORY,
    "--signer-workflow",
    QUALIFICATION_WORKFLOW,
    "--signer-digest",
    shippingCommit,
    "--source-digest",
    shippingCommit,
    "--source-ref",
    sourceRef,
    "--deny-self-hosted-runners",
    "--predicate-type",
    "https://slsa.dev/provenance/v1",
  ];
}

function supportsExactAttestationIdentity(output) {
  if (typeof output !== "string") return false;
  const [banner] = output.split(/\r?\n/u, 1);
  const match =
    /^gh version (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?: \(\d{4}-\d{2}-\d{2}\))?$/u.exec(
      banner ?? "",
    );
  if (match === null) return false;
  const version = match.slice(1).map(Number);
  if (!version.every(Number.isSafeInteger)) return false;
  const difference = version.findIndex(
    (part, index) => part !== MINIMUM_ATTESTATION_GH_VERSION[index],
  );
  return difference === -1 || version[difference] > MINIMUM_ATTESTATION_GH_VERSION[difference];
}

export function verifyQualificationProvenance(
  path,
  shippingCommit,
  { resolveExecutable = resolveHostExecutable, run = spawnSync } = {},
) {
  const { version } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  if (typeof version !== "string" || !SHIPPING_VERSION.test(version)) return false;
  const executable = resolveExecutable("gh");
  const versionProbe = run(executable, ["--version"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
    maxBuffer: 4096,
  });
  if (versionProbe.status !== 0 || !supportsExactAttestationIdentity(versionProbe.stdout)) {
    throw new Error(
      "sign needs GitHub CLI " +
        MINIMUM_ATTESTATION_GH_VERSION.join(".") +
        " or later for exact attestation identity verification",
    );
  }
  const args = qualificationProvenanceArguments(path, shippingCommit, `refs/tags/v${version}`);
  const result = run(executable, args, {
    cwd: REPO_ROOT,
    stdio: "ignore",
    timeout: 30_000,
  });
  return result.status === 0;
}

/** The verifier and parser use one captured receipt, including its original encoding. */
function hasTrustedQualificationProvenance(bytes, shippingCommit, deps) {
  const scratch = mkdtempSync(join(tmpdir(), "keiko-qualification-provenance-"));
  try {
    const path = join(scratch, "qualification.json");
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    return deps.verifyQualificationProvenance(path, shippingCommit) === true;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function defaultDeps() {
  const [trust, keychain, admission, pins, attestation, runtime, approvals, windowsSystem] =
    await Promise.all([
      import("../packages/keiko-security/dist/opencode-runtime-approval-trust.js"),
      import("../packages/keiko-security/dist/macos-keychain.js"),
      import("../packages/keiko-server/dist/coding-runtime/opencodeRuntimeAdmission.js"),
      import("../packages/keiko-contracts/dist/opencode-runtime-pins.js"),
      import("../packages/keiko-security/dist/portable-tree-attestation.js"),
      import("../packages/keiko-server/dist/coding-runtime/devLanePortableCodingRuntime.js"),
      import("../packages/keiko-server/dist/coding-runtime/npmLaneRuntimeApprovals.js"),
      import("../packages/keiko-security/dist/windows-system-directory.js"),
    ]);
  return {
    trust,
    admission,
    runtime,
    // The shipping build's compiled package approvals and trusted keys; never a test seam here.
    compiledApprovals: approvals.NPM_LANE_RUNTIME_APPROVALS,
    trustedKeys: undefined,
    pinnedVersion: pins.OPENCODE_PINNED_VERSION,
    treeDigest: attestation.computePortableSidecarPayloadTreeDigest,
    platform: process.platform,
    shippingCheckout,
    readNativeHost: () => readNativeHost(windowsSystem),
    runRealSuites,
    runWindowsConfinement,
    runWindowsCandidate,
    verifyQualificationProvenance,
    now: () => new Date(),
    readKey: () =>
      keychain.readMacosKeychainSecret(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, { sink: SILENT_SINK }),
    // Create-only: an item that appeared since the read above is never replaced.
    createKey: (secret) =>
      keychain.createMacosKeychainSecret(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, secret, {
        sink: SILENT_SINK,
      }),
  };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function regularFile(path) {
  const status = lstatSync(path, { throwIfNoEntry: false });
  return status?.isFile() === true;
}

/** Creates the owner key in the keychain; returns the public half, never the private one. */
export function keygen(deps) {
  if (deps.platform !== "darwin")
    throw new Error("keygen stores the key in the macOS keychain; run it on the Mac");
  // Only a keychain that answered "no such item" may get a key: a locked or unanswering keychain
  // could still hold the owner key, and the write below would replace it.
  const existing = deps.readKey().kind;
  if (existing === "found") {
    throw new Error("an owner key already exists in the keychain; it was not replaced");
  }
  if (existing !== "absent") throw new Error("the keychain did not answer; nothing was changed");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  // One line, so the keychain's two stdin reads see the whole value.
  const secret = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const created = deps.createKey(secret);
  if (created === "exists") {
    throw new Error("an owner key appeared in the keychain meanwhile; it was not replaced");
  }
  // The printed public key must be the half of the key the keychain now holds. A write reported as
  // failed (for example one killed after `security` stored the item) is read back too, so a key
  // that did land is never left behind without its public half.
  const stored = deps.readKey();
  if (stored.kind !== "found") {
    throw new Error(
      created === "created"
        ? "the stored key could not be read back"
        : "the keychain did not store the key",
    );
  }
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
  if (publicKeyOf(stored.secret) !== publicKeyPem) {
    throw new Error("the keychain holds a different key than the one created; nothing is printed");
  }
  return { keyId: deps.trust.openCodeRuntimeApprovalKeyId(publicKeyPem), publicKeyPem };
}

function publicKeyOf(secret) {
  try {
    const key = createPrivateKey({
      key: Buffer.from(secret, "base64"),
      format: "der",
      type: "pkcs8",
    });
    return createPublicKey(key).export({ format: "pem", type: "spki" });
  } catch {
    return undefined;
  }
}

function packageFacts(packageDir) {
  if (!isAbsolute(packageDir))
    throw new TypeError("the package directory must be an absolute path");
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (!Object.hasOwn(TARGET_BY_PACKAGE, manifest.name))
    throw new Error("not a Keiko coding runtime package");
  const target = TARGET_BY_PACKAGE[manifest.name];
  const executable = `bin/opencode${target === "windows-x64" ? ".exe" : ""}`;
  const payload = join(packageDir, ...PAYLOAD);
  const files = {
    executable: join(payload, ...executable.split("/")),
    license: join(payload, "evidence", "LICENSE"),
    sbom: join(payload, "evidence", "sbom.cdx.json"),
  };
  if (!Object.values(files).every(regularFile))
    throw new Error("the package payload is incomplete");
  return { packageName: manifest.name, target, executable, files };
}

function payloadDigests(facts, deps) {
  return {
    executableTreeSha256: deps.treeDigest([
      { relativePath: facts.executable, sha256: sha256File(facts.files.executable) },
    ]),
    licenseSha256: sha256File(facts.files.license),
    sbomSha256: sha256File(facts.files.sbom),
  };
}

/**
 * What the release is qualified against: this build's pin, the protocol surface the owner measured,
 * and this build's Keiko runtime contract, so a later Keiko that changes how it launches, hooks or
 * retains a runtime refuses the approval instead of running it untested (#4698 review).
 */
function qualification(deps, protocolSurfaceSha256) {
  return {
    version: deps.pinnedVersion,
    protocolSurfaceSha256,
    keikoContractSha256: deps.admission.OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256,
  };
}

/** The approval body for a package; refuses what Keiko would refuse before anything is signed. */
export function approvalBody(packageDir, options, deps) {
  const { upstreamVersion: version, commit, rawSchemaSha256, protocolSurfaceSha256 } = options;
  if (!COMMIT.test(commit ?? "") || !DIGEST.test(rawSchemaSha256 ?? "")) {
    throw new TypeError("--commit needs 40 and --raw-schema-sha256 64 lowercase hex characters");
  }
  const eligibility = deps.admission.signedApprovalEligibility({
    upstream: { version: version ?? "" },
    qualifiedAgainst: qualification(deps, protocolSurfaceSha256),
  });
  if (eligibility === "qualification-mismatch") {
    throw new Error(
      "this release changes the admitted protocol surface or was qualified under another Keiko runtime contract; it needs a Keiko release, not a signature",
    );
  }
  if (eligibility === "not-newer") {
    throw new Error(
      `--upstream-version must be a plain version newer than ${deps.pinnedVersion}, this build's pin; sign from a build of the shipping Keiko version`,
    );
  }
  const facts = packageFacts(packageDir);
  const body = {
    schemaVersion: 1,
    kind: deps.admission.OPENCODE_RUNTIME_APPROVAL_KIND,
    target: facts.target,
    packageName: facts.packageName,
    upstream: { version, tag: `v${version}`, commit, rawSchemaSha256 },
    payload: payloadDigests(facts, deps),
    qualifiedAgainst: qualification(deps, protocolSurfaceSha256),
  };
  if (deps.admission.parseOpenCodeRuntimeApprovalBody(body) === undefined) {
    throw new Error("the approval does not have Keiko's shape");
  }
  return body;
}

/** What a qualification receipt binds: the package, the candidate, its bytes and the pin. */
function qualifiedFacts(body) {
  const { target, packageName, upstream, payload, qualifiedAgainst } = body;
  return JSON.stringify({ target, packageName, upstream, payload, qualifiedAgainst });
}

/**
 * Qualifies the OpenCode inside a runtime package with this build's real-binary suites and returns
 * the body-free receipt `sign` requires (#4698 review): it binds the exact payload digests the
 * suites ran on, so a payload rebuilt or swapped afterwards is never signed as qualified.
 */
export function qualify(packageDir, options, deps) {
  const body = approvalBody(packageDir, options, deps);
  const checkout = deps.shippingCheckout();
  if (!COMMIT.test(checkout.commit) || !checkout.clean) {
    throw new Error("qualify from an unmodified checkout of the shipping Keiko version");
  }
  const hostTarget = nativeHostTarget(deps.readNativeHost());
  if (hostTarget !== body.target) {
    const host = body.target === WINDOWS_TARGET ? "Windows x64" : body.target;
    throw new Error(`qualify this package on native ${host} hardware`);
  }
  const names = qualificationSuites(hostTarget);
  const result = deps.runRealSuites({
    target: hostTarget,
    suites: names,
    binary: packageFacts(packageDir).files.executable,
    resourceRoot: dirname(join(packageDir, ...PAYLOAD)),
    candidate: {
      version: body.upstream.version,
      commit: body.upstream.commit,
      rawSchemaSha256: body.upstream.rawSchemaSha256,
    },
  });
  const suites = requiredSuiteResults(result, names);
  if (!requiredSuiteEvidence(suites, names)) {
    throw new Error("the required real-binary suites did not qualify this release");
  }
  const windowsEvidence =
    hostTarget === WINDOWS_TARGET ? proveWindowsQualification(packageDir, body, deps) : {};
  // The payload is read again after qualification: changed bytes qualify nothing.
  if (qualifiedFacts(approvalBody(packageDir, options, deps)) !== qualifiedFacts(body)) {
    throw new Error("the package payload changed while it was qualified");
  }
  if (!sameCleanCheckout(checkout.commit, deps)) {
    throw new Error("the shipping checkout changed while the package was qualified");
  }
  return {
    schemaVersion: QUALIFICATION_SCHEMA,
    kind: QUALIFICATION_KIND,
    ...JSON.parse(qualifiedFacts(body)),
    hostTarget,
    shippingCommit: checkout.commit,
    suites,
    ...windowsEvidence,
    qualifiedAt: deps.now().toISOString(),
  };
}

function sameCleanCheckout(commit, deps) {
  const actual = deps.shippingCheckout();
  return actual.clean && COMMIT.test(commit ?? "") && commit === actual.commit;
}

function boundaryEvidenceMatches(receipt, packageDir, deps) {
  const { windowsConfinement, windowsCandidateExecution } = receipt;
  if (receipt.target !== WINDOWS_TARGET)
    return windowsConfinement === undefined && windowsCandidateExecution === undefined;
  const { sha256 } = approvedWindowsSupervisor(packageDir, deps);
  return (
    windowsConfinement?.probe === WINDOWS_RELAY_PROBE &&
    windowsConfinement.supervisorSha256 === sha256 &&
    windowsCandidateMatches(windowsCandidateExecution, receipt.payload, sha256)
  );
}

/** Why a receipt does not qualify this exact package for signing. */
function qualificationRefusal(receipt, packageDir, body, deps) {
  if (receipt?.schemaVersion !== QUALIFICATION_SCHEMA || receipt.kind !== QUALIFICATION_KIND) {
    return "--qualification is not a qualification receipt";
  }
  if (qualifiedFacts(receipt) !== qualifiedFacts(body)) {
    return "the package is not the one that was qualified (its payload, candidate or pin differ)";
  }
  if (!sameCleanCheckout(receipt.shippingCommit, deps)) {
    return "the release was qualified in another Keiko checkout; sign from the same unmodified commit";
  }
  if (
    receipt.hostTarget !== body.target ||
    !requiredSuiteEvidence(receipt.suites, qualificationSuites(body.target)) ||
    !boundaryEvidenceMatches(receipt, packageDir, deps)
  ) {
    return "the qualification receipt is missing required native target or suite evidence";
  }
  return undefined;
}

export function sign(packageDir, options, deps) {
  const out = join(packageDir, ...APPROVAL_PATH);
  if (existsSync(out)) throw new Error("the package already carries an approval; build it afresh");
  const body = approvalBody(packageDir, options, deps);
  const qualification = readQualificationDocument(options.qualification);
  const refusal = qualificationRefusal(qualification, packageDir, body, deps);
  if (refusal !== undefined) throw new Error(refusal);
  if (!hasTrustedQualificationProvenance(options.qualification, qualification.shippingCommit, deps))
    throw new Error("trusted qualification provenance could not be verified");
  if (!sameCleanCheckout(qualification.shippingCommit, deps))
    throw new Error("the shipping checkout changed while verifying qualification provenance");
  if (qualifiedFacts(approvalBody(packageDir, options, deps)) !== qualifiedFacts(body))
    throw new Error("the package payload changed while verifying qualification provenance");
  if (!boundaryEvidenceMatches(qualification, packageDir, deps))
    throw new Error(
      "the package boundary evidence changed while verifying qualification provenance",
    );
  const stored = deps.readKey();
  if (stored.kind !== "found") throw new Error("no owner key in the keychain; run keygen first");
  const privateKeyPem = createPrivateKey({
    key: Buffer.from(stored.secret, "base64"),
    format: "der",
    type: "pkcs8",
  }).export({ format: "pem", type: "pkcs8" });
  const document = deps.trust.signOpenCodeRuntimeApproval(body, {
    privateKeyPem,
    signedAt: deps.now().toISOString(),
  });
  writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`, { flag: "wx", mode: 0o644 });
  return { path: out, keyId: document.trust.keyId, version: body.upstream.version };
}

/**
 * Whether `publicKeyPem` signed the package's approval: a diagnostic, never a publication pass. The
 * document is read by the admission's own bounded reader and judged by its own document check, so
 * it follows the same file-shape and body-shape rules.
 */
function signatureDiagnostic(packageDir, publicKeyPem, deps) {
  let document;
  try {
    document = deps.admission.readOpenCodeRuntimeApprovalDocument(
      join(packageDir, ...APPROVAL_PATH),
    );
  } catch (error) {
    // A link, a non-regular file, an oversized or non-JSON document: named by its class, no body.
    return `approval-unreadable (${error?.code ?? error?.name ?? "error"})`;
  }
  if (document === undefined) return "approval-absent";
  const key = { keyId: deps.trust.openCodeRuntimeApprovalKeyId(publicKeyPem), publicKeyPem };
  // The admission's own document check, shape first, so a malformed body is the same refusal here.
  const verified = deps.admission.verifyOpenCodeRuntimeApprovalDocument(document, [key]);
  return verified.ok ? "signature-holds" : verified.reason;
}

const SILENT_LOG = Object.freeze({ write: () => undefined });

/**
 * The publication check: the package passes only when the shipping build's own admission, with
 * its compiled keys and pins, admits the signed release it carries.
 */
export function verify(packageDir, options, deps) {
  const facts = packageFacts(packageDir);
  const compiled = deps.compiledApprovals[facts.target];
  const diagnostic =
    options.publicKeyPem === undefined
      ? {}
      : { diagnostic: signatureDiagnostic(packageDir, options.publicKeyPem, deps) };
  if (compiled === undefined) return { ok: false, reason: "target-unapproved", ...diagnostic };
  const judged = deps.runtime.judgeNpmLaneRuntimePackage({
    runtimeRoot: join(packageDir, "runtime"),
    target: facts.target,
    compiled,
    log: SILENT_LOG,
    ...(deps.trustedKeys === undefined ? {} : { trustedKeys: deps.trustedKeys }),
  });
  if (judged.signedPin === undefined) {
    return { ok: false, reason: judged.approvalRefusal ?? "approval-absent", ...diagnostic };
  }
  if (judged.discovery.outcome !== "activated") {
    return { ok: false, reason: judged.discovery.reason, ...diagnostic };
  }
  // The key id of the admission that held, never a second read of a file that may have changed.
  return { ok: true, keyId: judged.signedKeyId, version: judged.signedPin.version, ...diagnostic };
}

function flags(args) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 2) {
    const [name, value] = [args[index], args[index + 1]];
    if (!name?.startsWith("--") || value === undefined)
      throw new TypeError(`unexpected argument ${name}`);
    parsed[name.slice(2)] = value;
  }
  return parsed;
}

function runKeygen(deps, print) {
  const { keyId, publicKeyPem } = keygen(deps);
  print(`Owner key created in the keychain. Key id: ${keyId}\nPublic key:\n${publicKeyPem}`);
  return 0;
}

function candidateOptions(options) {
  return {
    upstreamVersion: options["upstream-version"],
    commit: options.commit,
    rawSchemaSha256: options["raw-schema-sha256"],
    protocolSurfaceSha256: options["protocol-surface-sha256"],
  };
}

function runQualify(packageDir, rest, deps, print) {
  const options = flags(rest);
  if (options.receipt === undefined) throw new TypeError("qualify needs --receipt <file>");
  const receipt = qualify(resolve(packageDir), candidateOptions(options), deps);
  writeFileSync(resolve(options.receipt), `${JSON.stringify(receipt, null, 2)}\n`, {
    flag: "wx",
    mode: 0o644,
  });
  const passed = receipt.suites.reduce((sum, suite) => sum + suite.passed, 0);
  print(
    `Qualified OpenCode ${receipt.upstream.version} for ${receipt.target}: ${String(passed)} tests passed`,
  );
  return 0;
}

function runSign(packageDir, rest, deps, print) {
  const options = flags(rest);
  if (options.qualification === undefined) {
    throw new TypeError("sign needs --qualification <file>, the receipt qualify wrote");
  }
  const qualification = readQualificationFile(resolve(options.qualification));
  const result = sign(resolve(packageDir), { ...candidateOptions(options), qualification }, deps);
  print(`Signed OpenCode ${result.version} with key ${result.keyId}: ${result.path}`);
  return 0;
}

function runVerify(packageDir, rest, deps, print) {
  const options = flags(rest);
  const publicKeyPem =
    options["public-key"] === undefined ? undefined : readFileSync(options["public-key"], "utf8");
  const result = verify(resolve(packageDir), { publicKeyPem }, deps);
  print(
    result.ok
      ? `Approval holds for the shipping build: OpenCode ${result.version}, key ${result.keyId}`
      : `Approval refused by the shipping build: ${result.reason}`,
  );
  if (result.diagnostic !== undefined) {
    print(`Diagnostic only (not a publication check): --public-key ${result.diagnostic}`);
  }
  return result.ok ? 0 : 1;
}

const USAGE =
  "usage: opencode-runtime-approval.mjs keygen | qualify <package-dir> ... --receipt <file> | sign <package-dir> ... --qualification <file> | verify <package-dir> [--public-key <pem-file>]";

const PACKAGE_COMMANDS = { qualify: runQualify, sign: runSign, verify: runVerify };

export async function main(argv, deps, print = console.log) {
  const [command, packageDir, ...rest] = argv;
  const resolved = deps ?? (await defaultDeps());
  if (command === "keygen" && argv.length === 1) return runKeygen(resolved, print);
  const run = Object.hasOwn(PACKAGE_COMMANDS, command ?? "")
    ? PACKAGE_COMMANDS[command]
    : undefined;
  if (run !== undefined && packageDir !== undefined) return run(packageDir, rest, resolved, print);
  print(USAGE);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `opencode-runtime-approval: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
