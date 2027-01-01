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
  mkdirSync,
  rmSync,
  writeSync,
  type Stats,
  constants,
  utimesSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { configuredDirectory } from "@oscharko-dev/keiko-contracts/runtime/process-environment";
import type { DatabaseSync } from "node:sqlite";
import { sortedStrings } from "@oscharko-dev/keiko-contracts/runtime/stable-order";
import { assertSqliteStatePath } from "@oscharko-dev/keiko-security/fs-hardening";
import { acquireSqliteFileGuard } from "@oscharko-dev/keiko-security/sqlite-file-guard";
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
import {
  listEvidenceScopeDirectories,
  resolveEvidenceScope,
  workspaceFsForScope,
} from "./store-scope.js";

const MANIFEST_SUFFIX = ".json";
const MANIFEST_LOCK_SUFFIX = ".lock";
const MANIFEST_LOCK_TIMEOUT_MS = 5_000;
const MANIFEST_LOCK_POLL_MS = 25;
// A waiter refreshes its mark at every poll. A new writer pauses long enough for one more poll of
// every waiter, and a mark that was not refreshed belongs to a waiter that is gone.
const MANIFEST_LOCK_YIELD_MS = 2 * MANIFEST_LOCK_POLL_MS;
const MANIFEST_LOCK_MARK_FRESH_MS = 4 * MANIFEST_LOCK_POLL_MS;
const MANIFEST_LOCK_YIELD_STEP_MS = 2;
const MANIFEST_RECLAIM_GUARD = ".manifest-reclaim.sqlite";
const RECLAIM_UNAVAILABLE = "evidence update lock recovery is unavailable";
const SQLITE_LOCK_CONTENTION = new Set([5, 6]);

interface PendingManifestLockRelease {
  readonly stamp: string;
  readonly retryUntil: number;
  readonly pathKind: "canonical" | "staged";
}

// Only settled lock operations can enter either collection. The queue bounds background retries;
// a canonical stamp stays available for the next acquisition even after retries expire.
const pendingManifestLockReleases = new Map<string, PendingManifestLockRelease>();
const queuedManifestLockReleases = new Set<string>();
const MANIFEST_RELEASES_PER_TICK = 8;
const MAX_DEFERRED_STAGES = 256;
const deferredStages: { path: string; stamp: string }[] = [];
let manifestReleaseTimer: NodeJS.Timeout | undefined;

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
  return explicit ?? configuredDirectory(env?.KEIKO_EVIDENCE_DIR) ?? DEFAULT_EVIDENCE_DIR;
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
function stageLockOwner(fd: number, nonce: string): string {
  const stamp = `${String(process.pid)}\n${nonce}\n`;
  try {
    writeSync(fd, stamp);
    fsyncSync(fd);
    return stamp;
  } finally {
    closeSync(fd);
  }
}

