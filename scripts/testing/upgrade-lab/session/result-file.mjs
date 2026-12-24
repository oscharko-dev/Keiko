// Upgrade lab (#4956), shared session helpers: the bench's output folder and its result files.
//
// A bench claims its output folder with an owner record, so only a folder it made itself is ever
// emptied. `writeLabResult` writes `result.json` (body-free: statuses, digests, versions, durations)
// and `summary.md`, and returns the exit code: 0 when no check has a failing status, 1 when one has,
// 2 when the bench itself failed. Each bench names its own statuses and which of them fail. The
// `verdictDigest` covers everything except durations and the `volatile` section, so two runs with
// the same outcome have the same digest.
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { BenchError } from "./bench-error.mjs";

const RESULT_SCHEMA_VERSION = 1;
const VOLATILE_KEYS = new Set(["durationMs", "volatile"]);
const BENCH_NAME = /^[a-z][a-z0-9-]{0,31}$/u;

function ownerMarker(bench) {
  return { name: `.keiko-lab-${bench}-output`, record: `keiko ${bench} lab output folder\n` };
}

/** Code-unit order: the same on every machine, unlike a locale's collation. */
function ordinal(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function sortedJson(value, keep) {
  if (Array.isArray(value)) return `[${value.map((item) => sortedJson(item, keep)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => keep(key) && value[key] !== undefined)
      .toSorted(ordinal);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${sortedJson(value[key], keep)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** JSON with sorted keys and without durations or the volatile section: the verdict's form. */
export function canonicalJson(value) {
  return sortedJson(value, (key) => !VOLATILE_KEYS.has(key));
}

/** JSON with sorted keys and every field: the form in which two records are compared. */
export function recordJson(value) {
  return sortedJson(value, () => true);
}

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The digest of everything that decides a verdict; `verdictDigest` itself is left out. */
export function verdictDigest(document) {
  const { verdictDigest: _ignored, ...rest } = document;
  return sha256(canonicalJson(rest));
}

/** 2 when the bench failed, 1 when any check has a failing status, otherwise 0. */
export function exitCodeFor({ benchFailure, checks, failingStatuses }) {
  if (benchFailure !== undefined && benchFailure !== null) return 2;
  return checks.some((check) => failingStatuses.includes(check.status)) ? 1 : 0;
}

/**
 * The digest of a bench's own source files and of the shared files it runs (`extras`, named
 * relative to `base`): names and contents, in a stable order.
 */
export function labSourceDigest(root, { extras = [], base = root } = {}) {
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(root);
  files.push(...extras);
  const hash = createHash("sha256");
  const named = files.map((file) => ({ file, name: relative(base, file).split(sep).join("/") }));
  for (const { file, name } of named.toSorted((left, right) => ordinal(left.name, right.name))) {
    hash.update(name);
    hash.update("\0");
    hash.update(readFileSync(file).toString("utf8").replaceAll("\r\n", "\n"));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function containsWorkingDirectory(target) {
  let directory = realpathSync.native(process.cwd());
  for (;;) {
    const current = statSync(directory, { bigint: true });
    if (target.dev === current.dev && target.ino === current.ino) return true;
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

function claimedBy(out, marker) {
  try {
    const path = join(out, marker.name);
    return lstatSync(path).isFile() && readFileSync(path, "utf8") === marker.record;
  } catch {
    return false;
  }
}

/**
 * Makes `outDir` the bench's own folder: new, empty, or claimed by this bench before. A folder
 * with anything else in it, a link, a filesystem root and the working directory or one of its
 * parents are refused, never emptied.
 */
export function claimLabOutput(outDir, bench) {
  if (!BENCH_NAME.test(bench)) throw new TypeError("a bench name is lowercase letters and dashes");
  const out = resolve(outDir);
  const marker = ownerMarker(bench);
  const target = lstatSync(out, { bigint: true, throwIfNoEntry: false });
  if (dirname(out) === out || (target !== undefined && containsWorkingDirectory(target))) {
    throw new BenchError("output-folder", "refusing a root, the working directory or its parent");
  }
  if (target?.isSymbolicLink())
    throw new BenchError("output-folder", "the output folder is a link");
  if (target !== undefined && readdirSync(out).length > 0 && !claimedBy(out, marker)) {
    throw new BenchError("output-folder", "the output folder holds files this bench did not write");
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, marker.name), marker.record);
  return out;
}

function processRuns(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** The mark's text, or undefined when there is none (another run may just have removed it). */
function readMark(lock, read) {
  try {
    return read(lock, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Refuses a mark that another running process holds. */
function refuseHeldMark(text, pid, alive) {
  const holder = Number.parseInt(text, 10);
  if (Number.isInteger(holder) && holder !== pid && alive(holder)) {
    throw new BenchError(
      "output-folder",
      `another lab run (process ${String(holder)}) uses this output folder`,
    );
  }
}

/**
 * Removes the stale mark `text` judged stale, and only that one: it is first renamed aside, which
 * one run alone can do. A mark that changed meanwhile is another run's fresh one: it is put back.
 */
function removeStaleMark(lock, text, { pid, read, rename }) {
  const aside = `${lock}.${String(pid)}.stale`;
  try {
    rename(lock, aside);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (readMark(aside, read) === text) {
    rmSync(aside, { force: true });
    return;
  }
  rename(aside, lock);
  throw new BenchError("output-folder", "another lab run took the output folder meanwhile");
}

/** Writes the mark unless one is there; true when it was written. */
function writeMark(lock, own) {
  try {
    writeFileSync(lock, own, { flag: "wx" });
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return false;
  }
}

/**
 * Marks a claimed output folder as used by this process, so a second run on the same folder cannot
 * empty the first one's sandboxes. A mark left by a process that no longer runs is taken over.
 * Returns the function that removes the mark, and only while it is still this process's own.
 */
export function lockLabOutput(
  outDir,
  bench,
  { pid = process.pid, alive = processRuns, read = readFileSync, rename = renameSync } = {},
) {
  const lock = join(resolve(outDir), `.keiko-lab-${bench}-running`);
  const own = `${String(pid)}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (writeMark(lock, own)) {
      return () => {
        if (readMark(lock, read) === own) rmSync(lock, { force: true });
      };
    }
    const text = readMark(lock, read);
    if (text === undefined) continue;
    refuseHeldMark(text, pid, alive);
    removeStaleMark(lock, text, { pid, read, rename });
  }
  throw new BenchError("output-folder", "the output folder could not be marked as in use");
}

