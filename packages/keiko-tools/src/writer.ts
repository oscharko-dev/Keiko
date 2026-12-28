// The single controlled filesystem-WRITE boundary (ADR-0006 D2). WorkspaceFs stays read-only
// (ADR-0005); all mutation goes through this port so the apply phase is auditable and testable
// with an in-memory fake. The default patch path uses createContainedNodeWorkspaceWriter so the
// effect edge repeats containment/no-symlink checks immediately before mutation.

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import {
  recoverPendingAlias,
  recoverWindowsRecords,
  type WindowsPatchIntent,
  reportPendingTemporary,
  type PatchCleanupReporter,
  type PatchCleanupStore,
} from "./patch-cleanup.js";
import {
  isWorkspaceDirectoryIdentityCurrent,
  isWorkspacePathSnapshotCurrent,
  nodeWorkspaceFs,
  type WorkspaceStat,
} from "@oscharko-dev/keiko-workspace/internal/fs";

export interface StagedOriginal {
  readonly token: string;
  readonly identityDigest: string;
}

export interface CommittedOriginal extends StagedOriginal {
  readonly scope: string;
  readonly contentDigest: string;
}

interface PendingAlias {
  readonly cause: unknown;
  readonly receipt: (root: string) => CommittedOriginal;
}

export interface RetainedChange {
  /** Staging changed the snapshot, but the original still occupies its name. */
  readonly verificationOnly?: true;
  /** Either publication or restoration can leave both names. Inspect after all rollbacks. */
  readonly pendingAlias?: () => PendingAlias | undefined;
  readonly pendingCreation?: () => { readonly name: string; readonly cause: unknown } | undefined;
  readonly renameFallback?: true;
  readonly staging?: () => StagedOriginal;
  /** The retained original while its temporary name exists, and whether its own name has it back. */
  readonly kept?: () => { readonly path: string; readonly restored: boolean } | undefined;
  readonly restore: () => void;
  readonly discard?: () => void;
}

interface Retention<Source = WorkspaceStat> {
  readonly expected: Source;
  readonly reservedToken?: string | undefined;
  readonly reservedCreation?: true;
  readonly original?: string | undefined;
  readonly onCleanup?: PatchCleanupReporter | undefined;
  readonly retain: (original: RetainedChange) => void;
}

// Staging itself failed after a filesystem effect whose reversal could not be established.
export class IncompleteWriteError extends Error {}

export interface WorkspaceWriter {
  /** A later authorized edit may finish cleanup in its own directory only. */
  readonly discardCommitted?: (
    absoluteDir: string,
    receipt: CommittedOriginal,
    requireEffect: () => void,
  ) => "removed" | "absent";
  readonly writeFileUtf8: (
    absolutePath: string,
    content: string,
    retention?: Retention<WorkspaceStat | undefined>,
  ) => void;
  readonly mkdirp: (absoluteDir: string, retain?: (remove: () => void) => void) => void;
  /** A patch supplies the inspected source to retain the original until the transaction settles. */
  readonly remove: (absolutePath: string, retention?: Retention) => void;
  readonly rename: (fromAbsolute: string, toAbsolute: string) => void;
}

const NOFOLLOW_WRITE_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

function sameNativePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isContained(root: string, target: string): boolean {
  const rootCmp = process.platform === "win32" ? root.toLowerCase() : root;
  const targetCmp = process.platform === "win32" ? target.toLowerCase() : target;
  const rel = relative(rootCmp, targetCmp);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function assertContained(root: string, target: string): void {
  if (!isContained(root, target)) {
    throw new Error("workspace writer path escaped the workspace root");
  }
}

function assertNoSymlink(pathValue: string): void {
  const stats = lstatSync(pathValue);
  if (stats.isSymbolicLink()) {
    throw new Error("workspace writer refused a symbolic link");
  }
}

function assertContainedParent(root: string, absolutePath: string): void {
  assertContained(root, absolutePath);
  const parent = dirname(absolutePath);
  const realParent = realpathSync(parent);
  if (!sameNativePath(parent, realParent)) {
    throw new Error("workspace writer refused a redirected parent directory");
  }
  assertContained(root, realParent);
}

// A short write can split a UTF-8 code point. Continue from the byte offset and only rename
// the temporary file when every byte has been written.
function writeComplete(fd: number, content: string): void {
  const bytes = Buffer.from(content, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("workspace writer could not complete the write");
    offset += written;
  }
}

function writeFileNoFollow(
  absolutePath: string,
  content: string,
  retention?: Retention<WorkspaceStat | undefined>,
  checkRoot?: () => void,
): void {
  const dir = dirname(absolutePath);
  const checkParent = directoryCheck(dir, checkRoot);
  checkParent();
  if (retention?.expected !== undefined) assertSnapshot(absolutePath, retention.expected);
  const temps = new DisposableStack();
  try {
    const write = prepareTemporary(
      absolutePath,
      content,
      checkParent,
      temps,
      randomUUID(),
      retention?.onCleanup,
    );
    if (retention === undefined) {
      if (existsSync(absolutePath)) assertNoSymlink(absolutePath);
      renameSync(write.path, absolutePath);
    } else publishWrite(absolutePath, write, retention, checkParent);
    fsyncDirectory(dir);
  } finally {
    temps.dispose();
  }
}

function temporaryPath(target: string, pid: number, token: string): string {
  return join(
    dirname(target),
    "." + basename(target) + ".keiko-write." + String(pid) + "." + token + ".tmp",
  );
}

function prepareTemporary(
  absolutePath: string,
  content: string,
  checkParent: () => void,
  temps: DisposableStack,
  token: string,
  report?: PatchCleanupReporter,
  journaled = false,
): PreparedWrite {
  const existingMode = existingFileMode(absolutePath);
  const path = temporaryPath(absolutePath, process.pid, token);
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_WRITE_FLAG,
    existingMode,
  );
  let identity: BigIntStats;
  let owned = true;
  const cleanup = (): void => {
    if (!owned) return;
    owned = false;
    if (existsSync(path))
      cleanTemp(path, identity, checkParent, report, journaled ? basename(path) : undefined);
  };
  try {
    identity = fstatSync(fd, { bigint: true });
    temps.defer(cleanup);
    writeComplete(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  checkParent();
  return {
    path,
    stat: checkedTemp(path, identity),
    content,
    cleanup,
    transferCleanup: (): void => {
      owned = false;
    },
  };
}

function assertTemporaryIdentity(stat: WorkspaceStat, identity: BigIntStats): void {
  if (
    !stat.isFile ||
    stat.isSymbolicLink ||
    stat.hardLinkCount !== 1 ||
    stat.fileIdentity !== `${String(identity.dev)}:${String(identity.ino)}`
  ) {
    throw new Error("workspace writer refused a changed temporary file");
  }
}

function checkedTemp(path: string, identity: BigIntStats): WorkspaceStat {
  const stat = nodeWorkspaceFs.stat(path);
  assertTemporaryIdentity(stat, identity);
  assertSnapshot(path, stat);
  return stat;
}

function cleanTemp(
  path: string,
  identity: BigIntStats,
  checkParent: () => void,
  report?: PatchCleanupReporter,
  reservedName?: string,
): void {
  let privateFile: WorkspaceStat | undefined;
  const verify = (): void => {
    checkParent();
    if (privateFile === undefined) privateFile = checkedTemp(path, identity);
    else assertSnapshot(path, privateFile);
  };
  try {
    unlinkRetained(path, verify);
  } catch (cause) {
    if (process.platform === "win32") {
      reportPendingTemporary(cause, report, reservedName);
      // A scanner can keep this one private name open. Preserve the publication error
      // only while that same single-link file remains. The patch also verifies its target.
      if (privateFile !== undefined) {
        try {
          verify();
          return;
        } catch (error) {
          throw new IncompleteWriteError("workspace writer lost its temporary file", {
            cause: error,
          });
        }
      }
    }
    throw new IncompleteWriteError("workspace writer could not clean up staging", { cause });
  }
}

function existingFileMode(absolutePath: string): number {
  try {
    const stats = lstatSync(absolutePath);
    if (stats.isSymbolicLink()) {
      throw new Error("workspace writer refused a symbolic link");
    }
    return stats.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0o666;
    }
    throw error;
  }
}

function fsyncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Not all filesystems allow directory fsync; the temp file itself is flushed above.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close only.
      }
    }
  }
}

