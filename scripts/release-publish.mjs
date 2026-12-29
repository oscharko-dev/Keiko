import { publicationChannel, githubVisibility } from "./lib/release-channel.mjs";
import { spawnSync } from "node:child_process";
import {
  draftAuthorization,
  verifyAuthorization,
  requirePredecessor,
  signedHandoff,
  verifyHandoff,
} from "./lib/portable-handoff.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { URL } from "node:url";

import {
  createPortableReleaseTrust,
  KEIKO_PORTABLE_RELEASE_TRUSTED_KEYS,
  PORTABLE_RELEASE_TRUST_MAX_LIFETIME_MS,
  portableReleaseTrustKeyId,
  verifyPortableReleaseTrust,
} from "@oscharko-dev/keiko-security/portable-release-trust";

import {
  findPortableMetadataRedactionFailures,
  PORTABLE_RELEASE_TARGET_NAMES,
  PORTABLE_RELEASE_TARGETS,
  portableVerificationSummaryForManifest,
  readPortableManifest,
  validatePortableCandidateManifest,
  validatePortableReleaseTrustCandidateManifest,
  validatePortablePublishedManifest,
  WINDOWS_PORTABLE_SETUP_ASSET_NAME,
} from "./portable-runtime.mjs";
import { internalDependencyEntries, scope } from "./release-workspace-policy.mjs";
import {
  extractZipArchiveEntries,
  readZipArchiveEntryNames,
  readZipArchiveUncompressedSize,
} from "./lib/zip-archive.mjs";
import {
  changelogEntryForRelease,
  changelogReleaseText,
  publishedReleaseBodyFailure,
} from "./lib/changelog-release.mjs";
import { renderReleaseImpactNotes } from "./release-impact-notes.mjs";
import { parseDotEnvTokenLine } from "./dotenv-token.mjs";
import {
  normalizePortableSetupCompanion,
  portableSetupCompanionRecord,
} from "./lib/portable-setup-companion.mjs";
import { isStageAttemptOfRun } from "./lib/portable-stage-attempt.mjs";
import { PORTABLE_EVALUATION_MANIFEST_ASSET_NAME } from "./lib/portable-evaluation-manifest.mjs";
import { FIRST_CLASS_ARCHIVE_NAME, folderPackageUploads } from "./lib/folder-package-release.mjs";
import {
  GITHUB_OIDC_JWKS,
  npmPublishOidcRequest,
  provenancePublishArgs,
  releaseImpactChildEnv,
  verifiesNpmPublisherOidc,
} from "./lib/npm-publish-preflight.mjs";
import { readReleaseDispatchRuns, reserveStableNpmPublication } from "./lib/release-candidate.mjs";
import {
  jsonFromCommand,
  portableAssetInputFailure,
  portableDownloadAssetNames,
  uploadedDownloadSetFailure,
} from "./lib/portable-release-verification.mjs";
import { sha256, sha256FileChunked } from "./lib/digest.mjs";
import {
  activeNpmPublishJob,
  assertNpmQualificationRun,
  assertNpmReleaseReceipts,
  assertNpmReleaseRun,
  assertNpmReleaseTarball,
  qualifiedNpmArtifactSet,
  stagedNpmRootArtifact,
} from "./lib/customer-shape-evidence.mjs";
import { readFound } from "./lib/github-api.mjs";
import { namedReleaseBuild } from "./lib/release-prebuild.mjs";
import { treeProvenReleaseJobs } from "./lib/release-tree-proof.mjs";
import { checkStagedRoot } from "./lib/mac-proof/release.mjs";
import { macEvidenceRoute } from "./lib/mac-evidence.mjs";
import { HOST_COMMAND_MAX_BUFFER_BYTES } from "./lib/host-command.mjs";
import { readJsonFile } from "./lib/json.mjs";
import { resolveGithubRepository } from "./lib/github-repository.mjs";
import { recordNpmPublishDeployment } from "./lib/npm-publish-deployment.mjs";
import {
  classifyDistTagResult,
  classifyRegistryVersionResult,
  REGISTRY_OBSERVATION_TIMEOUT_MS,
  registryVersionProbeArgs,
  resolveDistTagAction,
  resolveVersionExistence,
  verificationFailure,
  verificationObservation,
  verificationSucceeded,
  waitForVerifiedPackageState as waitForVerifiedState,
} from "./lib/npm-registry-observation.mjs";
import { checkReleaseAlignment, printAlignmentReport } from "./check-release-alignment.mjs";
import {
  checkRemotePortableAsset,
  openPortableRelease,
  publishVerifiedPortableRelease,
  refuseIncompletePublishedRelease,
  releaseSnapshotPath,
  releaseTagAtHeadFailure,
  uploadIntoDraft,
} from "./lib/portable-release-publication.mjs";
import {
  boundedCommand,
  boundedCurlCommand,
  portableDownloadCurlArgs,
  portableDownloadFailure,
  portableDownloadMaxTimeSeconds,
  portableDownloadTimeoutMs,
} from "./lib/portable-download-bounds.mjs";
import {
  makePublishedPortableSeams,
  runVerifyPublishedPortableAssets,
} from "./lib/portable-release-publish-helpers.mjs";
import { proveReleaseSigningKeyBeforePublishing } from "./lib/portable-release-signing-key.mjs";
import { createStagedPublishPackage } from "./stage-publish-package.mjs";
import {
  CODING_RUNTIME_RELEASES_FILE,
  selectedCodingRuntimeFailures,
} from "./lib/coding-runtime-releases.mjs";
import { currentCompiledPinIdentities } from "./lib/coding-runtime-compiled-pins.mjs";
import { compareStableVersions, parseStableVersion } from "./lib/stable-version.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const packageRegistryScope = scope.slice(0, -1);
const portableAssetManifestSchemaVersion = 1;
const maxPortableEvidenceBytes = 16 * 1024 * 1024;
const maxPortableArchiveBytes = 2 * 1024 * 1024 * 1024;
const portableAssetsArtifactName = "portable-release-assets";
const portableAssetsWorkflowPath = ".github/workflows/portable-assets.yml";
const supportedDistTags = new Set(["beta", "next", "latest"]);
const booleanArgHandlers = new Map([
  [
    "--reserve-draft",
    (options) => {
      options.reserveDraft = true;
      options.npmFirst = true;
    },
  ],
  ["--npm-first", (options) => (options.npmFirst = true)],
  ["--complete-portable", (options) => (options.completePortable = true)],
  ["--allow-untagged", (options) => (options.allowUntagged = true)],
  ["--dry-run", (options) => (options.dryRun = true)],
  ["--plan-only", (options) => (options.planOnly = true)],
  ["--skip-github-release", (options) => (options.skipGithubRelease = true)],
  ["--skip-smoke", (options) => (options.skipSmoke = true)],
]);
const valueArgFields = new Map([
  ["--portable-assets-manifest", "portableAssetsManifest"],
  ["--registry", "registry"],
  ["--tag", "tag"],
]);
// npm Trusted Publishing can acknowledge `npm publish` before the version-specific registry
// endpoint becomes visible. `verifyAttempts` is the total number of reads, including the initial
// read; `verifyDelayMs` is the wait between reads.
const verifyAttempts = positiveIntegerEnv("KEIKO_RELEASE_VERIFY_ATTEMPTS", 1);
const verifyDelayMs = nonNegativeIntegerEnv("KEIKO_RELEASE_VERIFY_DELAY_MS", 0);
const prePublishProbeAttempts = 3;

function positiveIntegerEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 1) {
    fail(`${name} must be a positive integer.`);
  }
  return value;
}

function nonNegativeIntegerEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 0) {
    fail(`${name} must be a non-negative integer.`);
  }
  return value;
}

// A refusal is an exception, never `process.exit`: the evidence, package staging and npm
// configuration scopes own temporary folders (one holds the registry token in its `.npmrc`) and
// release them in `finally` blocks that an immediate exit would skip. The outermost boundary
// below turns the failure into the exit status once those scopes have unwound.
class ReleasePublishFailure extends Error {
  constructor(message) {
    super(message);
    this.name = "ReleasePublishFailure";
  }
}

function fail(message) {
  console.error(`release-publish: FAIL - ${message}`);
  throw new ReleasePublishFailure(message);
}

// Outermost boundary: a failure sets the exit status (its message is already printed); any other
// uncaught error keeps Node's default report and a non-zero exit.
process.on("uncaughtException", (error) => {
  if (!(error instanceof ReleasePublishFailure)) console.error(error);
  process.exit(1);
});

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(repoRoot, relativePath), "utf8"));
}

function readReleaseImpactCatalog() {
  const override = process.env.KEIKO_RELEASE_IMPACT_CATALOG_PATH;
  if (override === undefined || override.length === 0 || process.env.NODE_ENV !== "test") {
    return readJson("release-impact.catalog.json");
  }
  return JSON.parse(readFileSync(resolve(repoRoot, override), "utf8"));
}

function defaultOptions() {
  return {
    allowUntagged: false,
    dryRun: false,
    planOnly: false,
    portableAssetsManifest: process.env.KEIKO_PORTABLE_ASSETS_MANIFEST,
    registry: process.env.KEIKO_REGISTRY_URL ?? "https://registry.npmjs.org/",
    skipGithubRelease: false,
    skipSmoke: false,
    tag: process.env.NPM_DIST_TAG,
  };
}

function applyAssignmentArg(arg, options) {
  const match = /^(--portable-assets-manifest|--registry|--tag)=(.*)$/u.exec(arg);
  if (match === null) return false;
  options[valueArgFields.get(match[1])] = match[2];
  return true;
}

function applyArg(argv, index, options) {
  const arg = argv[index];
  const booleanHandler = booleanArgHandlers.get(arg);
  if (booleanHandler !== undefined) {
    booleanHandler(options);
    return index;
  }
  const valueField = valueArgFields.get(arg);
  if (valueField !== undefined) {
    options[valueField] = argv[index + 1];
    return index + 1;
  }
  if (applyAssignmentArg(arg, options)) return index;
  fail(`unsupported argument: ${arg}`);
}

function validateChannelArguments(argv, tag) {
  const values = argv.filter((arg) => arg === "--tag" || arg.startsWith("--tag="));
  if (
    values.length > 1 ||
    (process.env.NPM_DIST_TAG !== undefined && process.env.NPM_DIST_TAG !== tag)
  )
    fail("contradictory or duplicate npm dist-tag arguments.");
}

function parseArgs(argv) {
  const options = defaultOptions();

  let index = 0;
  while (index < argv.length) {
    index = applyArg(argv, index, options) + 1;
  }

  validateDistTag(options);
  validateChannelArguments(argv, options.tag);
  normalizeRegistry(options);

  return options;
}

function validateDistTag(options) {
  if (typeof options.tag !== "string" || options.tag.length === 0) {
    fail("pass an npm dist-tag explicitly with --tag beta, --tag next, or --tag latest.");
  }
  if (!supportedDistTags.has(options.tag)) {
    fail(`unsupported npm dist-tag ${options.tag}. Supported tags: beta, next, latest.`);
  }
  if (options.allowUntagged && options.tag !== "beta") {
    fail(`--allow-untagged cannot be used with --tag ${options.tag}.`);
  }
}

function releaseTag(version) {
  return `v${version}`;
}

function releaseIsPrerelease(version) {
  return version.includes("-");
}

function governedRelease(rootManifest) {
  return !releaseIsPrerelease(rootManifest.version);
}

function portableUploadEnabled(options) {
  return !options.skipGithubRelease && !options.dryRun;
}

const portableDownloadNames = portableDownloadAssetNames(
  PORTABLE_RELEASE_TARGETS,
  WINDOWS_PORTABLE_SETUP_ASSET_NAME,
);

function assertUploadedPortableSetComplete(releaseInfo) {
  const snapshot = githubReleaseSnapshot(releaseInfo);
  const bodyFailure = publishedReleaseBodyFailure(
    releaseInfo.tag,
    snapshot.body,
    releaseInfo.notes,
  );
  if (bodyFailure !== undefined) fail(bodyFailure);
  const failure = uploadedDownloadSetFailure(
    releaseInfo.tag,
    snapshot.assets,
    portableDownloadNames,
  );
  if (failure !== undefined) fail(failure);
  console.log(`release-publish: ${releaseInfo.tag} carries every portable download.`);
}

function normalizeRegistry(options) {
  if (typeof options.registry !== "string" || options.registry.length === 0) {
    fail("pass a registry URL with --registry or KEIKO_REGISTRY_URL.");
  }

  const registryUrl = new URL(options.registry);
  if (registryUrl.username !== "" || registryUrl.password !== "") {
    fail("registry URL must not include credentials.");
  }
  registryUrl.pathname = registryUrl.pathname.endsWith("/")
    ? registryUrl.pathname
    : `${registryUrl.pathname}/`;
  options.registry = registryUrl.toString();
}

function commandResult(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    maxBuffer: HOST_COMMAND_MAX_BUFFER_BYTES,
    // `input`, when present, overrides stdio[0] (Node's own documented behaviour) — this is what
    // lets a caller pipe a JSON body to `gh api --input -` without a separate code path.
    input: options.input,
    stdio: options.stdio ?? "pipe",
    env: options.env ?? process.env,
    killSignal: options.killSignal,
    timeout: options.timeout,
  });
}

