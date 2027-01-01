import { stat, statfs } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import type { OpenCodeNativeEditChange } from "./opencodeNativeEditReview.js";

/**
 * OpenCode writes a file in place: it empties the file and then fills it (`writeFile` in the shipped
 * macOS and Windows runtime alike). On a full disk the second half fails and the file stays cut off.
 * Keiko cannot change how the runtime writes, so it lets an edit through only while the disk has
 * room for the whole new content beside the old one. For a recorded turn, Undo restores a file if
 * another program fills the disk between this look and the write.
 */

/** What a volume keeps free beside the edit, for its own bookkeeping (blocks, journal, directory). */
export const NATIVE_EDIT_ROOM_RESERVE_BYTES = 64 * 1_024;

export interface NativeEditToWrite {
  readonly resources: readonly string[];
  /** The size of the producer's diff: it carries every added line, so it bounds what is added. */
  readonly patchBytes?: number | undefined;
  readonly changes?: readonly OpenCodeNativeEditChange[] | undefined;
}

export interface NativeEditRoomLog {
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly correlationId: string;
}

/** The free bytes of the volume a folder is on; `undefined` when the volume does not say. */
export type FreeBytesOf = (folder: string) => Promise<number | undefined>;

async function freeBytesOf(folder: string): Promise<number | undefined> {
  const volume = await statfs(folder);
  // Some network and virtual volumes answer with zeros: that is no statement about their room.
  return volume.blocks === 0 ? undefined : volume.bavail * volume.bsize;
}

/** Whether the disk has room for the whole new content of every file the edit writes. */
export async function nativeEditHasRoom(
  edit: NativeEditToWrite,
  workspaceRoot: string,
  log: NativeEditRoomLog,
  freeBytes: FreeBytesOf = freeBytesOf,
): Promise<boolean> {
  const files = writtenFiles(edit, workspaceRoot);
  if (files.length === 0) return true;
  try {
    const sizes = await Promise.all(files.map(sizeOf));
    const needed = sizes.reduce((total, size) => total + size, edit.patchBytes ?? 0);
    const free = await Promise.all(
      files.map(async (file) => await freeBytes(await existingFolder(file))),
    );
    return free.every(
      (bytes) => bytes === undefined || bytes >= needed + NATIVE_EDIT_ROOM_RESERVE_BYTES,
    );
  } catch (error) {
    recordUnknownRoom(error, log);
    // The room is unknown, not missing: the edit goes on as it would without this look.
    return true;
  }
}

/** A deleted file needs no room; deleting one is how a full disk gets free again. */
function writtenFiles(edit: NativeEditToWrite, workspaceRoot: string): readonly string[] {
  const absolute = (file: string): string => resolve(workspaceRoot, file);
  const deleted = new Set(
    (edit.changes ?? [])
      .filter(({ status }) => status === "deleted")
      .map(({ file }) => absolute(file)),
  );
  // The resources also name where a moved file comes from: its whole content is written again.
  return [...new Set(edit.resources.map(absolute))].filter((file) => !deleted.has(file));
}

async function sizeOf(file: string): Promise<number> {
  return (await statIfPresent(file))?.size ?? 0;
}

async function existingFolder(file: string): Promise<string> {
  const folder = dirname(file);
  if (folder === file || (await statIfPresent(folder)) !== undefined) return folder;
  return await existingFolder(folder);
}

async function statIfPresent(path: string): Promise<{ readonly size: number } | undefined> {
  try {
    return await stat(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function recordUnknownRoom(
  error: unknown,
  { diagnostics, correlationId }: NativeEditRoomLog,
): void {
  emitServerDiagnostic(
    diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "coding-runtime.tool-bridge",
      source: "opencode-native-edit-room.free-space",
      error,
      summary: "native-edit-room-unknown",
      redact: () => "native-edit-room-unknown",
    }),
  );
}