function assertDirectoryIdentity(path: string, expected: WorkspaceStat): void {
  if (!isWorkspaceDirectoryIdentityCurrent(nodeWorkspaceFs, path, path, expected)) {
    throw new Error("workspace writer refused a changed directory");
  }
}

function directoryCheck(dir: string, checkRoot?: () => void): () => void {
  const parent = nodeWorkspaceFs.stat(dir);
  return (): void => {
    checkRoot?.();
    assertDirectoryIdentity(dir, parent);
  };
}

function assertSnapshot(path: string, expected: WorkspaceStat): void {
  if (!isWorkspacePathSnapshotCurrent(nodeWorkspaceFs, path, path, expected)) {
    throw new Error("workspace writer refused a changed file");
  }
}

// Adding or removing a name changes ctime and the link count. All other identity and content
// metadata must still match. The full snapshot is checked again after each link transition.
function linkedSnapshot(path: string, expected: WorkspaceStat, links: number): WorkspaceStat {
  const stat = nodeWorkspaceFs.stat(path);
  const linked = {
    ...expected,
    hardLinkCount: links,
    ctimeMs: stat.ctimeMs,
    ctimeNs: stat.ctimeNs,
  };
  assertSnapshot(path, linked);
  return linked;
}

interface PreparedWrite {
  readonly path: string;
  readonly stat: WorkspaceStat;
  readonly content: string;
  /** A Windows replacement keeps its flushed file open until publication is verified. */
  readonly pin?: number;
  readonly transferCleanup?: () => void;
  readonly cleanup?: () => void;
}

function assertKnownAlias(path: string, expected: WorkspaceStat, alias: string): void {
  if (expected.hardLinkCount !== 2 || dirname(path) !== dirname(alias) || path === alias)
    throw new Error("workspace writer refused an unproven alias");
  assertSnapshot(path, expected);
  assertSnapshot(alias, expected);
}

// Metadata alone can miss an in-place edit on filesystems with coarse timestamps.
function assertBytes(
  path: string,
  expected: WorkspaceStat,
  content: string,
  knownAlias?: string,
): WorkspaceStat {
  if (knownAlias !== undefined) assertKnownAlias(path, expected, knownAlias);
  const bytes = Buffer.from(content, "utf8");
  const read = nodeWorkspaceFs.readFileUtf8WithinRootSameDescriptor?.(
    dirname(path),
    path,
    bytes.length,
    knownAlias === undefined ? "reject" : "allow",
    "complete",
  );
  if (read?.bytes?.equals(bytes) !== true || read.stat.fileIdentity !== expected.fileIdentity)
    throw new Error("workspace writer refused changed bytes");
  return read.stat;
}

// A Windows rename can change timestamps. The live handle keeps the intended file identity
// allocated. Bind the new name to this file and its exact bytes before taking the undo snapshot.
function publishedSnapshot(
  target: string,
  write: PreparedWrite,
  checkParent: () => void,
): WorkspaceStat {
  if (write.pin === undefined) return linkedSnapshot(target, write.stat, 1);
  checkParent();
  const published = assertBytes(target, write.stat, write.content);
  assertTemporaryIdentity(published, fstatSync(write.pin, { bigint: true }));
  checkParent();
  assertSnapshot(target, published);
  return published;
}

type PinnedWrite = PreparedWrite & { readonly pin: number };

// Use the same one-step replacement for a Windows edit and its rollback. A successful
// byte count alone does not establish that the flushed file contains the intended text.
function replaceExisting(
  target: string,
  expected: WorkspaceStat,
  write: PreparedWrite,
  checkParent: () => void,
): void {
  if (write.pin !== undefined) {
    checkParent();
    assertBytes(write.path, write.stat, write.content);
    checkParent();
  }
  assertSnapshot(write.path, write.stat);
  assertSnapshot(target, expected);
  renameSync(write.path, target);
}

function publicationUndo(
  target: string,
  write: PreparedWrite,
  checkParent: () => void,
): (original?: PinnedWrite) => void {
  const published = publishedSnapshot(target, write, checkParent);
  return (original): void => {
    checkParent();
    assertSnapshot(target, published);
    assertBytes(target, published, write.content);
    if (original !== undefined) {
      replaceExisting(target, published, original, checkParent);
      publishedSnapshot(target, original, checkParent);
    } else {
      checkParent();
      assertSnapshot(target, published);
      unlinkSync(target);
    }
    fsyncDirectory(dirname(target));
  };
}

// A permission refusal or name collision says nothing about filesystem support.
function linkWhenSupported(source: string, target: string): boolean {
  try {
    linkSync(source, target);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOTSUP" || error.code === "EOPNOTSUPP" || error.code === "ENOSYS")
    )
      return false;
    throw error;
  }
}

