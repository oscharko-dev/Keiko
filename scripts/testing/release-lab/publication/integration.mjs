import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import fs, {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { nullSecurityLogSink } from "@oscharko-dev/keiko-security";
import { protectWindowsOwnerPrivateFile } from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  assertGlobalPackageInstall,
  assertRegistryOnlyDescriptors,
  assertStagedBundledDescriptors,
  assertStagedRootDescriptors,
  corepackCacheDir,
  isPinnedYarnCached,
  loadSeedIndex,
  npmInstallTimeoutMs,
  runAsync,
  seedVendoredRegistry,
  startLocalRegistry,
} from "../../../installable-package-smoke.mjs";
import { sha256FileChunked } from "../../../lib/digest.mjs";
import { resolveHostExecutable } from "../../../lib/host-executable.mjs";
import { isLabEntryPoint } from "../entry-point.mjs";
import { PINNED_YARN, PINNED_YARN_NAME, yarnLocatorParts } from "../../../lib/pinned-yarn.mjs";
import { manifestRequirements, manifestRuntimeEdges } from "../../../lib/runtime-requirements.mjs";
import {
  createStagedPublishPackage,
  physicalBundleManifest,
} from "../../../stage-publish-package.mjs";
import {
  acceptMergedPullCandidate,
  REUSED_JOB_NAMES,
  REUSED_JOB_PREFIXES,
} from "../../../resolve-verified-tree-evidence.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { directory, json, raw, requireProof, single } from "../workbench/evidence.mjs";
import { capturedRun, coordinates, executed, listed, records } from "./capture.mjs";

const SCRIPT = fileURLToPath(new URL("integration-resolver.mjs", import.meta.url));
const LEGS = REUSED_JOB_NAMES.filter((name) => name.startsWith("Portable secure-read smoke ("));

export function requireLegs(jobs, runId, skipped) {
  requireProof(LEGS.length === 4, "native leg count");
  const matrix = jobs.filter(
    (job) => job.run_id === runId && job.name.startsWith("Portable secure-read smoke"),
  );
  // GitHub evaluates the job-level if before matrix expansion. A single skipped caller
  // accompanies a positive proof on that path. It can never count as a native result.
  if (skipped && matrix.length === 1 && !LEGS.includes(matrix[0].name)) {
    requireProof(
      matrix[0].status === "completed" && matrix[0].conclusion === "skipped",
      "matrix skip",
    );
    return;
  }
  for (const name of LEGS) {
    const leg = single(
      jobs.filter((job) => job.run_id === runId && job.name === name),
      "native leg",
    );
    if (skipped) requireProof(leg.status === "completed" && leg.conclusion === "skipped", "reuse");
    else {
      executed(leg);
      const step = single(
        leg.steps.filter(
          (entry) => entry.name === "Compile and functionally qualify the real secure-read helper",
        ),
        "native qualification",
      );
      requireProof(
        step.conclusion === "success" &&
          Date.parse(step.started_at) <= Date.parse(step.completed_at),
        "native step",
      );
    }
  }
}

function originalDecision(root, run, recorded, evidence) {
  const resolver = single(
    recorded.filter((job) => job.name === "Verified tree" && job.run_id === run.id),
    "resolver job",
  );
  executed(resolver);
  const output = raw(root, "resolver.log");
  const expected = evidence.verified
    ? "tree " +
      evidence.treeSha +
      " already proven green by run " +
      String(evidence.runId) +
      " on head " +
      evidence.headSha
    : "full matrix required: " + evidence.reason;
  requireProof(output.includes(expected), "recorded resolver verdict");
}

function oneChangedFile(integration, candidate) {
  const result = spawnSync(
    "git",
    [
      "--no-replace-objects",
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--name-only",
      "-z",
      candidate,
      integration,
      "--",
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_LAZY_FETCH: "1" },
      encoding: "utf8",
    },
  );
  requireProof(
    result.status === 0 && result.stdout.split("\0").filter(Boolean).length === 1,
    "one changed file",
  );
}

function bindPull(read, prefix, run, reference) {
  const pulls = read(prefix + "/commits/" + run.head_sha + "/pulls?per_page=100").body;
  const merged = single(
    pulls.map((pull) => acceptMergedPullCandidate(pull, run.head_sha)).filter(Boolean),
    "merged pull",
  );
  requireProof(
    merged.headSha === reference.head_sha &&
      reference.conclusion === "success" &&
      reference.path === ".github/workflows/ci.yml",
    "pull workflow",
  );
  const runs = read(
    prefix +
      "/actions/workflows/ci.yml/runs?head_sha=" +
      reference.head_sha +
      "&event=pull_request&status=success&per_page=20",
  ).body.workflow_runs;
  requireProof(
    runs.some((item) => item.id === reference.id && item.head_sha === reference.head_sha),
    "candidate workflow",
  );
}

function skippedControl(jobs) {
  const missing = single(
    jobs.filter((job) => LEGS.includes(job.name) && job.conclusion === "skipped"),
    "skipped evidence",
  );
  const success = new Set(
    jobs.filter((job) => job.conclusion === "success").map((job) => job.name),
  );
  requireProof(
    REUSED_JOB_NAMES.every((name) => name === missing.name || success.has(name)),
    "other candidate evidence",
  );
  requireProof(
    REUSED_JOB_PREFIXES.every((prefix) => [...success].some((name) => name.startsWith(prefix))),
    "smoke coverage",
  );
}

function resolve(root, run) {
  const { repository, sha } = coordinates(run);
  requireProof(
    run.event === "push" && run.head_branch === "dev" && run.path === ".github/workflows/ci.yml",
    "integration run",
  );
  const processResult = spawnSync(process.execPath, ["--permission", "--allow-fs-read=*", SCRIPT], {
    cwd: root,
    encoding: "utf8",
    env: {
      SystemRoot: process.env.SystemRoot,
      KEIKO_EVENT_NAME: "push",
      KEIKO_REPOSITORY: repository,
      KEIKO_HEAD_SHA: sha,
      GITHUB_REF: "refs/heads/dev",
      KEIKO_TOKEN: "local-playback-only",
    },
  });
  requireProof(processResult.status === 0, "integration resolver");
  return JSON.parse(processResult.stdout);
}