function run(cmd, args, options = {}) {
  const result = commandResult(cmd, args, options);
  if (result.error !== undefined) {
    fail(`${cmd} ${args.join(" ")} could not spawn: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stdout = result.stdout;
    const stderr = result.stderr;
    fail(
      `${cmd} ${args.join(" ")} exited ${String(result.status)}\n` +
        `stdout:\n${stdout}\n` +
        `stderr:\n${stderr}`,
    );
  }
  return result;
}

function githubEnvironment() {
  const env = { ...process.env };
  if (typeof env.GH_TOKEN !== "string" && typeof env.GITHUB_TOKEN === "string") {
    env.GH_TOKEN = env.GITHUB_TOKEN;
  }
  return env;
}

function networkEnvironment() {
  const env = { ...process.env };
  Reflect.deleteProperty(env, "GH_TOKEN");
  Reflect.deleteProperty(env, "GITHUB_TOKEN");
  return env;
}

function gh(args) {
  const result = commandResult("gh", args, { env: githubEnvironment() });
  if (result.error !== undefined) {
    fail(`gh ${args.join(" ")} could not spawn: ${result.error.message}`);
  }
  return result;
}

function runGh(args) {
  const result = gh(args);
  if (result.status !== 0) {
    fail(
      `gh ${args.join(" ")} exited ${String(result.status)}\n` +
        `stdout:\n${result.stdout}\n` +
        `stderr:\n${result.stderr}`,
    );
  }
  return result;
}

function loadDotEnvToken() {
  // Hermetic callers (including the real-orchestrator test lane) may explicitly disable the local
  // credential fallback. Without this, a developer's private `.env` changes which fail-closed
  // preflight branch the exact same test reaches. The opt-out can only remove an auth source.
  if (process.env.KEIKO_RELEASE_DISABLE_DOTENV_TOKEN === "1") return undefined;
  const envPath = join(repoRoot, ".env");
  if (!existsSync(envPath)) return undefined;
  const lines = readFileSync(envPath, "utf8").split(/\r?\n/u);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const value = parseDotEnvTokenLine(trimmed);
    if (value !== undefined) return value;
  }
  return undefined;
}

function authConfigKey(registry) {
  const url = new URL(registry);
  const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  return `//${url.host}${path}:_authToken`;
}

function createNpmEnvironment(registry) {
  const token = process.env.NODE_AUTH_TOKEN ?? process.env.NPM_TOKEN ?? loadDotEnvToken();
  const hasToken = token !== undefined && token.length > 0;
  const tempDir = mkdtempSync(join(tmpdir(), "keiko-release-npm-"));
  const userConfig = join(tempDir, ".npmrc");
  // The publish OWNS its transport policy: strict-ssl=true is stated in this temporary
  // userconfig and re-stated through the environment below, so a user-level strict-ssl=false
  // can neither weaken TLS for a release nor block one with a refusal an operator has to
  // decode first (the 0.3.1 publish outage).
  const lines = [
    `registry=${registry}`,
    `${packageRegistryScope}:registry=${registry}`,
    "strict-ssl=true",
  ];
  // No token in CI is expected, not an oversight: the release workflow authenticates
  // `npm publish` via OIDC trusted publishing instead. Leaving no _authToken line here is
  // what lets the npm CLI attempt that OIDC exchange rather than an anonymous request.
  if (hasToken) {
    lines.push(`${authConfigKey(registry)}=${token}`);
  }
  writeFileSync(userConfig, `${lines.join("\n")}\n`);
  chmodSync(userConfig, 0o600);
  return {
    cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
    env: {
      ...process.env,
      NPM_CONFIG_USERCONFIG: userConfig,
      // Environment beats userconfig in npm's precedence; without this a hostile or stale
      // NPM_CONFIG_STRICT_SSL=false in the operator shell would silently override the line above.
      NPM_CONFIG_STRICT_SSL: "true",
    },
    hasToken,
  };
}

function collectWorkspaceManifests() {
  const workspaces = [];
  for (const dir of readdirSync(join(repoRoot, "packages"), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const relativePath = join("packages", dir.name, "package.json");
    const absolutePath = join(repoRoot, relativePath);
    if (!existsSync(absolutePath)) continue;
    const manifest = readJson(relativePath);
    workspaces.push({
      manifest,
      packageDir: `./${join("packages", dir.name)}`,
      relativePath,
    });
  }
  return workspaces;
}

function validateRootManifest(rootManifest, options, failures) {
  if (typeof rootManifest.version !== "string" || rootManifest.version.length === 0) {
    failures.push("root package.json must declare a release version.");
  }
  if (rootManifest.version.includes("-") && options.tag === "latest") {
    failures.push("prerelease versions must not be published with the latest dist-tag.");
  }
}

function validateWorkspaceIdentity(workspace, expectedVersion, failures) {
  const { manifest, relativePath } = workspace;
  if (typeof manifest.name !== "string" || !manifest.name.startsWith(scope)) {
    failures.push(`${relativePath}: workspace package must declare an ${scope} package name.`);
    return false;
  }
  if (manifest.version !== expectedVersion) {
    failures.push(
      `${relativePath}: version ${manifest.version} does not match root ${expectedVersion}.`,
    );
  }
  if (manifest.private !== true) {
    failures.push(
      `${relativePath}: internal workspace ${manifest.name} must set private: true; only the root package is published.`,
    );
  }
  return true;
}

function validateWorkspaceDependency(workspace, entry, context, failures) {
  const { manifest, relativePath } = workspace;
  const { expectedVersion, workspaceByName } = context;
  const { field, name, specifier } = entry;
  if (name === undefined) {
    failures.push(`${manifest.name}: ${field} must be an object when present.`);
    return;
  }
  if (!workspaceByName.has(name)) {
    failures.push(`${relativePath}: ${field}.${name} does not refer to a local workspace package.`);
  }
  if (specifier !== expectedVersion) {
    failures.push(
      `${relativePath}: ${field}.${name} must be pinned to ${expectedVersion}, got ${specifier}.`,
    );
  }
}

// Same double gate as readReleaseImpactCatalog: a real publish never runs under NODE_ENV=test, so
// the override cannot replace the reviewed runtime pins of an actual release.
function readCodingRuntimeReleases() {
  const override = process.env.KEIKO_CODING_RUNTIME_RELEASES_PATH;
  if (override === undefined || override.length === 0 || process.env.NODE_ENV !== "test") {
    return readJson(CODING_RUNTIME_RELEASES_FILE);
  }
  return JSON.parse(readFileSync(resolve(repoRoot, override), "utf8"));
}

function approvedOpenCodeVersion() {
  return readJson("portable-runtime-approvals.json").sidecarRuntimes?.find(
    (runtime) => runtime.name === "opencode-compatible",
  )?.upstream?.version;
}

function validateReleaseManifests(rootManifest, workspaces, compiledPins) {
  const failures = [];
  const expectedVersion = rootManifest.version;
  const workspaceByName = new Map(
    workspaces.map((workspace) => [workspace.manifest.name, workspace]),
  );

  validateRootManifest(rootManifest, options, failures);
  failures.push(
    ...selectedCodingRuntimeFailures(
      rootManifest,
      readCodingRuntimeReleases(),
      approvedOpenCodeVersion(),
      compiledPins,
    ),
  );
  const context = { expectedVersion, workspaceByName };

  for (const workspace of workspaces) {
    if (!validateWorkspaceIdentity(workspace, expectedVersion, failures)) continue;
    for (const entry of internalDependencyEntries(workspace.manifest)) {
      validateWorkspaceDependency(workspace, entry, context, failures);
    }
  }

  if (failures.length > 0) {
    fail(`manifest validation failed:\n  - ${failures.join("\n  - ")}`);
  }

  return { workspaceByName };
}

function ensureTrackedTreeIsClean() {
  const unstaged = commandResult("git", ["diff", "--quiet"]);
  const staged = commandResult("git", ["diff", "--cached", "--quiet"]);
  if (unstaged.status !== 0 || staged.status !== 0) {
    fail("tracked working tree changes are present; publish from the reviewed release commit.");
  }
}

function ensureReleaseTag(version) {
  const head = run("git", ["rev-parse", "HEAD"], { stdio: "pipe" }).stdout.trim();
  const tag = `v${version}`;
  const tagResult = commandResult("git", ["rev-parse", `${tag}^{}`]);
  if (tagResult.status !== 0) {
    fail(`release tag ${tag} does not exist locally.`);
  }
  const tagSha = tagResult.stdout.trim();
  if (head !== tagSha) {
    fail(`HEAD ${head} does not match release tag ${tag} (${tagSha}).`);
  }
}

function githubRepository() {
  const repository = resolveGithubRepository({
    env: process.env,
    runGit: (args) => commandResult("git", args),
  });
  if (repository !== undefined) return repository;
  fail("could not determine GitHub repository; set GITHUB_REPOSITORY=owner/repo.");
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containedPath(root, path) {
  const normalizedRoot = root.endsWith("/") ? root : `${root}/`;
  return path === root || path.startsWith(normalizedRoot);
}

function regularContainedFile(path, root, label, failures, maxBytes = maxPortableEvidenceBytes) {
  try {
    const rootRealPath = realpathSync(root);
    const fileStat = lstatSync(path);
    if (fileStat.isSymbolicLink()) {
      failures.push(`${label} must not be a symbolic link.`);
      return undefined;
    }
    if (!fileStat.isFile()) {
      failures.push(`${label} must point to a regular file.`);
      return undefined;
    }
    if (fileStat.nlink !== 1) {
      failures.push(`${label} must not be hard linked.`);
      return undefined;
    }
    if (fileStat.size <= 0) {
      failures.push(`${label} must not be empty.`);
      return undefined;
    }
    if (fileStat.size > maxBytes) {
      failures.push(`${label} exceeds its bounded size.`);
      return undefined;
    }
    if (!containedPath(rootRealPath, realpathSync(path))) {
      failures.push(`${label} must stay within the portable stage root.`);
      return undefined;
    }
    return fileStat;
  } catch {
    failures.push(`${label} does not exist.`);
    return undefined;
  }
}

function requiredString(record, key, label, failures) {
  const value = record?.[key];
  if (typeof value !== "string" || value.length === 0) {
    failures.push(`${label}.${key} must be a non-empty string.`);
    return "";
  }
  return value;
}

function containedLocalPath(root, relativePath, label, failures) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    failures.push(`${label} must be a non-empty relative path.`);
    return undefined;
  }
  const rootAbsolute = resolve(root);
  const candidate = resolve(rootAbsolute, relativePath);
  if (relativePath.startsWith("/") || !containedPath(rootAbsolute, candidate)) {
    failures.push(`${label} must stay within the portable stage root.`);
    return undefined;
  }
  return candidate;
}

function loadPortableAssets(rootManifest, options) {
  const suppliesManifest =
    typeof options.portableAssetsManifest === "string" && options.portableAssetsManifest !== "";
  // Supplying assets and then skipping the GitHub Release would publish an npm dist-tag whose
  // announced downloads do not exist: still refused, for stable and prerelease alike.
  const stableLatest = governedRelease(rootManifest);
  const live = !options.planOnly && !options.dryRun;
  if (options.npmFirst) {
    return [];
  }
  const inputFailure = portableAssetInputFailure({
    suppliesManifest,
    skipGithubRelease: options.skipGithubRelease === true,
    stableLatest: stableLatest && live,
  });
  if (inputFailure !== undefined) fail(inputFailure);
  if (!suppliesManifest) return [];
  // A stable `latest` release that DOES carry assets is still held to the qualified-run
  // provenance: the same run, attempt, tag, source SHA and workflow that built them. Only a LIVE
  // publish, though — that provenance lives in `KEIKO_PORTABLE_ASSETS_*`, which exists only inside
  // the release workflow, so demanding it in plan-only and dry-run modes made a local release
  // preview fail before it could render its notes even with a perfectly valid manifest (Codex
  // finding on #3054). Those modes still run the full structural manifest validation below.
  const qualification =
    stableLatest && live ? requiredPortableQualification(rootManifest) : undefined;
  return portableAssetsFromManifest(
    resolve(options.portableAssetsManifest),
    rootManifest,
    qualification,
  );
}

// The standalone folder packages ride with the archives they were built from (ADR-0121 D9): a
// bundle that carries archives carries them too, and they are checked here, before anything is
// published. A missing or foreign package refuses the publish.
function loadFolderPackages(rootManifest, options, portableAssets) {
  if (portableAssets.length === 0) return [];
  const archives = new Map(
    portableAssets.map((asset) => [
      asset.platformTarget,
      { assetName: asset.archiveAssetName, sha256: asset.manifest.artifact.sha256 },
    ]),
  );
  const { failures, uploads } = folderPackageUploads({
    bundleRoot: dirname(resolve(options.portableAssetsManifest)),
    version: rootManifest.version,
    archives,
  });
  if (failures.length > 0) {
    fail(`folder package validation failed:\n  - ${failures.join("\n  - ")}`);
  }
  return uploads;
}

function requiredPortableQualification(rootManifest) {
  const qualification = {
    artifactName: process.env.KEIKO_PORTABLE_ASSETS_ARTIFACT_NAME,
    repository: process.env.KEIKO_PORTABLE_ASSETS_REPOSITORY,
    runAttempt: Number(process.env.KEIKO_PORTABLE_ASSETS_RUN_ATTEMPT),
    runId: Number(process.env.KEIKO_PORTABLE_ASSETS_RUN_ID),
    sourceSha: process.env.KEIKO_PORTABLE_ASSETS_SOURCE_SHA,
    tag: process.env.KEIKO_PORTABLE_ASSETS_TAG,
    workflowPath: process.env.KEIKO_PORTABLE_ASSETS_WORKFLOW_PATH,
  };
  const head = commandResult("git", ["rev-parse", "HEAD"]);
  const failures = portableQualificationFailures(qualification, rootManifest, head);
  if (failures.length > 0)
    fail(`qualified portable run provenance is invalid:\n  - ${failures.join("\n  - ")}`);
  return { ...qualification, prebuild: releasePrebuildReader(qualification) };
}

// ADR-0178 D10: the tag build may release the files the release pull request built on the identical
// tree, after it verified their attestation. Their manifests name that build. The publisher binds
// the named run itself, and asks only when a manifest names another build than the tag's.
function releasePrebuildReader({ repository, sourceSha }) {
  const answers = new Map();
  return (runId) => {
    if (!answers.has(runId)) {
      const built = namedReleaseBuild({
        runGh: retriedGh,
        repository,
        sha: sourceSha,
        runId,
      });
      if (!built.found) console.log(`release-publish: no pull-request build: ${built.reason}.`);
      answers.set(runId, built);
    }
    return answers.get(runId);
  };
}

// One lost read must not refuse a publish whose files are sound.
function retriedGh(args) {
  let result = commandResult("gh", args, { env: githubEnvironment() });
  for (let attempt = 1; attempt < 3 && result.status !== 0; attempt += 1) {
    result = commandResult("gh", args, { env: githubEnvironment() });
  }
  return result;
}

/** The build a manifest must name: the tag's own, or the proven pull-request build. */
function expectedBuild(manifest, qualification) {
  const commitSha = manifest.release?.commitSha;
  if (commitSha === qualification.sourceSha) return qualification;
  const built = qualification.prebuild(manifest.provenance?.buildWorkflowRunId);
  if (!built.found || commitSha !== built.commitSha) return qualification;
  return {
    ...qualification,
    sourceSha: built.commitSha,
    runId: built.runId,
    runAttempt: built.runAttempt,
  };
}

function portableQualificationFailures(qualification, rootManifest, head) {
  const positiveRunId = Number.isSafeInteger(qualification.runId) && qualification.runId > 0;
  const positiveRunAttempt =
    Number.isSafeInteger(qualification.runAttempt) && qualification.runAttempt > 0;
  const repositoryMatches =
    typeof qualification.repository === "string" &&
    qualification.repository !== "" &&
    // githubRepository() resolves the git remote when GITHUB_REPOSITORY is absent, so a local
    // stable publish compares against the repository it is actually publishing from instead of
    // against an empty string (Codex and CodeRabbit findings on #3054).
    qualification.repository === githubRepository();
  const checks = [
    [/^[a-f0-9]{40}$/u.test(qualification.sourceSha ?? ""), "source SHA must be exact"],
    [qualification.tag === releaseTag(rootManifest.version), "stable tag must match release tag"],
    [positiveRunId, "workflow run id must be positive"],
    [positiveRunAttempt, "workflow run attempt must be positive"],
    [qualification.artifactName === portableAssetsArtifactName, "artifact name must be canonical"],
    [repositoryMatches, "repository must match GITHUB_REPOSITORY"],
    [qualification.workflowPath === portableAssetsWorkflowPath, "workflow path must be canonical"],
    [
      head.status === 0 && head.stdout.trim() === qualification.sourceSha,
      "source SHA must match HEAD",
    ],
  ];
  return checks.flatMap(([valid, message]) => (valid ? [] : [`qualified portable ${message}`]));
}

// Deliberate defense-in-depth: assemble-portable-release-assets.mjs (validatePortableReleaseSet)
// enforces this same exact-target-set/qualification-binding invariant at assembly; keep in sync.
function portableAssetsFromManifest(inputPath, rootManifest, qualification) {
  const manifest = readJsonFile(inputPath);
  const baseDir = dirname(inputPath);
  const failures = [];
  if (!isRecord(manifest)) failures.push("portable assets manifest must be an object.");
  if (manifest.schemaVersion !== portableAssetManifestSchemaVersion) {
    failures.push("portable assets manifest schemaVersion must be 1.");
  }
  const artifacts = Array.isArray(manifest.artifacts) ? manifest.artifacts : [];
  if (artifacts.length !== PORTABLE_RELEASE_TARGETS.length) {
    failures.push(
      `portable assets manifest must list exactly ${PORTABLE_RELEASE_TARGETS.length} artifacts.`,
    );
  }
  const normalized = normalizePortableAssets(
    artifacts,
    baseDir,
    rootManifest,
    qualification,
    failures,
  );
  if (failures.length > 0) {
    fail(`portable assets manifest validation failed:\n  - ${failures.join("\n  - ")}`);
  }
  return normalized;
}

function normalizePortableAssets(artifacts, baseDir, rootManifest, qualification, failures) {
  const byTarget = new Map();
  for (const entry of artifacts) {
    const targetName = isRecord(entry) ? entry.platformTarget : undefined;
    if (typeof targetName !== "string") {
      failures.push("portable asset entry platformTarget must be a string.");
      continue;
    }
    if (!PORTABLE_RELEASE_TARGET_NAMES.includes(targetName)) {
      failures.push(`unsupported portable platformTarget ${targetName}.`);
      continue;
    }
    if (byTarget.has(targetName)) failures.push(`duplicate portable platformTarget ${targetName}.`);
    byTarget.set(targetName, entry);
  }
  const assets = PORTABLE_RELEASE_TARGETS.flatMap((target) =>
    normalizePortableTargetAsset(
      byTarget.get(target.platformTarget),
      target,
      baseDir,
      rootManifest,
      qualification,
      failures,
    ),
  );
  if (qualification !== undefined) requireOneBuild(assets, failures);
  return assets;
}

// One build is one commit and one run. Its targets may come from different attempts of that run:
// "Re-run failed jobs" stages only what failed. Each attempt is judged per target.
function requireOneBuild(assets, failures) {
  const builds = new Set(
    assets.map(({ manifest }) =>
      [manifest.release?.commitSha, manifest.provenance?.buildWorkflowRunId].join(" "),
    ),
  );
  if (builds.size > 1) failures.push("every portable target must come from one build.");
}

function normalizePortableTargetAsset(
  entry,
  target,
  baseDir,
  rootManifest,
  qualification,
  failures,
) {
  if (!isRecord(entry)) {
    failures.push(`missing portable asset entry for ${target.platformTarget}.`);
    return [];
  }
  const context = portableTargetAssetContext(entry, target, baseDir, failures);
  validatePortableAssetFiles({
    target,
    rootManifest,
    qualification,
    failures,
    ...context,
  });
  const record = portableAssetRecord(
    target,
    context.archivePath,
    context.manifestPath,
    context.manifest,
    entry,
    failures,
    context.setupPath,
  );
  return [{ ...record, ...builtElsewhere(context.manifest, qualification) }];
}

// The published manifests of a pull-request build name its commit, not the checked-out tag.
function builtElsewhere(manifest, qualification) {
  const commitSha = manifest.release?.commitSha;
  return qualification === undefined || commitSha === qualification.sourceSha
    ? {}
    : { builtCommitSha: commitSha };
}

function portableTargetAssetContext(entry, target, baseDir, failures) {
  const { archivePath, manifestPath } = portableTargetPaths(entry, target, baseDir, failures);
  const stageRoot = dirname(dirname(manifestPath));
  const setupCompanion = normalizePortableSetupCompanion({
    baseDir,
    entry,
    platformTarget: target.platformTarget,
    stageRoot,
  });
  failures.push(...setupCompanion.failures);
  const archiveStat = regularContainedFile(
    archivePath,
    stageRoot,
    `${target.platformTarget}.archivePath`,
    failures,
    maxPortableArchiveBytes,
  );
  const manifestStat = regularContainedFile(
    manifestPath,
    stageRoot,
    `${target.platformTarget}.manifestPath`,
    failures,
  );
  const manifest = manifestStat
    ? readPortableManifestSafely(manifestPath, target.platformTarget, failures)
    : {};
  return { archivePath, archiveStat, manifest, manifestPath, setupPath: setupCompanion.setupPath };
}

function portableTargetPaths(entry, target, baseDir, failures) {
  return {
    archivePath: resolve(
      baseDir,
      requiredString(entry, "archivePath", target.platformTarget, failures),
    ),
    manifestPath: resolve(
      baseDir,
      requiredString(entry, "manifestPath", target.platformTarget, failures),
    ),
  };
}

function readPortableManifestSafely(path, platformTarget, failures) {
  try {
    return readPortableManifest(path);
  } catch {
    failures.push(`${platformTarget}.manifestPath must contain valid JSON.`);
    return {};
  }
}

function validatePortableAssetFiles({
  target,
  archivePath,
  archiveStat,
  manifestPath,
  manifest,
  rootManifest,
  qualification,
  failures,
}) {
  if (basename(archivePath) !== target.assetName) {
    failures.push(`${target.platformTarget}.archivePath must be named ${target.assetName}.`);
  }
  const manifestFailures =
    manifest.security?.verificationPolicy === "evaluation"
      ? validatePortableReleaseTrustCandidateManifest(manifest)
      : validatePortableCandidateManifest(manifest);
  for (const failure of manifestFailures) {
    failures.push(`${target.platformTarget}.${failure}`);
  }
  if (manifest.product?.packageVersion !== rootManifest.version) {
    failures.push(
      `${target.platformTarget}.product.packageVersion must match ${rootManifest.version}.`,
    );
  }
  if (manifest.release?.releaseTag !== releaseTag(rootManifest.version)) {
    failures.push(
      `${target.platformTarget}.release.releaseTag must match ${releaseTag(rootManifest.version)}.`,
    );
  }
  validateQualificationBinding(manifest, target, qualification, failures);
  validateOuterTargetBinding(manifest, target, failures);
  validatePortableArchiveDigest(target, archivePath, archiveStat, manifest, failures);
  validatePortableEvidenceFiles(target, dirname(dirname(manifestPath)), manifest, failures);
}

function validateQualificationBinding(manifest, target, qualification, failures) {
  if (qualification === undefined) return;
  const expected = expectedBuild(manifest, qualification);
  const checks = [
    [manifest.release?.commitSha, expected.sourceSha, "source SHA"],
    [manifest.provenance?.sourceCommitSha, expected.sourceSha, "provenance source SHA"],
    [manifest.release?.releaseTag, expected.tag, "release tag"],
    [manifest.provenance?.buildWorkflowRunId, expected.runId, "workflow run id"],
  ];
  for (const [actual, expected, label] of checks) {
    if (actual !== expected) {
      failures.push(`${target.platformTarget}.${label} must match the downloaded workflow run.`);
    }
  }
  if (!isStageAttemptOfRun(manifest.provenance?.buildWorkflowAttempt, expected.runAttempt)) {
    failures.push(
      `${target.platformTarget}.workflow run attempt must be one of the downloaded workflow run.`,
    );
  }
}

function validateOuterTargetBinding(manifest, target, failures) {
  const checks = [
    [manifest.artifact?.platformTarget, target.platformTarget, "artifact.platformTarget"],
    [manifest.artifact?.assetName, target.assetName, "artifact.assetName"],
    [manifest.runtime?.nodePlatform, target.nodePlatform, "runtime.nodePlatform"],
    [manifest.runtime?.nodeArchitecture, target.nodeArchitecture, "runtime.nodeArchitecture"],
    [manifest.security?.signatureKind, target.signatureKind, "security.signatureKind"],
  ];
  for (const [actual, expected, label] of checks) {
    if (actual !== expected)
      failures.push(`${target.platformTarget}.${label} must match the outer bundle target.`);
  }
}

function validatePortableArchiveDigest(target, archivePath, archiveStat, manifest, failures) {
  if (archiveStat !== undefined && manifest.artifact?.sizeBytes !== archiveStat.size) {
    failures.push(`${target.platformTarget}.artifact.sizeBytes must match the archive size.`);
  }
  if (archiveStat !== undefined && manifest.artifact?.sha256 !== sha256FileChunked(archivePath)) {
    failures.push(`${target.platformTarget}.artifact.sha256 must match the archive bytes.`);
  }
  if (archiveStat !== undefined) {
    validatePortableExpandedSize(target, archivePath, manifest, failures);
  }
}

function validatePortableExpandedSize(target, archivePath, manifest, failures) {
  try {
    if (readZipArchiveUncompressedSize(archivePath) !== manifest.artifact?.uncompressedSizeBytes) {
      failures.push(
        `${target.platformTarget}.artifact.uncompressedSizeBytes must match the archive.`,
      );
    }
  } catch {
    failures.push(`${target.platformTarget}.archive expanded size could not be verified.`);
  }
}

function validatePortableEvidenceFiles(target, stageRoot, manifest, failures) {
  for (const evidence of requiredPortableEvidence(target, stageRoot, manifest, failures)) {
    const stat = regularContainedFile(
      evidence.sourcePath,
      stageRoot,
      `${target.platformTarget}.${evidence.relativePath}`,
      failures,
    );
    if (stat !== undefined && evidence.relativePath !== "manifest/portable-manifest.json")
      validateEvidenceContent(evidence.sourcePath, evidence.assetName, failures);
  }
  const checksumsPath = containedLocalPath(
    stageRoot,
    manifest.evidence?.checksumsPath,
    "checksumsPath",
    failures,
  );
  if (checksumsPath !== undefined && existsSync(checksumsPath)) {
    const expected = `${manifest.artifact?.sha256}  ${manifest.artifact?.assetName}`;
    if (readFileSync(checksumsPath, "utf8") !== `${expected}\n`) {
      failures.push(`${target.platformTarget}.checksumsPath must bind the archive digest.`);
    }
  }
  validateSigningSummary(target, stageRoot, manifest, failures);
  validateProvenanceStatement(target, stageRoot, manifest, failures);
  validateSbomAndLicense(target, stageRoot, manifest, failures);
  validateSidecarEvidenceFiles(target, stageRoot, manifest, failures);
}

function validateEvidenceContent(path, label, failures) {
  const text = readFileSync(path, "utf8");
  const redactionFailures = findPortableMetadataRedactionFailures(text, label);
  if (/\.(?:json|jsonl)$/u.test(path)) {
    try {
      redactionFailures.push(...findPortableMetadataRedactionFailures(JSON.parse(text), label));
    } catch {
      failures.push(`${label} must contain valid JSON evidence.`);
    }
  }
  if (redactionFailures.length > 0) {
    failures.push(`${label} is not redacted.`);
  }
}

function readEvidenceJson(path, label, failures) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    failures.push(`${label} must contain valid JSON.`);
    return {};
  }
}

