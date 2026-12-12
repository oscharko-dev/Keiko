// One bounded read of a small owner-private file (#4673): opened once without following a link,
// accepted only as a regular single-link file that the current account alone controls, bounded
// before any byte is allocated, and checked for growth after it was measured. The UI server and the
// CLI read Keiko's operator capability through this one reader.
import { Buffer } from "node:buffer";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { nullSecurityLogSink, type SecurityLogSink } from "./log-port.js";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerPrivateVerdict,
} from "./windows-owner-private.js";

export type OwnerPrivateFileRefusal =
  "link" | "not-regular" | "not-owner-private" | "too-large" | "read-failed";

/** The file exists but cannot be trusted as this account's own small private file. */
export class OwnerPrivateFileError extends Error {
  override readonly name = "OwnerPrivateFileError";
  constructor(readonly reason: OwnerPrivateFileRefusal) {
    super(`owner-private file refused (${reason})`);
  }
}

export interface OwnerPrivateFileReadOptions {
  readonly maxBytes: number;
  /** Receives the body-free event of a Windows inspection that could not run. */
  readonly securityLogSink?: SecurityLogSink | undefined;
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function openNoFollow(path: string): number | undefined {
  const nofollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const nonblock = (fsConstants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;
  try {
    // Without O_NOFOLLOW (Windows) the name itself is checked; the descriptor is verified below.
    if (nofollow === 0 && lstatSync(path).isSymbolicLink()) throw new OwnerPrivateFileError("link");
    return openSync(path, fsConstants.O_RDONLY | nofollow | nonblock);
  } catch (error) {
    if (error instanceof OwnerPrivateFileError) throw error;
    const code = errorCode(error);
    if (code === "ENOENT") return undefined;
    throw new OwnerPrivateFileError(code === "ELOOP" ? "link" : "read-failed");
  }
}

function assertWindowsOwnerPrivate(
  fd: number,
  path: string,
  options: OwnerPrivateFileReadOptions,
): void {
  const opened = fstatSync(fd, { bigint: true });
  const { principal, files } = inspectWindowsOwnerPrivateFiles([path], {
    securityLogSink: options.securityLogSink ?? nullSecurityLogSink(),
  });
  const facts = files[0];
  if (
    facts === undefined ||
    windowsOwnerPrivateVerdict(facts, principal, opened).kind !== "owner-private"
  )
    throw new OwnerPrivateFileError("not-owner-private");
}

function assertOwnerPrivate(
  fd: number,
  path: string,
  options: OwnerPrivateFileReadOptions,
): number {
  const stats = fstatSync(fd);
  if (!stats.isFile() || stats.nlink !== 1) throw new OwnerPrivateFileError("not-regular");
  if (process.platform === "win32") assertWindowsOwnerPrivate(fd, path, options);
  else if ((stats.mode & 0o077) !== 0 || stats.uid !== process.getuid?.())
    throw new OwnerPrivateFileError("not-owner-private");
  if (stats.size > options.maxBytes) throw new OwnerPrivateFileError("too-large");
  return stats.size;
}

function readMeasured(fd: number, size: number): string {
  // One byte past the measured size proves the file did not grow after it was measured.
  const bytes = Buffer.alloc(size + 1);
  let filled = 0;
  while (filled < bytes.byteLength) {
    const read = readSync(fd, bytes, filled, bytes.byteLength - filled, filled);
    if (read === 0) break;
    filled += read;
  }
  if (filled !== size) throw new OwnerPrivateFileError("read-failed");
  return bytes.subarray(0, filled).toString("utf8");
}

/** The text of the owner-private file at `path`, or `undefined` when there is none. */
export function readOwnerPrivateFile(
  path: string,
  options: OwnerPrivateFileReadOptions,
): string | undefined {
  const fd = openNoFollow(path);
  if (fd === undefined) return undefined;
  try {
    return readMeasured(fd, assertOwnerPrivate(fd, path, options));
  } catch (error) {
    if (error instanceof OwnerPrivateFileError) throw error;
    throw new OwnerPrivateFileError("read-failed");
  } finally {
    closeSync(fd);
  }
}