function checkIntegration(root, variant) {
  const run = json(root, "run.json");
  const reference = json(root, "pull-run.json");
  const evidence = resolve(root, run);
  const same = variant === "identical";
  requireProof(evidence.verified === same, "resolver decision");
  const { repository, sha } = coordinates(reference);
  requireProof(
    reference.event === "pull_request" && repository === run.repository.full_name,
    "proving pull",
  );
  const { read } = records(root);
  const prefix = "repos/" + repository;
  bindPull(read, prefix, run, reference);
  const jobs = read(prefix + "/actions/runs/" + String(reference.id) + "/jobs?per_page=100").body;
  requireProof(
    jobs.total_count === jobs.jobs.length &&
      jobs.jobs.every((job) => job.run_id === reference.id && job.head_sha === sha),
    "candidate jobs",
  );
  const recorded = listed(root, "jobs");
  originalDecision(root, run, recorded, evidence);
  requireProof(
    recorded.every((job) => job.head_sha === run.head_sha),
    "integration head",
  );
  requireLegs(recorded, run.id, same);
  if (same) {
    requireProof(evidence.runId === reference.id && evidence.headSha === sha, "reused run");
    requireLegs(jobs.jobs, reference.id, false);
  } else if (variant === "changed") {
    requireProof(evidence.reason.startsWith("tree differs from pull request"), "changed source");
    oneChangedFile(run.head_sha, reference.head_sha);
    requireLegs(jobs.jobs, reference.id, false);
  } else {
    requireProof(evidence.reason.endsWith("has no complete green CI run"), "incomplete CI");
    skippedControl(jobs.jobs);
  }
  return [capturedRun(run), capturedRun(reference)];
}

export function integration(root) {
  const lanes = ["identical", "changed", "skipped"].map((variant) =>
    checkIntegration(directory(root, variant), variant),
  );
  requireProof(
    new Set(lanes.map(([integration]) => integration.id)).size === lanes.length,
    "distinct integration runs",
  );
  return { runs: lanes.flat() };
}

const closureSource = fileURLToPath(new URL("../../../../", import.meta.url));
const closureWorkerFile = fileURLToPath(import.meta.url);
const registrySmokeFile = join(closureSource, "scripts", "registry-install-smoke.mjs");
const closureCeiling = 2 * 1024 ** 3 - 1;
const closureOutputBytes = 10 * 1024 ** 2;
const closureReapMs = 5_000;
const reapControlMarker = "npm-closure-owned-child-ready ";
const reapControlPattern = /^npm-closure-owned-child-ready ([1-9]\d{0,9}) ([1-9]\d{0,9})\r?\n/mu;
const reapControlFailSafe = "npm-closure-owned-child-failsafe ";
const reapControlMaximumMs = 15_000;
// The leader holds the private group open after its worker exits. On an IPC disconnect it kills
// its own group, including synchronous npm descendants and Corepack, even if the caller died.
const closureSupervisor = `
import { spawn } from "node:child_process";
let reaping = false;
function reap() {
  if (reaping) return;
  reaping = true;
  process.kill(-process.pid, "SIGKILL");
}
function report(outcome) {
  if (!process.connected) { reap(); return; }
  try { process.send(outcome, (error) => { if (error) reap(); }); }
  catch { reap(); }
}
process.once("disconnect", reap);
process.on("error", reap);
process.once("message", (command) => {
  if (!process.connected || command !== "start") { reap(); return; }
  const args = process.argv.slice(1);
  const stdio = ["ignore", "inherit", "inherit", "ipc"];
  if (args[2] === "reap-control") stdio.push(4);
  const worker = spawn(process.execPath, args, { stdio });
  worker.once("message", report);
  worker.once("error", () => report({ error: true }));
  worker.once("exit", (status, signal) => report({ status, signal }));
});
report({ supervisorReady: true });
`;
const requiredOwner = "@oscharko-dev/keiko-server";
const requiredExternal = "yauzl";
const optionalOwner = "@oscharko-dev/keiko-local-knowledge";
const optionalExternal = "@napi-rs/canvas";
const impossibleVersion = "0.0.0-keiko-release-lab-control";
const missingRequiredVersion = "npm-closure-control-manager-etarget";
const closureInputFailures = new Set([
  "npm-closure-skip-yarn-cache",
  "npm-closure-skip-built-product",
]);
const closureOptionalFailures = new Set([
  "npm-closure-optional-present",
  "npm-closure-optional-origin",
  "npm-closure-optional-native",
  "npm-closure-optional-native-origin",
  "npm-closure-optional-module-missing",
  "npm-closure-optional-native-load",
  "npm-closure-optional-exception",
]);
const globalFailureStages = [
  [/^installable-smoke failed: isolated global install failed:/mu, "install"],
  [/^installable-smoke failed: npm install --global [^\n]* could not spawn:/mu, "install-spawn"],
  [/^installable-smoke failed: global runtime graph is incomplete:/mu, "runtime-graph"],
  [/^installable-smoke failed: global CLI version is unavailable$/mu, "cli-version"],
];
const globalManagerCodes =
  /\b(?:EACCES|EBADPLATFORM|ECONNREFUSED|EINTEGRITY|ELIFECYCLE|ENOENT|ENOSPC|ERESOLVE|ETARGET|ETIMEDOUT|ERR_DLOPEN_FAILED|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/u;

function closureJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function closureHostEnvironment(root, registry = "http://127.0.0.1:1", corepackBin) {
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const user = join(root, "user.npmrc");
  const global = join(root, "global.npmrc");
  const inherited = {};
  for (const name of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "ComSpec"]) {
    if (process.env[name] !== undefined) inherited[name] = process.env[name];
  }
  if (corepackBin) inherited.PATH = [corepackBin, inherited.PATH].filter(Boolean).join(delimiter);
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    COREPACK_ENABLE_NETWORK: "0",
    NPM_CONFIG_USERCONFIG: user,
    NPM_CONFIG_GLOBALCONFIG: global,
    NPM_CONFIG_REGISTRY: registry,
    NPM_CONFIG_CACHE: mkdtempSync(join(root, "cache-")),
    NPM_CONFIG_IGNORE_SCRIPTS: "true",
    NPM_CONFIG_STRICT_SSL: "true",
  };
}