// Link only after writing the owner stamp so no observer sees an unstamped live writer.
function linkManifestLock(staged: string, canonical: string): boolean {
  try {
    linkSync(staged, canonical);
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

function discardStagedManifestLock(staged: string, stamp: string | undefined): void {
  try {
    rmSync(staged, { force: true });
  } catch (error) {
    if (stamp === undefined) throw error;
    // Once a stamp has been published, cleanup of its private link cannot revoke the owner.
    retryManifestLockCleanup(staged, stamp, "staged");
  }
}

function tryPublishManifestLock(realBase: string, lockPath: string): string | undefined {
  const nonce = randomUUID();
  // The fixed-length staged basename also fits when the canonical run id uses the entire limit.
  const staged = resolveWithinWorkspace(realBase, `.${nonce}.pidtmp`);
  try {
    const fd = openSync(staged, "wx", 0o600);
    let stamp: string | undefined;
    try {
      stamp = stageLockOwner(fd, nonce);
      return linkManifestLock(staged, lockPath) ? stamp : undefined;
    } finally {
      discardStagedManifestLock(staged, stamp);
    }
  } catch {
    throw new EvidenceWriteError("evidence update lock could not be acquired");
  }
}

// The lock itself has no queue: a writer that releases and comes straight back takes it again
// while every waiter sleeps, until a waiter reaches its deadline and its record is lost. The mark
// is advice only. It orders writers, never grants the lock, so no failure here may fail an update.
function waiterMarkPath(realBase: string, runId: string): string {
  const digest = createHash("sha256").update(runId).digest("hex").slice(0, 32);
  return resolveWithinWorkspace(realBase, `wait-${digest}${MANIFEST_LOCK_SUFFIX}`);
}

// A mark that cannot be read or written only costs the ordering: the lock itself decides who
// writes, and a folder that is really unusable fails there with its own error.
function adviseOrder(step: () => void): void {
  try {
    step();
  } catch {
    return;
  }
}

function markWaiting(markPath: string): void {
  adviseOrder(() => {
    // Windows has no O_NOFOLLOW, so a link at the mark's path is refused before it is opened.
    if (lstatSync(markPath, { throwIfNoEntry: false })?.isSymbolicLink() === true) return;
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    closeSync(openSync(markPath, constants.O_WRONLY | constants.O_CREAT | noFollow, 0o600));
    const now = new Date();
    utimesSync(markPath, now, now);
  });
}

function clearWaitingMark(markPath: string): void {
  adviseOrder(() => {
    rmSync(markPath, { force: true });
  });
}

// The pause ends as soon as the waiter holds the lock, so it costs one hand-over, not a full pause.
// It is bounded by elapsed time as well: a coarse timer stretches every short sleep.
function pauseWhileFree(lockPath: string): void {
  const until = performance.now() + MANIFEST_LOCK_YIELD_MS;
  for (let paused = 0; paused < MANIFEST_LOCK_YIELD_MS; paused += MANIFEST_LOCK_YIELD_STEP_MS) {
    if (lstatSync(lockPath, { throwIfNoEntry: false }) !== undefined) return;
    if (performance.now() >= until) return;
    sleepSync(MANIFEST_LOCK_YIELD_STEP_MS);
  }
}

function yieldToWaiter(markPath: string, lockPath: string): void {
  adviseOrder(() => {
    const mark = lstatSync(markPath, { throwIfNoEntry: false });
    if (mark === undefined) return;
    if (Math.abs(Date.now() - mark.mtimeMs) < MANIFEST_LOCK_MARK_FRESH_MS) pauseWhileFree(lockPath);
    else clearWaitingMark(markPath);
  });
}

function acquireManifestLock(realBase: string, runId: string): () => void {
  assertValidRunId(runId);
  assertLockFilenameFits(runId);
  const lockPath = resolveWithinWorkspace(realBase, `${runId}${MANIFEST_LOCK_SUFFIX}`);
  retryDeferredStage(realBase);
  const pendingReleaseFailure = retryOwnedManifestLockRelease(lockPath);
  if (pendingReleaseFailure !== undefined) throw pendingReleaseFailure;
  const ownedStamp = takeManifestLock(realBase, runId, lockPath);
  if (ownedStamp === undefined) throw new EvidenceWriteError("evidence update lock is busy");
  return (): void => {
    finishManifestLock(lockPath, ownedStamp);
  };
}

function takeManifestLock(realBase: string, runId: string, lockPath: string): string | undefined {
  const deadline = performance.now() + MANIFEST_LOCK_TIMEOUT_MS;
  const markPath = waiterMarkPath(realBase, runId);
  yieldToWaiter(markPath, lockPath);
  let stamp = tryPublishManifestLock(realBase, lockPath);
  let waited = false;
  while (stamp === undefined) {
    if (!reclaimDeadManifestLock(realBase, lockPath)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      waited = true;
      markWaiting(markPath);
      sleepSync(Math.min(remaining, MANIFEST_LOCK_POLL_MS));
    }
    stamp = tryPublishManifestLock(realBase, lockPath);
    if (performance.now() >= deadline) break;
  }
  if (waited) clearWaitingMark(markPath);
  return stamp;
}

function releaseManifestLock(lockPath: string, stamp: string): EvidenceWriteError | undefined {
  try {
    // A later acquisition, including in the same process, owns a different stamp.
    if (lstatSync(lockPath, { throwIfNoEntry: false })?.isFile() !== true) return undefined;
    if (readLockStamp(lockPath) === stamp) rmSync(lockPath, { force: true });
    return undefined;
  } catch (error) {
    return error instanceof EvidenceWriteError
      ? error
      : new EvidenceWriteError("evidence update lock could not be released");
  }
}

/**
 * Cleanup follows a settled update and cannot alter its result. An inline retry handles a
 * transient fault immediately. If it still fails, the live owner retries while idle so another
 * process can obtain the lock without waiting for a later operation from this process.
 */
function finishManifestLock(lockPath: string, stamp: string): void {
  if (releaseManifestLock(lockPath, stamp) === undefined) return;
  retryManifestLockCleanup(lockPath, stamp, "canonical");
}

function retryManifestLockCleanup(
  lockPath: string,
  stamp: string,
  pathKind: PendingManifestLockRelease["pathKind"],
): void {
  pendingManifestLockReleases.set(lockPath, {
    stamp,
    retryUntil: performance.now() + MANIFEST_LOCK_TIMEOUT_MS,
    pathKind,
  });
  if (retryOwnedManifestLockRelease(lockPath) === undefined) return;
  queuedManifestLockReleases.add(lockPath);
  armManifestReleaseTimer();
  warnPendingManifestLockRelease();
}

function retryOwnedManifestLockRelease(lockPath: string): EvidenceWriteError | undefined {
  const pending = pendingManifestLockReleases.get(lockPath);
  if (pending === undefined) return undefined;
  const failure = releaseManifestLock(lockPath, pending.stamp);
  if (failure !== undefined) return failure;
  pendingManifestLockReleases.delete(lockPath);
  queuedManifestLockReleases.delete(lockPath);
  if (queuedManifestLockReleases.size === 0 && manifestReleaseTimer !== undefined) {
    clearTimeout(manifestReleaseTimer);
    manifestReleaseTimer = undefined;
  }
  return undefined;
}

function armManifestReleaseTimer(): void {
  if (manifestReleaseTimer !== undefined || queuedManifestLockReleases.size === 0) return;
  manifestReleaseTimer = setTimeout(drainManifestReleaseQueue, MANIFEST_LOCK_POLL_MS);
  manifestReleaseTimer.unref();
}

function drainManifestReleaseQueue(): void {
  manifestReleaseTimer = undefined;
  const count = Math.min(queuedManifestLockReleases.size, MANIFEST_RELEASES_PER_TICK);
  for (let index = 0; index < count; index += 1) {
    const lockPath = queuedManifestLockReleases.values().next().value;
    if (lockPath === undefined) break;
    queuedManifestLockReleases.delete(lockPath);
    retryQueuedManifestLockRelease(lockPath);
  }
  armManifestReleaseTimer();
}

function retryQueuedManifestLockRelease(lockPath: string): void {
  const pending = pendingManifestLockReleases.get(lockPath);
  if (pending === undefined) return;
  // Stamp verification and unlink stay in one synchronous turn, also against local acquisitions.
  const failure = retryOwnedManifestLockRelease(lockPath);
  if (failure === undefined) return;
  if (performance.now() < pending.retryUntil) {
    queuedManifestLockReleases.add(lockPath);
  } else if (pending.pathKind === "staged") {
    pendingManifestLockReleases.delete(lockPath);
    // Keep a bounded history during a persistent outage. Private names never recur.
    if (deferredStages.length >= MAX_DEFERRED_STAGES) deferredStages.shift();
    deferredStages.push({ path: lockPath, stamp: pending.stamp });
  }
}

// Retry one exact generation on a later write in the same validated directory. Rotate failures
// so one busy link cannot strand the rest, without keeping an idle timer alive.
function retryDeferredStage(realBase: string): void {
  const index = deferredStages.findIndex((entry) => dirname(entry.path) === realBase);
  if (index < 0) return;
  const [stage] = deferredStages.splice(index, 1);
  if (stage !== undefined && releaseManifestLock(stage.path, stage.stamp) !== undefined) {
    deferredStages.push(stage);
  }
}

function warnPendingManifestLockRelease(): void {
  try {
    process.emitWarning("Evidence update lock cleanup is pending.", {
      code: "KEIKO_EVIDENCE_LOCK_RELEASE_PENDING",
    });
  } catch {
    // The exact release stays recorded even when the process warning channel is unavailable.
  }
}

function assertPrivateReclaimParent(realBase: string): void {
  if (process.getuid === undefined) return;
  const parent = lstatSync(realBase);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022) !== 0)
    throw new EvidenceWriteError(RECLAIM_UNAVAILABLE);
}