function releaseReservation(
  target: string,
  reservation: WorkspaceStat | undefined,
  checkParent: () => void,
): void {
  try {
    checkParent();
    if (reservation?.size !== 0) throw new Error("workspace writer lost its reservation");
    assertSnapshot(target, reservation);
    unlinkSync(target);
  } catch (cause) {
    throw new IncompleteWriteError("workspace writer could not release its reservation", { cause });
  }
}

// Node rename may replace a destination. Claim an absent name exclusively, close the handle
// before rename for Windows, then check our reservation again. Leave changed names untouched.
function renameIntoVacancy(
  source: PreparedWrite,
  target: string,
  checkParent: () => void,
): WorkspaceStat {
  if (dirname(source.path) !== dirname(target))
    throw new Error("workspace writer refused a different directory");
  checkParent();
  assertSnapshot(source.path, source.stat);
  assertBytes(source.path, source.stat, source.content);
  checkParent();
  const fd = openSync(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_WRITE_FLAG,
    0o600,
  );
  let reservation: WorkspaceStat | undefined;
  try {
    try {
      checkParent();
      reservation = checkedTemp(target, fstatSync(fd, { bigint: true }));
    } finally {
      closeSync(fd);
    }
    if (reservation.size !== 0) throw new Error("workspace writer refused a changed reservation");
    assertSnapshot(source.path, source.stat);
    checkParent();
    assertSnapshot(target, reservation);
    renameSync(source.path, target);
  } catch (error) {
    releaseReservation(target, reservation, checkParent);
    throw error;
  }
  try {
    checkParent();
    const moved = linkedSnapshot(target, source.stat, 1);
    assertBytes(target, moved, source.content);
    assertSnapshot(target, moved);
    return moved;
  } catch (cause) {
    throw new IncompleteWriteError("workspace writer lost the renamed file", { cause });
  }
}

function withPinnedWrite(
  write: PreparedWrite,
  checkParent: () => void,
  publish: (pinned: PinnedWrite) => void,
): void {
  checkParent();
  assertSnapshot(write.path, write.stat);
  const pin = openSync(write.path, constants.O_RDONLY | NOFOLLOW_WRITE_FLAG);
  try {
    assertTemporaryIdentity(write.stat, fstatSync(pin, { bigint: true }));
    checkParent();
    assertSnapshot(write.path, write.stat);
    publish({ ...write, pin });
  } finally {
    closeSync(pin);
  }
}

function retainedCreation(
  target: string,
  write: PreparedWrite,
  checkParent: () => void,
  linked: WorkspaceStat,
): RetainedChange {
  const verify = (): void => {
    checkParent();
    assertBytes(target, linked, write.content, write.path);
    checkParent();
    assertKnownAlias(target, linked, write.path);
  };
  try {
    unlinkRetained(write.path, verify);
  } catch (cause) {
    // The canonical name already has the exact flushed creation. Its alias belongs to
    // the journal. Withdrawal after a later failure still requires the live pair.
    verify();
    write.transferCleanup?.();
    let pending = true;
    return {
      pendingCreation: () => (pending ? { name: basename(write.path), cause } : undefined),
      discard(): void {
        throw cause;
      },
      restore(): void {
        unlinkRetained(target, verify);
        const file = linkedSnapshot(write.path, linked, 1);
        unlinkRetained(write.path, () => {
          checkParent();
          assertBytes(write.path, file, write.content);
          checkParent();
          assertSnapshot(write.path, file);
        });
        pending = false;
      },
    };
  }
  return { restore: publicationUndo(target, write, checkParent) };
}

function publishWrite(
  target: string,
  write: PreparedWrite,
  retention: Retention<WorkspaceStat | undefined>,
  checkParent: () => void,
): void {
  if (retention.expected !== undefined) {
    const source = { ...retention, expected: retention.expected };
    if (process.platform === "win32") {
      withPinnedWrite(write, checkParent, (pinned) => {
        retainOriginal(target, source, checkParent, pinned);
      });
    } else retainOriginal(target, source, checkParent, write);
    return;
  }
  // An absent pre-image grants creation only.
  if (!linkWhenSupported(write.path, target)) {
    renameIntoVacancy(write, target, checkParent);
    retention.retain({
      renameFallback: true,
      restore: publicationUndo(target, write, checkParent),
    });
    return;
  }
  try {
    checkParent();
    const linked = linkedSnapshot(write.path, write.stat, 2);
    assertSnapshot(target, linked);
    if (retention.reservedCreation) {
      retention.retain(retainedCreation(target, write, checkParent, linked));
      return;
    }
    unlinkSync(write.path);
    retention.retain({ restore: publicationUndo(target, write, checkParent) });
  } catch (cause) {
    throw new IncompleteWriteError("workspace writer could not bind publication", { cause });
  }
}

// Register the moved original before publishing its replacement. A refused second rename
// then follows the normal rollback path, including a refusal to reclaim another writer's name.
function retainByRename(
  original: PreparedWrite,
  token: string,
  checkParent: () => void,
  retain: Retention["retain"],
  replacement?: PreparedWrite,
): void {
  const target = original.path;
  const staged = stagingPath(dirname(target), token);
  const moved = renameIntoVacancy(original, staged, checkParent);
  let undo: (() => void) | undefined = undefined;
  const change = retainedOriginal(target, token, moved, checkParent, () => undo?.(), {
    content: original.content,
    by: "rename",
  });
  retain(change);
  if (replacement === undefined) return;
  renameIntoVacancy(replacement, target, checkParent);
  undo = publicationUndo(target, replacement, checkParent);
}

// An existing Windows handle without delete sharing could prevent removing every hard link.
// Probe without freeing the original name. A later sharing conflict can still refuse publication.
function probeWindowsSharing(
  target: string,
  expected: WorkspaceStat,
  original: string | undefined,
  checkParent: () => void,
): void {
  if (original === undefined)
    throw new Error("workspace writer requires the original bytes on Windows");
  assertBytes(target, expected, original);
  checkParent();
  assertSnapshot(target, expected);
  renameSync(target, target);
  checkParent();
  assertSnapshot(target, expected);
}

// Keep the original file, including its access controls, under an exclusive same-directory name.
function canRetainOriginal(expected: WorkspaceStat): boolean {
  return expected.isFile && !expected.isSymbolicLink && expected.hardLinkCount === 1;
}