function prepareClosureScratch(root) {
  if (process.platform === "win32") {
    protectWindowsOwnerPrivateFile(root, {
      securityLogSink: nullSecurityLogSink(),
      inheritToChildren: true,
    });
  }
  mkdirSync(join(root, "home"), { mode: 0o700 });
  mkdirSync(join(root, "tmp"), { mode: 0o700 });
  for (const name of ["user.npmrc", "global.npmrc"])
    writeFileSync(join(root, name), "strict-ssl=true\n", { mode: 0o600, flag: "wx" });
}

function deferClosureRootCleanup(root, names, operation) {
  if (process.platform === "win32") return operation();
  const parent = realpathSync(root);
  const remove = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (deferrableClosureRoot(path, options, parent, names)) return;
    return remove(path, options);
  };
  syncBuiltinESMExports();
  return withCaseCleanup(Promise.resolve().then(operation), () => {
    fs.rmSync = remove;
    syncBuiltinESMExports();
  });
}

function deferrableClosureRoot(path, options, parent, names) {
  return (
    typeof path === "string" &&
    options?.recursive === true &&
    options.force === true &&
    dirname(path) === parent &&
    names.test(basename(path))
  );
}

function prepareClosureYarn(evidence) {
  const { version } = yarnLocatorParts(PINNED_YARN);
  const target = join(corepackCacheDir(PINNED_YARN), "v1", PINNED_YARN_NAME, version);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const [name, maximum] of [
    ["yarn.js", 16 * 1024 ** 2],
    [".corepack", 8192],
  ]) {
    const source = join(evidence, name);
    const file = lstatSync(source, { throwIfNoEntry: false });
    check(file?.isFile() && file.size > 0 && file.size <= maximum, "npm-closure-skip-yarn-cache");
    copyFileSync(source, join(target, name));
  }
  check(isPinnedYarnCached(PINNED_YARN), "npm-closure-skip-yarn-cache");
}

function npmClosureArtifact(root, lane) {
  return join(root, lane, "keiko-root.tgz");
}

function npmClosureCommandPassed(result) {
  return result.status === 0 && !result.error && !result.timedOut && !result.outputLimitExceeded;
}

// The POSIX worker already belongs to a dedicated process group. Its manager command must stay
// in that group so the outer deadline covers the entire installation and any child it starts.
export async function runAttachedClosureManager(command, args, options) {
  check(
    process.platform !== "win32" && process.connected && process.argv[2] === "--npm-closure-worker",
    "npm-closure-process-custody",
  );
  const { cwd, env = process.env, timeout } = options;
  const maxBuffer = options.outputLimitBytes ?? closureOutputBytes;
  const result = spawnSync(resolveHostExecutable(command, { env }), args, {
    cwd,
    env,
    timeout,
    killSignal: "SIGKILL",
    maxBuffer,
    shell: false,
    stdio: attachedManagerStdio(command, options.reapWitness),
  });
  return attachedClosureManagerResult(result, maxBuffer);
}

function attachedManagerStdio(command, reapWitness) {
  if (!reapWitness) return undefined;
  check(command === "node" && process.argv[3] === "reap-control", "npm-closure-process-control");
  // The held child sends one readiness line over FD 3 without waiting for spawnSync to return.
  // FD 4 is its caller-owned lifetime pipe, held open through the real group proof.
  return ["ignore", "pipe", "pipe", 1, 4];
}

