// Upgrade lab (#4956), shared session helpers: install the version under test. The release lab's
// `prepare-artifact.mjs` does the install; this file uses only its command line and the
// `artifact.json` it writes, and checks that record itself (schema 1 only).
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { BenchError } from "./bench-error.mjs";
import { launchNode, OWNED_EXIT_WAIT_MS } from "./owned-node.mjs";
import { assertLabel } from "./sandbox.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const PREPARE_ARTIFACT_SCRIPT = join(
  REPO_ROOT,
  "scripts",
  "testing",
  "release-lab",
  "prepare-artifact.mjs",
);
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const PREPARE_TIMEOUT_MS = 1_800_000;
const INSTALL_OUTPUT_BYTES = 1024 * 1024; // The former spawnSync default for each stream.
const SOURCES = new Set(["npm", "tarball", "checkout"]);

// A sandbox label is at most 64 characters and the longest scenario adds "-unclean" (8): the
// label keeps 56, of which "tarball-", "-" and the 12-character digest take 21.
const TARBALL_NAME_LENGTH = 35;

/**
 * A package file's label names its own install folder: the file name (lower case, as a sandbox
 * label must be) and a digest of its full path, so two package files never share an install folder.
 */
function tarballLabel(source) {
  const name = basename(source)
    .replace(/\.tgz$/iu, "")
    .toLowerCase()
    .replaceAll(/[^0-9a-z.-]+/gu, "-")
    .slice(0, TARBALL_NAME_LENGTH);
  const digest = createHash("sha256").update(source, "utf8").digest("hex").slice(0, 12);
  return `tarball-${name}-${digest}`;
}

/** `<version>`, `<file>.tgz` or `checkout` as the release lab's `--from` form. */
export function parseTarget(value) {
  if (typeof value !== "string" || value === "")
    throw new BenchError("usage", "a version is empty");
  if (value === "checkout") return { from: "checkout", source: undefined, label: "checkout" };
  if (VERSION_PATTERN.test(value)) {
    // The version names its sandboxes too: a tag a sandbox label cannot carry is refused up front,
    // before a long install.
    try {
      assertLabel(`${value}-unclean`);
    } catch {
      throw new BenchError("usage", "a version must be lower case and at most 56 characters");
    }
    return { from: "npm", source: value, label: value };
  }
  if (value.toLowerCase().endsWith(".tgz")) {
    const source = resolve(value);
    return { from: "tarball", source, label: tarballLabel(source) };
  }
  throw new BenchError("usage", "a version must be an exact version, a .tgz file or checkout");
}

function stringField(record, key) {
  const value = record[key];
  if (typeof value !== "string" || value === "") {
    throw new BenchError("artifact-record", `the artifact record has no ${key}`);
  }
  return value;
}

function assertRecordShape(record, expected) {
  if (typeof record !== "object" || record === null || record.schemaVersion !== 1) {
    throw new BenchError("artifact-record", "the artifact record has an unknown schema");
  }
  if (!SOURCES.has(record.from) || record.from !== expected.from) {
    throw new BenchError("artifact-record", "the artifact record names another source");
  }
}

/** Checks a parsed `artifact.json`; refuses any schema other than 1 and a CLI that is not there. */
export function validateArtifactRecord(record, expected, exists = existsSync) {
  assertRecordShape(record, expected);
  const artifact = {
    from: record.from,
    productVersion: stringField(record, "productVersion"),
    bin: stringField(record, "bin"),
    installDir: stringField(record, "installDir"),
  };
  if (!VERSION_PATTERN.test(artifact.productVersion)) {
    throw new BenchError("artifact-record", "the artifact record has no exact product version");
  }
  if (expected.from === "npm" && artifact.productVersion !== expected.source) {
    throw new BenchError("artifact-record", "the installed version is not the requested one");
  }
  if (!isAbsolute(artifact.bin) || !isAbsolute(artifact.installDir) || !exists(artifact.bin)) {
    throw new BenchError("artifact-record", "the installed package has no CLI");
  }
  return artifact;
}

function readRecord(out) {
  return JSON.parse(readFileSync(join(out, "artifact.json"), "utf8"));
}

function reusable(target, out, exists) {
  if (target.from !== "npm" || !exists(join(out, "artifact.json"))) return undefined;
  try {
    return validateArtifactRecord(readRecord(out), target, exists);
  } catch {
    return undefined;
  }
}

function prepareArgs(target, out) {
  const args = [PREPARE_ARTIFACT_SCRIPT, "--out", out, "--from", target.from];
  return target.source === undefined ? args : [...args, target.source];
}

