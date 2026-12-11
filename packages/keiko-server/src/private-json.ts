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

function writeDurableTextFile(path: string, content: string, mode: number): void {
  const fd = openSync(path, "wx", mode);
  try {
    writeSync(fd, content, 0, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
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
  const tempPath = join(
    dir,
    tempName(`${String(process.pid)}.${Date.now().toString(36)}.${randomUUID()}`),
  );
  try {
    writeDurableTextFile(tempPath, serializePrivateJson(raw), 0o600);
    if (process.platform === "win32") {
      // Mode bits mean nothing on Windows: give the file a protected owner-only DACL before it is
      // published, so it never inherits a profile or drive ACL that lets other accounts modify it.
      // A same-volume rename keeps the descriptor; a file that cannot be protected is not written.
      protectWindowsOwnerPrivateFile(tempPath, {
        securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID),
      });
    } else {
      chmodSync(tempPath, 0o600);
    }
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