function validateSigningSummary(target, stageRoot, manifest, failures) {
  const path = containedLocalPath(
    stageRoot,
    manifest.security?.verificationSummaryPath,
    "signing summary",
    failures,
  );
  if (path === undefined || !existsSync(path)) return;
  const actual = readEvidenceJson(path, `${target.platformTarget}.signing summary`, failures);
  if (JSON.stringify(actual) !== JSON.stringify(portableVerificationSummaryForManifest(manifest))) {
    failures.push(`${target.platformTarget}.signing summary must match the manifest.`);
  }
}

function validateProvenanceStatement(target, stageRoot, manifest, failures) {
  const path = containedLocalPath(
    stageRoot,
    manifest.provenance?.provenanceStatementPath,
    "provenance statement",
    failures,
  );
  if (path === undefined || !existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  if (sha256(text) !== manifest.provenance?.provenanceStatementSha256) {
    failures.push(`${target.platformTarget}.provenance statement digest must match.`);
  }
  const statement = readEvidenceJson(
    path,
    `${target.platformTarget}.provenance statement`,
    failures,
  );
  const expected = portableProvenanceExpectation(target, manifest);
  if (!Object.entries(expected).every(([key, value]) => statement[key] === value))
    failures.push(`${target.platformTarget}.provenance statement semantics must match.`);
}

function portableProvenanceExpectation(target, manifest) {
  return {
    artifact: manifest.artifact?.assetName,
    buildWorkflowAttempt: manifest.provenance?.buildWorkflowAttempt,
    buildWorkflowRunId: manifest.provenance?.buildWorkflowRunId,
    packageVersion: manifest.product?.packageVersion,
    sourceCommitSha: manifest.release?.commitSha,
    subjectDigest: manifest.artifact?.sha256,
    target: target.platformTarget,
  };
}

function validateSbomAndLicense(target, stageRoot, manifest, failures) {
  const sbomPath = containedLocalPath(
    stageRoot,
    manifest.evidence?.sbomPath,
    "SBOM evidence",
    failures,
  );
  if (sbomPath !== undefined && existsSync(sbomPath)) {
    const sbom = readEvidenceJson(sbomPath, `${target.platformTarget}.SBOM evidence`, failures);
    if (sbom.bomFormat !== "CycloneDX")
      failures.push(`${target.platformTarget}.SBOM evidence is invalid.`);
  }
  const licensePath = containedLocalPath(
    stageRoot,
    manifest.evidence?.licenseNoticePath,
    "license evidence",
    failures,
  );
  if (licensePath !== undefined && existsSync(licensePath)) {
    const text = readFileSync(licensePath, "utf8");
    if (findPortableMetadataRedactionFailures(text).length > 0)
      failures.push(`${target.platformTarget}.license evidence is not redacted.`);
  }
}

function validateSidecarEvidenceFiles(target, stageRoot, manifest, failures) {
  const resourceRoot =
    target.nodePlatform === "darwin"
      ? join(stageRoot, "payload", "Keiko", "Keiko.app", "Contents", "Resources")
      : join(stageRoot, "payload", "Keiko");
  for (const sidecar of manifest.sidecarRuntimes ?? []) {
    for (const [evidence, requiresCycloneDx] of [
      [sidecar.licenseEvidence, false],
      [sidecar.sbomEvidence, true],
    ]) {
      validateOneSidecarEvidence(target, resourceRoot, evidence, requiresCycloneDx, failures);
    }
  }
}

function validateOneSidecarEvidence(target, resourceRoot, evidence, requiresCycloneDx, failures) {
  const path = containedLocalPath(
    resourceRoot,
    evidence?.path,
    `${target.platformTarget} sidecar evidence`,
    failures,
  );
  if (path === undefined) return;
  const stat = regularContainedFile(path, resourceRoot, "sidecar evidence", failures);
  if (stat === undefined) return;
  validateEvidenceContent(path, "sidecar evidence", failures);
  if (requiresCycloneDx) {
    const sbom = readEvidenceJson(path, "sidecar SBOM evidence", failures);
    if (sbom.bomFormat !== "CycloneDX") failures.push("sidecar SBOM evidence is invalid.");
  }
  if (sha256FileChunked(path) !== evidence.sha256)
    failures.push("sidecar evidence digest must match the manifest.");
}

function requiredPortableEvidence(target, stageRoot, manifest, failures) {
  const entries = [
    ["manifest/portable-manifest.json", `${target.platformTarget}-portable-manifest.json`],
    [manifest.evidence?.checksumsPath, `${target.platformTarget}-SHA256SUMS.txt`],
    [manifest.evidence?.sbomPath, `${target.platformTarget}-sbom.cdx.json`],
    [manifest.evidence?.licenseNoticePath, `${target.platformTarget}-third-party-notices.txt`],
    [
      manifest.security?.verificationSummaryPath,
      `${target.platformTarget}-signing-verification.json`,
    ],
    [
      manifest.provenance?.provenanceStatementPath,
      `${target.platformTarget}-provenance.intoto.jsonl`,
    ],
  ];
  return entries.flatMap(([relativePath, assetName]) => {
    const sourcePath = containedLocalPath(stageRoot, relativePath, assetName, failures);
    return sourcePath === undefined ? [] : [{ assetName, relativePath, sourcePath }];
  });
}

function portableAssetRecord(
  target,
  archivePath,
  manifestPath,
  manifest,
  entry,
  failures,
  setupPath,
) {
  const stageRoot = dirname(dirname(manifestPath));
  const requiredEvidence = requiredPortableEvidence(target, stageRoot, manifest, failures);
  const extraEvidence = extraPortableEvidenceFiles(entry, stageRoot, target, failures);
  for (const evidence of extraEvidence) {
    validateEvidenceContent(evidence.sourcePath, evidence.assetName, failures);
  }
  const evidenceFiles = [...requiredEvidence, ...extraEvidence];
  const record = portableSetupCompanionRecord(
    {
      archiveAssetName: target.assetName,
      archivePath,
      evidenceFiles,
      manifest,
      platformTarget: target.platformTarget,
      stageRoot,
    },
    setupPath,
  );
  return setupPath === undefined
    ? record
    : {
        ...record,
        setupSha256: entry.setupSha256,
        setupSizeBytes: entry.setupSizeBytes,
      };
}

function extraPortableEvidenceFiles(entry, stageRoot, target, failures) {
  if (entry.evidencePaths === undefined) return [];
  if (!Array.isArray(entry.evidencePaths)) {
    failures.push(`${target.platformTarget}.evidencePaths must be an array when present.`);
    return [];
  }
  return entry.evidencePaths.flatMap((path, index) => {
    if (typeof path !== "string" || path.length === 0) {
      failures.push(`${target.platformTarget}.evidencePaths[${String(index)}] must be a string.`);
      return [];
    }
    const sourcePath = containedLocalPath(
      stageRoot,
      path,
      `${target.platformTarget}.evidencePaths[${String(index)}]`,
      failures,
    );
    if (sourcePath === undefined) return [];
    regularContainedFile(
      sourcePath,
      stageRoot,
      `${target.platformTarget}.evidencePaths[${String(index)}]`,
      failures,
    );
    return [
      {
        assetName: `${target.platformTarget}-${basename(path)}`,
        relativePath: path,
        sourcePath,
      },
    ];
  });
}

function withPublishApprovalRequirement(enabled, callback) {
  if (!enabled) return callback();
  const previous = process.env.KEIKO_REQUIRE_RELEASE_APPROVAL_REFERENCE;
  process.env.KEIKO_REQUIRE_RELEASE_APPROVAL_REFERENCE = "1";
  try {
    return callback();
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, "KEIKO_REQUIRE_RELEASE_APPROVAL_REFERENCE");
    } else {
      process.env.KEIKO_REQUIRE_RELEASE_APPROVAL_REFERENCE = previous;
    }
  }
}

