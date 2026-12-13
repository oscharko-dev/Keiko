// Atomic, private-permission JSON writer for local runtime files (keiko.config.json and siblings).
//
// Extracted from gateway-setup so the first-run setup writer and the one-time credential migration
// share ONE crash-safe write path (Issue #1320): a fresh temp file in the same directory is written
// with 0600, then renamed over the target so a reader never observes a partially written file. Every
// path segment is checked for symlinks first so a hostile symlink cannot redirect the write outside
// the intended private directory.

import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { processServerLogSinkFor } from "./process-log-sink.js";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { atomicPublishRename } from "@oscharko-dev/keiko-security/fs-atomic-rename";
import { protectWindowsOwnerPrivateFile } from "@oscharko-dev/keiko-security/windows-owner-private";

// The file is created empty and `protect` runs before the first byte is written, so its private
// content never exists under permissions the file merely inherited (#4673).
function writeDurableTextFile(
  path: string,
  content: string,
  mode: number,
  protect: (path: string) => void,
): void {
  closeSync(openSync(path, "wx", mode));
  protect(path);
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, content, 0, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function protectOwnerPrivate(path: string): void {
  if (process.platform === "win32") {
    // Mode bits mean nothing on Windows: give the file a protected owner-only DACL before it holds
    // anything, so it never inherits a profile or drive ACL that lets other accounts read or modify
    // it. A same-volume rename keeps the descriptor; a file that cannot be protected is not written.
    protectWindowsOwnerPrivateFile(path, {
      securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID),
    });
  } else {
    chmodSync(path, 0o600);
  }
}

function fsyncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems reject directory fsync. The temp file itself has still been flushed.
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

export function serializePrivateJson(raw: Record<string, unknown>): string {
  return `${JSON.stringify(raw, null, 2)}\n`;
}

/** The unique stem of one staging file: `<pid>.<base-36 time>.<uuid>`. */
export function privateJsonStagingStem(): string {
  return `${String(process.pid)}.${Date.now().toString(36)}.${randomUUID()}`;
}

/**
 * `tempName` names the staging file from a unique stem; a caller whose target is denied to
 * subprocesses by name keeps its staging file under the same name pattern, so the content is never
 * readable under an unmatched name, not even before the rename.
 */
export function savePrivateJson(
  path: string,
  raw: Record<string, unknown>,
  tempName: (unique: string) => string = (unique) => `.keiko-config.${unique}.tmp`,
): void {
  const resolvedPath = resolve(path);
  const dir = dirname(resolvedPath);
  assertNoSymlinkedPathSegments(resolvedPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoSymlinkedPathSegments(resolvedPath);
  if (process.platform !== "win32") {
    chmodSync(dir, 0o700);
  }
  const tempPath = join(dir, tempName(privateJsonStagingStem()));
  const stagingDir = dirname(tempPath);
  const ownStagingDir = stagingDir !== dir;
  if (ownStagingDir) createPrivateStagingDirectory(stagingDir, resolvedPath);
  try {
    writeDurableTextFile(tempPath, serializePrivateJson(raw), 0o600, protectOwnerPrivate);
    atomicPublishRename(tempPath, resolvedPath, { rename: renameSync });
    fsyncDirectory(dir);
  } finally {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
      if (ownStagingDir) rmdirSync(stagingDir);
    } catch {
      // Best-effort cleanup only; repair and uninstall own what an interrupted publication leaves.
    }
  }
}

/**
 * A staging directory that this one publication creates exclusively beside the target and makes
 * owner-only while it is still empty: on Windows its protected DACL is inherited by the staging
 * file created inside, so that file is owner-only from its creation. No other publisher shares or
 * re-protects it, so its protection never passes through a reset while a file is created (#4673).
 */
function createPrivateStagingDirectory(stagingDir: string, resolvedPath: string): void {
  if (dirname(stagingDir) !== dirname(resolvedPath)) {
    throw new Error("refusing a staging directory outside the target's directory");
  }
  mkdirSync(stagingDir, { mode: 0o700 });
  try {
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(stagingDir, {
        inheritToChildren: true,
        securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID),
      });
    } else {
      chmodSync(stagingDir, 0o700);
    }
  } catch (error) {
    rmdirSync(stagingDir);
    throw error;
  }
}

export function assertNoSymlinkedPathSegments(resolvedPath: string): void {
  let current = resolvedPath;
  while (current !== dirname(current)) {
    if (isSymlink(current)) {
      throw new Error("refusing to write gateway config through a symlinked path");
    }
    current = dirname(current);
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
