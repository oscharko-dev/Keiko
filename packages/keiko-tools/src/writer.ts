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
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { sha256Hex } from "@oscharko-dev/keiko-security";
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

export interface RetainedChange {
  /** Staging changed the snapshot, but the original still occupies its name. */
  readonly verificationOnly?: true;
  readonly renameFallback?: true;
  readonly staging?: () => StagedOriginal;
  readonly restore: () => void;
  readonly discard?: () => void;
}

interface Retention<Source = WorkspaceStat> {
  readonly expected: Source;
  readonly original?: string | undefined;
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
  readonly mkdirp: (absoluteDir: string) => void;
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
  const existingMode = existingFileMode(absolutePath);
  const tempPath = join(
    dir,
    `.${basename(absolutePath)}.keiko-write.${String(process.pid)}.${randomUUID()}.tmp`,
  );
  const fd = openSync(
    tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_WRITE_FLAG,
    existingMode,
  );
  let identity: BigIntStats | undefined;
  try {
    try {
      identity = fstatSync(fd, { bigint: true });
      writeComplete(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    checkParent();
    const stat = checkedTemp(tempPath, identity);
    if (retention === undefined) {
      if (existsSync(absolutePath)) assertNoSymlink(absolutePath);
      renameSync(tempPath, absolutePath);
    } else {
      publishWrite(absolutePath, { path: tempPath, stat, content }, retention, checkParent);
    }
    fsyncDirectory(dir);
  } finally {
    if (identity !== undefined && existsSync(tempPath)) cleanTemp(tempPath, identity, checkParent);
  }
}

function checkedTemp(path: string, identity: BigIntStats): WorkspaceStat {
  const stat = nodeWorkspaceFs.stat(path);
  if (
    !stat.isFile ||
    stat.isSymbolicLink ||
    stat.hardLinkCount !== 1 ||
    stat.fileIdentity !== `${String(identity.dev)}:${String(identity.ino)}`
  ) {
    throw new Error("workspace writer refused a changed temporary file");
  }
  assertSnapshot(path, stat);
  return stat;
}

function cleanTemp(path: string, identity: BigIntStats, checkParent: () => void): void {
  try {
    checkParent();
    checkedTemp(path, identity);
    unlinkSync(path);
  } catch (cause) {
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
}

// Metadata alone can miss an in-place edit on filesystems with coarse timestamps.
function assertBytes(path: string, expected: WorkspaceStat, content: string): void {
  const bytes = Buffer.from(content, "utf8");
  const read = nodeWorkspaceFs.readFileUtf8WithinRootSameDescriptor?.(
    dirname(path),
    path,
    bytes.length,
    "reject",
    "complete",
  );
  if (read?.bytes?.equals(bytes) !== true || read.stat.fileIdentity !== expected.fileIdentity)
    throw new Error("workspace writer refused changed bytes");
}

function publicationUndo(
  target: string,
  write: PreparedWrite,
  checkParent: () => void,
): () => void {
  const published = linkedSnapshot(target, write.stat, 1);
  return (): void => {
    checkParent();
    assertSnapshot(target, published);
    assertBytes(target, published, write.content);
    checkParent();
    assertSnapshot(target, published);
    unlinkSync(target);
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

function publishWrite(
  target: string,
  write: PreparedWrite,
  retention: Retention<WorkspaceStat | undefined>,
  checkParent: () => void,
): void {
  if (retention.expected !== undefined) {
    retainOriginal(target, { ...retention, expected: retention.expected }, checkParent, write);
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
  const change = retainedOriginal(
    target,
    token,
    moved,
    checkParent,
    () => undo?.(),
    original.content,
  );
  retain(change);
  if (replacement === undefined) return;
  renameIntoVacancy(replacement, target, checkParent);
  undo = publicationUndo(target, replacement, checkParent);
}

// Keep the original file, including its access controls, under an exclusive same-directory name.
function retainOriginal(
  target: string,
  { expected, retain, original }: Retention,
  checkParent: () => void,
  replacement?: PreparedWrite,
): void {
  checkParent();
  if (!expected.isFile || expected.isSymbolicLink || expected.hardLinkCount !== 1) {
    throw new Error("workspace writer refused an unsafe removal");
  }
  assertSnapshot(target, expected);
  const token = randomUUID();
  const staged = stagingPath(dirname(target), token);
  // On Windows a handle without delete sharing can prevent removing every hard link
  // to the original. Stage by checked rename before creating any alias to a held file.
  const windows = process.platform === "win32";
  if (windows || !linkWhenSupported(target, staged)) {
    if (original === undefined)
      throw new Error("workspace writer requires the original bytes for rename");
    retainByRename(
      { path: target, stat: expected, content: original },
      token,
      checkParent,
      windows
        ? retain
        : (change): void => {
            retain({ ...change, renameFallback: true });
          },
      replacement,
    );
    return;
  }
  finishLinkedOriginal(target, token, { expected, retain }, checkParent, replacement);
}

function finishLinkedOriginal(
  target: string,
  token: string,
  { expected, retain }: Retention,
  checkParent: () => void,
  replacement?: PreparedWrite,
): void {
  const staged = stagingPath(dirname(target), token);
  try {
    checkParent();
    const linked = linkedSnapshot(staged, expected, 2);
    if (replacement !== undefined) assertSnapshot(replacement.path, replacement.stat);
    assertSnapshot(target, linked);
    if (replacement === undefined) unlinkSync(target);
    else renameSync(replacement.path, target);
  } catch (error) {
    try {
      checkParent();
      linkedSnapshot(staged, expected, 2);
      unlinkSync(staged);
      // A failed publication can still change ctime through staging. Record the
      // intact original and verify it again during rollback.
      const untouched = linkedSnapshot(target, expected, 1);
      retain({
        verificationOnly: true,
        restore(): void {
          checkParent();
          assertSnapshot(target, untouched);
        },
      });
    } catch (cause) {
      throw new IncompleteWriteError("workspace writer could not undo staging", { cause });
    }
    throw error;
  }
  try {
    checkParent();
    const undo =
      replacement === undefined ? undefined : publicationUndo(target, replacement, checkParent);
    retain(retainedOriginal(target, token, linkedSnapshot(staged, expected, 1), checkParent, undo));
  } catch (cause) {
    throw new IncompleteWriteError("workspace writer lost the staged file", { cause });
  }
}

function retainedOriginal(
  target: string,
  token: string,
  expected: WorkspaceStat,
  checkParent: () => void,
  undo?: () => void,
  renamedContent?: string,
): RetainedChange {
  const staged = stagingPath(dirname(target), token);
  const checkOriginal = (): void => {
    checkParent();
    if (renamedContent !== undefined) assertBytes(staged, expected, renamedContent);
    assertSnapshot(staged, expected);
  };
  const discard = (): void => {
    checkOriginal();
    unlinkSync(staged);
    fsyncDirectory(dirname(target));
  };
  return {
    discard,
    staging(): StagedOriginal {
      checkParent();
      return { token, identityDigest: originalIdentity(staged, expected) };
    },
    restore(): void {
      checkOriginal();
      undo?.();
      checkParent();
      assertSnapshot(staged, expected);
      if (renamedContent !== undefined) {
        renameIntoVacancy(
          { path: staged, stat: expected, content: renamedContent },
          target,
          checkParent,
        );
        fsyncDirectory(dirname(target));
        return;
      }
      // Never replace a file created by another writer. If the name is taken, keep the
      // retained original available for human recovery, as for any other failed restore.
      linkSync(staged, target);
      checkParent();
      const restored = linkedSnapshot(target, expected, 2);
      assertSnapshot(staged, restored);
      unlinkSync(staged);
      linkedSnapshot(target, expected, 1);
      fsyncDirectory(dirname(target));
    },
  };
}

function stagingPath(dir: string, token: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(token))
    throw new Error("workspace writer refused an invalid staging token");
  return join(dir, `.keiko-remove.${token}.tmp`);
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
  const read = nodeWorkspaceFs.readFileUtf8WithinRootSameDescriptor?.(
    dirname(staged),
    staged,
    file.size,
    "reject",
    "complete",
  );
  if (
    read?.bytes?.equals(Buffer.from(read.rawText, "utf8")) !== true ||
    sha256Hex(read.rawText) !== receipt.contentDigest ||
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
function createMissingContainedDirectorySegment(current: string, causeError: unknown): void {
  try {
    mkdirSync(current);
  } catch (mkdirError) {
    if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
  }
  const created = lstatSync(current);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error("workspace writer refused a non-directory path segment", {
      cause: causeError,
    });
  }
}

// Ensures a single path segment under `root` exists as a real, contained directory, creating it
// if absent. Re-checked per segment because each `join` step is a fresh symlink/containment race.
function ensureContainedDirectorySegment(root: string, current: string): void {
  assertContained(root, current);
  try {
    const stats = lstatSync(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("workspace writer refused a non-directory path segment");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    createMissingContainedDirectorySegment(current, error);
  }
  assertContained(root, realpathSync(current));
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

function ensureContainedDirectory(root: string, resolvedDir: string): void {
  assertContained(root, resolvedDir);
  const rel = relative(root, resolvedDir);
  if (rel === "") return;
  let current = root;
  for (const segment of rel.split(/[\\/]+/u).filter(Boolean)) {
    current = join(current, segment);
    ensureContainedDirectorySegment(root, current);
  }
}

export function createContainedNodeWorkspaceWriter(workspaceRoot: string): WorkspaceWriter {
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

  function mkdirpContained(absoluteDir: string): void {
    ensureContainedDirectory(root, resolveWorkspacePath(absoluteDir));
  }

  return {
    discardCommitted(absoluteDir, receipt, requireEffect): "removed" | "absent" {
      const dir = resolveWorkspacePath(absoluteDir);
      const staged = stagingPath(dir, receipt.token);
      assertContainedParent(root, staged);
      const checkParent = directoryCheck(dir, () => {
        assertDirectoryIdentity(root, rootIdentity);
      });
      return discardCommittedOriginal(staged, receipt, checkParent, requireEffect);
    },
    writeFileUtf8: (absolutePath, content, retention): void => {
      const resolvedPath = resolveWorkspacePath(absolutePath);
      assertContainedParent(root, resolvedPath);
      writeFileNoFollow(resolvedPath, content, retention, () => {
        assertDirectoryIdentity(root, rootIdentity);
      });
    },
    mkdirp: (absoluteDir: string): void => {
      mkdirpContained(absoluteDir);
    },
    remove: (absolutePath, retention): void => {
      removeContained(root, rootIdentity, resolveWorkspacePath(absolutePath), retention);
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