function retainOriginal(
  target: string,
  { expected, retain, original, reservedToken }: Retention,
  checkParent: () => void,
  replacement?: PreparedWrite,
): void {
  checkParent();
  if (!canRetainOriginal(expected)) {
    throw new Error("workspace writer refused an unsafe removal");
  }
  assertSnapshot(target, expected);
  const token = reservedToken ?? randomUUID();
  const staged = stagingPath(dirname(target), token);
  const windows = process.platform === "win32";
  if (windows) probeWindowsSharing(target, expected, original, checkParent);
  if (!linkWhenSupported(target, staged)) {
    if (windows && replacement !== undefined)
      throw new Error("workspace writer requires a hard link for Windows replacement");
    if (original === undefined)
      throw new Error("workspace writer requires the original bytes for rename");
    retainByRename(
      { path: target, stat: expected, content: original },
      token,
      checkParent,
      (change): void => {
        retain({ ...change, renameFallback: true });
      },
      replacement,
    );
    return;
  }
  finishLinkedOriginal(
    target,
    token,
    { expected, retain, original: windows ? original : undefined },
    checkParent,
    replacement,
  );
}

function windowsSharingRefusal(error: unknown): boolean {
  return (
    process.platform === "win32" &&
    error instanceof Error &&
    "code" in error &&
    (error.code === "EBUSY" || error.code === "EPERM")
  );
}

// Only an unlink refusal may trigger the one retry. Reprove ownership before each attempt.
function unlinkRetained(staged: string, verify: () => void): void {
  verify();
  try {
    unlinkSync(staged);
  } catch (error) {
    if (!windowsSharingRefusal(error)) throw error;
    verify();
    unlinkSync(staged);
  }
}

function stagingVerifier(
  target: string,
  staged: string,
  { expected, original }: Retention,
  checkParent: () => void,
): () => void {
  let linked: WorkspaceStat | undefined;
  return (): void => {
    checkParent();
    linked ??= linkedSnapshot(staged, expected, 2);
    if (original !== undefined) {
      assertBytes(target, linked, original, staged);
      checkParent();
      assertSnapshot(target, linked);
    }
    assertSnapshot(staged, linked);
  };
}

function undoStaging(
  target: string,
  token: string,
  retention: Retention,
  checkParent: () => void,
): void {
  try {
    checkParent();
    const { expected, retain, original } = retention;
    const staged = stagingPath(dirname(target), token);
    const verify = stagingVerifier(target, staged, retention, checkParent);
    try {
      unlinkRetained(staged, verify);
    } catch (cause) {
      if (original === undefined) throw cause;
      // A late editor may already have changed the bytes. A proven pair remains ours to
      // separate later, even though rollback can no longer certify an unchanged file.
      const receipt = (root: string): CommittedOriginal => {
        checkParent();
        const canonical = realpathSync.native(root);
        return {
          token,
          scope: aliasScope(canonical, target),
          identityDigest: aliasIdentity(canonical, target, staged, expected),
          contentDigest: sha256Hex(original),
        };
      };
      retain({
        verificationOnly: true,
        pendingAlias: () => ({ cause, receipt }),
        restore(): void {
          if (!windowsSharingRefusal(cause)) throw cause;
          verify();
        },
      });
      return;
    }
    // Staging changes ctime even if publication failed. Verify the intact original at rollback.
    const untouched = linkedSnapshot(target, expected, 1);
    retain({
      verificationOnly: true,
      restore(): void {
        checkParent();
        if (original !== undefined) assertBytes(target, untouched, original);
        assertSnapshot(target, untouched);
      },
    });
  } catch (cause) {
    throw new IncompleteWriteError("workspace writer could not undo staging", { cause });
  }
}

// A replacing rename can report EPERM for several reasons. Re-probe the intact target so the
// caller can name a sharing lock only when Windows refused that exact original's own name.
function targetSharingRefusal(
  error: unknown,
  target: string,
  staged: string,
  expected: WorkspaceStat,
  checkParent: () => void,
): unknown {
  if (!windowsSharingRefusal(error)) return error;
  checkParent();
  assertSnapshot(target, linkedSnapshot(staged, expected, 2));
  try {
    renameSync(target, target);
  } catch (error_) {
    if (error_ instanceof Error && "code" in error_ && error_.code === "EBUSY") return error_;
  }
  return error;
}

function finishLinkedOriginal(
  target: string,
  token: string,
  retention: Retention,
  checkParent: () => void,
  replacement?: PreparedWrite,
): void {
  const { expected, retain, original } = retention;
  const staged = stagingPath(dirname(target), token);
  try {
    checkParent();
    const linked = linkedSnapshot(staged, expected, 2);
    if (replacement === undefined) {
      assertSnapshot(target, linked);
      unlinkSync(target);
    } else replaceExisting(target, linked, replacement, checkParent);
  } catch (error) {
    try {
      throw replacement === undefined
        ? error
        : targetSharingRefusal(error, target, staged, expected, checkParent);
    } finally {
      // A changed target can invalidate the sharing probe itself.
      undoStaging(target, token, retention, checkParent);
    }
  }
  try {
    checkParent();
    const undo =
      replacement === undefined ? undefined : publicationUndo(target, replacement, checkParent);
    retain(
      retainedOriginal(
        target,
        token,
        linkedSnapshot(staged, expected, 1),
        checkParent,
        undo,
        original === undefined ? undefined : { content: original, by: "windows-link" },
      ),
    );
  } catch (cause) {
    throw new IncompleteWriteError("workspace writer lost the staged file", { cause });
  }
}

function sameIdentity(file: WorkspaceStat, expected: WorkspaceStat): boolean {
  return file.fileIdentity === expected.fileIdentity && file.birthtimeNs === expected.birthtimeNs;
}

function keptOriginal(
  target: string,
  staged: string,
  expected: WorkspaceStat,
  checkParent: () => void,
): ReturnType<NonNullable<RetainedChange["kept"]>> {
  checkParent();
  const file = stagedSnapshot(staged);
  // A late save may have changed it, and it is still the person's content. Another identity is a
  // file that somebody else put there. Only the target itself proves that the original is back;
  // a further link elsewhere does not.
  if (file?.isFile !== true || !sameIdentity(file, expected)) return undefined;
  const current = stagedSnapshot(target);
  return { path: staged, restored: current !== undefined && sameIdentity(current, expected) };
}