function attachedClosureManagerResult(result, maxBuffer) {
  const [stdout, stderr] = [result.stdout, result.stderr].map(
    (buffer) => buffer ?? Buffer.alloc(0),
  );
  if (result.error?.code === "ETIMEDOUT") return stopAttachedClosure({ timedOut: true });
  if (result.error?.code === "ENOBUFS" || stdout.length + stderr.length > maxBuffer) {
    return stopAttachedClosure({ outputLimitExceeded: true });
  }
  return { ...result, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") };
}

function stopAttachedClosure(outcome) {
  // The supervisor reaps the group before a staged package's finally block can remove files.
  return new Promise(() => {
    const stop = () => {
      process.exitCode = 1;
    };
    const channelFailed = () => {
      stop();
      if (process.connected) process.disconnect();
    };
    process.once("disconnect", stop);
    process.on("error", channelFailed);
    if (!process.connected || !process.send) {
      stop();
      return;
    }
    try {
      process.send(outcome, (error) => {
        if (error) channelFailed();
      });
    } catch {
      channelFailed();
    }
  });
}

async function packNpmClosure(packageDir, root, lane, version) {
  const destination = join(root, lane);
  mkdirSync(destination, { mode: 0o700 });
  const run = process.platform === "win32" ? runAsync : runAttachedClosureManager;
  const result = await run(
    "npm",
    ["pack", "--silent", "--ignore-scripts", "--pack-destination", destination],
    { cwd: packageDir, timeout: npmInstallTimeoutMs() },
  );
  check(npmClosureCommandPassed(result), "npm-closure-stage-pack");
  const archive = join(destination, `oscharko-dev-keiko-${version}.tgz`);
  const file = lstatSync(archive, { throwIfNoEntry: false });
  check(file?.isFile() && file.size > 0 && file.size <= closureCeiling, "npm-closure-stage-pack");
  renameSync(archive, npmClosureArtifact(root, lane));
}

async function packNpmClosureControls(stage, root, manifest) {
  const rootPath = join(stage.packageDir, "package.json");
  const ownerPath = join(stage.packageDir, "node_modules", requiredOwner, "package.json");
  const physical = closureJson(ownerPath);
  const vendor = stage.vendorPackages.find(({ name }) => name === requiredOwner)?.manifest;
  check(
    vendor?.dependencies?.[requiredExternal] && manifest.dependencies?.[requiredExternal],
    "npm-closure-required-witness",
  );
  writeFileSync(
    ownerPath,
    JSON.stringify({
      ...physical,
      dependencies: {
        ...physical.dependencies,
        [requiredExternal]: vendor.dependencies[requiredExternal],
      },
    }),
  );
  await packNpmClosure(stage.packageDir, root, "physical-edge", manifest.version);
  writeFileSync(ownerPath, JSON.stringify(physical));
  writeFileSync(
    rootPath,
    JSON.stringify({
      ...manifest,
      dependencies: { ...manifest.dependencies, [requiredExternal]: impossibleVersion },
    }),
  );
  await packNpmClosure(stage.packageDir, root, "unresolvable", manifest.version);
}

async function stageNpmClosure(root, evidence) {
  prepareClosureYarn(evidence);
  const bin = join(closureSource, "dist", "cli", "index.js");
  check(lstatSync(bin, { throwIfNoEntry: false })?.isFile(), "npm-closure-skip-built-product");
  const stage = createStagedPublishPackage({ temporaryRoot: root });
  return withCaseCleanup(finishStagedClosure(stage, root), stage.cleanup);
}

async function finishStagedClosure(stage, root) {
  const manifest = closureJson(join(stage.packageDir, "package.json"));
  check(manifest.name === "@oscharko-dev/keiko", "npm-closure-stage-product");
  assertStagedRootDescriptors(manifest);
  assertStagedBundledDescriptors(stage.vendorPackages.map(({ manifest }) => manifest));
  await packNpmClosure(stage.packageDir, root, "positive", manifest.version);
  await packNpmClosureControls(stage, root, manifest);
  const seedRoot = join(root, "registry");
  mkdirSync(seedRoot, { mode: 0o700 });
  const seed = seedVendoredRegistry(seedRoot, undefined, manifest);
  check(!seed.get(requiredExternal)?.has(impossibleVersion), "npm-closure-control-seed");
  assertRegistryOnlyDescriptors(seed);
  writeFileSync(
    join(root, "staged.json"),
    JSON.stringify({ manifest, vendors: stage.vendorPackages }),
    { flag: "wx", mode: 0o600 },
  );
}

function closureManifestSurface(manifest) {
  const { bundleDependencies } = manifest;
  const edges = manifestRuntimeEdges(manifest).sort(
    (first, second) =>
      first.name.localeCompare(second.name) ||
      first.range.localeCompare(second.range) ||
      Number(first.optional) - Number(second.optional),
  );
  return {
    name: manifest.name,
    version: manifest.version,
    bundleDependencies: Array.isArray(bundleDependencies)
      ? [...bundleDependencies].sort()
      : bundleDependencies,
    edges,
  };
}

function closureTar(args, env, maxBuffer = 8 * 1024 ** 2) {
  const tool = resolveHostExecutable("tar", { env });
  const result = spawnSync(tool, args, {
    env,
    encoding: "utf8",
    maxBuffer,
    shell: false,
    timeout: npmInstallTimeoutMs(),
  });
  check(npmClosureCommandPassed(result), "npm-closure-archive-read");
  return result.stdout;
}

function closureOwnerNames(entries, vendors) {
  const allowed = new Set(vendors.map(({ name }) => name));
  const physical = /^package\/node_modules\/((?:@[^/]+\/)?[^/]+)\/(.*)$/u;
  const owners = new Set();
  for (const entry of entries) {
    const match = physical.exec(entry);
    if (!match) continue;
    check(
      allowed.has(match[1]) && !match[2].startsWith("node_modules/"),
      "npm-closure-external-archive",
    );
    if (match[2] === "package.json") owners.add(match[1]);
  }
  check(isDeepStrictEqual(owners, allowed), "npm-closure-physical-inventory");
  const expected = new Set(vendors.map(({ archivePath }) => `package/${archivePath}`));
  const actual = entries.filter(
    (entry) => entry.startsWith("package/vendor/") && !entry.endsWith("/"),
  );
  check(
    actual.length === expected.size && isDeepStrictEqual(new Set(actual), expected),
    "npm-closure-vendor-inventory",
  );
}

function closureArchiveMembers(vendors) {
  const paths = ["package/package.json"];
  for (const { name, archivePath } of vendors) {
    check(
      /^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/u.test(name) &&
        /^vendor\/[a-z\d._-]+\.tgz$/iu.test(archivePath),
      "npm-closure-archive-path",
    );
    paths.push(`package/node_modules/${name}/package.json`, `package/${archivePath}`);
  }
  return paths;
}

function inspectClosureTarball(root, env, lane, staged) {
  const tarballPath = npmClosureArtifact(root, lane);
  const archiveSha256 = sha256FileChunked(tarballPath, closureCeiling);
  const work = mkdtempSync(join(root, `inspect-${lane}-`));
  const members = closureArchiveMembers(staged.vendors);
  const entries = closureTar(["-tf", tarballPath], env).trimEnd().split(/\r?\n/u);
  closureOwnerNames(entries, staged.vendors);
  for (const name of members)
    check(entries.filter((entry) => entry === name).length === 1, "npm-closure-archive-path");
  closureTar(["-xf", tarballPath, "-C", work, ...members], env);
  const manifest = closureJson(join(work, "package", "package.json"));
  const owners = staged.vendors.map(({ name, archivePath }) => ({
    name,
    physical: closureJson(join(work, "package", "node_modules", name, "package.json")),
    vendor: JSON.parse(
      closureTar(["-xOf", join(work, "package", archivePath), "package/package.json"], env, 131072),
    ),
  }));
  check(
    sha256FileChunked(tarballPath, closureCeiling) === archiveSha256,
    "npm-closure-artifact-changed",
  );
  return { tarballPath, archiveSha256, manifest, owners };
}

export function assertNpmClosureOwnership(artifact, staged) {
  check(
    isDeepStrictEqual(
      closureManifestSurface(artifact.manifest),
      closureManifestSurface(staged.manifest),
    ),
    "npm-closure-root-ownership",
  );
  const bundled = new Set(artifact.manifest.bundleDependencies);
  check(
    !bundled.has(requiredExternal) && !bundled.has(optionalExternal),
    "npm-closure-external-archive",
  );
  for (const [index, owner] of artifact.owners.entries()) {
    assertClosureOwner(owner, staged.vendors[index], artifact.manifest, bundled);
  }
  check(artifact.owners.length === bundled.size, "npm-closure-physical-inventory");
  assertClosureOptionality(artifact);
}

function assertClosureOwner(owner, expected, rootManifest, bundled) {
  check(
    owner.name === expected?.name &&
      isDeepStrictEqual(
        closureManifestSurface(owner.vendor),
        closureManifestSurface(expected.manifest),
      ),
    "npm-closure-vendor-ownership",
  );
  const physical = physicalBundleManifest(owner.vendor, rootManifest);
  check(
    manifestRuntimeEdges(owner.physical).every(({ name }) => bundled.has(name)) &&
      isDeepStrictEqual(closureManifestSurface(owner.physical), closureManifestSurface(physical)),
    "npm-closure-physical-edge",
  );
}

function assertClosureOptionality(artifact) {
  const required = artifact.owners.find(({ name }) => name === requiredOwner)?.vendor;
  const optional = artifact.owners.find(({ name }) => name === optionalOwner)?.vendor;
  check(
    required &&
      optional &&
      closureOwnsRequirement(required, requiredExternal, false) &&
      closureOwnsRequirement(artifact.manifest, requiredExternal, false) &&
      closureOwnsRequirement(optional, optionalExternal, true) &&
      closureOwnsRequirement(artifact.manifest, optionalExternal, true),
    "npm-closure-optionality",
  );
}

function closureOwnsRequirement(manifest, name, optional) {
  return manifestRequirements(manifest).some(
    (edge) => edge.name === name && edge.optional === optional,
  );
}

function resolveScopedCanvas(local) {
  try {
    return local.resolve(optionalExternal);
  } catch (error) {
    if (error?.code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
}

function requireScopedInstall(prefix, modules, expectedCanvas) {
  const packageRoot = join(prefix, modules, "@oscharko-dev", "keiko");
  const manifest = join(packageRoot, "package.json");
  check(closureJson(manifest).name === "@oscharko-dev/keiko", "npm-closure-installed-product");
  const local = createRequire(manifest);
  requireInstallOrigin(prefix, local.resolve(requiredExternal), "npm-closure-required-origin");
  const binding = resolveScopedCanvas(local);
  if (!binding) {
    check(expectedCanvas !== "native", "npm-closure-optional-module-missing");
    const directories = [join(packageRoot, "node_modules"), join(prefix, modules)];
    check(
      directories.every(
        (path) => !lstatSync(join(path, optionalExternal), { throwIfNoEntry: false }),
      ),
      "npm-closure-optional-present",
    );
    return "omitted";
  }
  requireInstallOrigin(prefix, binding, "npm-closure-optional-origin");
  check(expectedCanvas !== "omitted", "npm-closure-optional-present");
  const canvas = local(optionalExternal).createCanvas(1, 1);
  check(canvas.width === 1 && canvas.height === 1, "npm-closure-optional-native");
  assertHostCanvasBinding(local, binding, prefix);
  return "native";
}

function assertHostCanvasBinding(local, binding, prefix) {
  const shim = local.cache[binding]?.children.find(
    (entry) => entry.filename === join(dirname(binding), "js-binding.js"),
  );
  const binaries = shim?.children.filter(({ filename }) =>
    /^skia\.[a-z\d-]+\.node$/u.test(basename(filename)),
  );
  check(binaries?.length === 1 && binaries[0].loaded, "npm-closure-optional-native");
  requireInstallOrigin(prefix, binaries[0].filename, "npm-closure-optional-native-origin");
}

function requireInstallOrigin(prefix, binding, code) {
  const path = relative(realpathSync(prefix), realpathSync(binding));
  check(path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`), code);
}

function authorizeClosureWorker(child, failed) {
  if (!child.connected) {
    failed();
    return;
  }
  try {
    child.send("start", (error) => {
      if (error) failed();
    });
  } catch {
    failed();
  }
}

function closureWorkerOutcome(child, timeout, control) {
  const output = { stdout: [], stderr: [] };
  const state = { bytes: 0, outputLimitExceeded: false };
  let timer;
  let markerTail = "";
  const receipt = new Promise((resolve) => {
    let active = true;
    const finish = (outcome) => {
      active = false;
      resolve(outcome);
    };
    const failed = () => finish({ error: true });
    timer = globalThis.setTimeout(() => finish({ timedOut: true }), timeout);
    child.on("error", failed);
    child.once("disconnect", failed);
    child.once("exit", failed);
    child.on("message", (outcome) => {
      if (!active) return;
      if (outcome?.supervisorReady === true) authorizeClosureWorker(child, failed);
      else finish(outcome);
    });
    for (const [channel, buffers] of Object.entries(output)) {
      child[channel].on("data", (chunk) => {
        state.bytes += chunk.length;
        if (state.bytes > closureOutputBytes) {
          state.outputLimitExceeded = true;
          finish({ outputLimitExceeded: true });
        } else buffers.push(chunk);
        if (control && channel === "stdout") {
          const text = markerTail + chunk.toString("utf8");
          const found = reapControlPattern.exec(text);
          if (found)
            finish({ managedChild: { pid: Number(found[1]), workerPid: Number(found[2]) } });
          markerTail = text.slice(-96);
        }
      });
    }
  });
  return { receipt: receipt.finally(() => globalThis.clearTimeout(timer)), output, state };
}

function closureGroupGone(pid) {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

function assertClosureGroupGone(pid) {
  check(closureGroupGone(pid), "npm-closure-process-cleanup");
}

async function reapClosureWorker(child, closed) {
  if (child.connected) child.disconnect();
  const deadline = new globalThis.AbortController();
  const timeout = globalThis.setTimeout(() => deadline.abort(), closureReapMs);
  try {
    await observeClosureReap(child.pid, closed, deadline.signal);
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

async function observeClosureReap(pid, closed, deadline) {
  const expired = new Promise((resolve) =>
    deadline.addEventListener("abort", () => resolve(false), { once: true }),
  );
  check(await Promise.race([closed, expired]), "npm-closure-process-cleanup");
  while (!deadline.aborted && !closureGroupGone(pid)) {
    await delay(25); // NOSONAR javascript:S9382 -- bounded group-exit observation
  }
  assertClosureGroupGone(pid);
}

function closureWorkerReaped(child) {
  const exited = new Promise((resolve) =>
    child.once("exit", (_status, signal) => resolve(signal === "SIGKILL")),
  );
  const drained = [child.stdout, child.stderr].map(
    (stream) => new Promise((resolve) => stream.once("end", resolve)),
  );
  // Node's close event can remain pending after an explicit IPC disconnect. Observe the actual
  // exit signal and pipe EOF separately, then check the process group is gone.
  return Promise.all([exited, ...drained]).then(([signalled]) => signalled);
}

async function runPosixClosureWorker(custody, env, args, timeout) {
  const workerArgs = [closureWorkerFile, "--npm-closure-worker", ...args];
  const control = args[0] === "reap-control";
  const stdio = ["ignore", "pipe", "pipe", "ipc"];
  if (control) stdio.push("pipe");
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--eval", closureSupervisor, ...workerArgs],
    {
      cwd: custody.root,
      env,
      detached: true,
      stdio,
    },
  );
  const closed = closureWorkerReaped(child);
  const { receipt, output, state } = closureWorkerOutcome(child, timeout, control);
  custody.cleanupVerified = child.pid === undefined;
  try {
    const result = await receipt;
    if (child.pid !== undefined) {
      await withCaseCleanup(proveClosureControlBeforeReap(result, child.pid), async () => {
        await reapClosureWorker(child, closed);
        if (result.managedChild) assertClosureManagedChildGone(result.managedChild);
        custody.cleanupVerified = true;
      });
    }
    return {
      ...result,
      outputLimitExceeded: result.outputLimitExceeded || state.outputLimitExceeded,
      stdout: Buffer.concat(output.stdout).toString("utf8"),
      stderr: Buffer.concat(output.stderr).toString("utf8"),
    };
  } finally {
    child.stdio[4]?.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}

async function proveClosureControlBeforeReap(result, pid) {
  const { managedChild } = result;
  if (!managedChild) return;
  assertClosureManagedChildLive(managedChild, pid);
  await mustReject("npm-closure-process-cleanup", () =>
    assertClosureManagedChildGone(managedChild),
  );
}

function observeClosureControlProcesses({ pid, workerPid }) {
  check(isClosureProcessId(pid) && isClosureProcessId(workerPid), "npm-closure-process-control");
  const result = spawnSync(
    resolveHostExecutable("ps"),
    ["-p", `${pid},${workerPid}`, "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat="],
    {
      timeout: closureReapMs,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
      encoding: "utf8",
      shell: false,
    },
  );
  const stdout = result.stdout?.trim();
  const missing =
    result.status === 1 &&
    result.signal === null &&
    result.error === undefined &&
    stdout === "" &&
    result.stderr === "";
  check(npmClosureCommandPassed(result) || missing, "npm-closure-process-control");
  const observed = (stdout ? stdout.split(/\r?\n/u) : []).map(parseClosureControlProcess);
  check(
    observed.every((entry) => entry.pid === pid || entry.pid === workerPid),
    "npm-closure-process-control",
  );
  return observed;
}

function isClosureProcessId(pid) {
  return Number.isSafeInteger(pid) && pid > 1;
}

function parseClosureControlProcess(line) {
  const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/u.exec(line);
  check(row, "npm-closure-process-control");
  return { pid: Number(row[1]), parent: Number(row[2]), group: Number(row[3]), state: row[4] };
}

function assertClosureManagedChildLive(managedChild, leader) {
  const observed = observeClosureControlProcesses(managedChild);
  const leaf = observed.find(({ pid }) => pid === managedChild.pid);
  const worker = observed.find(({ pid }) => pid === managedChild.workerPid);
  check(
    leaf?.parent === managedChild.workerPid &&
      leaf.group === leader &&
      /^\w/u.test(leaf.state) &&
      !leaf.state.startsWith("Z") &&
      worker?.parent === leader &&
      worker.group === leader,
    "npm-closure-process-control",
  );
}

function assertClosureManagedChildGone(managedChild) {
  const observed = observeClosureControlProcesses(managedChild);
  check(!observed.some(({ pid }) => pid === managedChild.pid), "npm-closure-process-cleanup");
}

function runClosureWorker(custody, env, args) {
  const timeout = npmInstallTimeoutMs();
  if (process.platform !== "win32") return runPosixClosureWorker(custody, env, args, timeout);
  const argv =
    args[0] === "registry"
      ? [registrySmokeFile]
      : [closureWorkerFile, "--npm-closure-worker", ...args];
  return runAsync(process.execPath, argv, {
    cwd: custody.root,
    env,
    timeout,
  });
}

function npmClosureWorkerCommand(custody, registry, args) {
  const env = closureHostEnvironment(custody.root, registry, custody.corepackBin);
  return runClosureWorker(custody, env, args);
}

export async function assertClosureProcessCleanup(custody) {
  check(process.platform !== "win32", "npm-closure-posix-control-host");
  const result = await npmClosureWorkerCommand(custody, undefined, ["reap-control"]);
  check(
    result.managedChild &&
      !result.timedOut &&
      !result.error &&
      !result.outputLimitExceeded &&
      !result.stdout.includes(reapControlFailSafe) &&
      custody.cleanupVerified,
    "npm-closure-process-control",
  );
}

async function runClosureRegistry(artifact, seed, exercise) {
  const registry = await startLocalRegistry(artifact, seed);
  return withCaseCleanup(exercise(registry), () => registry.close());
}

async function proveNpmProjectAndYarn(custody, registry, manifest) {
  const env = {
    ...closureHostEnvironment(custody.root, registry.registryUrl, custody.corepackBin),
    KEIKO_REGISTRY_URL: registry.registryUrl,
    KEIKO_REGISTRY_INSTALL_PACKAGE: `@oscharko-dev/keiko@${manifest.version}`,
    KEIKO_REGISTRY_INSTALL_ALLOW_INSECURE_LOOPBACK: "1",
  };
  const result = await runClosureWorker(custody, env, ["registry"]);
  check(
    npmClosureCommandPassed(result) &&
      result.stdout.includes(
        `registry-install-smoke: PASS - @oscharko-dev/keiko@${manifest.version} installs from ${registry.registryUrl}.`,
      ),
    "npm-closure-project-yarn",
  );
  const archive = `/@oscharko-dev/keiko/-/keiko-${manifest.version}.tgz`;
  const requests = registry.requests.filter((path) => decodeURIComponent(path) === archive).length;
  check(requests >= 3, "npm-closure-project-yarn-tarball");
  return requests;
}

export async function npmClosureNegativeControl({ root, staged, seed, custody = { root } }) {
  const env = closureHostEnvironment(root);
  const physical = inspectClosureTarball(root, env, "physical-edge", staged);
  await mustReject("npm-closure-physical-edge", () => assertNpmClosureOwnership(physical, staged));
  const artifact = inspectClosureTarball(root, env, "unresolvable", staged);
  const expected = {
    ...staged.manifest,
    dependencies: { ...staged.manifest.dependencies, [requiredExternal]: impossibleVersion },
  };
  check(
    isDeepStrictEqual(closureManifestSurface(artifact.manifest), closureManifestSurface(expected)),
    "npm-closure-control-artifact",
  );
  await runClosureRegistry(artifact, seed, async (registry) => {
    const prefix = mkdtempSync(join(root, "global-negative-"));
    const result = await npmClosureWorkerCommand(custody, registry.registryUrl, [
      "global",
      prefix,
      artifact.tarballPath,
      "omit",
    ]);
    check(
      result.status === 1 &&
        !result.timedOut &&
        !result.error &&
        !result.outputLimitExceeded &&
        projectNpmManagerRefusal(result.stderr) === missingRequiredVersion &&
        registry.requests.includes(`/${requiredExternal}`),
      "npm-closure-negative-manager",
    );
  });
  return { physical: physical.archiveSha256, unresolvable: artifact.archiveSha256 };
}

function closureGlobalTerminalFailure(result) {
  if (result.timedOut) return "deadline";
  if (result.outputLimitExceeded) return "output-limit";
  if (result.error) return "worker-error";
  if (result.signal) return "worker-signalled";
  return undefined;
}

export function assertNpmClosureGlobal(result, lane) {
  check(lane === "omit" || lane === "include", "npm-closure-worker-mode");
  if (npmClosureCommandPassed(result)) return;
  const terminal = closureGlobalTerminalFailure(result);
  check(!terminal, `npm-closure-global-${lane}-${terminal}`);
  const { stage, detail } = closureGlobalCommandFailure(result.stderr ?? "");
  const cause = detail ? new Error(detail) : undefined;
  check(false, `npm-closure-global-${lane}-${stage}`, { cause });
}

function closureGlobalCommandFailure(stderr) {
  const optional = /^RELEASE_LAB_GLOBAL (npm-closure-optional-[a-z-]+)\s*$/mu.exec(stderr)?.[1];
  if (closureOptionalFailures.has(optional)) return { stage: "optional", detail: optional };
  const stage = globalFailureStages.find(([pattern]) => pattern.test(stderr))?.[1] ?? "worker-exit";
  return { stage, detail: globalManagerCodes.exec(stderr)?.[0] };
}

function proveNpmClosureInstalls(custody, artifact, seed) {
  return runClosureRegistry(artifact, seed, async (registry) => {
    const archiveRequests = await proveNpmProjectAndYarn(custody, registry, artifact.manifest);
    const workspace = mkdtempSync(join(custody.root, "project-omit-"));
    const omission = await npmClosureWorkerCommand(custody, registry.registryUrl, [
      "project-omit",
      workspace,
      artifact.tarballPath,
    ]);
    check(
      npmClosureCommandPassed(omission) && observedCanvas(omission.stdout) === "omitted",
      "npm-closure-project-optionality",
      {
        cause: new Error(
          closureGlobalCommandFailure(omission.stderr ?? "").detail ?? "unclassified",
        ),
      },
    );
    const globalOmit = await proveGlobalClosureInstall(
      custody,
      artifact,
      registry.registryUrl,
      "omit",
    );
    const globalInclude = await proveGlobalClosureInstall(
      custody,
      artifact,
      registry.registryUrl,
      "include",
    );
    check(globalInclude === "native", "npm-closure-optional-module-missing");
    return {
      archiveRequests,
      optionalReachability: { project: "omitted", globalOmit, globalInclude },
    };
  });
}

function observedCanvas(stdout) {
  const rows = [...stdout.matchAll(/^RELEASE_LAB_CANVAS (omitted|native)$/gmu)];
  return rows.length === 1 ? rows[0][1] : undefined;
}

async function proveGlobalClosureInstall(custody, artifact, registryUrl, lane) {
  const prefix = mkdtempSync(join(custody.root, `global-${lane}-`));
  const result = await npmClosureWorkerCommand(custody, registryUrl, [
    "global",
    prefix,
    artifact.tarballPath,
    lane,
  ]);
  assertNpmClosureGlobal(result, lane);
  const observed = observedCanvas(result.stdout);
  check(observed, "npm-closure-global-optional-observation");
  return observed;
}

export async function npmClosure({ evidence }) {
  check(
    typeof evidence === "string" && lstatSync(evidence, { throwIfNoEntry: false })?.isDirectory(),
    "npm-closure-skip-yarn-cache",
  );
  // The dispatcher always removes its own case directory. Give the worker its own private root
  // so an unverified process exit cannot race a recursive cleanup by that caller.
  const lab = mkdtempSync(join(realpathSync(tmpdir()), "keiko-npm-closure-"));
  const custody = { root: lab, cleanupVerified: true };
  return withCaseCleanup(proveNpmClosure(custody, evidence), () => {
    if (custody.cleanupVerified) rmSync(lab, { recursive: true, force: true });
  });
}

async function proveNpmClosure(custody, evidence) {
  const lab = custody.root;
  prepareClosureScratch(lab);
  const { prepareTrustedCorepack } = await import("../../../prepare-trusted-corepack.mjs");
  custody.corepackBin = prepareTrustedCorepack({ runtimeRoot: lab }).binDir;
  if (process.platform !== "win32") await assertClosureProcessCleanup(custody);
  const lockfile = join(closureSource, "package-lock.json");
  const lockfileSha256 = sha256FileChunked(lockfile);
  const stagedWorker = await npmClosureWorkerCommand(custody, undefined, [
    "stage",
    realpathSync(evidence),
  ]);
  const stagedFailure = stagedWorker.stdout.trim().split(/\r?\n/u).at(-1);
  check(
    npmClosureCommandPassed(stagedWorker),
    closureInputFailures.has(stagedFailure) ? stagedFailure : "npm-closure-stage",
  );
  const staged = closureJson(join(lab, "staged.json"));
  const seed = loadSeedIndex(join(lab, "registry"));
  check(seed.size > 0, "npm-closure-registry-seed");
  const artifact = inspectClosureTarball(lab, closureHostEnvironment(lab), "positive", staged);
  assertNpmClosureOwnership(artifact, staged);
  const installs = await proveNpmClosureInstalls(custody, artifact, seed);
  await mustReject("npm-closure-optionality", () =>
    assertClosureOptionality({
      ...artifact,
      manifest: { ...artifact.manifest, optionalDependencies: {} },
    }),
  );
  const controls = await npmClosureNegativeControl({ root: lab, staged, seed, custody });
  check(
    sha256FileChunked(artifact.tarballPath, closureCeiling) === artifact.archiveSha256 &&
      sha256FileChunked(lockfile) === lockfileSha256,
    "npm-closure-artifact-changed",
  );
  return {
    status: "passed",
    negativeControl: "passed",
    npmClosure: {
      archiveSha256: artifact.archiveSha256,
      lockfileSha256,
      packageVersion: artifact.manifest.version,
      ...installs,
      controls,
    },
  };
}

async function runClosureRegistryWorker() {
  const registry = pathToFileURL(registrySmokeFile).href;
  check(isPinnedYarnCached(PINNED_YARN), "npm-closure-skip-yarn-cache");
  // Keep the registry smoke's real checks and command arguments, with only its POSIX spawn
  // transport changed. This hook applies to that smoke's import in this one worker.
  const original = new URL("../../../installable-package-smoke.mjs", import.meta.url).href;
  const bridge = `export * from ${JSON.stringify(original)};
export { runAttachedClosureManager as runAsync } from ${JSON.stringify(import.meta.url)};`;
  let attachedImport = false;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === registry && specifier === "./installable-package-smoke.mjs") {
        attachedImport = true;
        return next("data:text/javascript," + encodeURIComponent(bridge), context);
      }
      return next(specifier, context);
    },
  });
  try {
    const smoke = await import(registry);
    check(attachedImport, "npm-closure-process-custody");
    await smoke.runRegistryInstallSmoke();
  } finally {
    hook.deregister();
  }
}

async function runNpmClosureWorker([action, first, archive, mode]) {
  if (action === "stage") {
    const root = process.cwd();
    // Keep only the stage root until group exit. The completed vendor pack still prunes its
    // temporary children before the real root npm pack reads the archive surface.
    await deferClosureRootCleanup(root, /^keiko-publish-stage-[a-z\d]{6}$/iu, () =>
      stageNpmClosure(root, first),
    );
  } else if (action === "registry") {
    // The smoke's finally blocks also run after a synchronous npm timeout. Leave their private
    // directories to the supervising parent, which has to observe the whole group gone first.
    await deferClosureRootCleanup(
      tmpdir(),
      /^keiko-(?:registry-(?:npm|yarn)|yarn-home)-[a-z\d]{6}$/iu,
      runClosureRegistryWorker,
    );
  } else if (action === "reap-control") await holdClosureReapControl();
  else if (action === "project-omit") await runProjectOmitClosure(first, archive);
  else runGlobalClosureWorker(action, first, archive, mode);
}

function holdClosureReapControl() {
  const script = `import { writeSync } from "node:fs";
import { Socket } from "node:net";
function failSafe(reason) {
  try { writeSync(3, ${JSON.stringify(reapControlFailSafe)} + reason + "\\n"); }
  finally { process.exit(1); }
}
const owner = new Socket({ fd: 4, readable: true, writable: false });
owner.once("end", () => failSafe("owner-eof"));
owner.once("error", () => failSafe("owner-channel-error"));
owner.resume();
setTimeout(() => failSafe("lifetime"), ${reapControlMaximumMs});
writeSync(3, ${JSON.stringify(reapControlMarker)} + process.pid + " " + process.ppid + "\\n");
`;
  return runAttachedClosureManager("node", ["--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    timeout: npmInstallTimeoutMs(),
    reapWitness: true,
  });
}

function runGlobalClosureWorker(action, first, archive, mode) {
  check(action === "global" && ["omit", "include"].includes(mode), "npm-closure-worker-mode");
  const includeOptional = mode === "include";
  assertGlobalPackageInstall(first, { tarballPath: archive }, { includeOptional });
  const modules = process.platform === "win32" ? "node_modules" : "lib/node_modules";
  recordClosureCanvas(first, modules, includeOptional ? "native" : "observe");
}

async function runProjectOmitClosure(prefix, archive) {
  const project = JSON.stringify({ private: true, type: "module" });
  writeFileSync(join(prefix, "package.json"), project, { flag: "wx", mode: 0o600 });
  const run = process.platform === "win32" ? runAsync : runAttachedClosureManager;
  const result = await run(
    "npm",
    ["install", archive, "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional"],
    { cwd: prefix, timeout: npmInstallTimeoutMs() },
  );
  check(npmClosureCommandPassed(result), "npm-closure-project-optional-install");
  recordClosureCanvas(prefix, "node_modules", "omitted");
}

function recordClosureCanvas(prefix, modules, expectedCanvas) {
  try {
    const observed = requireScopedInstall(prefix, modules, expectedCanvas);
    process.stdout.write(`RELEASE_LAB_CANVAS ${observed}\n`);
  } catch (error) {
    const code = closureOptionalFailure(error);
    process.stderr.write(`RELEASE_LAB_GLOBAL ${code}\n`);
    process.exitCode = 1;
  }
}

function closureOptionalFailure(error) {
  if (closureOptionalFailures.has(error?.message)) return error.message;
  if (error?.code === "MODULE_NOT_FOUND") return "npm-closure-optional-module-missing";
  if (error?.code === "ERR_DLOPEN_FAILED") return "npm-closure-optional-native-load";
  return "npm-closure-optional-exception";
}

export function projectNpmManagerRefusal(stderr) {
  if (
    stderr.includes("installable-smoke failed: isolated global install failed:") &&
    /\bETARGET\b/u.test(stderr) &&
    stderr.includes(`${requiredExternal}@${impossibleVersion}`)
  )
    return missingRequiredVersion;
  return undefined;
}

if (isLabEntryPoint(import.meta.url) && process.argv[2] === "--npm-closure-worker") {
  void runNpmClosureWorker(process.argv.slice(3)).catch((error) => {
    if (error instanceof Error && closureInputFailures.has(error.message))
      process.stdout.write(error.message + "\n");
    process.exitCode = 1;
  });
}
