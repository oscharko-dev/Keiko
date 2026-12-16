// The EvidenceStore PORT + node adapter (ADR-0010 D4). A single manifest-record-typed port
// (read+write+list+delete) keeps all real IO in one auditable place and makes the layer testable
// with an in-memory store. We deliberately introduce a new port rather than reuse the #6
// WorkspaceWriter, which has no read/list capability that D5 requires.
//
// Safety: the node adapter realpath-contains its base dir once at construction (reusing the #5/#6
// primitives), every filename is derived from a VALIDATED runId (assertValidRunId), and the
// resolved child path is re-checked to remain inside the contained base dir before any write,
// read, or delete. Writes are atomic (temp + rename, same dir = same filesystem). list() returns
// only real `<runId>.json` files and never follows a symlink (lstat skip).

import {
  closeSync,
  fsyncSync,
  linkSync,
  readdirSync,
  readFileSync,
  openSync,
  lstatSync,
  rmSync,
  writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { sortedStrings } from "@oscharko-dev/keiko-contracts/runtime/stable-order";
import { resolveWithinWorkspace, type WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { PostRenameFsyncError, replaceViaDurableTempFile } from "./durable-write.js";
import { EvidenceReadError, EvidenceWriteError, InvalidRunIdError } from "./errors.js";
import {
  existingOwnedDirectory,
  isSingleLinkRegularFile,
  prepareOwnedDirectory,
  removeOwnedRunDirectory,
} from "./fs-safety.js";
import { assertValidRunId } from "./runid.js";

const MANIFEST_SUFFIX = ".json";
const MANIFEST_LOCK_SUFFIX = ".lock";
const MANIFEST_LOCK_TIMEOUT_MS = 5_000;
const MANIFEST_LOCK_POLL_MS = 25;

// POSIX limits filenames to 255 bytes. Exceeding this causes an ENAMETOOLONG error whose message
// includes the absolute path. Guard before any fs call so no path ever leaks (CWE-209).
const POSIX_FILENAME_LIMIT = 255;

function assertEvidenceFilenameFits(runId: string, suffix: string): void {
  if (runId.length + suffix.length > POSIX_FILENAME_LIMIT) {
    throw new InvalidRunIdError("runId produces a filename that exceeds the filesystem limit");
  }
}

function assertManifestFilenameFits(runId: string): void {
  assertEvidenceFilenameFits(runId, MANIFEST_SUFFIX);
}

function assertLockFilenameFits(runId: string): void {
  assertEvidenceFilenameFits(runId, MANIFEST_LOCK_SUFFIX);
}

// The workspace-relative default evidence base dir (ADR-0010 D4): predictable, local, .gitignored.
export const DEFAULT_EVIDENCE_DIR = "./.keiko/evidence";

// Single source of the output-location precedence (ADR-0010 D4): an explicit value (CLI
// --evidence-dir) wins over the KEIKO_EVIDENCE_DIR env var, which wins over the default. Shared by
// the CLI run command and the SDK persistEvidence default so both resolve identically.
export function resolveEvidenceDir(
  explicit: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): string {
  return explicit ?? env?.KEIKO_EVIDENCE_DIR ?? DEFAULT_EVIDENCE_DIR;
}

// Re-export shim: EvidenceStore port interface lives in @oscharko-dev/keiko-contracts (issue #158).
// import+export split so this file can reference EvidenceStore in its own function signatures.
import type { EvidenceStore } from "@oscharko-dev/keiko-contracts";
export type { EvidenceStore };

// ─── In-memory store (tests) ──────────────────────────────────────────────────────

export function createInMemoryEvidenceStore(): EvidenceStore {
  const data = new Map<string, string>();
  return {
    put: (runId: string, json: string): string => {
      assertValidRunId(runId);
      data.set(runId, json);
      return `${runId}${MANIFEST_SUFFIX}`;
    },
    update: (runId: string, update: (existingJson: string | undefined) => string): string => {
      assertValidRunId(runId);
      const next = update(data.get(runId));
      data.set(runId, next);
      return `${runId}${MANIFEST_SUFFIX}`;
    },
    list: (): readonly string[] => sortedStrings(data.keys()),
    get: (runId: string): string | undefined => {
      assertValidRunId(runId);
      return data.get(runId);
    },
    location: (runId: string): string => {
      assertValidRunId(runId);
      return `${runId}${MANIFEST_SUFFIX}`;
    },
    delete: (runId: string): void => {
      assertValidRunId(runId);
      data.delete(runId);
    },
  };
}

// ─── Node adapter ──────────────────────────────────────────────────────────────────

// Resolves the base dir, creates it if absent, then realpath-contains it against itself so the
// returned path is the canonical (symlink-followed) base every child path is checked against.
function prepareBaseDir(baseDir: string, fs: WorkspaceFs): string {
  return prepareOwnedDirectory(baseDir, fs, "evidence directory", { mode: 0o700 });
}

function existingBaseDir(baseDir: string, fs: WorkspaceFs): string | undefined {
  return existingOwnedDirectory(baseDir, fs, "evidence directory");
}

// Returns the lexical absolute path of <runId>.json inside the already-real base dir. The runId is
// validated first so no separator/`..`/NUL can reach the join. Final manifest operations must target
// this ledger entry directly and then lstat it; using the entry realpath would follow in-base
// symlinks and mutate a different manifest.
function lexicalManifestPath(runId: string, realBase: string): string {
  assertValidRunId(runId);
  assertManifestFilenameFits(runId);
  return resolveWithinWorkspace(realBase, `${runId}${MANIFEST_SUFFIX}`);
}

function isManifestName(name: string): boolean {
  if (!name.endsWith(MANIFEST_SUFFIX)) {
    return false;
  }
  const runId = name.slice(0, name.length - MANIFEST_SUFFIX.length);
  try {
    assertValidRunId(runId);
    return true;
  } catch {
    return false;
  }
}

function toManifestInspectionError(message: string): Error {
  return new EvidenceReadError(`cannot inspect evidence manifest: ${message}`);
}

function isSingleLinkManifest(path: string, fs: WorkspaceFs): boolean {
  return isSingleLinkRegularFile(path, fs, toManifestInspectionError);
}

function listManifestRunIds(
  realBase: string,
  fs: WorkspaceFs,
  runIdPrefix?: string,
): readonly string[] {
  const runIds: string[] = [];
  try {
    for (const entry of readdirSync(realBase, { withFileTypes: true })) {
      const runId = entry.name.slice(0, entry.name.length - MANIFEST_SUFFIX.length);
      // Filter by the caller's runId prefix BEFORE the per-file stat so an unfiltered directory of
      // unrelated manifests never pays the isSingleLinkRegularFile stat (GEN-PERF-CHAT-005). This is
      // safe: only names matching the requested prefix are ever statted or later loaded, and the
      // single-link containment guard still runs on every name we actually surface.
      if (runIdPrefix !== undefined && !runId.startsWith(runIdPrefix)) {
        continue;
      }
      // Never follow a symlink: only count entries the ledger itself wrote as regular files.
      if (
        entry.isSymbolicLink() ||
        !entry.isFile() ||
        !isManifestName(entry.name) ||
        !isSingleLinkManifest(join(realBase, entry.name), fs)
      ) {
        continue;
      }
      runIds.push(runId);
    }
  } catch (error) {
    throw new EvidenceReadError(
      `cannot list evidence manifests: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
  return sortedStrings(runIds);
}

function atomicWrite(target: string, json: string, randomSuffix: () => string): void {
  const temp = `${target}.${randomSuffix()}.tmp`;
  try {
    // O_EXCL ("wx"): refuse to open through a pre-planted symlink at the temp path, closing the
    // temp-vs-final containment asymmetry (the final target is realpath-contained, the temp was
    // not). The helper fsyncs the temp file before rename and the containing directory after
    // rename so the rename discipline is durable across power loss.
    replaceViaDurableTempFile(target, temp, json);
  } catch (error) {
    // A PostRenameFsyncError means the content IS durable on the target: only the parent-dir
    // metadata fsync failed. Route it through a distinct message so a caller reading the error
    // does not conclude "nothing was written", and skip the rmSync (the temp was already renamed
    // away). See KEIKO-0388 / KEIKO-1034.
    if (error instanceof PostRenameFsyncError) {
      throw new EvidenceWriteError(
        `evidence write parent-directory fsync failed after durable rename: ${error.message}`,
      );
    }
    rmSync(temp, { force: true });
    throw new EvidenceWriteError(
      `evidence write failed: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
}

function assertWritableLedgerEntry(target: string, fs: WorkspaceFs): void {
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (entry === undefined) {
    return;
  }
  if (!entry.isFile() || !isSingleLinkManifest(target, fs)) {
    throw new EvidenceWriteError("cannot overwrite a non-ledger evidence manifest");
  }
}

function reportLocation(baseDir: string, fs: WorkspaceFs, runId: string): string {
  assertValidRunId(runId);
  assertManifestFilenameFits(runId);
  const realBase = existingBaseDir(baseDir, fs);
  return realBase === undefined
    ? join(resolve(baseDir), `${runId}${MANIFEST_SUFFIX}`)
    : lexicalManifestPath(runId, realBase);
}

function putManifest(
  baseDir: string,
  fs: WorkspaceFs,
  randomSuffix: () => string,
  runId: string,
  json: string,
): string {
  const realBase = prepareBaseDir(baseDir, fs);
  const target = lexicalManifestPath(runId, realBase);
  assertWritableLedgerEntry(target, fs);
  atomicWrite(target, json, randomSuffix);
  return target;
}

function listManifests(baseDir: string, fs: WorkspaceFs, runIdPrefix?: string): readonly string[] {
  const realBase = existingBaseDir(baseDir, fs);
  return realBase === undefined ? [] : listManifestRunIds(realBase, fs, runIdPrefix);
}

function getManifest(baseDir: string, fs: WorkspaceFs, runId: string): string | undefined {
  assertValidRunId(runId);
  assertManifestFilenameFits(runId);
  const realBase = existingBaseDir(baseDir, fs);
  if (realBase === undefined) {
    return undefined;
  }
  const target = join(realBase, `${runId}${MANIFEST_SUFFIX}`);
  try {
    if (lstatSync(target, { throwIfNoEntry: false })?.isFile() !== true) {
      return undefined;
    }
    if (!isSingleLinkManifest(target, fs)) {
      return undefined;
    }
    return readFileSync(target, "utf8");
  } catch (error) {
    throw new EvidenceReadError(
      `cannot read evidence manifest: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
}

function sleepSync(ms: number): void {
  const waitBuffer = new SharedArrayBuffer(4);
  const waitView = new Int32Array(waitBuffer);
  Atomics.wait(waitView, 0, 0, ms);
}

// Only a vanished lock can be reconsidered. An unreadable owner fails closed.
function readLockStamp(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw new EvidenceWriteError("evidence update lock owner could not be read");
  }
}

// The first line holds the PID, including for locks written before the generation stamp existed.
// File age does not revoke a live or unconfirmed owner.
function lockOwnerIsDead(stamp: string): boolean {
  const pid = Number.parseInt(stamp, 10);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

// A per-acquisition nonce distinguishes even successive owners in one process.
function stageLockOwner(tempPath: string, nonce: string): string {
  const stamp = `${String(process.pid)}\n${nonce}\n`;
  const fd = openSync(tempPath, "wx");
  try {
    writeSync(fd, stamp);
    fsyncSync(fd);
    return stamp;
  } finally {
    closeSync(fd);
  }
}

// Publishing the lock by hard-linking an already-stamped file is atomic and EEXIST-fails exactly
// like `openSync(lockPath, "wx")` did, but the lock is NEVER observably present-yet-unstamped.
// That in-between state is indistinguishable from a crashed writer's abandoned lock, so the fast
// reclaim above would delete a lock whose live owner had simply not finished acquiring it, and let
// two processes into the same critical section (a silent lost update, not a torn file).
function publishManifestLock(realBase: string, lockPath: string, deadline: number): string {
  for (;;) {
    // A fixed-length staging name (not `<lockPath>.<uuid>`) keeps the filename inside the POSIX
    // limit for every runId the lock name itself admits, so a long runId cannot surface an
    // ENAMETOOLONG carrying the absolute path (CWE-209, guarded above for the lock itself).
    const nonce = randomUUID();
    const tempPath = resolveWithinWorkspace(realBase, `.${nonce}.pidtmp`);
    try {
      const stamp = stageLockOwner(tempPath, nonce);
      linkSync(tempPath, lockPath);
      return stamp;
    } catch (error) {
      if (retryManifestLock(error, realBase, lockPath, deadline)) continue;
      throw new EvidenceWriteError(
        `evidence update lock failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    } finally {
      rmSync(tempPath, { force: true });
    }
  }
}

function acquireManifestLock(realBase: string, runId: string): () => void {
  assertValidRunId(runId);
  assertLockFilenameFits(runId);
  const lockPath = resolveWithinWorkspace(realBase, `${runId}${MANIFEST_LOCK_SUFFIX}`);
  const deadline = Date.now() + MANIFEST_LOCK_TIMEOUT_MS;
  const ownedStamp = publishManifestLock(realBase, lockPath, deadline);

  return (): void => {
    // A later acquisition, including in the same process, owns a different stamp.
    if (readLockStamp(lockPath) === ownedStamp) rmSync(lockPath, { force: true });
  };
}

function acquireReclaimMarker(marker: string): boolean {
  try {
    closeSync(openSync(marker, "wx"));
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw new EvidenceWriteError("evidence update reclaim marker could not be created");
  }
}

function reclaimDeadManifestLock(realBase: string, lockPath: string): boolean {
  const stamp = readLockStamp(lockPath);
  if (stamp === undefined || !lockOwnerIsDead(stamp)) return false;
  // Only one contender may retire this observed lock generation. An abandoned marker keeps
  // that generation closed. Case aliases share a marker on case-insensitive volumes.
  const identity = createHash("sha256")
    .update(JSON.stringify([lockPath.toLowerCase(), stamp]))
    .digest("hex");
  const marker = resolveWithinWorkspace(realBase, `.reclaim-${identity}.lock`);
  if (!acquireReclaimMarker(marker)) return false;
  try {
    if (readLockStamp(lockPath) !== stamp || !lockOwnerIsDead(stamp)) return false;
    rmSync(lockPath, { force: true });
    return true;
  } finally {
    rmSync(marker, { force: true });
  }
}

function retryManifestLock(
  error: unknown,
  realBase: string,
  lockPath: string,
  deadline: number,
): boolean {
  if (errorCode(error) !== "EEXIST") return false;
  if (reclaimDeadManifestLock(realBase, lockPath)) return true;
  if (Date.now() >= deadline) return false;
  sleepSync(MANIFEST_LOCK_POLL_MS);
  return true;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

function readManifestForUpdate(target: string, fs: WorkspaceFs): string | undefined {
  try {
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (entry === undefined) {
      return undefined;
    }
    if (!entry.isFile() || !isSingleLinkManifest(target, fs)) {
      throw new EvidenceWriteError("cannot update a non-ledger evidence manifest");
    }
    return readFileSync(target, "utf8");
  } catch (error) {
    if (error instanceof EvidenceWriteError) {
      throw error;
    }
    throw new EvidenceReadError(
      `cannot read evidence manifest: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
}

function updateManifest(
  baseDir: string,
  fs: WorkspaceFs,
  randomSuffix: () => string,
  runId: string,
  update: (existingJson: string | undefined) => string,
): string {
  const realBase = prepareBaseDir(baseDir, fs);
  const target = lexicalManifestPath(runId, realBase);
  const releaseLock = acquireManifestLock(realBase, runId);
  try {
    atomicWrite(target, update(readManifestForUpdate(target, fs)), randomSuffix);
    return target;
  } finally {
    releaseLock();
  }
}

function deleteManifest(baseDir: string, fs: WorkspaceFs, runId: string): void {
  const realBase = existingBaseDir(baseDir, fs);
  if (realBase === undefined) {
    return;
  }
  removeOwnedRunDirectory(realBase, runId, fs, "evidence side-file", { containmentRoot: realBase });
  const target = lexicalManifestPath(runId, realBase);
  if (lstatSync(target, { throwIfNoEntry: false })?.isFile() !== true) {
    return;
  }
  if (!isSingleLinkManifest(target, fs)) {
    return;
  }
  rmSync(target, { force: true });
}

// The node adapter surfaces one capability beyond the EvidenceStore contract: a prefix-scoped list
// that filters directory entries by runId prefix BEFORE the per-file containment stat, so callers
// with a known prefix (e.g. per-chat compaction records) do not stat/sort every unrelated manifest
// in a shared, retention-unbounded evidence directory. Callers feature-detect this optional method.
export interface NodeEvidenceStore extends EvidenceStore {
  readonly listByPrefix: (runIdPrefix: string) => readonly string[];
}

export function createNodeEvidenceStore(
  baseDir: string,
  fs: WorkspaceFs = nodeWorkspaceFs,
  randomSuffix: () => string = randomUUID,
): NodeEvidenceStore {
  return {
    put: (runId: string, json: string): string =>
      putManifest(baseDir, fs, randomSuffix, runId, json),
    update: (runId: string, update: (existingJson: string | undefined) => string): string =>
      updateManifest(baseDir, fs, randomSuffix, runId, update),
    list: (): readonly string[] => listManifests(baseDir, fs),
    listByPrefix: (runIdPrefix: string): readonly string[] =>
      listManifests(baseDir, fs, runIdPrefix),
    get: (runId: string): string | undefined => getManifest(baseDir, fs, runId),
    location: (runId: string): string => reportLocation(baseDir, fs, runId),
    delete: (runId: string): void => {
      deleteManifest(baseDir, fs, runId);
    },
  };
}
