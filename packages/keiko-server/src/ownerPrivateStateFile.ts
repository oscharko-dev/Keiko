import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { processServerLogSinkFor } from "./process-log-sink.js";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import {
  inspectWindowsOwnerPrivateFiles,
  inspectWindowsOwnerPrivateFilesAsync,
  windowsOwnerPrivateVerdict,
  type WindowsOwnerPrivateFacts,
  type WindowsOwnerPrivateInspection,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import { isWindowsLocalDriveFilePath } from "./windowsHostPath.js";

/**
 * One reader for the operator's registries in Keiko's state directory (the MCP server registry,
 * the native plugin registry): a file owned by the user Keiko runs as and writable by nobody else,
 * opened without following a link and checked on the open descriptor, so the bytes read are the
 * bytes of the file that was checked. A missing file is `undefined`; a file Keiko cannot trust is a
 * closed refusal, never a partial read.
 *
 * POSIX answers "owner-private" from the descriptor's uid and mode. Windows has neither, so there
 * the answer comes from the file's security descriptor, inspected on a handle that does not follow
 * a reparse point and bound to this descriptor by volume serial and file index (#4068).
 */
export const OWNER_PRIVATE_FILE_REFUSALS = [
  "not-regular-file",
  "not-owner-private",
  "too-large",
] as const;
export type OwnerPrivateFileRefusal = (typeof OWNER_PRIVATE_FILE_REFUSALS)[number];

/** A registry file Keiko refuses, with the closed reason; the message never quotes the file. */
export class OwnerPrivateFileRefused extends Error {
  public constructor(public readonly reason: OwnerPrivateFileRefusal) {
    super(`owner-private-file-${reason}`);
    this.name = "OwnerPrivateFileRefused";
  }
}

/** Reads files named up front; on Windows all of them are inspected by one process. */
export interface OwnerPrivateReader {
  readonly read: (path: string, maxBytes: number) => Buffer | undefined;
}

export interface OwnerPrivateReaderOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly inspect?: typeof inspectWindowsOwnerPrivateFiles | undefined;
}

type OwnerPrivateCheck = (descriptor: number, stat: Stats) => void;

/** Refuses, with the closed reason, a host path Keiko must not touch on `platform` (#4068 W7). */
export function assertOwnerPrivateHostPath(path: string, platform: NodeJS.Platform): void {
  if (platform === "win32" && !isWindowsLocalDriveFilePath(path)) {
    throw new OwnerPrivateFileRefused("not-regular-file");
  }
}

export function readOwnerPrivateFile(path: string, maxBytes: number): Buffer | undefined {
  return ownerPrivateReaderFor([path]).read(path, maxBytes);
}

/** A cancellable Windows inspection for callers that can await the registry decision. */
export async function readOwnerPrivateFileAsync(
  path: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  signal.throwIfAborted();
  if (process.platform !== "win32") return readOwnerPrivateFile(path, maxBytes);
  assertOwnerPrivateHostPath(path, "win32");
  if (probeRegularFile(path) === undefined) return undefined;
  const inspection = await inspectWindowsOwnerPrivateFilesAsync(
    [path],
    { securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID) },
    signal,
  ).catch(() => {
    signal.throwIfAborted();
    throw new OwnerPrivateFileRefused("not-owner-private");
  });
  signal.throwIfAborted();
  return readChecked(path, maxBytes, () => (descriptor) => {
    requireWindowsOwnerPrivate(descriptor, inspection, inspection.files[0]);
  });
}

/**
 * A reader for `paths`. On Windows the existing ones are inspected by one process on first read,
 * and a path outside the set is refused rather than inspected late; POSIX checks each descriptor.
 */
export function ownerPrivateReaderFor(
  paths: readonly string[],
  options: OwnerPrivateReaderOptions = {},
): OwnerPrivateReader {
  const platform = options.platform ?? process.platform;
  const check =
    platform === "win32"
      ? windowsCheck(paths, options.inspect ?? inspectWindowsOwnerPrivateFiles)
      : posixCheck;
  return {
    read: (path, maxBytes): Buffer | undefined => {
      assertOwnerPrivateHostPath(path, platform);
      return readChecked(path, maxBytes, check);
    },
  };
}

function probeRegularFile(path: string): Stats | undefined {
  const probe = lstatSync(path, { throwIfNoEntry: false });
  if (probe === undefined) return undefined;
  if (!probe.isFile()) throw new OwnerPrivateFileRefused("not-regular-file");
  return probe;
}

function readChecked(
  path: string,
  maxBytes: number,
  check: (path: string) => OwnerPrivateCheck,
): Buffer | undefined {
  if (probeRegularFile(path) === undefined) return undefined;
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readCheckedDescriptor(descriptor, maxBytes, check(path));
  } finally {
    closeSync(descriptor);
  }
}

function posixCheck(): OwnerPrivateCheck {
  return (_descriptor, stat) => {
    const ownUid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
    if (stat.uid !== ownUid || (stat.mode & 0o022) !== 0)
      throw new OwnerPrivateFileRefused("not-owner-private");
  };
}

function windowsCheck(
  paths: readonly string[],
  inspect: typeof inspectWindowsOwnerPrivateFiles,
): (path: string) => OwnerPrivateCheck {
  const existing = paths.filter(
    (path) =>
      isWindowsLocalDriveFilePath(path) && lstatSync(path, { throwIfNoEntry: false })?.isFile(),
  );
  let inspection: WindowsOwnerPrivateInspection | undefined;
  return (path) => (descriptor) => {
    const index = existing.indexOf(path);
    if (index < 0) throw new OwnerPrivateFileRefused("not-owner-private");
    inspection ??= inspectOrRefuse(existing, inspect);
    requireWindowsOwnerPrivate(descriptor, inspection, inspection.files[index]);
  };
}

function requireWindowsOwnerPrivate(
  descriptor: number,
  inspection: WindowsOwnerPrivateInspection,
  facts: WindowsOwnerPrivateFacts | undefined,
): void {
  const opened = fstatSync(descriptor, { bigint: true });
  const verdict = windowsOwnerPrivateVerdict(
    facts ?? { kind: "unavailable" },
    inspection.principal,
    opened,
  );
  if (verdict.kind === "owner-private") return;
  throw new OwnerPrivateFileRefused(
    verdict.reason === "not-regular-file" ? "not-regular-file" : "not-owner-private",
  );
}

// An inspection that cannot run at all proves nothing: every file is refused (owner decision).
function inspectOrRefuse(
  paths: readonly string[],
  inspect: typeof inspectWindowsOwnerPrivateFiles,
): WindowsOwnerPrivateInspection {
  try {
    return inspect(paths, { securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID) });
  } catch {
    throw new OwnerPrivateFileRefused("not-owner-private");
  }
}

function readCheckedDescriptor(
  descriptor: number,
  maxBytes: number,
  ownerPrivate: OwnerPrivateCheck,
): Buffer {
  const stat = fstatSync(descriptor);
  if (!stat.isFile()) throw new OwnerPrivateFileRefused("not-regular-file");
  ownerPrivate(descriptor, stat);
  if (stat.size > maxBytes) throw new OwnerPrivateFileRefused("too-large");
  const buffer = Buffer.alloc(stat.size);
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(descriptor, buffer, offset, buffer.length - offset, null);
    if (count === 0) break;
    offset += count;
  }
  return buffer.subarray(0, offset);
}