function releaseNotes(rootManifest, options) {
  const catalog = readReleaseImpactCatalog();
  // The catalog must still render: its validation and public-content check gate the release.
  const result = withPublishApprovalRequirement(!options.planOnly, () =>
    renderReleaseImpactNotes(catalog, rootManifest, options),
  );
  if (!result.ok) {
    fail(`release-impact notes could not be generated:\n  - ${result.failures.join("\n  - ")}`);
  }
  // The GitHub Release carries the entry of this version in CHANGELOG.md of the checked-out commit,
  // which `ensureReleaseTag` holds to the release tag (docs/release/release-policy.md, #4871).
  const text = options.planOnly
    ? changelogReleaseText(repoRoot, rootManifest.version)
    : changelogEntryForRelease(
        run("git", ["show", "HEAD:CHANGELOG.md"]).stdout,
        rootManifest.version,
      );
  if (!text.ok) fail(text.failure);
  return text.section;
}

function printReleaseNotesPreview(notes) {
  console.log("release-publish: GitHub release notes preview follows.");
  console.log("-----BEGIN KEIKO RELEASE NOTES-----");
  console.log(notes);
  console.log("-----END KEIKO RELEASE NOTES-----");
}

/**
 * The releases this publisher must never edit over (Codex findings on #3054). An interrupted
 * `--public-release` leaves a resumable stable-tag DRAFT; editing it would keep it private while
 * npm publishes. A COMPLETED `--public-release` leaves a published release carrying the
 * evaluation manifest; uploading qualified production assets over it would clobber only
 * same-named files and leave that evidence beside foreign bytes — a mixed-provenance surface.
 * Existing evaluation-owned tags must not be overwritten with a different trust model. A new
 * release version and tag is required. An unreadable answer refuses: fail closed.
 */
function refuseEvaluationOwnedRelease(existing, tag) {
  const view = jsonFromCommand(existing);
  if (view?.isDraft !== false) {
    fail(
      `GitHub release ${tag} exists as a draft — an interrupted evaluation publish leaves one. Resume or delete it with scripts/release-portable-prerelease.mjs before publishing over this tag.`,
    );
  }
  const assets = Array.isArray(view.assets) ? view.assets : [];
  if (assets.some((asset) => asset?.name === PORTABLE_EVALUATION_MANIFEST_ASSET_NAME)) {
    fail(
      `GitHub release ${tag} was published by the evaluation lane and carries its evidence manifest; editing or uploading over it would mix provenance. A qualified production publish needs its own version and tag.`,
    );
  }
}

// ADR-0177 D8 lets the release candidate move an unpublished tag, and a release binds to wherever its
// tag points when it is created or published, so the tag is re-read at both moments.
function assertReleaseTagAtHead(repository, tag) {
  const failure = releaseTagAtHeadFailure({
    head: commandResult("git", ["rev-parse", "HEAD"]).stdout.trim(),
    repository,
    runGh: gh,
    tag,
  });
  if (failure !== undefined) fail(failure);
}

function ensureGithubRelease(rootPackage, options, notes) {
  const tag = releaseTag(rootPackage.version);
  if (options.skipGithubRelease || options.dryRun) {
    console.log("release-publish: GitHub release skipped.");
    printReleaseNotesPreview(notes);
    return { repo: "", tag };
  }

  const repo = githubRepository();
  assertReleaseTagAtHead(repo, tag);
  const title = `Keiko ${rootPackage.version}`;
  const prerelease = releaseIsPrerelease(rootPackage.version);
  const latestArgs = options.tag === "latest" && !prerelease ? ["--latest"] : ["--latest=false"];
  const prereleaseArgs = prerelease ? ["--prerelease"] : [];
  const existing = gh(["release", "view", tag, "--repo", repo, "--json", "isDraft,assets,body"]);

  if (existing.status === 0) {
    refuseEvaluationOwnedRelease(existing, tag);
    const failure = publishedReleaseBodyFailure(tag, jsonFromCommand(existing)?.body, notes);
    if (failure !== undefined) fail(failure);
    console.log(`release-publish: GitHub release ${tag} exists; updating metadata.`);
    runGh([
      "release",
      "edit",
      tag,
      "--repo",
      repo,
      "--title",
      title,
      "--verify-tag",
      ...latestArgs,
      ...prereleaseArgs,
    ]);
    return { repo, tag };
  }

  console.log(`release-publish: creating GitHub release ${tag}.`);
  runGh([
    "release",
    "create",
    tag,
    "--repo",
    repo,
    "--title",
    title,
    "--notes",
    notes,
    "--verify-tag",
    ...latestArgs,
    ...prereleaseArgs,
  ]);
  return { repo, tag };
}

// GitHub immutable releases refuse every asset change once a release is published, and a deleted
// immutable release burns its tag name: v1.0.0 was lost to create-then-upload on 2026-09-14. A
// portable release is therefore created as a draft, completed and verified, and only then published.
// An already published release is never uploaded into again; it is verified or refused.
// Without portable downloads the GitHub Release is written after npm. An existing release that the
// run would refuse then has to stop it before anything is published, and so has one it cannot read.
function assertPublishedReleaseBody(rootPackage, options, notes) {
  if (options.skipGithubRelease || options.dryRun) return;
  const tag = releaseTag(rootPackage.version);
  const repo = githubRepository();
  const existing = gh(["release", "view", tag, "--repo", repo, "--json", "isDraft,assets,body"]);
  if (existing.status !== 0) {
    if (String(existing.stderr ?? "").includes("release not found")) return;
    const reason = String(existing.stderr ?? "")
      .trim()
      .split("\n", 1)[0];
    fail(
      `could not read GitHub release ${tag} (gh exit ${String(existing.status)}: ${reason}), so the run stops before npm publish.`,
    );
  }
  refuseEvaluationOwnedRelease(existing, tag);
  const failure = publishedReleaseBodyFailure(tag, jsonFromCommand(existing)?.body, notes);
  if (failure !== undefined) fail(failure);
}

function ensurePortableRelease(rootPackage, options, notes) {
  return openPortableRelease(portablePublisher(), {
    head: commandResult("git", ["rev-parse", "HEAD"]).stdout.trim(),
    ...(governedRelease(rootPackage)
      ? githubVisibility(options.tag)
      : { latest: false, prerelease: true }),
    notes,
    repo: githubRepository(),
    tag: releaseTag(rootPackage.version),
    title: `Keiko ${rootPackage.version}`,
  });
}

// The publisher's own seams for scripts/lib/portable-release-publication.mjs.
function portablePublisher() {
  return {
    assertTagAtHead: (tag) => assertReleaseTagAtHead(githubRepository(), tag),
    evaluationManifestAssetName: PORTABLE_EVALUATION_MANIFEST_ASSET_NAME,
    fail,
    gh,
    log: (message) => console.log(`release-publish: ${message}`),
    refuseEvaluationOwnedRelease,
    runGh,
    snapshot: githubReleaseSnapshot,
    verifyAssets: verifyRemotePortableAssets,
    ...makePublishedPortableSeams({
      runGh: (args, { maxBytes, ...options } = {}) => {
        const command =
          maxBytes === undefined ? { cmd: "gh", args } : boundedCommand("gh", args, maxBytes);
        return commandResult(command.cmd, command.args, { env: githubEnvironment(), ...options });
      },
      verifyReleaseTrust: verifyPortableReleaseTrust,
      trustedKeys: portableReleaseTrustedKeys(),
    }),
  };
}

function matchesHandoff(snapshot, info, claim) {
  return (
    snapshot.id === claim.release.releaseId &&
    snapshot.id === info.id &&
    // Only a retry reads its own release as public; validateDraft and deliveryDraft admit that.
    snapshot.draft === (info.published !== true) &&
    snapshot.prerelease === false &&
    snapshot.tag === claim.tag &&
    snapshot.target === claim.commit &&
    snapshot.body === info.notes
  );
}

function completionPublisher(info) {
  const publisher = portablePublisher();
  if (!options.completePortable) return publisher;
  publisher.beforePromotion = verifyBeforePromotion;
  publisher.verifyDraft = (snapshot) => {
    const claim = verifiedDelivery();
    if (!matchesHandoff(snapshot, info, claim))
      fail("portable release identity changed before promotion");
  };
  return publisher;
}

function verifyBeforePromotion() {
  if (options.tag === "next") assertPublicationOrder(rootPackage, npmEnv, options.registry);
  verifyPackage(rootPackage, npmEnv, options.registry, options.tag);
  assertPublishedNpmRootIntegrity(rootPackage, npmEnv, options.registry);
  assertQualifiedNpmTagAtHead(rootPackage.qualifiedRoot.artifacts);
}