function retainedOriginal(
  target: string,
  token: string,
  expected: WorkspaceStat,
  checkParent: () => void,
  undo?: (original?: PinnedWrite) => void,
  source?: { readonly content: string; readonly by: "windows-link" | "rename" },
): RetainedChange {
  const staged = stagingPath(dirname(target), token);
  const checkOriginal = (): void => {
    checkParent();
    if (source !== undefined) assertBytes(staged, expected, source.content);
    assertSnapshot(staged, expected);
  };
  let pending: PendingAlias | undefined;
  const retain = (change: RetainedChange): void => {
    pending = change.pendingAlias?.();
    change.restore();
  };
  const file = (content: string): PreparedWrite => ({ path: staged, stat: expected, content });
  return {
    pendingAlias: () => pending,
    discard(): void {
      unlinkRetained(staged, checkOriginal);
      fsyncDirectory(dirname(target));
    },
    staging(): StagedOriginal {
      checkParent();
      return { token, identityDigest: originalIdentity(staged, expected) };
    },
    kept: () => keptOriginal(target, staged, expected, checkParent),
    restore(): void {
      checkOriginal();
      if (source?.by === "windows-link" && undo !== undefined) {
        withPinnedWrite(file(source.content), checkParent, undo);
        return;
      }
      undo?.();
      checkParent();
      assertSnapshot(staged, expected);
      if (source?.by === "rename") {
        renameIntoVacancy(file(source.content), target, checkParent);
        fsyncDirectory(dirname(target));
        return;
      }
      const vacancy = { expected, original: source?.content, retain };
      restoreVacantName(target, token, vacancy, checkParent);
    },
  };
}

// A deletion grants restoration only to a still-vacant name. Keep the retained original
// available for human recovery if another writer has taken that name.
function restoreVacantName(
  target: string,
  token: string,
  retention: Retention,
  checkParent: () => void,
): void {
  const { expected, original } = retention;
  const staged = stagingPath(dirname(target), token);
  linkSync(staged, target);
  if (original !== undefined) {
    // Windows now has the same two names as a refused publication. Persist the proven
    // pair even if an external editor changed the bytes and restoration cannot be certified.
    undoStaging(target, token, retention, checkParent);
    return;
  }
  checkParent();
  const restored = linkedSnapshot(target, expected, 2);
  assertSnapshot(staged, restored);
  unlinkSync(staged);
  linkedSnapshot(target, expected, 1);
  fsyncDirectory(dirname(target));
}

function isStagingToken(token: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(token);
}

function stagingPath(dir: string, token: string): string {
  if (!isStagingToken(token)) throw new Error("workspace writer refused an invalid staging token");
  return join(dir, `.keiko-remove.${token}.tmp`);
}

// This scope is disjoint from committed cleanup, even for a root-level target. A read or
// edit supplies the already-authorized exact target. Only the private restart locator holds paths.
function aliasScope(root: string, target: string): string {
  return sha256Hex(JSON.stringify(["windows-staging-alias", root, target]));
}

function stableAliasId(file: WorkspaceStat): readonly string[] {
  if (!file.fileIdentity || !file.birthtimeNs)
    throw new Error("workspace alias identity unavailable");
  return [file.fileIdentity, file.birthtimeNs];
}

function aliasIdentity(
  root: string,
  target: string,
  staged: string,
  expected?: WorkspaceStat,
): string {
  assertContainedParent(root, target);
  const file = nodeWorkspaceFs.stat(target);
  if (!file.isFile || file.isSymbolicLink || sameNativePath(target, staged))
    throw new Error("workspace writer refused an invalid alias pair");
  if (
    expected !== undefined &&
    (file.fileIdentity !== expected.fileIdentity || file.birthtimeNs !== expected.birthtimeNs)
  )
    throw new Error("workspace writer refused a changed alias pair");
  assertKnownAlias(target, file, staged);
  return reservedIdentity(root, target, staged, file);
}

function reservedIdentity(
  root: string,
  target: string,
  staged: string,
  file: WorkspaceStat,
): string {
  assertContainedParent(root, target);
  const directory = dirname(target);
  const parent = nodeWorkspaceFs.stat(directory);
  const owner = nodeWorkspaceFs.stat(root);
  assertDirectoryIdentity(root, owner);
  assertDirectoryIdentity(directory, parent);
  // An external writer may have updated this very file through its open handle. Its latest
  // bytes belong to the user. Only the recorded second name can ever be removed here.
  return sha256Hex(
    JSON.stringify([
      root,
      stableAliasId(owner),
      directory,
      stableAliasId(parent),
      target,
      staged,
      stableAliasId(file),
    ]),
  );
}

function reservedName(item: WindowsPatchIntent): string | undefined {
  const { token, writePid, target } = item;
  if (!isStagingToken(token) || !Number.isSafeInteger(writePid) || writePid < 0) return undefined;
  if (writePid === 0) return basename(stagingPath(dirname(target), token));
  if (
    !basename(target) ||
    /[\\/:]/u.test(basename(target)) ||
    Array.from(basename(target)).some((c) => (c.codePointAt(0) ?? 0) < 32)
  )
    return undefined;
  return basename(temporaryPath(target, writePid, token));
}

function reservedPath(item: WindowsPatchIntent): string {
  const name = reservedName(item);
  if (!name) throw new Error("patch cleanup cannot validate the reserved name");
  const staged = join(dirname(item.target), name);
  if (sameNativePath(item.target, staged))
    throw new Error("patch cleanup refused the original name");
  return staged;
}

function readClaimedBytes(
  path: string,
  file: WorkspaceStat,
  expected: number,
): { stat: WorkspaceStat; content: string } {
  if (!file.isFile || file.isSymbolicLink || file.hardLinkCount !== 1 || file.size !== expected)
    throw new Error("patch cleanup refused a changed file");
  const read = nodeWorkspaceFs.readFileUtf8WithinRootSameDescriptor?.(
    dirname(path),
    path,
    expected,
    "reject",
    "complete",
  );
  if (
    read?.bytes?.equals(Buffer.from(read.rawText, "utf8")) !== true ||
    read.stat.fileIdentity !== file.fileIdentity
  )
    throw new Error("patch cleanup could not confirm the stored bytes");
  assertSnapshot(path, file);
  return { stat: read.stat, content: read.rawText };
}

// A process can end after it published an edit and before it committed the receipt of the old
// file. Where replacing this one file was the whole change, its own record still proves that: the
// name holds the very file Keiko prepared, with the prepared bytes. A change of several files is
// never decided this way, because the record cannot say whether the others were reached. Both files
// are read again immediately before the removal; every doubt keeps the old one.
function proveReplaced(item: WindowsPatchIntent, staged: string, file: WorkspaceStat): () => void {
  const verify = (): void => {
    const saved = readClaimedBytes(staged, file, item.byteCount);
    const target = stagedSnapshot(item.target);
    if (target === undefined || item.otherByteCount < 0) throw unproven();
    const published = readClaimedBytes(item.target, target, item.otherByteCount);
    if (pairDigest(file, saved.content, published, true) !== item.pairDigest) throw unproven();
    // Reading the new file takes time; a late save to the old one must still be seen.
    assertSnapshot(staged, file);
  };
  verify();
  return verify;
}

