// Bounded reads of the small state artifacts kept by the CLI.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

export const MAX_SMALL_STATE_BYTES = 1 << 20;

/** Reads the measured bytes of an already checked descriptor and verifies EOF. */
export function readExactFileBytes(
  descriptor: number,
  size: number,
  message: string,
  checkDeadline?: () => void,
): Buffer {
  checkDeadline?.();
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < bytes.byteLength) {
    checkDeadline?.();
    const count = readSync(descriptor, bytes, offset, bytes.byteLength - offset, null);
    if (count === 0) throw new Error(message);
    offset += count;
  }
  checkDeadline?.();
  if (readSync(descriptor, Buffer.allocUnsafe(1), 0, 1, null) !== 0) throw new Error(message);
  return bytes;
}

/**
 * Reads a regular file of at most `maxBytes`, following links; `undefined` for anything else. The
 * limit holds on the opened file, and a pipe put in the file's place cannot hold the command.
 */
export function readBoundedRegularFile(path: string, maxBytes: number): string | undefined {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > maxBytes) return undefined;
    return readExactFileBytes(
      descriptor,
      opened.size,
      "file size changed during the read",
    ).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}

class StateFileReplaced extends Error {}

// A writer replaces these files by rename; a read that meets the rename starts over.
const REPLACED_READ_ATTEMPTS = 3;

/** Reads one measured regular file. Missing files are distinct from refused or unreadable ones. */
export function readSmallStateFile(
  path: string,
  byteLimit = MAX_SMALL_STATE_BYTES,
): string | undefined {
  const maxBytes = Math.min(byteLimit, MAX_SMALL_STATE_BYTES);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return readSmallStateFileOnce(path, maxBytes);
    } catch (error) {
      if (!(error instanceof StateFileReplaced) || attempt >= REPLACED_READ_ATTEMPTS) throw error;
    }
  }
}

function readSmallStateFileOnce(path: string, maxBytes: number): string | undefined {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (before === undefined) return undefined;
  if (!before.isFile() || before.size > maxBytes) {
    throw new Error("expected a small regular state file");
  }
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > maxBytes) {
      throw new Error("expected a small regular state file");
    }
    if (opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new StateFileReplaced("state file identity changed before the read");
    }
    return readExactFileBytes(
      descriptor,
      opened.size,
      "state file size changed during the read",
    ).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}