function publishPortableReleaseAssets(options, assets, releaseInfo, folderPackages) {
  if (assets.length === 0) return;
  if (!portableUploadEnabled(options)) {
    console.log("release-publish: portable assets validated; upload skipped.");
    return;
  }
  verifyPortableBuildAttestations(assets, folderPackages, releaseInfo);
  const evidenceUpload = preparePortableEvidenceUploadRoot();
  try {
    const publisher = completionPublisher(releaseInfo);
    const archiveUpload = portableArchiveUploadFiles(assets, folderPackages);
    uploadIntoDraft(publisher, releaseInfo, archiveUpload.paths);
    const archiveSnapshot = githubReleaseSnapshot(releaseInfo);
    refuseIncompletePublishedRelease(
      publisher,
      releaseInfo,
      archiveSnapshot.assets,
      archiveUpload.expected,
    );
    verifyRemotePortableAssets(archiveSnapshot.assets, archiveUpload.expected, releaseInfo);
    if (releaseInfo.published === true) {
      runVerifyPublishedPortableAssets({
        publisher,
        releaseInfo,
        assets,
        archiveExpected: archiveUpload.expected,
        archiveSnapshot,
        verifyAssets: verifyRemotePortableAssets,
        smokeDownloads: runPortableDownloadSmoke,
        headOfCheckout: () => commandResult("git", ["rev-parse", "HEAD"]).stdout.trim(),
      });
      return;
    }
    const boundAssets = bindPortableAssetsToRemoteRelease(assets, archiveSnapshot);
    const boundEvidence = portableEvidenceUploadFiles(boundAssets, evidenceUpload.root);
    uploadIntoDraft(publisher, releaseInfo, boundEvidence.paths);
    const finalSnapshot = githubReleaseSnapshot(releaseInfo);
    const expected = withSignedAssetIds(archiveUpload.expected, archiveSnapshot, boundEvidence);
    const publicAssets = publishVerifiedPortableRelease(
      publisher,
      releaseInfo,
      finalSnapshot.assets,
      expected,
    );
    runPortableDownloadSmoke(publicAssets, expected);
    console.log(`release-publish: portable assets uploaded and verified for ${releaseInfo.tag}.`);
  } finally {
    rmSync(evidenceUpload.root, { recursive: true, force: true });
  }
}

// The signed manifests name the archive and setup asset ids of the first snapshot; the evidence
// uploaded after signing carries none, and publication pins it to the snapshot it verified.
function withSignedAssetIds(archiveExpected, archiveSnapshot, boundEvidence) {
  const signedIds = new Map(archiveSnapshot.assets.map((asset) => [asset.name, asset.id]));
  return [
    ...archiveExpected.map((entry) => ({ ...entry, assetId: signedIds.get(entry.assetName) })),
    ...boundEvidence.expected,
  ];
}

// The setup companion and every folder package carry no release-trust signature, so their build
// provenance from the stable-tag workflow is verified before either reaches the draft: a package
// replaced together with its manifest entry fails here.
function verifyPortableBuildAttestations(assets, folderPackages, releaseInfo) {
  const signerWorkflow = `${releaseInfo.repo}/${portableAssetsWorkflowPath}`;
  const sourceDigest = process.env.KEIKO_PORTABLE_ASSETS_SOURCE_SHA;
  if (!/^[a-f0-9]{40}$/u.test(sourceDigest ?? "")) {
    fail("portable setup attestation source SHA must be exact.");
  }
  const paths = [
    ...assets.flatMap((asset) => (asset.setupPath === undefined ? [] : [asset.setupPath])),
    ...folderPackages.filter((upload) => upload.attested).map((upload) => upload.path),
  ];
  for (const path of paths) {
    runGh([
      "attestation",
      "verify",
      path,
      "--repo",
      releaseInfo.repo,
      "--signer-workflow",
      signerWorkflow,
      "--source-digest",
      sourceDigest,
      "--source-ref",
      `refs/tags/${releaseInfo.tag}`,
    ]);
  }
}

function preparePortableEvidenceUploadRoot() {
  const root = mkdtempSync(join(tmpdir(), "keiko-portable-upload-"));
  return { root };
}

function portableArchiveUploadFiles(assets, folderPackages) {
  const paths = [];
  const names = new Set();
  const expected = [];
  for (const asset of assets) {
    addUploadPath(asset.archivePath, asset.archiveAssetName, names, paths);
    expected.push({
      assetName: asset.archiveAssetName,
      expectedSha256: asset.manifest.artifact.sha256,
      expectedSize: asset.manifest.artifact.sizeBytes,
      firstClassArchive: true,
    });
    if (asset.setupPath !== undefined) {
      addUploadPath(asset.setupPath, asset.setupAssetName, names, paths);
      expected.push({
        assetName: asset.setupAssetName,
        expectedSha256: asset.setupSha256,
        expectedSize: asset.setupSizeBytes,
        firstClassArchive: false,
      });
    }
  }
  // The folder packages go into the same draft, so the release is published with them or not at all.
  for (const upload of folderPackages) {
    addUploadPath(upload.path, upload.assetName, names, paths);
    expected.push({
      assetName: upload.assetName,
      expectedSha256: upload.sha256,
      expectedSize: upload.size,
      firstClassArchive: false,
    });
  }
  return { expected, paths };
}

function portableEvidenceUploadFiles(assets, root) {
  const paths = [];
  const names = new Set();
  const expected = [];
  for (const asset of assets) {
    for (const evidence of asset.evidenceFiles) {
      const destination = writePortableEvidenceUploadFile(asset, evidence, root);
      addUploadPath(destination, evidence.assetName, names, paths);
      expected.push({
        assetName: evidence.assetName,
        expectedSha256: sha256FileChunked(destination),
        expectedSize: statSync(destination).size,
        firstClassArchive: false,
      });
    }
  }
  return { expected, paths };
}

function writePortableEvidenceUploadFile(asset, evidence, root) {
  const destination = join(root, evidence.assetName);
  mkdirSync(dirname(destination), { recursive: true });
  if (evidence.relativePath === "manifest/portable-manifest.json") {
    writeFileSync(destination, JSON.stringify(asset.manifest, null, 2) + "\n");
  } else {
    copyFileSync(evidence.sourcePath, destination);
  }
  return destination;
}

function addUploadPath(path, assetName, names, paths) {
  if (names.has(assetName)) fail(`duplicate portable release asset name ${assetName}.`);
  names.add(assetName);
  if (basename(path) !== assetName) {
    fail(`portable release asset path ${path} must upload as ${assetName}.`);
  }
  paths.push(path);
}

function githubReleaseSnapshot(releaseInfo) {
  const result = runGh(["api", releaseSnapshotPath(releaseInfo)]);
  try {
    const release = JSON.parse(result.stdout);
    if (
      isRecord(release) &&
      Number.isSafeInteger(release.id) &&
      Array.isArray(release.assets) &&
      canonicalReleaseInstant(release.created_at) !== undefined
    ) {
      return {
        draft: release.draft,
        prerelease: release.prerelease,
        target: release.target_commitish,
        tag: release.tag_name,
        assets: release.assets,
        body: release.body,
        createdAt: release.created_at,
        id: release.id,
      };
    }
  } catch {
    // Fall through to the fail-closed message below.
  }
  fail("GitHub release response did not include a release id and asset array.");
}

function bindPortableAssetsToRemoteRelease(assets, releaseSnapshot) {
  const remoteByName = new Map(releaseSnapshot.assets.map((asset) => [asset.name, asset]));
  return assets.map((asset) =>
    bindPortableAssetToRemoteRelease(
      asset,
      releaseSnapshot.id,
      releaseSnapshot.createdAt,
      remoteByName,
    ),
  );
}

function bindPortableAssetToRemoteRelease(asset, releaseId, releaseCreatedAt, remoteByName) {
  const remote = remoteByName.get(asset.archiveAssetName);
  if (!isRecord(remote) || !Number.isSafeInteger(remote.id) || remote.id <= 0) {
    fail(`${asset.archiveAssetName} must have a remote GitHub asset id before evidence upload.`);
  }
  const setupBinding = remoteSetupBinding(asset, remoteByName);
  const manifest = signedPortableManifest(
    boundPortableManifest(asset.manifest, releaseId, remote.id, setupBinding),
    releaseId,
    releaseCreatedAt,
  );
  const failures = validatePortablePublishedManifest(manifest, {
    assetId: remote.id,
    releaseId,
    ...(setupBinding === undefined ? {} : { setupAsset: setupBinding }),
  }).map((failure) => `${asset.platformTarget}.${failure}`);
  if (failures.length > 0) {
    fail(`portable manifest binding failed:\n  - ${failures.join("\n  - ")}`);
  }
  return { ...asset, manifest };
}

function canonicalReleaseInstant(value) {
  if (typeof value !== "string") return undefined;
  const instant = new Date(value);
  return Number.isFinite(instant.valueOf()) ? instant.toISOString() : undefined;
}

function portableReleaseSigningKey() {
  const value = process.env.KEIKO_PORTABLE_RELEASE_SIGNING_KEY;
  if (typeof value !== "string" || value.length === 0) {
    fail("KEIKO_PORTABLE_RELEASE_SIGNING_KEY is required for portable release publication.");
  }
  return value;
}

function portableReleaseTrustedKeys() {
  const testPublicKey = process.env.KEIKO_PORTABLE_RELEASE_TEST_PUBLIC_KEY;
  if (
    process.env.NODE_ENV === "test" &&
    process.env.KEIKO_RELEASE_IMPACT_CATALOG_PATH !== undefined &&
    typeof testPublicKey === "string" &&
    testPublicKey.length > 0
  ) {
    return [{ keyId: portableReleaseTrustKeyId(testPublicKey), publicKeyPem: testPublicKey }];
  }
  return KEIKO_PORTABLE_RELEASE_TRUSTED_KEYS;
}

function signedPortableManifest(manifest, releaseId, releaseCreatedAt) {
  const signedAt = canonicalReleaseInstant(releaseCreatedAt);
  if (signedAt === undefined) fail("GitHub release creation time must be a canonical instant.");
  const expiresAt = new Date(new Date(signedAt).valueOf() + PORTABLE_RELEASE_TRUST_MAX_LIFETIME_MS);
  const signed = createPortableReleaseTrust(manifest, {
    expiresAt: expiresAt.toISOString(),
    metadataVersion: releaseId,
    privateKeyPem: portableReleaseSigningKey(),
    signedAt,
  });
  const verification = verifyPortableReleaseTrust(signed, {
    now: new Date(signedAt),
    trustedKeys: portableReleaseTrustedKeys(),
  });
  if (!verification.ok) {
    fail(`portable release signing key is not trusted (${verification.reason}).`);
  }
  return signed;
}

function remoteSetupBinding(asset, remoteByName) {
  if (asset.setupPath === undefined) return undefined;
  const remote = remoteByName.get(asset.setupAssetName);
  if (!isRecord(remote) || !Number.isSafeInteger(remote.id) || remote.id <= 0) {
    fail(`${asset.setupAssetName} must have a remote GitHub asset id before evidence upload.`);
  }
  return {
    assetId: remote.id,
    assetName: asset.setupAssetName,
    sha256: asset.setupSha256,
    sizeBytes: asset.setupSizeBytes,
  };
}

function boundPortableManifest(source, releaseId, assetId, setupBinding) {
  const manifest = structuredClone(source);
  manifest.release = { ...manifest.release, releaseId };
  manifest.artifact = { ...manifest.artifact, assetId };
  manifest.releaseImpact = {
    ...manifest.releaseImpact,
    reviewedBinding: {
      ...manifest.releaseImpact.reviewedBinding,
      assetId,
      releaseId,
      ...(setupBinding === undefined ? {} : { setupAsset: setupBinding }),
    },
  };
  return manifest;
}

function verifyRemotePortableAssets(remoteAssets, expectedAssets, releaseInfo) {
  const failures = [];
  verifyFirstClassArchiveSet(remoteAssets, failures);
  const remoteByName = new Map(remoteAssets.map((asset) => [asset.name, asset]));
  for (const expected of expectedAssets) {
    verifyRemotePortableAsset(remoteByName.get(expected.assetName), expected, failures);
  }
  if (failures.length > 0) {
    fail(`GitHub Release portable asset verification failed:\n  - ${failures.join("\n  - ")}`);
  }
  console.log(
    `release-publish: GitHub Release ${releaseInfo.tag} has verified portable browser_download_url values.`,
  );
}

function verifyFirstClassArchiveSet(remoteAssets, failures) {
  const expected = new Set(PORTABLE_RELEASE_TARGETS.map((target) => target.assetName));
  const actual = remoteAssets
    .map((asset) => asset.name)
    .filter((name) => FIRST_CLASS_ARCHIVE_NAME.test(name));
  const actualSet = new Set(actual);
  if (
    actual.length !== expected.size ||
    actualSet.size !== actual.length ||
    actual.some((name) => !expected.has(name))
  ) {
    failures.push(
      `stable portable releases must expose exactly the ${PORTABLE_RELEASE_TARGETS.length} first-class ZIP assets.`,
    );
  }
}

function verifyRemotePortableAsset(remote, expected, failures) {
  failures.push(
    ...checkRemotePortableAsset(remote, expected, { isRecord, validBrowserDownloadUrl }),
  );
}