function installOutput(stream, stop) {
  if (stream === null) return { done: Promise.resolve(), text: () => "" };
  const chunks = [];
  let size = 0;
  stream.on("data", (chunk) => {
    const accepted = chunk.subarray(0, INSTALL_OUTPUT_BYTES - size);
    if (accepted.length > 0) chunks.push(accepted);
    size += accepted.length;
    if (accepted.length !== chunk.length) stop(new Error("the installer output exceeded 1 MiB"));
  });
  return {
    done: finished(stream, { cleanup: true }),
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

async function stopInstaller(run, error) {
  const causes = [error];
  try {
    run.terminate();
  } catch (cause) {
    causes.push(cause);
  }
  const elapsed = Promise.withResolvers();
  const timer = globalThis.setTimeout(() => elapsed.resolve(undefined), OWNED_EXIT_WAIT_MS);
  try {
    const exit = await Promise.race([run.exited, elapsed.promise]);
    if (exit === undefined)
      throw new BenchError(
        "prepare",
        "the installer stayed running after termination was requested",
        {
          cause: new AggregateError(causes),
        },
      );
    if (exit.error !== undefined) causes.push(exit.error);
    return { ...exit, error: causes.length === 1 ? error : new AggregateError(causes) };
  } finally {
    globalThis.clearTimeout(timer);
  }
}

async function install(target, directory, signal, start) {
  const run = start(prepareArgs(target, directory), { stdio: ["ignore", "pipe", "pipe"] });
  const interrupted = Promise.withResolvers();
  const stop = (error) => interrupted.resolve({ error });
  const stdout = installOutput(run.child.stdout, stop);
  const stderr = installOutput(run.child.stderr, stop);
  const complete = Promise.all([run.exited, stdout.done, stderr.done]).then(
    ([exit]) => ({ exit }),
    (error) => ({ error }),
  );
  const abort = () => stop(signal.reason);
  const timer = globalThis.setTimeout(
    () => stop(new Error("the installer timed out")),
    PREPARE_TIMEOUT_MS,
  );
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const outcome = await Promise.race([complete, interrupted.promise]);
    const exit =
      outcome.error === undefined ? outcome.exit : await stopInstaller(run, outcome.error);
    return { ...exit, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function assertInstalled({ code, signal: childSignal, error }, label, signal) {
  if (signal?.aborted && (error === undefined || error === signal.reason)) signal.throwIfAborted();
  if (code === 0 && error === undefined) return;
  const ended = childSignal ? `signal ${childSignal}` : `exit ${String(code)}`;
  throw new BenchError("prepare", `preparing ${label} failed (${ended})`, { cause: error });
}

/**
 * Installs `target` into `out` once and returns the checked artifact. A published version that is
 * already installed there is used again: a published version never changes. A package file and the
 * checkout are installed fresh every time.
 */
export async function prepareKeiko({ target, out, signal }, overrides = {}) {
  const { start, exists, writeLog, root, identify } = { ...PREPARE_DEPS, ...overrides };
  signal?.throwIfAborted();
  const directory = resolve(out);
  const ready = reusable(target, directory, exists);
  if (ready !== undefined) return { ...ready, build: identify(target), reused: true };
  const problem = target.from === "checkout" ? checkoutBuildProblem(root) : undefined;
  if (problem !== undefined) throw new BenchError("prepare", problem);
  const build = identify(target);
  const result = await install(target, directory, signal, start);
  // The install output stays next to the install for a person to read; it never enters a result.
  writeLog(`${directory}.prepare.log`, `${result.stdout}${result.stderr}`);
  assertInstalled(result, target.label, signal);
  return { ...validateArtifactRecord(readRecord(directory), target, exists), build, reused: false };
}

const BUILD_ALL = "npm run build, npm run prepare:bin and npm run build:ui";
const packageInputs = (name) =>
  ["src", "package.json", "tsconfig.json"].map((entry) => `packages/${name}/${entry}`);
// The sources, configuration and scripts of `npm run build:ui`; it also reads the installed packages
// and the built workspace packages.
const UI_INPUTS = Object.freeze([
  ...packageInputs("keiko-ui"),
  "packages/keiko-ui/public",
  "packages/keiko-ui/next.config.mjs",
  "packages/keiko-ui/postcss.config.mjs",
  "packages/keiko-ui/design-tokens.mjs",
  "packages/keiko-ui/tsconfig.build.json",
  "design-system",
  "scripts/build-packages.mjs",
  "scripts/build-ui.mjs",
  "scripts/check-ui-static-js-compat.mjs",
  "scripts/lib/compare-strings.mjs",
  "scripts/lib/host-executable.mjs",
  "scripts/lib/is-main-module.mjs",
  "scripts/lib/started-directly.mjs",
  "scripts/lib/ui-dependency-build.mjs",
  "scripts/lib/ui-output-freshness.mjs",
  "scripts/lib/ui-static-root-boundary.mjs",
  "scripts/transpile-ui-static-js.mjs",
  "scripts/ui-static-cleanup.mjs",
]);
const LOCKFILE = "package-lock.json";
const INSTALLED_LOCKFILE = "node_modules/.package-lock.json";
const UI_PAGE = "dist/ui/static/index.html";

/**
 * The workspace packages whose build a checkout install carries: the bundled ones, and those the UI
 * depends on. Both come from the manifests, so a new package is compared without a change here.
 */
function shippedPackages(root) {
  const manifest = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const bundled = manifest("package.json").bundleDependencies;
  const ui = Object.keys(manifest("packages/keiko-ui/package.json").dependencies);
  const scoped = [...bundled, ...ui].filter((name) => name.startsWith("@oscharko-dev/"));
  return [...new Set(scoped)].map((name) => name.slice("@oscharko-dev/".length));
}

/**
 * The steps that make what a checkout install packs, in order: each step's outputs, what they are
 * made from, and the commands that make them again. A step reads what the step before it made, so
 * a step that ran too early is older than its inputs too.
 */
export function checkoutBuildSteps(root) {
  const packages = shippedPackages(root);
  const packageEntries = packages.map((name) => `packages/${name}/dist/index.js`);
  return [
    { outputs: [INSTALLED_LOCKFILE], inputs: [LOCKFILE], command: `npm install, ${BUILD_ALL}` },
    {
      outputs: ["dist/cli/index.js", "dist/index.js", ...packageEntries],
      inputs: [
        INSTALLED_LOCKFILE,
        "package.json",
        "scripts/build-packages.mjs",
        "scripts/lib/is-main-module.mjs",
        "scripts/lib/started-directly.mjs",
        "src",
        "tsconfig.base.json",
        "tsconfig.json",
        "tsconfig.build.json",
        "tsconfig.packages.json",
        ...packages.flatMap(packageInputs),
      ],
      command: BUILD_ALL,
    },
    {
      outputs: [UI_PAGE],
      inputs: [INSTALLED_LOCKFILE, ...packageEntries, ...UI_INPUTS],
      command: "npm run build:ui",
    },
    // Made from the finished pages, and the last file written to `dist/ui`: a UI build that ended
    // after it replaced the pages leaves the hashes older, or missing.
    { outputs: ["dist/ui/csp-hashes.json"], inputs: [UI_PAGE], command: "npm run build:ui" },
  ];
}

/**
 * The newest entry of `input`, a file or a folder with everything below it. Folders count too: a
 * source that was only deleted leaves no newer file, but a newer folder.
 */
function newestEntry(root, input) {
  const top = lstatSync(join(root, input));
  let newest = { path: input, time: top.mtimeMs };
  if (!top.isDirectory()) return newest;
  for (const name of readdirSync(join(root, input), { recursive: true })) {
    const path = `${input}/${name.replaceAll("\\", "/")}`;
    const time = lstatSync(join(root, path)).mtimeMs;
    if (time > newest.time) newest = { path, time };
  }
  return newest;
}

function stepProblem(root, { outputs, inputs, command }) {
  const missing = (path) => !existsSync(join(root, path));
  const source = inputs.find(missing);
  if (source !== undefined) return `the checkout has no ${source}, which its build needs`;
  const output = outputs.find(missing);
  if (output !== undefined) return `the checkout has no ${output}: run ${command}`;
  const newest = inputs
    .map((input) => newestEntry(root, input))
    .reduce((left, right) => (right.time > left.time ? right : left));
  const stale = outputs.find((path) => lstatSync(join(root, path)).mtimeMs < newest.time);
  if (stale === undefined) return undefined;
  return `the checkout's ${stale} is older than ${newest.path}: run ${command}`;
}

/**
 * Why the checkout cannot be installed as it stands, or undefined. The result names the checkout by
 * its commit, so the entry file of every packed build output must be there and at least as new as
 * the inputs of its step: an older one may hold code of an earlier commit.
 */
export function checkoutBuildProblem(root = REPO_ROOT) {
  for (const step of checkoutBuildSteps(root)) {
    const problem = stepProblem(root, step);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function packageFileDigest(source, readFile) {
  try {
    return createHash("sha256").update(readFile(source)).digest("hex");
  } catch (error) {
    throw new BenchError("prepare", "the package file cannot be read", { cause: error });
  }
}

/** What names the build itself: the version for npm, the file digest or the checkout's commit. */
export function buildIdentity(target, { readFile = readFileSync, git = gitOutput } = {}) {
  if (target.from === "npm") return { from: "npm", version: target.source };
  if (target.from === "tarball") {
    return { from: "tarball", sha256: packageFileDigest(target.source, readFile) };
  }
  return {
    from: "checkout",
    commit: git(["rev-parse", "HEAD"]),
    dirty: git(["status", "--porcelain"]) !== "",
  };
}

function gitOutput(args) {
  const result = spawnSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new BenchError("prepare", `git ${args[0]} failed in the checkout`, {
      cause: result.error,
    });
  }
  return result.stdout.trim();
}

function defaultWriteLog(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const PREPARE_DEPS = Object.freeze({
  start: launchNode,
  exists: existsSync,
  writeLog: defaultWriteLog,
  root: REPO_ROOT,
  identify: (target) => buildIdentity(target),
});
