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
  if (stagingDir !== dir) ensurePrivateStagingDirectory(stagingDir, resolvedPath);
  try {
    writeDurableTextFile(tempPath, serializePrivateJson(raw), 0o600, protectOwnerPrivate);
    atomicPublishRename(tempPath, resolvedPath, { rename: renameSync });
    fsyncDirectory(dir);
  } finally {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}

/**
 * A staging directory of its own, below the target's directory, made owner-only before any staging
 * file exists in it: on Windows its protected DACL is inherited by every file created inside, so a
 * staging file is owner-only from the moment it is created, not only once `protect` has run (#4673).
 */
function ensurePrivateStagingDirectory(stagingDir: string, resolvedPath: string): void {
  if (dirname(stagingDir) !== dirname(resolvedPath)) {
    throw new Error("refusing a staging directory outside the target's directory");
  }
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  assertNoSymlinkedPathSegments(stagingDir);
  if (!lstatSync(stagingDir).isDirectory()) {
    throw new Error("refusing a staging path that is not a directory");
  }
  if (process.platform === "win32") {
    protectWindowsOwnerPrivateFile(stagingDir, {
      inheritToChildren: true,
      securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID),
    });
  } else {
    chmodSync(stagingDir, 0o700);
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