/** Empties one sub-folder of a claimed output folder; refuses anything outside it. */
export function resetLabFolder(outDir, name) {
  const out = resolve(outDir);
  const folder = resolve(out, name);
  if (dirname(folder) !== out) throw new BenchError("output-folder", "not a direct sub-folder");
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  return folder;
}

function assertStatuses(checks, statuses) {
  for (const check of checks) {
    if (!statuses.includes(check.status)) {
      throw new BenchError("internal", "a check carries a status the bench did not declare");
    }
  }
}

/**
 * Writes `result.json` and `summary.md` to `outDir` and returns `{ exitCode, document }`. `checks`
 * is the flat list every status counts from; `body` carries the bench's own sections.
 */
export function writeLabResult({
  outDir,
  bench,
  labVersion,
  checks,
  statuses,
  failingStatuses,
  body = {},
  benchFailure,
  summary,
}) {
  assertStatuses(checks, statuses);
  const exitCode = exitCodeFor({ benchFailure, checks, failingStatuses });
  const document = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    bench,
    labVersion,
    exitCode,
    benchFailure: benchFailure ?? null,
    statuses: { declared: statuses, failing: failingStatuses },
    ...body,
    checks,
  };
  document.verdictDigest = verdictDigest(document);
  writeFileSync(join(outDir, "result.json"), `${JSON.stringify(document, null, 2)}\n`);
  writeFileSync(join(outDir, "summary.md"), summary === undefined ? "" : summary(document));
  return { exitCode, document };
}