function unproven(): Error {
  return new Error("patch cleanup kept an original without a completed edit");
}

// A retained original is independently removable only after a committed edit, or after the sole
// replacement it belongs to is proven published. After a committed edit its counterpart may have
// been modified or deleted again by the person.
function proveSingle(
  item: WindowsPatchIntent,
  staged: string,
  file: WorkspaceStat,
  receipt: CommittedOriginal | undefined,
): () => void {
  if (item.writePid === 0 && receipt === undefined) return proveReplaced(item, staged, file);
  const saved = readClaimedBytes(staged, file, item.byteCount);
  if (
    item.writePid === 0 &&
    (receipt?.scope !== sha256Hex(JSON.stringify([item.root, dirname(item.target)])) ||
      originalIdentity(staged, file) !== receipt.identityDigest ||
      sha256Hex(saved.content) !== receipt.contentDigest)
  )
    throw new Error("patch cleanup kept an original without a completed edit");
  return (): void => {
    assertSnapshot(staged, file);
  };
}

function reservedNameBlocksTarget(item: WindowsPatchIntent): boolean {
  const target = stagedSnapshot(item.target);
  if (!target?.fileIdentity || (target.hardLinkCount ?? 0) < 2) return false;
  return stagedSnapshot(reservedPath(item))?.fileIdentity === target.fileIdentity;
}

function checkReservation(
  item: WindowsPatchIntent,
  staged: string,
  receipt: CommittedOriginal | undefined,
): () => void {
  const { root, target } = item;
  assertContainedParent(root, staged);
  const file = nodeWorkspaceFs.stat(staged);
  if (reservedIdentity(root, target, staged, file) !== item.identityDigest)
    throw new Error("patch cleanup could not match the recorded file");
  if (file.hardLinkCount === 2) {
    if (aliasIdentity(root, target, staged) !== item.identityDigest)
      throw new Error("patch cleanup could not match both names");
    return (): void => {
      assertKnownAlias(target, file, staged);
    };
  }
  return proveSingle(item, staged, file, receipt);
}

function inspectReservation(
  item: WindowsPatchIntent,
  valid: boolean,
  receipt: CommittedOriginal | undefined,
  current: (root: string, path: string) => boolean,
): "removed" | "absent" {
  const { root, target } = item;
  if (
    !valid ||
    root !== resolve(root) ||
    target !== resolve(target) ||
    !isContained(root, target) ||
    root === target ||
    aliasScope(root, target) !== item.scope
  )
    throw new Error("patch cleanup cannot validate a stored locator");
  const staged = reservedPath(item);
  const authorized = (): void => {
    if (!current(root, relative(root, target).split(sep).join("/")))
      throw new Error("patch cleanup no longer authorized");
    assertContainedParent(root, target);
  };
  authorized();
  if (stagedSnapshot(staged) === undefined) return "absent";
  unlinkRetained(staged, () => {
    const check = checkReservation(item, staged, receipt);
    authorized();
    check();
  });
  return "removed";
}

/** Startup or an ended run. The caller enforces the server's cleanup-only policy for the
 * proven root and target. No path or basename crosses the diagnostic port. */
export function resumeWindowsPatchCleanup(
  store: PatchCleanupStore,
  current: (root: string, relativePath: string) => boolean,
  report: PatchCleanupReporter,
  workspaceRoot?: string,
): void {
  if (process.platform !== "win32") return;
  recoverWindowsRecords(
    store,
    undefined,
    (item, valid, receipt) => inspectReservation(item, valid, receipt, current),
    // Named in the log only while the file is really there.
    (item) => {
      const name = reservedName(item);
      return name && existsSync(join(dirname(item.target), name)) ? name : undefined;
    },
    report,
    workspaceRoot,
  );
}

export function forgetAbsentReservations(
  records: readonly WindowsPatchIntent[],
  store: PatchCleanupStore,
): void {
  const cleared: string[] = [];
  for (const item of records) {
    assertContainedParent(item.root, item.target);
    if (stagedSnapshot(reservedPath(item)) === undefined) cleared.push(item.token);
  }
  if (cleared.length) store.forget(cleared);
}

export function resumeWindowsPatchAlias(
  root: string,
  relativePath: string,
  store: PatchCleanupStore,
  current: () => boolean,
  report: PatchCleanupReporter,
): string | undefined {
  if (
    isAbsolute(relativePath) ||
    relativePath.split(/[\\/]/u).some((part) => part === "" || part === "." || part === "..")
  )
    return;
  const target = resolve(root, relativePath);
  if (!isContained(root, target) || target === root) return;
  const scope = aliasScope(root, target);
  const allowed = (item: WindowsPatchIntent): boolean =>
    item.root === root && item.target === target && current();
  const inspect = (
    item: WindowsPatchIntent,
    valid: boolean,
    receipt: CommittedOriginal | undefined,
  ): "removed" | "absent" => inspectReservation(item, valid, receipt, () => allowed(item));
  const name = (item: WindowsPatchIntent): string | undefined =>
    allowed(item) ? reservedName(item) : undefined;
  const pending =
    process.platform === "win32"
      ? recoverWindowsRecords(
          store,
          scope,
          inspect,
          name,
          report,
          undefined,
          reservedNameBlocksTarget,
        )
      : undefined;
  resumeLegacyAlias(root, target, scope, store, current, report);
  return pending;
}

function resumeLegacyAlias(
  root: string,
  target: string,
  scope: string,
  store: PatchCleanupStore,
  current: () => boolean,
  report: PatchCleanupReporter,
): void {
  recoverPendingAlias(
    scope,
    store,
    (receipt) => {
      const staged = stagingPath(dirname(target), receipt.token);
      if (!current()) throw new Error("workspace alias cleanup no longer authorized");
      assertContainedParent(root, target);
      if (stagedSnapshot(staged) === undefined) return "absent";
      const verify = (): void => {
        if (!current() || aliasIdentity(root, target, staged) !== receipt.identityDigest)
          throw new Error("workspace writer could not prove the retained alias");
      };
      unlinkRetained(staged, verify);
      return "removed";
    },
    report,
  );
}

// Root and parent checks are repeated at removal. A reused pathname or inode alone cannot
// identify a committed original. Keep both nanosecond stamps, birth time, and the byte digest.
function originalIdentity(staged: string, file: WorkspaceStat): string {
  const parent = nodeWorkspaceFs.stat(dirname(staged));
  return sha256Hex(
    JSON.stringify([
      staged,
      parent.fileIdentity,
      parent.birthtimeNs,
      file.fileIdentity,
      file.birthtimeNs,
      file.ctimeNs,
      file.mtimeNs,
      file.size,
      file.hardLinkCount,
      file.isFile,
      file.isSymbolicLink,
    ]),
  );
}