function seedReclaimGuard(path: string): void {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
}

function assertReclaimGuard(path: string): Stats {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size !== 0)
    throw new EvidenceWriteError(RECLAIM_UNAVAILABLE);
  if (
    process.getuid !== undefined &&
    (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0)
  )
    throw new EvidenceWriteError(RECLAIM_UNAVAILABLE);
  // A lock-only SQLite handle never creates a journal or touches any user evidence.
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }) !== undefined)
      throw new EvidenceWriteError(RECLAIM_UNAVAILABLE);
  }
  return entry;
}

function sqliteLockContended(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "errcode" in error ? error.errcode : undefined;
  return typeof code === "number" && SQLITE_LOCK_CONTENTION.has(code & 0xff);
}

function privateReclaimGuardPath(realBase: string): string {
  const internal = resolveWithinWorkspace(realBase, ".keiko");
  const directory = resolveWithinWorkspace(internal, "guards");
  const path = resolveWithinWorkspace(directory, MANIFEST_RECLAIM_GUARD);
  assertPrivateReclaimParent(realBase);
  assertSqliteStatePath(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateReclaimParent(internal);
  assertPrivateReclaimParent(directory);
  assertSqliteStatePath(path);
  return path;
}

function useMemoryGuardJournal(guard: DatabaseSync): void {
  const journal = guard.prepare("PRAGMA journal_mode = MEMORY").get();
  if (journal?.journal_mode !== "memory") throw new EvidenceWriteError(RECLAIM_UNAVAILABLE);
}

function reclaimWithGuard(realBase: string, reclaim: () => boolean): boolean {
  try {
    const path = privateReclaimGuardPath(realBase);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) seedReclaimGuard(path);
    const opened = assertReclaimGuard(path);
    // Raw opens in this process can drop SQLite locks on POSIX. The .keiko path is denied to
    // workspace readers, even when the evidence root itself sits in an ordinary project folder.
    // Only the stale generation check and unlink run under the reservation, with no SQL writes.
    using guard = acquireSqliteFileGuard(path, useMemoryGuardJournal);
    if (guard === undefined) return false;
    const held = assertReclaimGuard(path);
    if (held.dev !== opened.dev || held.ino !== opened.ino)
      throw new EvidenceWriteError(RECLAIM_UNAVAILABLE);
    return reclaim();
  } catch (error) {
    if (sqliteLockContended(error)) return false;
    throw new EvidenceWriteError(RECLAIM_UNAVAILABLE);
  }
}

