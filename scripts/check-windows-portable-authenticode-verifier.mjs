import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_GENERATED_ASSET,
  DEFAULT_VERIFIER_SOURCE,
  FRAMEWORK_REFERENCE_NAMES,
  assertPinnedToolchain,
  generateVerifierAsset,
  inspectVerifierToolchain,
  renderGeneratedVerifierAsset,
  sha256,
} from "./generate-windows-portable-authenticode-verifier.mjs";
import { WINDOWS_RUNTIME_TOOLCHAIN } from "./lib/windows-msvc.mjs";
import {
  WINDOWS_RFC3161_VERIFIER_ASSEMBLY_BASE64,
  WINDOWS_RFC3161_VERIFIER_ASSEMBLY_BYTE_LENGTH,
  WINDOWS_RFC3161_VERIFIER_ASSEMBLY_SHA256,
  WINDOWS_RFC3161_VERIFIER_COMPILER_SHA256,
  WINDOWS_RFC3161_VERIFIER_COMPILER_DISTRIBUTION,
  WINDOWS_RFC3161_VERIFIER_REFERENCE_SHA256,
  WINDOWS_RFC3161_VERIFIER_SOURCE,
  WINDOWS_RFC3161_VERIFIER_SOURCE_SHA256,
} from "../packages/keiko-server/src/coding-runtime/windowsPortableAuthenticodeVerifier.generated.ts";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const VISUAL_STUDIO_DIRECTORY = "Microsoft Visual Studio";
const COMPILER_SUFFIX = join("MSBuild", "Current", "Bin", "Roslyn", "csc.exe");
const PINNED_VISUAL_STUDIO_VERSION = WINDOWS_RUNTIME_TOOLCHAIN.visualStudio.installationVersion;
const DEDICATED_COMPILER_SUFFIX = join(
  VISUAL_STUDIO_DIRECTORY,
  "Keiko",
  PINNED_VISUAL_STUDIO_VERSION,
  COMPILER_SUFFIX,
);
const FRAMEWORK_REFERENCE_SUFFIX = join(
  "Reference Assemblies",
  "Microsoft",
  "Framework",
  ".NETFramework",
  "v4.8.1",
);
const VSWHERE_SUFFIX = join("Microsoft Visual Studio", "Installer", "vswhere.exe");
const DISCOVERY_TIMEOUT_MS = 30_000;
const DISCOVERY_OUTPUT_BYTES = 16_384;

function assertContainedPath(root, candidate, label) {
  const contained = relative(root, candidate);
  if (
    contained === "" ||
    contained === ".." ||
    contained.startsWith(`..${sep}`) ||
    isAbsolute(contained)
  ) {
    throw new Error(`${label} path escapes its approved system root`);
  }
  return contained;
}

function trustedCompilerPath(candidate, programFilesRoot, programFilesX86Root) {
  const lexicalCandidate = resolve(candidate);
  const dedicatedCompiler = join(programFilesX86Root, DEDICATED_COMPILER_SUFFIX);
  const dedicated = relative(dedicatedCompiler, lexicalCandidate) === "";
  const root = dedicated ? programFilesX86Root : join(programFilesRoot, VISUAL_STUDIO_DIRECTORY);
  const lexicalRelative = assertContainedPath(root, lexicalCandidate, "C# compiler");
  if (!dedicated && !lexicalRelative.endsWith(`${sep}${COMPILER_SUFFIX}`)) {
    throw new Error("C# compiler path is outside the approved Visual Studio toolchain layout");
  }
  const canonicalRoot = realpathSync(root);
  const canonicalCandidate = realpathSync(lexicalCandidate);
  if (
    dedicated &&
    relative(join(canonicalRoot, DEDICATED_COMPILER_SUFFIX), canonicalCandidate) !== ""
  ) {
    throw new Error("C# compiler does not resolve to the dedicated Visual Studio toolchain path");
  }
  assertContainedPath(canonicalRoot, canonicalCandidate, "C# compiler");
  if (!lstatSync(canonicalCandidate).isFile()) {
    throw new Error("C# compiler path is not a regular file");
  }
  return canonicalCandidate;
}