function validBrowserDownloadUrl(value) {
  try {
    if (typeof value !== "string" || value.length === 0) return false;
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

function runPortableDownloadSmoke(remoteAssets, expectedAssets) {
  const remoteByName = new Map(remoteAssets.map((asset) => [asset.name, asset]));
  for (const expected of expectedAssets) {
    const url = remoteByName.get(expected.assetName)?.browser_download_url;
    if (typeof url !== "string") fail(`${expected.assetName} has no browser_download_url.`);
    if (!validBrowserDownloadUrl(url)) {
      fail(
        `${expected.assetName} must expose an HTTPS browser_download_url without credentials before it is downloaded.`,
      );
    }
    smokePortableDownloadUrl(expected, url);
  }
}

// The temporary folder is removed whether the download succeeds or not; the failure itself is
// raised after the folder is gone.
function smokePortableDownloadUrl(expected, url) {
  const root = mkdtempSync(join(tmpdir(), "keiko-portable-download-"));
  let failure;
  try {
    failure = portableDownloadMismatch(expected, url, join(root, expected.assetName));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
  if (failure !== undefined) fail(failure);
}

// Why the download of one asset did not give its verified bytes, or undefined when it did.
function portableDownloadMismatch(expected, url, destination) {
  const maxTimeSeconds = portableDownloadMaxTimeSeconds();
  const command = boundedCurlCommand(
    portableDownloadCurlArgs({
      expectedSize: expected.expectedSize,
      destination,
      url,
      maxTimeSeconds,
    }),
    expected.expectedSize,
  );
  const result = commandResult(command.cmd, command.args, {
    env: networkEnvironment(),
    killSignal: "SIGKILL",
    timeout: portableDownloadTimeoutMs(maxTimeSeconds),
  });
  if (result.error !== undefined || result.status !== 0) {
    return portableDownloadFailure(result, expected, destination);
  }
  if (
    statSync(destination).size !== expected.expectedSize ||
    sha256FileChunked(destination) !== expected.expectedSha256
  ) {
    return `downloaded portable asset bytes do not match ${expected.assetName}.`;
  }
  return undefined;
}

function npmViewVersionResult(pkg, registry) {
  const result = commandResult("curl", registryVersionProbeArgs(pkg, registry), {
    env: networkEnvironment(),
  });
  const observation = classifyRegistryVersionResult(pkg, result);
  if (observation.kind === "fatal") fail(observation.message);
  return observation;
}

function npmViewDistTagResult(pkg, npmEnv, registry, tag, preferOnline = false) {
  const result = commandResult(
    "npm",
    [
      "view",
      pkg.name,
      `dist-tags.${tag}`,
      "--registry",
      registry,
      ...(preferOnline ? ["--prefer-online"] : []),
    ],
    {
      env: npmEnv,
      killSignal: "SIGKILL",
      timeout: REGISTRY_OBSERVATION_TIMEOUT_MS,
    },
  );
  return classifyDistTagResult(result);
}

function stableRegistryVersion(value) {
  const parsed = parseStableVersion(value);
  return parsed?.every(Number.isSafeInteger) && parsed.join(".") === value ? parsed : undefined;
}

/** A verified older tagged source cannot replace the shared stable channel. */
function assertPublicationOrder(pkg, npmEnv, registry) {
  const latest = observedChannel(pkg, npmEnv, registry, "latest");
  if (options.tag === "next") {
    assertIsolatedOrder(pkg, npmEnv, registry, latest);
    return;
  }
  if (latest === undefined) return;
  assertOrdered(pkg.version, latest, "latest");
}

function assertOrdered(version, observed, channel) {
  const candidate = stableRegistryVersion(version);
  const current = stableRegistryVersion(observed);
  if (!candidate || !current)
    fail("npm " + channel + " could not be ordered against the stable release version.");
  if (compareStableVersions(current, candidate) > 0)
    fail("npm " + channel + " already points to a newer stable release (" + observed + ").");
}

function assertIsolatedOrder(pkg, npmEnv, registry, latest) {
  if (!stableRegistryVersion(latest)) fail("next requires a stable npm latest");
  assertOrdered(pkg.version, latest, "latest");
  const prior = priorLatest({ repo: githubRepository(), tag: releaseTag(pkg.version) });
  if (prior.tag !== releaseTag(latest))
    fail("next requires matching npm and GitHub Latest predecessors");
  if (pkg.initialLatestId !== undefined && pkg.initialLatestId !== prior.id)
    fail("GitHub Latest changed during publication");
  pkg.initialLatestId = prior.id;
  const next = observedChannel(pkg, npmEnv, registry, "next");
  if (next !== undefined) assertOrdered(pkg.version, next, "next");
}

function observedChannel(pkg, npmEnv, registry, channel) {
  const { observation } = resolveVersionExistence({
    attempts: prePublishProbeAttempts,
    read: () => npmViewDistTagResult(pkg, npmEnv, registry, channel, true),
    onPending: (state, attempt) =>
      console.log(
        `release-publish: PREPUBLISH npm ${channel} pending (attempt ${String(attempt)}: ${state.reason}).`,
      ),
    wait: waitForRegistryPropagation,
  });
  if (observation.kind === "missing") return undefined;
  if (observation.kind !== "available")
    fail("npm " + channel + " could not be ordered against the stable release version.");
  return observation.version;
}

function versionExistsBeforePublish(pkg, registry) {
  const decision = resolveVersionExistence({
    attempts: prePublishProbeAttempts,
    onPending(result, attempt) {
      console.log(
        `release-publish: PREPUBLISH pending ${pkg.spec} ` +
          `(attempt ${String(attempt)}/${String(prePublishProbeAttempts)}; ` +
          `version=${result.reason ?? result.kind}).`,
      );
    },
    read: () => npmViewVersionResult(pkg, registry),
    wait: waitForRegistryPropagation,
  });
  if (decision.exists !== undefined) return decision.exists;
  fail(
    `${pkg.spec} registry availability remained transient after ${String(prePublishProbeAttempts)} probes. ` +
      "Refusing to publish because package existence could not be established safely.",
  );
}

function packageRecord(manifest, packageDir) {
  return {
    name: manifest.name,
    packageDir,
    spec: `${manifest.name}@${manifest.version}`,
    version: manifest.version,
  };
}

function releaseReservationGithub(
  args,
  { input, timeout = REGISTRY_OBSERVATION_TIMEOUT_MS, killSignal = "SIGKILL" } = {},
) {
  return commandResult("gh", args, {
    env: githubEnvironment(),
    input,
    killSignal,
    timeout,
  });
}

function npmQualificationGithub(args) {
  return releaseReservationGithub([...args, "--hostname", "github.com"]);
}

function readNpmQualificationList(path, field, label) {
  const entries = [];
  for (let page = 1; page <= 20; page += 1) {
    const response = readFound(
      npmQualificationGithub,
      `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${String(page)}`,
      label,
    );
    const batch = response?.[field];
    if (!Array.isArray(batch) || !batch.every(isRecord)) fail(`${label} is malformed.`);
    entries.push(...batch);
    if (batch.length < 100) return entries;
  }
  return fail(`${label} exceeds the listing bound.`);
}

function positiveRunId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

// The authorized npm run and the attesting portable run have separate identities.
function qualificationRun(field) {
  const dedicated = process.env["KEIKO_NPM_BUILD_" + field];
  if (options.npmFirst || options.completePortable) return dedicated;
  return dedicated ?? process.env["KEIKO_PORTABLE_ASSETS_" + field];
}
function npmQualificationCoordinates(manifest) {
  const runId = positiveRunId(qualificationRun("RUN_ID"));
  const releaseRunId = positiveRunId(process.env.KEIKO_NPM_RELEASE_RUN_ID);
  if (runId === undefined || releaseRunId === undefined) {
    fail(
      "stable latest requires the authorized stable tag build and the tagged release run that publishes it.",
    );
  }
  const repository = githubRepository();
  const canonical = new URL(manifest.repository.url);
  if (canonical.origin !== "https://github.com" || canonical.pathname !== `/${repository}`) {
    fail("the npm qualification run must belong to the product repository.");
  }
  const commit = run("git", ["rev-parse", "HEAD"]).stdout.trim();
  const tag = releaseTag(manifest.version);
  return { repository, runId, releaseRunId, commit, tag };
}

const LOCAL_STABLE_RECOVERY_REQUIRES_COMPLETED_RUN =
  "local stable npm recovery requires a completed tagged release run. The active run can publish only from its verified npm-publish job.";

function readPublisherOidcJson(url, bearer) {
  const maxBytes = 64 * 1024;
  let config = `url = ${JSON.stringify(url)}\n`;
  if (bearer !== undefined) {
    const authorization = `Authorization: Bearer ${bearer}`;
    config += `header = ${JSON.stringify(authorization)}\n`;
  }
  const env = networkEnvironment();
  Reflect.deleteProperty(env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  const result = commandResult(
    "curl",
    [
      "-q",
      "--silent",
      "--show-error",
      "--fail",
      "--proto",
      "=https",
      "--max-time",
      "15",
      "--max-filesize",
      String(maxBytes),
      "--config",
      "-",
    ],
    { input: config, env, killSignal: "SIGKILL", timeout: REGISTRY_OBSERVATION_TIMEOUT_MS },
  );
  if ((result.stdout?.length ?? 0) > maxBytes) return undefined;
  return jsonFromCommand(result);
}

function authorizeActiveNpmPublisher(run, jobs, coordinates) {
  if (run.status === "completed") return undefined;
  const job = activeNpmPublishJob(jobs, run);
  if (run.status !== "in_progress" || job === undefined)
    fail(LOCAL_STABLE_RECOVERY_REQUIRES_COMPLETED_RUN);
  const audience = `https://github.com/${coordinates.repository}/npm-publish-admission/${randomUUID()}`;
  const request = npmPublishOidcRequest(process.env, audience);
  const minted =
    request === undefined ? undefined : readPublisherOidcJson(request.url, request.token);
  if (typeof minted?.value !== "string") fail(LOCAL_STABLE_RECOVERY_REQUIRES_COMPLETED_RUN);
  const jwks = readPublisherOidcJson(GITHUB_OIDC_JWKS);
  if (
    !verifiesNpmPublisherOidc(minted.value, jwks, {
      ...coordinates,
      audience,
      repositoryId: run.repository.id,
      runAttempt: run.run_attempt,
      checkRunUrl: job.check_run_url,
    })
  )
    fail(LOCAL_STABLE_RECOVERY_REQUIRES_COMPLETED_RUN);
  return job;
}

function assertQualifiedNpmTagAtHead({ commit, repository, tag }) {
  const tagFailure = releaseTagAtHeadFailure({
    head: commit,
    repository,
    runGh: npmQualificationGithub,
    tag,
  });
  if (tagFailure !== undefined) fail(tagFailure);
}

function readNpmReleaseRun(coordinates) {
  const releaseRunPath = `repos/${coordinates.repository}/actions/runs/${String(coordinates.releaseRunId)}`;
  const releaseRun = readFound(npmQualificationGithub, releaseRunPath, "the tagged release run");
  assertNpmReleaseRun(releaseRun, coordinates);
  const releaseJobs = readNpmQualificationList(
    `${releaseRunPath}/jobs?filter=all`,
    "jobs",
    "the tagged release run jobs",
  );
  return { releaseRunPath, releaseRun, releaseJobs };
}

function readNpmTagBuild(coordinates) {
  const base = `repos/${coordinates.repository}/actions`;
  const runPath = `${base}/runs/${String(coordinates.runId)}`;
  const workflowRun = readFound(npmQualificationGithub, runPath, "the npm qualification run");
  assertNpmQualificationRun(workflowRun, coordinates);
  // Authorize named the run's current attempt. The npm root is judged against it; like a portable
  // target it may stem from an earlier attempt of the same run.
  if (workflowRun.run_attempt !== Number(qualificationRun("RUN_ATTEMPT"))) {
    fail("the npm qualification run attempt is not the one the release authorized.");
  }
  assertQualifiedNpmTagAtHead(coordinates);
  const artifacts = readNpmQualificationList(
    `${runPath}/artifacts`,
    "artifacts",
    "the tagged run artifacts",
  );
  const artifactId = stagedNpmRootArtifact(artifacts, workflowRun).id;
  const stage = readFound(
    npmQualificationGithub,
    `${base}/artifacts/${String(artifactId)}`,
    "the staged npm root artifact",
  );
  const jobs = readNpmQualificationList(
    `${runPath}/jobs?filter=all`,
    "jobs",
    "the tagged run jobs",
  );
  return { runPath, workflowRun, artifacts, artifactId, stage, jobs };
}

function readQualifiedNpmArtifactSet(manifest) {
  const coordinates = npmQualificationCoordinates(manifest);
  const { runPath, workflowRun, artifacts, artifactId, stage, jobs } = readNpmTagBuild(coordinates);
  const { releaseRunPath, releaseRun, releaseJobs } = readNpmReleaseRun(coordinates);
  const signedAdmission = signedMacRoute();
  const qualified = qualifiedNpmArtifactSet({
    signedAdmission,
    // Hosted route: a Mac check may be skipped only when this publisher proves it on the commit.
    treeProvenJobs: signedAdmission
      ? undefined
      : treeProvenReleaseJobs({
          runGh: npmQualificationGithub,
          repository: coordinates.repository,
          sha: coordinates.commit,
        }),
    run: workflowRun,
    releaseRun,
    releaseJobs,
    stage,
    artifacts,
    jobs,
    artifactId,
    archiveLimit: maxPortableArchiveBytes,
    receiptLimit: maxPortableEvidenceBytes,
  });
  return {
    ...coordinates,
    runPath,
    releaseRunPath,
    runAttempt: workflowRun.run_attempt,
    releaseRunAttempt: releaseRun.run_attempt,
    ...qualified,
    publisherJob: authorizeActiveNpmPublisher(releaseRun, releaseJobs, {
      ...coordinates,
      runId: coordinates.releaseRunId,
    }),
  };
}

function npmQualificationToken() {
  const result = npmQualificationGithub(["auth", "token"]);
  const token = result.stdout?.trim();
  if (result.status !== 0 || !/^[A-Za-z0-9._~+/=-]+$/u.test(token ?? "")) {
    fail("authenticated GitHub access is required to download npm qualification artifacts.");
  }
  return token;
}

function npmArtifactDownloadLocation(repository, artifact, token, directory) {
  // Ask GitHub for its short-lived storage URL without sending the token to that host.
  const apiUrl = `https://api.github.com/repos/${repository}/actions/artifacts/${String(artifact.id)}/zip`;
  const result = commandResult(
    "curl",
    [
      "-q",
      "--silent",
      "--show-error",
      "--proto",
      "=https",
      "--max-time",
      "15",
      "--max-filesize",
      String(maxPortableEvidenceBytes),
      "--header",
      "@-",
      "--output",
      join(directory, "redirect-body"),
      "--write-out",
      "%{http_code}\n%{redirect_url}",
      apiUrl,
    ],
    {
      input: `Authorization: Bearer ${token}\n`,
      env: networkEnvironment(),
      killSignal: "SIGKILL",
      timeout: REGISTRY_OBSERVATION_TIMEOUT_MS,
    },
  );
  const [status, location] = result.stdout?.split("\n") ?? [];
  if (result.status !== 0 || status !== "302" || !URL.canParse(location)) {
    fail("GitHub did not provide an npm qualification artifact download.");
  }
  const url = new URL(location);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hash !== "") {
    fail("GitHub provided an invalid npm qualification artifact download.");
  }
  return url.href;
}

function downloadNpmQualificationZip(repository, artifact, token, directory) {
  const archivePath = join(directory, "qualified.zip");
  const location = npmArtifactDownloadLocation(repository, artifact, token, directory);
  const maxTimeSeconds = portableDownloadMaxTimeSeconds();
  const args = portableDownloadCurlArgs({
    expectedSize: artifact.size_in_bytes,
    destination: archivePath,
    maxTimeSeconds,
    followRedirects: false,
  });
  const command = boundedCurlCommand([...args, "--config", "-"], artifact.size_in_bytes);
  const result = commandResult(command.cmd, command.args, {
    // The signed URL is a download credential in its own right. Keep it out of argv and logs.
    input: `url = ${JSON.stringify(location)}\n`,
    env: networkEnvironment(),
    killSignal: "SIGKILL",
    timeout: portableDownloadTimeoutMs(maxTimeSeconds),
  });
  if (
    result.status !== 0 ||
    !existsSync(archivePath) ||
    statSync(archivePath).size !== artifact.size_in_bytes ||
    `sha256:${sha256FileChunked(archivePath, artifact.size_in_bytes)}` !== artifact.digest
  ) {
    fail("the downloaded npm qualification archive does not match GitHub's artifact identity.");
  }
  return archivePath;
}

function extractNpmQualificationFile({
  repository,
  artifact,
  token,
  directory,
  file,
  maximumBytes,
}) {
  mkdirSync(directory);
  const archivePath = downloadNpmQualificationZip(repository, artifact, token, directory);
  const names = readZipArchiveEntryNames(archivePath, { requireRegularEntries: true });
  if (
    names.length !== 1 ||
    names[0] !== file ||
    readZipArchiveUncompressedSize(archivePath) > maximumBytes
  ) {
    fail("the npm qualification artifact does not contain its one expected bounded file.");
  }
  extractZipArchiveEntries(archivePath, directory, { requireRegularEntries: true });
  rmSync(archivePath);
  return join(directory, file);
}

/** The one route of Mac evidence this release run was authorized with. */
function signedMacRoute() {
  try {
    return macEvidenceRoute(process.env.KEIKO_RELEASE_MAC_EVIDENCE) === "signed";
  } catch (error) {
    return fail(error.message);
  }
}

// On the hosted route the Macs' own receipts and jobs are the evidence, and there is no statement.
function verifyMacRoot(productSha256) {
  if (!signedMacRoute()) return undefined;
  return checkStagedRoot({
    git: (args) => run("git", args, { stdio: "pipe" }).stdout,
    productSha256,
    proofPath: process.env.KEIKO_RELEASE_MAC_PROOFS,
  });
}

function readQualifiedNpmRoot(
  manifest,
  { repository, commit, stage, receipts: receiptArtifacts },
  root,
) {
  const token = npmQualificationToken();
  const tarballPath = extractNpmQualificationFile({
    repository,
    artifact: stage,
    token,
    directory: join(root, "product"),
    file: "keiko-root.tgz",
    maximumBytes: maxPortableArchiveBytes,
  });
  // #4931: the stage job's digest reaches the publisher through the receipts. Each native job
  // admitted the downloaded root only after it matched the digest the stage job output and
  // recorded it as productSha256; assertNpmReleaseReceipts below requires every receipt to name the
  // digest of exactly these downloaded bytes.
  const productSha256 = sha256FileChunked(tarballPath);
  assertNpmReleaseTarball(tarballPath, productSha256);
  const local = verifyMacRoot(productSha256)?.["release-mac-runtime-arm64"];
  const receipts = receiptArtifacts.map(({ target, artifact }) => {
    const path = extractNpmQualificationFile({
      repository,
      artifact,
      token,
      directory: join(root, target),
      file: "npm-runtime-receipt.json",
      maximumBytes: maxPortableEvidenceBytes,
    });
    const receipt = readJsonFile(path);
    if (receipt?.target !== target)
      fail(`the verified npm runtime receipt does not name ${target}.`);
    return receipt;
  });
  // The PR commit and the tagged squash may differ. The host bound both
  // identities through the guest checkout tree and the actual installed bytes.
  if (local) receipts.push(local.receipt);
  assertNpmReleaseReceipts({
    signedAdmission: local !== undefined,
    guestCommit: local?.guestCommit,
    manifest,
    lockfile: readJson("package-lock.json"),
    register: readCodingRuntimeReleases(),
    commit,
    manifestSha256: sha256FileChunked(join(repoRoot, "package.json")),
    lockfileSha256: sha256FileChunked(join(repoRoot, "package-lock.json")),
    productSha256,
    receipts,
  });
  const sha512 = createHash("sha512").update(readFileSync(tarballPath)).digest("base64");
  return { tarballPath, sha256: productSha256, integrity: `sha512-${sha512}` };
}

function verifyNpmPublisherBeforeMutation(artifacts) {
  assertQualifiedNpmTagAtHead(artifacts);
  const verifiedRun = readFound(
    npmQualificationGithub,
    artifacts.runPath,
    "the current npm qualification run",
  );
  assertNpmQualificationRun(verifiedRun, artifacts);
  if (verifiedRun.run_attempt !== artifacts.runAttempt) {
    fail("the npm qualification run changed attempt during artifact verification.");
  }
  const releaseRun = readFound(
    npmQualificationGithub,
    artifacts.releaseRunPath,
    "the current tagged release run",
  );
  assertNpmReleaseRun(releaseRun, artifacts);
  if (releaseRun.run_attempt !== artifacts.releaseRunAttempt) {
    fail("the tagged release run changed attempt during artifact verification.");
  }
  const { repository, tag, publisherJob } = artifacts;
  if (publisherJob === undefined) {
    if (releaseRun.status !== "completed") fail(LOCAL_STABLE_RECOVERY_REQUIRES_COMPLETED_RUN);
    const runs = readReleaseDispatchRuns(npmQualificationGithub, repository);
    if (runs.some((run) => run?.head_branch === tag && run.status !== "completed")) {
      fail("local stable npm recovery is blocked by an active tagged release publisher.");
    }
    return;
  }
  const job = readFound(
    npmQualificationGithub,
    `repos/${repository}/actions/jobs/${String(publisherJob.id)}`,
    "the in-run npm publisher",
  );
  const current = activeNpmPublishJob([job], releaseRun);
  if (
    releaseRun.status !== "in_progress" ||
    current?.id !== publisherJob.id ||
    current.check_run_url !== publisherJob.check_run_url
  ) {
    fail("the verified npm-publish job is no longer active.");
  }
}

function loadQualifiedNpmRoot(manifest, options) {
  if (!governedRelease(manifest) || options.dryRun) return undefined;
  const artifacts = readQualifiedNpmArtifactSet(manifest);
  const root = mkdtempSync(join(tmpdir(), "keiko-qualified-npm-"));
  const cleanup = () => rmSync(root, { force: true, recursive: true });
  try {
    const product = readQualifiedNpmRoot(manifest, artifacts, root);
    return { ...product, artifacts, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function reserveVerifiedNpmPublication(qualifiedRoot) {
  const { artifacts } = qualifiedRoot;
  try {
    return reserveStableNpmPublication({
      runGh: releaseReservationGithub,
      repository: artifacts.repository,
      tag: artifacts.tag,
      commit: artifacts.commit,
      updatesLatest: true,
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : "the npm publication could not be reserved.");
  }
}

function assertPublishedNpmRootIntegrity(pkg, npmEnv, registry) {
  if (pkg.qualifiedRoot === undefined) return;
  const result = commandResult(
    "npm",
    ["view", pkg.spec, "dist.integrity", "--json", "--registry", registry],
    { env: npmEnv, killSignal: "SIGKILL", timeout: REGISTRY_OBSERVATION_TIMEOUT_MS },
  );
  if (jsonFromCommand(result) !== pkg.qualifiedRoot.integrity) {
    fail(`${pkg.spec} registry integrity does not match the qualified root tarball.`);
  }
}

function publishPackage(pkg, npmEnv, options, hasToken, versionExists) {
  if (options.dryRun) {
    publishPackageDryRun(pkg, npmEnv, options);
    return;
  }

  if (versionExists ?? versionExistsBeforePublish(pkg, options.registry)) {
    console.log(`release-publish: SKIP ${pkg.spec} already exists.`);
  } else {
    publishPackageToRegistry(pkg, npmEnv, options);
  }
  ensurePackageDistTag(pkg, npmEnv, options, hasToken);
}

function publishPackageDryRun(pkg, npmEnv, options) {
  console.log(`release-publish: DRY-RUN ${pkg.spec} from ${pkg.packageDir}`);
  run(
    "npm",
    [
      "publish",
      ".",
      "--access",
      "public",
      "--tag",
      options.tag,
      "--registry",
      options.registry,
      "--ignore-scripts",
      "--dry-run",
    ],
    { cwd: pkg.packageDir, env: npmEnv, stdio: "inherit" },
  );
}

/** Retain the shared reservation until the registry positively proves the requested state. */
function runRegistryMutation(pkg, args, options) {
  if (pkg.qualifiedRoot !== undefined) pkg.qualifiedRoot.registryWritePending = true;
  run("npm", args, options);
}

function publishPackageToRegistry(pkg, npmEnv, options) {
  const { qualifiedRoot } = pkg;
  if (qualifiedRoot !== undefined) {
    assertNpmReleaseTarball(qualifiedRoot.tarballPath, qualifiedRoot.sha256);
    verifyMacRoot(qualifiedRoot.sha256);
  }
  console.log(
    `release-publish: PUBLISH ${pkg.spec} from ${qualifiedRoot === undefined ? pkg.packageDir : "the qualified root tarball"}.`,
  );
  runRegistryMutation(
    pkg,
    [
      "publish",
      qualifiedRoot?.tarballPath ?? ".",
      "--access",
      "public",
      "--tag",
      options.tag,
      "--registry",
      options.registry,
      ...provenancePublishArgs(process.env),
      "--ignore-scripts",
    ],
    {
      cwd: qualifiedRoot === undefined ? pkg.packageDir : dirname(qualifiedRoot.tarballPath),
      env: npmEnv,
      stdio: "inherit",
    },
  );
}

function ensurePackageDistTag(pkg, npmEnv, options, hasToken) {
  const currentTag = npmViewDistTagResult(pkg, npmEnv, options.registry, options.tag);
  const action = resolveDistTagAction({
    currentTag,
    hasToken,
    pkg,
    verify: () => waitForVerifiedPackageState(pkg, npmEnv, options.registry, options.tag, "TAG"),
  });
  if (action.kind === "verified") {
    console.log(`release-publish: TAG ${pkg.name}@${options.tag} -> ${pkg.version}.`);
    return;
  }
  // npm Trusted Publishing (OIDC) authorizes `npm publish` only, not `npm dist-tag add`. A
  // fresh `npm publish --tag` already sets the tag atomically at the source, but the very
  // next registry read can still race npm Trusted Publishing's server-side quarantine, so a
  // mismatch here is usually transient propagation lag rather than a real problem. Only after the
  // same total read budget verifyPackage() uses is exhausted do we treat it as actionable.
  if (action.kind === "failed") failVerification(pkg, action.state, options.registry, options.tag);
  console.log(`release-publish: DIST-TAG ${pkg.name}@${options.tag} -> ${pkg.version}.`);
  runRegistryMutation(
    pkg,
    ["dist-tag", "add", pkg.spec, options.tag, "--registry", options.registry],
    {
      env: npmEnv,
      stdio: "inherit",
    },
  );
}

function readVerificationState(pkg, npmEnv, registry, tag) {
  return {
    tag: npmViewDistTagResult(pkg, npmEnv, registry, tag),
    version: npmViewVersionResult(pkg, registry),
  };
}

function logPendingVerification(pkg, state, tag, attempt, label) {
  console.log(
    `release-publish: ${label} pending ${pkg.spec} ` +
      `(attempt ${String(attempt)}/${String(verifyAttempts)}; ` +
      `version=${verificationObservation(state.version)}; ` +
      `${tag}=${verificationObservation(state.tag)}).`,
  );
}

function failVerification(pkg, state, registry, tag) {
  const failure = verificationFailure(pkg, state, registry, tag);
  if (failure !== undefined) fail(failure);
}

function waitForVerifiedPackageState(pkg, npmEnv, registry, tag, label) {
  return waitForVerifiedState({
    attempts: verifyAttempts,
    onPending: (state, attempt) => logPendingVerification(pkg, state, tag, attempt, label),
    pkg,
    read: () => readVerificationState(pkg, npmEnv, registry, tag),
    wait: waitForRegistryPropagation,
  });
}

function verifyPackage(pkg, npmEnv, registry, tag) {
  const state = waitForVerifiedPackageState(pkg, npmEnv, registry, tag, "VERIFY");
  if (!verificationSucceeded(pkg, state)) failVerification(pkg, state, registry, tag);
  assertPublishedNpmRootIntegrity(pkg, npmEnv, registry);
  if (pkg.qualifiedRoot !== undefined) pkg.qualifiedRoot.registryWritePending = false;
}

function waitForRegistryPropagation() {
  if (verifyDelayMs === 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, verifyDelayMs);
}

function runReleaseGates() {
  console.log("release-publish: running single publish gate via npm run prepack.");
  run("npm", ["run", "prepack"], { stdio: "inherit" });
}

function runRegistrySmoke(rootPackage, options, npmEnv) {
  if (options.skipSmoke || options.dryRun) {
    console.log("release-publish: registry install smoke skipped.");
    return;
  }
  console.log(`release-publish: running registry install smoke for ${rootPackage.spec}.`);
  run("npm", ["run", "smoke:registry-install"], {
    env: {
      ...npmEnv,
      KEIKO_REGISTRY_INSTALL_PACKAGE: rootPackage.spec,
      KEIKO_REGISTRY_URL: options.registry,
    },
    stdio: "inherit",
  });
}

// Mirrors readReleaseImpactCatalog's KEIKO_RELEASE_IMPACT_CATALOG_PATH double gate above: the
// release-publish-pipeline test drives this exact script end-to-end against a fabricated
// npm/gh/git universe that only answers the questions the orchestrator itself already asks.
// Wiring the real deployment record and alignment gate through that fiction would prove nothing
// beyond what scripts/__tests__/npm-publish-deployment.test.mjs and
// check-release-alignment.test.mjs already cover directly against the real seams, at the cost of
// synchronizing several more fabricated gh/npm/git endpoints across every scenario in that file.
// Both flags must be set; a real operator or CI publish never carries both at once.
function testHarnessSkipsAlignmentProof() {
  return process.env.NODE_ENV === "test" && process.env.KEIKO_RELEASE_SKIP_ALIGNMENT_PROOF === "1";
}

// Records the npm-publish deployment (the repair for issue #3252) and then proves the publish
// left version, tag, GitHub Latest, npm latest and the deployment record aligned — the publish
// path itself is what must prove alignment, not a separate manual step run later.
function recordAndVerifyReleaseAlignment(rootPackage, options, npmEnv) {
  if (testHarnessSkipsAlignmentProof()) return;
  const repository = githubRepository();
  const deploymentResult = recordNpmPublishDeployment({
    env: process.env,
    log: (message) => console.log(message),
    pkg: { name: rootPackage.name, version: rootPackage.version },
    repository,
    spawnGh: (args, { input } = {}) =>
      commandResult("gh", args, { env: githubEnvironment(), input }),
    tag: options.tag,
  });
  if (deploymentResult.kind === "failed") fail(deploymentResult.failure);

  // Only the registry has advanced. The scheduled observer independently
  // checks the signed draft receipt until promotion runs the strict final gate.
  if (options.npmFirst) return;
  const alignment = checkReleaseAlignment({
    channels: readReleaseImpactCatalog().entries,
    publishedChannel: options.tag,
    checkoutVersion: rootPackage.version,
    packageName: rootPackage.name,
    registry: options.registry,
    repository,
    runGh: (args) => commandResult("gh", args, { env: githubEnvironment() }),
    runGit: (args) => commandResult("git", args),
    runNpm: (args) => commandResult("npm", args, { env: npmEnv }),
  });
  printAlignmentReport(alignment);
  if (!alignment.aligned) {
    fail("release published, but the alignment gate found a divergence (see table above).");
  }
}

const options = parseArgs(process.argv.slice(2));
const rootManifest = readJson("package.json");
if (rootManifest.version.includes("-") && options.tag === "next")
  fail("next requires a stable version.");
if (governedRelease(rootManifest)) {
  publicationChannel(readReleaseImpactCatalog().entries, rootManifest, options.tag);
}
const workspaces = collectWorkspaceManifests();
validateReleaseManifests(rootManifest, workspaces, await currentCompiledPinIdentities());
const workspacePackages = [];
const rootPackage = packageRecord(rootManifest, ".");
const publishPlan = [...workspacePackages, rootPackage];

console.log(
  `release-publish: ${rootPackage.spec} -> ${options.registry} with dist-tag ${options.tag}.`,
);
console.log(
  "release-publish: root-only publish; private runtime workspaces are staged as file dependencies.",
);
for (const pkg of publishPlan) {
  console.log(`release-publish: plan ${pkg.spec} from ${pkg.packageDir}`);
}

run("npm", ["run", "check:version-consistency"], { stdio: "inherit" });
run("npm", ["run", "check:publish-manifests"], { stdio: "inherit" });
// The publish-time approval verifier refuses every approval over an empty allowlist; resolve it
// the same way the workflow does before the child runs, so a local operator publish does not
// abort on an environment value only CI used to carry (the 0.3.1 outage). Resolution failure is
// only fatal where the approval itself is required — a live publish.
const preparedChildEnv = releaseImpactChildEnv(options, process.env, {
  gh,
  githubRepository,
  loadDotEnvToken,
});
if (preparedChildEnv.env === undefined) fail(preparedChildEnv.failure);
const releaseImpactEnv = preparedChildEnv.env;
run("npm", ["run", options.planOnly ? "check:release-impact" : "check:release-impact:publish"], {
  stdio: "inherit",
  env: releaseImpactEnv,
});
if (options.npmFirst || options.completePortable) {
  if (
    options.npmFirst &&
    (options.portableAssetsManifest || options.completePortable || options.skipSmoke)
  )
    fail("npm admission cannot consume portable assets");
  if (!governedRelease(rootManifest) || !portableUploadEnabled(options) || options.planOnly)
    fail("split delivery requires a live stable latest release with GitHub publication enabled");
}
const portableAssets = loadPortableAssets(rootManifest, options);
const folderPackages = loadFolderPackages(rootManifest, options, portableAssets);
const githubReleaseNotes = releaseNotes(rootManifest, options);

if (options.planOnly) {
  printReleaseNotesPreview(githubReleaseNotes);
  console.log("release-publish: PLAN-ONLY complete.");
  process.exit(0);
}

proveReleaseSigningKeyBeforePublishing({
  fail,
  log: console.log,
  portableAssetCount: portableAssets.length,
  reserveDraft: options.npmFirst,
  signingKey: portableReleaseSigningKey,
  trustedKeys: portableReleaseTrustedKeys,
  uploadEnabled: portableUploadEnabled(options),
});
if (!options.allowUntagged) {
  ensureReleaseTag(rootManifest.version);
}
ensureTrackedTreeIsClean();

const { cleanup, env: npmEnv, hasToken } = createNpmEnvironment(options.registry);
let stagedPackage;
let reservation;
try {
  rootPackage.qualifiedRoot = loadQualifiedNpmRoot(rootManifest, options);
  if (rootPackage.qualifiedRoot !== undefined) {
    reservation = reserveVerifiedNpmPublication(rootPackage.qualifiedRoot);
    console.log(`release-publish: holding npm publication reservation ${reservation.holder}.`);
    verifyNpmPublisherBeforeMutation(rootPackage.qualifiedRoot.artifacts);
    assertPublicationOrder(rootPackage, npmEnv, options.registry);
  }
  // Stable latest already passed prepack in the credential-free stage and is published as the
  // exact tarball the native consumers installed. Local previews and prereleases use the same
  // staging producer to make their own package.
  if (rootPackage.qualifiedRoot === undefined) {
    runReleaseGates();
    stagedPackage = createStagedPublishPackage();
    rootPackage.packageDir = stagedPackage.packageDir;
  }
  const qualifiedVersionExists =
    rootPackage.qualifiedRoot === undefined
      ? undefined
      : versionExistsBeforePublish(rootPackage, options.registry);
  if (qualifiedVersionExists === true)
    assertPublishedNpmRootIntegrity(rootPackage, npmEnv, options.registry);
  const uploadsAssets = portableAssets.length > 0;
  if (governedRelease(rootManifest) && !options.dryRun && !uploadsAssets && !options.npmFirst) {
    fail(
      "stable latest is missing portable downloads: supply the portable release-trust bundle from the stable-tag workflow.",
    );
  }
  assertSplitAuthority(rootPackage, qualifiedVersionExists);
  const releaseInfo = deliveryDraft(uploadsAssets, qualifiedVersionExists === true);
  if (options.reserveDraft) {
    retainAuthorization(rootPackage, releaseInfo);
  } else if (options.completePortable) {
    if (!qualifiedVersionExists)
      fail("portable completion requires the already published npm version");
    finishPortable(rootPackage, releaseInfo, options, npmEnv);
  } else {
    publishRegistry(releaseInfo, qualifiedVersionExists);
  }
  if (governedRelease(rootManifest) && options.tag === "next" && !options.dryRun)
    assertPublicationOrder(rootPackage, npmEnv, options.registry);
  if (!options.reserveDraft && governedRelease(rootManifest) && !options.dryRun) {
    recordAndVerifyReleaseAlignment(rootPackage, options, npmEnv);
  }
} finally {
  try {
    stagedPackage?.cleanup();
    rootPackage.qualifiedRoot?.cleanup();
    cleanup();
  } finally {
    if (reservation !== undefined && rootPackage.qualifiedRoot?.registryWritePending === true) {
      console.error(
        `release-publish: retaining npm publication reservation ${reservation.holder} until the registry write is reconciled.`,
      );
    } else {
      reservation?.release();
    }
  }
}
if (options.reserveDraft)
  console.log("release-publish: PASS - draft ownership ready for retention.");
else if (options.completePortable)
  console.log("release-publish: PASS - verified portable delivery is public.");
else console.log(`release-publish: PASS - ${rootPackage.spec} published as ${options.tag}.`);

function assertSplitAuthority(pkg, qualifiedVersionExists) {
  if (!(options.npmFirst || options.completePortable)) return;
  if (!pkg.qualifiedRoot?.artifacts.publisherJob)
    fail("split delivery requires the active protected publisher before opening a draft");
  if (options.reserveDraft && qualifiedVersionExists)
    fail("a new draft cannot reserve an already published version");
}

function ownershipPath() {
  return join(process.env.RUNNER_TEMP, "portable-ownership.json");
}

function retainAuthorization(pkg, draft) {
  const identity = validateDraft(pkg, draft);
  const authorization = draftAuthorization(
    identity,
    portableReleaseSigningKey(),
    portableReleaseTrustedKeys(),
  );
  writeFileSync(ownershipPath(), JSON.stringify(authorization), { flag: "wx", mode: 0o600 });
}

function receiptPath() {
  return join(process.env.RUNNER_TEMP, "portable-handoff.json");
}

function verifiedDelivery() {
  const input = readJsonFile(receiptPath());
  const run = rootPackage.qualifiedRoot.artifacts;
  const recovery = run.releaseRunAttempt > input.attempt;
  const claim = verifyHandoff(input, portableReleaseTrustedKeys(), new Date(), recovery);
  if (claim.runId !== run.releaseRunId || claim.attempt > run.releaseRunAttempt)
    fail("foreign portable delivery attempt");
  return claim;
}

function deliveryDraft(uploadsAssets, npmPublished) {
  if (!portableUploadEnabled(options) || (!uploadsAssets && !options.npmFirst)) return undefined;
  if (options.completePortable) assertReservedDraft(verifiedDelivery(), npmPublished);
  if (options.npmFirst && !options.reserveDraft)
    assertReservedDraft(readAuthorization(), npmPublished);
  if (options.reserveDraft) assertDraftBeforeNpm();
  return ensurePortableRelease(rootPackage, options, githubReleaseNotes);
}

// A later attempt of the same run repeats the checks on the release it already made public. It
// writes nothing: the published branch of the delivery only verifies.
function isLaterAttempt(signedAttempt) {
  return rootPackage.qualifiedRoot.artifacts.releaseRunAttempt > signedAttempt;
}

// Verify the numeric id before opening an existing draft. Neither the registry
// phase nor completion can create a replacement.
function assertReservedDraft(proof, npmPublished) {
  const view = existingDraft();
  const ownPublicRelease = view?.isDraft === false && npmPublished && isLaterAttempt(proof.attempt);
  if (!(view?.isDraft === true || ownPublicRelease) || view.databaseId !== proof.release.releaseId)
    fail("original signed draft is missing or changed");
}

function existingDraft() {
  const view = gh([
    "release",
    "view",
    releaseTag(rootPackage.version),
    "--repo",
    githubRepository(),
    "--json",
    "name,databaseId,isDraft,body,assets",
  ]);
  if (view.status !== 0) {
    if (String(view.stderr ?? "").includes("release not found")) return undefined;
    fail("draft ownership could not be established");
  }
  const parsed = jsonFromCommand(view);
  if (!parsed) fail("invalid draft metadata");
  return parsed;
}

function assertDraftBeforeNpm() {
  const current = existingDraft();
  if (current !== undefined)
    fail("existing GitHub draft or public release needs explicit completion recovery");
}

function readAuthorization() {
  const claim = verifyAuthorization(readJsonFile(ownershipPath()), portableReleaseTrustedKeys());
  const run = rootPackage.qualifiedRoot.artifacts;
  if (
    claim.runId !== run.releaseRunId ||
    !Number.isSafeInteger(claim.attempt) ||
    claim.attempt < 1 ||
    claim.attempt > run.releaseRunAttempt
  )
    fail("foreign draft reservation");
  return claim;
}

function assertSameDelivery(receipt, identity) {
  for (const [field, expected] of Object.entries(identity))
    if (JSON.stringify(receipt[field]) !== JSON.stringify(expected))
      fail("portable handoff differs at " + field);
}

function bindOriginalDraft(pkg, draft, record) {
  const recovery = record.attempt < pkg.qualifiedRoot.artifacts.releaseRunAttempt;
  if (draft.published === true && !recovery)
    fail("refusing a public release outside a retry of its own run");
  const identity = validateDraft(pkg, draft, recovery, record.previous);
  if (recovery) identity.attempt = record.attempt;
  assertSameDelivery(record, identity);
  return identity;
}

function publishRegistry(releaseInfo, qualifiedVersionExists) {
  if (options.npmFirst) {
    bindOriginalDraft(rootPackage, releaseInfo, readAuthorization());
  } else if (releaseInfo === undefined) {
    assertPublishedReleaseBody(rootPackage, options, githubReleaseNotes);
  } else {
    publishPortableReleaseAssets(options, portableAssets, releaseInfo, folderPackages);
    assertUploadedPortableSetComplete(releaseInfo);
  }
  if (!(options.npmFirst && qualifiedVersionExists)) {
    for (const pkg of workspacePackages) publishPackage(pkg, npmEnv, options, hasToken);
    publishPackage(rootPackage, npmEnv, options, hasToken, qualifiedVersionExists);
  }
  if (!options.dryRun) {
    for (const pkg of publishPlan) verifyPackage(pkg, npmEnv, options.registry, options.tag);
  }
  runRegistrySmoke(rootPackage, options, npmEnv);
  if (options.npmFirst) prepareHandoff(rootPackage, releaseInfo);
  if (releaseInfo === undefined) {
    const finalReleaseInfo = ensureGithubRelease(rootPackage, options, githubReleaseNotes);
    publishPortableReleaseAssets(options, portableAssets, finalReleaseInfo, folderPackages);
  }
}

function priorLatest(release) {
  const prior = jsonFromCommand(runGh(["api", "repos/" + release.repo + "/releases/latest"]));
  return requirePredecessor(prior, release.tag);
}

function deliveryIdentity(pkg, draft, signedPrevious) {
  const { artifacts, integrity, sha256 } = pkg.qualifiedRoot;
  if (!draft?.draft && !draft?.published)
    fail("split delivery requires the active protected publisher and its draft");
  return {
    release: { releaseId: draft.id },
    repository: draft.repo,
    tag: draft.tag,
    commit: artifacts.commit,
    runId: artifacts.releaseRunId,
    attempt: artifacts.releaseRunAttempt,
    packageName: pkg.name,
    integrity,
    sha256,
    // A public release is Latest itself; its predecessor is the one signed before promotion.
    previous: draft.published === true ? signedPrevious : priorLatest(draft),
  };
}

function validateDraft(pkg, draft, recovery = false, signedPrevious = undefined) {
  const identity = deliveryIdentity(pkg, draft, signedPrevious);
  const remote = jsonFromCommand(
    runGh(["api", "repos/" + draft.repo + "/releases/" + String(draft.id)]),
  );
  if (
    !matchesHandoff(
      { ...remote, tag: remote?.tag_name, target: remote?.target_commitish },
      draft,
      identity,
    ) ||
    !Array.isArray(remote.assets) ||
    (!recovery && remote.assets.length !== 0)
  )
    fail("refusing a replaced, populated or foreign draft before promotion");
  return identity;
}

function prepareHandoff(pkg, draft) {
  const previous = readAuthorization();
  const details = bindOriginalDraft(pkg, draft, previous);
  const statement = signedHandoff(
    details,
    portableReleaseSigningKey(),
    portableReleaseTrustedKeys(),
    new Date(),
    previous.attempt < pkg.qualifiedRoot.artifacts.releaseRunAttempt,
  );
  writeFileSync(receiptPath(), JSON.stringify(statement), {
    flag: "wx",
    mode: 0o600,
  });
}

function finishPortable(pkg, draft, input, env) {
  const record = verifiedDelivery();
  bindOriginalDraft(pkg, draft, record);
  verifyPackage(pkg, env, input.registry, input.tag);
  publishPortableReleaseAssets(input, portableAssets, draft, folderPackages);
  assertUploadedPortableSetComplete(draft);
}