function stagedSnapshot(staged: string): WorkspaceStat | undefined {
  try {
    return nodeWorkspaceFs.stat(staged);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function assertOriginalBytes(
  staged: string,
  file: WorkspaceStat,
  receipt: CommittedOriginal,
): void {
  const read = readClaimedBytes(staged, file, file.size);
  if (
    sha256Hex(read.content) !== receipt.contentDigest ||
    originalIdentity(staged, read.stat) !== receipt.identityDigest
  )
    throw new Error("workspace writer refused an edited original");
}

function discardCommittedOriginal(
  staged: string,
  receipt: CommittedOriginal,
  checkParent: () => void,
  requireEffect: () => void,
): "removed" | "absent" {
  checkParent();
  const file = stagedSnapshot(staged);
  if (file === undefined) return "absent";
  if (
    !file.isFile ||
    file.isSymbolicLink ||
    file.hardLinkCount !== 1 ||
    originalIdentity(staged, file) !== receipt.identityDigest
  )
    throw new Error("workspace writer refused a replaced original");
  assertOriginalBytes(staged, file, receipt);
  requireEffect();
  checkParent();
  assertSnapshot(staged, file);
  unlinkSync(staged);
  fsyncDirectory(dirname(staged));
  return "removed";
}

export const nodeWorkspaceWriter: WorkspaceWriter = {
  writeFileUtf8: (absolutePath, content, retention): void => {
    writeFileNoFollow(absolutePath, content, retention);
  },
  mkdirp: (absoluteDir: string): void => {
    mkdirSync(absoluteDir, { recursive: true });
  },
  remove: (absolutePath, retention): void => {
    if (retention === undefined) rmSync(absolutePath, { force: true });
    else retainOriginal(absolutePath, retention, directoryCheck(dirname(absolutePath)));
  },
  rename: (fromAbsolute: string, toAbsolute: string): void => {
    renameSync(fromAbsolute, toAbsolute);
  },
};

// Creates a missing directory segment, re-validating it is a real directory (not a symlink)
// both before and after creation to close the TOCTOU window against a concurrent replace.
function createMissingContainedDirectorySegment(
  current: string,
  causeError: unknown,
): WorkspaceStat | undefined {
  let owned = true;
  try {
    mkdirSync(current);
  } catch (mkdirError) {
    if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
    owned = false;
  }
  const created = nodeWorkspaceFs.stat(current);
  if (created.isSymbolicLink || !created.isDirectory) {
    throw new Error("workspace writer refused a non-directory path segment", {
      cause: causeError,
    });
  }
  return owned ? created : undefined;
}

// Ensures a single path segment under `root` exists as a real, contained directory, creating it
// if absent. Re-checked per segment because each `join` step is a fresh symlink/containment race.
function ensureContainedDirectorySegment(root: string, current: string): WorkspaceStat | undefined {
  assertContained(root, current);
  let created: WorkspaceStat | undefined;
  try {
    const stats = lstatSync(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("workspace writer refused a non-directory path segment");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    created = createMissingContainedDirectorySegment(current, error);
  }
  assertContained(root, realpathSync(current));
  return created;
}

function removeContained(
  root: string,
  rootIdentity: WorkspaceStat,
  path: string,
  retention?: Retention,
): void {
  assertContainedParent(root, path);
  if (retention === undefined) {
    assertNoSymlink(path);
    rmSync(path, { force: true });
    return;
  }
  const checkRoot = (): void => {
    assertDirectoryIdentity(root, rootIdentity);
  };
  retainOriginal(path, retention, directoryCheck(dirname(path), checkRoot));
}

type RetainDirectory = NonNullable<Parameters<WorkspaceWriter["mkdirp"]>[1]>;

function removeCreatedDirectory(
  root: string,
  rootIdentity: WorkspaceStat,
  path: string,
  identity: WorkspaceStat,
): void {
  try {
    assertDirectoryIdentity(root, rootIdentity);
    assertContainedParent(root, path);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return;
    assertDirectoryIdentity(path, identity);
    rmdirSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A vanished directory and a directory another writer populated need no further removal.
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
}

function ensureContainedDirectory(
  root: string,
  rootIdentity: WorkspaceStat,
  resolvedDir: string,
  retain: RetainDirectory | undefined,
): void {
  assertDirectoryIdentity(root, rootIdentity);
  assertContained(root, resolvedDir);
  const rel = relative(root, resolvedDir);
  if (rel === "") return;
  let current = root;
  for (const segment of rel.split(/[\\/]+/u).filter(Boolean)) {
    const path = join(current, segment);
    current = path;
    const identity = ensureContainedDirectorySegment(root, path);
    if (identity !== undefined && retain !== undefined) {
      retain(() => {
        removeCreatedDirectory(root, rootIdentity, path, identity);
      });
    }
  }
}

interface WindowsPlan {
  readonly absolute: string;
  readonly newContent: string | null;
  readonly original: string | undefined;
  readonly sourceStat: WorkspaceStat | undefined;
}

interface ReservedChange {
  readonly originalToken?: string | undefined;
  readonly write?: PreparedWrite | undefined;
  readonly checkParent: () => void;
}

function pairDigest(
  file: WorkspaceStat,
  bytes: string,
  other?: { stat: WorkspaceStat; content?: string },
  sole = false,
): string {
  return sha256Hex(
    JSON.stringify([
      file.fileIdentity,
      sha256Hex(bytes),
      other?.stat.fileIdentity,
      other?.content !== undefined ? sha256Hex(other.content) : null,
      // Says that replacing this one file was the whole change. Omitted otherwise.
      ...(sole ? ["sole-replacement"] : []),
    ]),
  );
}

function patchIntent(
  root: string,
  target: string,
  file: PreparedWrite,
  other: PreparedWrite | undefined,
  token: string,
  writePid: number,
  sole = false,
): WindowsPatchIntent {
  const staged =
    writePid === 0 ? stagingPath(dirname(target), token) : temporaryPath(target, writePid, token);
  return {
    token,
    scope: aliasScope(root, target),
    root,
    target,
    writePid,
    identityDigest: reservedIdentity(root, target, staged, file.stat),
    pairDigest: pairDigest(
      file.stat,
      file.content,
      writePid === 0 || !other ? other : { stat: other.stat },
      sole,
    ),
    byteCount: file.stat.size,
    otherByteCount: other?.stat.size ?? -1,
  };
}

function prepareIntents(
  root: string,
  target: string,
  plan: WindowsPlan,
  checkParent: () => void,
  temps: DisposableStack,
  records: WindowsPatchIntent[],
  cleanup: { readonly report: PatchCleanupReporter | undefined; readonly onlyChange: boolean },
): ReservedChange {
  checkParent();
  let original: PreparedWrite | undefined;
  let write: PreparedWrite | undefined;
  const originalToken = plan.sourceStat === undefined ? undefined : randomUUID();
  const writeToken = randomUUID();
  if (plan.sourceStat !== undefined) {
    if (plan.original === undefined) throw new Error("patch staging requires original bytes");
    assertSnapshot(target, plan.sourceStat);
    original = { path: target, stat: plan.sourceStat, content: plan.original };
  }
  if (plan.newContent !== null)
    write = prepareTemporary(
      target,
      plan.newContent,
      checkParent,
      temps,
      writeToken,
      cleanup.report,
      true,
    );
  const sole = cleanup.onlyChange && write !== undefined;
  if (original && originalToken)
    records.push(patchIntent(root, target, original, write, originalToken, 0, sole));
  if (write) records.push(patchIntent(root, target, write, original, writeToken, process.pid));
  return { originalToken, write, checkParent };
}

interface ContainedWriter extends WorkspaceWriter {
  readonly prepareWindows: (
    plans: readonly WindowsPlan[],
    requireEffect: () => void,
    temps: DisposableStack,
    report?: PatchCleanupReporter,
    retainDirectory?: RetainDirectory,
  ) => readonly WindowsPatchIntent[];
}

function preparedWindowsWriter(
  root: string,
  rootIdentity: WorkspaceStat,
  resolveWorkspacePath: (absolute: string) => string,
): Pick<ContainedWriter, "prepareWindows" | "writeFileUtf8" | "remove"> {
  const reserved = new Map<string, ReservedChange>();
  let journaled = false;
  const lookup = (target: string): ReservedChange | undefined => {
    const prepared = reserved.get(target);
    if (journaled && !prepared) throw new Error("patch staging was not reserved");
    return prepared;
  };
  return {
    prepareWindows(
      plans,
      requireEffect,
      temps,
      report,
      retainDirectory,
    ): readonly WindowsPatchIntent[] {
      journaled = true;
      const records: WindowsPatchIntent[] = [];
      for (const plan of plans) {
        requireEffect();
        const target = resolveWorkspacePath(plan.absolute);
        assertDirectoryIdentity(root, rootIdentity);
        if (plan.newContent !== null)
          ensureContainedDirectory(root, rootIdentity, dirname(target), retainDirectory);
        requireEffect();
        assertContainedParent(root, target);
        const checkParent = directoryCheck(dirname(target), () => {
          assertDirectoryIdentity(root, rootIdentity);
        });
        const prepared = prepareIntents(root, target, plan, checkParent, temps, records, {
          report,
          onlyChange: plans.length === 1,
        });
        reserved.set(target, prepared);
      }
      return records;
    },
    ...containedMutations(root, rootIdentity, resolveWorkspacePath, lookup),
  };
}

function containedMutations(
  root: string,
  rootIdentity: WorkspaceStat,
  resolveWorkspacePath: (absolute: string) => string,
  lookup: (target: string) => ReservedChange | undefined,
): Pick<ContainedWriter, "writeFileUtf8" | "remove"> {
  return {
    writeFileUtf8: (absolutePath, content, retention): void => {
      const resolvedPath = resolveWorkspacePath(absolutePath);
      assertContainedParent(root, resolvedPath);
      const prepared = lookup(resolvedPath);
      if (prepared !== undefined) {
        if (!retention || content !== prepared.write?.content)
          throw new Error("patch staging does not match the plan");
        try {
          prepared.checkParent();
          assertSnapshot(prepared.write.path, prepared.write.stat);
          assertBytes(prepared.write.path, prepared.write.stat, content);
          prepared.checkParent();
          assertSnapshot(prepared.write.path, prepared.write.stat);
          publishWrite(
            resolvedPath,
            prepared.write,
            { ...retention, reservedToken: prepared.originalToken, reservedCreation: true },
            prepared.checkParent,
          );
        } finally {
          // The unpublished destination check must observe any change during cleanup.
          prepared.write.cleanup?.();
        }
        return;
      }
      writeFileNoFollow(resolvedPath, content, retention, () => {
        assertDirectoryIdentity(root, rootIdentity);
      });
    },
    remove: (absolutePath, retention): void => {
      const target = resolveWorkspacePath(absolutePath);
      const prepared = lookup(target);
      prepared?.checkParent();
      removeContained(
        root,
        rootIdentity,
        target,
        retention && { ...retention, reservedToken: prepared?.originalToken },
      );
    },
  };
}

export function createContainedNodeWorkspaceWriter(workspaceRoot: string): ContainedWriter {
  const lexicalRoot = resolve(workspaceRoot);
  const root = realpathSync.native(workspaceRoot);
  const rootIdentity = nodeWorkspaceFs.stat(root);

  function resolveWorkspacePath(absolutePath: string): string {
    const resolvedPath = resolve(absolutePath);
    if (isContained(root, resolvedPath)) {
      return resolvedPath;
    }
    if (!isContained(lexicalRoot, resolvedPath)) {
      throw new Error("workspace writer path escaped the workspace root");
    }
    return join(root, relative(lexicalRoot, resolvedPath));
  }

  return {
    ...preparedWindowsWriter(root, rootIdentity, resolveWorkspacePath),
    discardCommitted(absoluteDir, receipt, requireEffect): "removed" | "absent" {
      const dir = resolveWorkspacePath(absoluteDir);
      const staged = stagingPath(dir, receipt.token);
      assertContainedParent(root, staged);
      const checkParent = directoryCheck(dir, () => {
        assertDirectoryIdentity(root, rootIdentity);
      });
      return discardCommittedOriginal(staged, receipt, checkParent, requireEffect);
    },
    mkdirp: (absoluteDir, retain): void => {
      ensureContainedDirectory(root, rootIdentity, resolveWorkspacePath(absoluteDir), retain);
    },
    rename: (fromAbsolute: string, toAbsolute: string): void => {
      const from = resolveWorkspacePath(fromAbsolute);
      const to = resolveWorkspacePath(toAbsolute);
      assertContainedParent(root, from);
      assertContainedParent(root, to);
      assertNoSymlink(from);
      renameSync(from, to);
    },
  };
}