export function resolveTrustedVerifierToolchain(options, environment = process.env) {
  const programFiles = environment.ProgramFiles;
  const programFilesX86 = environment["ProgramFiles(x86)"];
  if (
    programFiles === undefined ||
    !isAbsolute(programFiles) ||
    programFilesX86 === undefined ||
    !isAbsolute(programFilesX86)
  ) {
    throw new Error(
      "ProgramFiles and ProgramFiles(x86) are required for the Windows verifier check",
    );
  }
  const programFilesRoot = resolve(programFiles);
  const programFilesX86Root = resolve(programFilesX86);
  const expectedReferences = resolve(programFilesX86Root, FRAMEWORK_REFERENCE_SUFFIX);
  if (resolve(options.referenceDirectory) !== expectedReferences) {
    throw new Error("framework references path is not the approved .NET Framework 4.8.1 path");
  }
  const canonicalReferences = realpathSync(expectedReferences);
  assertContainedPath(
    realpathSync(programFilesX86Root),
    canonicalReferences,
    "framework references",
  );
  if (!lstatSync(canonicalReferences).isDirectory()) {
    throw new Error("framework references path is not a directory");
  }
  return {
    compilerPath: trustedCompilerPath(options.compilerPath, programFilesRoot, programFilesX86Root),
    referenceDirectory: canonicalReferences,
  };
}

function discoverVisualStudioInstallation(programFilesX86Root, run) {
  const vswherePath = realpathSync(resolve(programFilesX86Root, VSWHERE_SUFFIX));
  assertContainedPath(realpathSync(programFilesX86Root), vswherePath, "Visual Studio locator");
  if (!lstatSync(vswherePath).isFile()) {
    throw new Error("Visual Studio locator path is not a regular file");
  }
  const result = run(
    vswherePath,
    ["-products", "*", "-requires", "Microsoft.Component.MSBuild", "-format", "json", "-utf8"],
    {
      encoding: "utf8",
      maxBuffer: DISCOVERY_OUTPUT_BYTES,
      shell: false,
      timeout: DISCOVERY_TIMEOUT_MS,
      windowsHide: true,
    },
  );
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") {
    throw new Error("could not query the installed Visual Studio MSBuild toolchains");
  }
  const installations = JSON.parse(result.stdout);
  if (!Array.isArray(installations)) throw new Error("invalid Visual Studio installation list");
  const matching = installations.filter(
    (installation) =>
      installation?.installationVersion === PINNED_VISUAL_STUDIO_VERSION &&
      typeof installation.installationPath === "string" &&
      isAbsolute(installation.installationPath),
  );
  if (matching.length !== 1) {
    throw new Error(
      `exactly one Visual Studio ${PINNED_VISUAL_STUDIO_VERSION} MSBuild installation is required`,
    );
  }
  return matching[0].installationPath;
}

export function discoverTrustedVerifierToolchain(environment = process.env, run = spawnSync) {
  const programFilesX86 = environment["ProgramFiles(x86)"];
  if (programFilesX86 === undefined || !isAbsolute(programFilesX86)) {
    throw new Error("ProgramFiles(x86) is required for Visual Studio discovery");
  }
  const installation = discoverVisualStudioInstallation(resolve(programFilesX86), run);
  return resolveTrustedVerifierToolchain(
    {
      compilerPath: join(installation, COMPILER_SUFFIX),
      referenceDirectory: join(programFilesX86, FRAMEWORK_REFERENCE_SUFFIX),
    },
    environment,
  );
}

function assertSourceBinding(asset) {
  if (
    !SHA256_PATTERN.test(asset.sourceSha256) ||
    sha256(Buffer.from(asset.source, "utf8")) !== asset.sourceSha256
  ) {
    throw new Error("generated verifier source digest is invalid");
  }
}

function decodeBoundAssembly(asset) {
  if (
    !Number.isSafeInteger(asset.assemblyByteLength) ||
    asset.assemblyByteLength <= 0 ||
    !BASE64_PATTERN.test(asset.assemblyBase64)
  ) {
    throw new Error("generated verifier assembly encoding is invalid");
  }
  const assembly = Buffer.from(asset.assemblyBase64, "base64");
  if (
    assembly.byteLength !== asset.assemblyByteLength ||
    !SHA256_PATTERN.test(asset.assemblySha256) ||
    sha256(assembly) !== asset.assemblySha256
  ) {
    throw new Error("generated verifier assembly digest is invalid");
  }
  return assembly;
}