function reclaimDeadManifestLock(realBase: string, lockPath: string): boolean {
  const stamp = readLockStamp(lockPath);
  if (stamp === undefined || !lockOwnerIsDead(stamp)) return false;
  return reclaimWithGuard(realBase, () => {
    if (readLockStamp(lockPath) !== stamp || !lockOwnerIsDead(stamp)) return false;
    rmSync(lockPath, { force: true });
    return true;
  });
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

// These Node-only capabilities keep disk discovery local to the relevant evidence.
// A prefix-scoped list
// that filters directory entries by runId prefix BEFORE the per-file containment stat, so callers
// with a known prefix (e.g. per-chat compaction records) do not stat/sort every unrelated manifest
// in a shared, retention-unbounded evidence directory. Callers feature-detect this optional method.
export interface NodeEvidenceStore extends EvidenceStore {
  readonly listByPrefix: (runIdPrefix: string) => readonly string[];
  readonly scope: (parts: readonly string[], create?: boolean) => NodeEvidenceStore | undefined;
  readonly listChildScopes: () => readonly string[];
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
    scope: (parts, create = false): NodeEvidenceStore | undefined => {
      const root = create ? prepareBaseDir(baseDir, fs) : existingBaseDir(baseDir, fs);
      const child = resolveEvidenceScope(root, parts, fs, create);
      return child === undefined
        ? undefined
        : createNodeEvidenceStore(child, workspaceFsForScope(fs, child), randomSuffix);
    },
    listChildScopes: () => listEvidenceScopeDirectories(existingBaseDir(baseDir, fs), fs),
    get: (runId: string): string | undefined => getManifest(baseDir, fs, runId),
    location: (runId: string): string => reportLocation(baseDir, fs, runId),
    delete: (runId: string): void => {
      deleteManifest(baseDir, fs, runId);
    },
  };
}
