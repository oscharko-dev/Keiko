// Why a start could not even keep its own records: the disk is full, or the folder may not be
// written to. Either one can stop a start at any of its steps, and each step used to name only
// itself ("failed to publish the UI process pid"). A failed start therefore tries the folders once,
// and says what the person can do about them.
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isStorageFullError } from "@oscharko-dev/keiko-security";
import type { LaunchFailureReason } from "./launch-failure-note.js";

export type BlockedStartFolder = Extract<
  LaunchFailureReason,
  "disk-full" | "data-folder-not-writable"
>;

const SENTENCES: Readonly<Record<BlockedStartFolder, string>> = {
  "disk-full":
    "The disk with your Keiko data is full, so Keiko can't start. Your chats and settings were not changed. Free some space and start Keiko again.",
  "data-folder-not-writable":
    "Keiko is not allowed to write to its data folder, so it can't start. Your chats and settings were not changed. Allow your account to write to that folder and start Keiko again.",
};

export function blockedStartFolderSentence(reason: BlockedStartFolder): string {
  return SENTENCES[reason];
}

/** A start writes at least this much: its records, its log and the first pages of its database. */
export const START_PROBE_BYTES = 64 * 1_024;

const DENIED: ReadonlySet<unknown> = new Set(["EACCES", "EPERM", "EROFS"]);

type WriteProbe = (path: string, bytes: Buffer) => void;

function writeProbe(path: string, bytes: Buffer): void {
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
}

function existingFolder(folder: string): string {
  const parent = dirname(folder);
  return existsSync(folder) || parent === folder ? folder : existingFolder(parent);
}

function reasonOf(error: unknown): BlockedStartFolder | undefined {
  if (isStorageFullError(error)) return "disk-full";
  return error instanceof Error && "code" in error && DENIED.has(error.code)
    ? "data-folder-not-writable"
    : undefined;
}

/**
 * Writing is tried, not asked for: no permission bit answers it on Windows, and a quota is no free
 * space. `undefined` when the folders take a write, or fail in a way that has no plain remedy.
 */
export function blockedStartFolder(
  folders: readonly string[],
  write: WriteProbe = writeProbe,
): BlockedStartFolder | undefined {
  for (const folder of new Set(folders.map(existingFolder))) {
    const path = join(folder, `.keiko-probe-${randomUUID().slice(0, 8)}`);
    try {
      write(path, Buffer.alloc(START_PROBE_BYTES));
    } catch (error) {
      const reason = reasonOf(error);
      if (reason !== undefined) return reason;
    } finally {
      rmSync(path, { force: true });
    }
  }
  return undefined;
}