function assertToolchainPins(asset) {
  if (!SHA256_PATTERN.test(asset.compilerSha256)) {
    throw new Error("generated verifier compiler pin is invalid");
  }
  assertCompilerDistributionPin(asset.compilerDistribution);
  assertFrameworkReferencePins(asset.referenceSha256);
}

function assertCompilerDistributionPin(distribution) {
  if (
    distribution === null ||
    typeof distribution !== "object" ||
    !SHA256_PATTERN.test(distribution.sha256 ?? "") ||
    !Number.isSafeInteger(distribution.fileCount) ||
    distribution.fileCount <= 0 ||
    !Number.isSafeInteger(distribution.totalBytes) ||
    distribution.totalBytes <= 0
  ) {
    throw new Error("generated verifier compiler-distribution pin is invalid");
  }
}

function assertFrameworkReferencePins(referenceSha256) {
  for (const name of FRAMEWORK_REFERENCE_NAMES) {
    if (!SHA256_PATTERN.test(referenceSha256[name] ?? "")) {
      throw new Error(`generated verifier ${name} pin is invalid`);
    }
  }
}

export function assertCommittedVerifierAsset(asset) {
  assertSourceBinding(asset);
  const assembly = decodeBoundAssembly(asset);
  assertToolchainPins(asset);
  return assembly;
}

export const COMMITTED_VERIFIER_ASSET = Object.freeze({
  assemblyBase64: WINDOWS_RFC3161_VERIFIER_ASSEMBLY_BASE64,
  assemblyByteLength: WINDOWS_RFC3161_VERIFIER_ASSEMBLY_BYTE_LENGTH,
  assemblySha256: WINDOWS_RFC3161_VERIFIER_ASSEMBLY_SHA256,
  compilerSha256: WINDOWS_RFC3161_VERIFIER_COMPILER_SHA256,
  compilerDistribution: WINDOWS_RFC3161_VERIFIER_COMPILER_DISTRIBUTION,
  referenceSha256: WINDOWS_RFC3161_VERIFIER_REFERENCE_SHA256,
  source: WINDOWS_RFC3161_VERIFIER_SOURCE,
  sourceSha256: WINDOWS_RFC3161_VERIFIER_SOURCE_SHA256,
});

// GitHub's reviewed win25-vs2026/20260922.246 image updated VS 2026 to 18.10.12210.168.
// This exact toolchain is accepted only if it regenerates the committed assembly byte for byte.
export const REVIEWED_WINDOWS_2025_VS2026_TOOLCHAIN = Object.freeze({
  compilerSha256: "0597f6c927a68bff955d80a3432d72cdee8f448f42cb98cedae5174176c62f1a",
  compilerDistribution: Object.freeze({
    fileCount: 111,
    sha256: "d71f3981a031950d9cc94b9fdcc7443479524c8d16853fcf04633a8c9eb9d3a1",
    totalBytes: 38642728,
  }),
  referenceSha256: COMMITTED_VERIFIER_ASSET.referenceSha256,
});

// actions/runner-images win25-vs2026/20261018.275: VS 18.11.12306.390.
// Measured in job 118801323826; the full distribution and references stay pinned,
// and both isolated regenerations must still equal the committed assembly exactly.
export const REVIEWED_WINDOWS_2025_VS2026_OCTOBER_TOOLCHAIN = Object.freeze({
  compilerSha256: "a13d1edf3ef5dd0d0e09886251f03fa18877d46ba2dacee075b4c8a5add21457",
  compilerDistribution: Object.freeze({
    fileCount: 111,
    sha256: "6d96789fadf839936d7e980a511d8d1b19a13d4691a338531fc4dc13650dce6a",
    totalBytes: 36401120,
  }),
  referenceSha256: COMMITTED_VERIFIER_ASSET.referenceSha256,
});

