// Upgrade lab (#4956), shared session helpers: install the version under test. The release lab's
// `prepare-artifact.mjs` does the install; this file uses only its command line and the
// `artifact.json` it writes, and checks that record itself (schema 1 only).
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchError } from "./bench-error.mjs";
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

/**
 * Installs `target` into `out` once and returns the checked artifact. A published version that is
 * already installed there is used again: a published version never changes. A package file and the
 * checkout are installed fresh every time.
 */
export function prepareKeiko(
  { target, out },
  { spawnSync = nodeSpawnSync, exists = existsSync, writeLog = defaultWriteLog } = {},
) {
  const directory = resolve(out);
  const ready = reusable(target, directory, exists);
  if (ready !== undefined) return { ...ready, reused: true };
  const result = spawnSync(process.execPath, prepareArgs(target, directory), {
    encoding: "utf8",
    timeout: PREPARE_TIMEOUT_MS,
    windowsHide: true,
  });
  // The install output stays next to the install for a person to read; it never enters a result.
  writeLog(`${directory}.prepare.log`, `${result.stdout ?? ""}${result.stderr ?? ""}`);
  if (result.status !== 0) {
    throw new BenchError(
      "prepare",
      `preparing ${target.label} failed (exit ${String(result.status)})`,
    );
  }
  return { ...validateArtifactRecord(readRecord(directory), target, exists), reused: false };
}

function defaultWriteLog(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