// actions/runner-images win25-vs2026/20261116.315: VS 18.12.12405.243.
// Measured in job 135186129481; the references are unchanged, and both isolated regenerations must
// still equal the committed assembly exactly.
export const REVIEWED_WINDOWS_2025_VS2026_NOVEMBER_TOOLCHAIN = Object.freeze({
  compilerSha256: "773480351c9a24c39beafcca6b39a6e574032c2d3a67ca339beddd885c7b755c",
  compilerDistribution: Object.freeze({
    fileCount: 111,
    sha256: "cd789e5937da8303bc7acaf2472105c94a3ff0859f41df21717dc63f5b2b21d6",
    totalBytes: 35708696,
  }),
  referenceSha256: COMMITTED_VERIFIER_ASSET.referenceSha256,
});

export function selectReviewedVerifierToolchain(observed) {
  const expected = [
    REVIEWED_WINDOWS_2025_VS2026_TOOLCHAIN,
    REVIEWED_WINDOWS_2025_VS2026_OCTOBER_TOOLCHAIN,
    REVIEWED_WINDOWS_2025_VS2026_NOVEMBER_TOOLCHAIN,
  ].find((toolchain) => observed.compilerSha256 === toolchain.compilerSha256) ?? {
    compilerSha256: COMMITTED_VERIFIER_ASSET.compilerSha256,
    compilerDistribution: COMMITTED_VERIFIER_ASSET.compilerDistribution,
    referenceSha256: COMMITTED_VERIFIER_ASSET.referenceSha256,
  };
  assertPinnedToolchain(observed, expected);
  return expected;
}

export function checkWindowsPortableAuthenticodeVerifier({
  compilerPath,
  referenceDirectory,
  generatedAssetPath = DEFAULT_GENERATED_ASSET,
  sourcePath = DEFAULT_VERIFIER_SOURCE,
}) {
  const committedAssembly = assertCommittedVerifierAsset(COMMITTED_VERIFIER_ASSET);
  const canonicalSource = readFileSync(sourcePath, "utf8");
  if (
    canonicalSource !== COMMITTED_VERIFIER_ASSET.source ||
    sha256(Buffer.from(canonicalSource, "utf8")) !== COMMITTED_VERIFIER_ASSET.sourceSha256
  ) {
    throw new Error("canonical verifier source does not match the generated asset");
  }
  const expectedToolchain = selectReviewedVerifierToolchain(
    inspectVerifierToolchain({ compilerPath, referenceDirectory }),
  );
  const first = generateVerifierAsset({
    compilerPath,
    expectedToolchain,
    referenceDirectory,
    sourcePath,
  });
  const second = generateVerifierAsset({
    compilerPath,
    expectedToolchain,
    referenceDirectory,
    sourcePath,
  });
  if (!first.assembly.equals(second.assembly) || first.asset !== second.asset) {
    throw new Error("verifier regeneration was not byte-deterministic across isolated builds");
  }
  if (!first.assembly.equals(committedAssembly)) {
    throw new Error("regenerated verifier assembly does not match the committed asset");
  }
  const canonicalAsset = renderGeneratedVerifierAsset({
    assembly: committedAssembly,
    source: canonicalSource,
    toolchain: COMMITTED_VERIFIER_ASSET,
  });
  if (readFileSync(generatedAssetPath, "utf8") !== canonicalAsset) {
    throw new Error("generated verifier TypeScript asset is stale");
  }
}

function reportPinFailure(error, options, inspect, writeError) {
  if (!(error instanceof Error) || !error.message.includes("reviewed generated-asset pin")) return;
  try {
    const fingerprint = inspect(options);
    writeError(`windows-verifier-toolchain: ${JSON.stringify(fingerprint)}\n`);
  } catch {
    writeError("windows-verifier-toolchain: inspection-unavailable\n");
  }
}

export function executeCheckCli({
  discover = discoverTrustedVerifierToolchain,
  check = checkWindowsPortableAuthenticodeVerifier,
  inspect = inspectVerifierToolchain,
  writeError = (line) => process.stderr.write(line),
  writeOutput = (line) => process.stdout.write(line),
} = {}) {
  const options = discover();
  try {
    check(options);
  } catch (error) {
    reportPinFailure(error, options, inspect, writeError);
    throw error;
  }
  writeOutput("windows-portable-authenticode-verifier: PASS\n");
  return options;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  executeCheckCli();
}
