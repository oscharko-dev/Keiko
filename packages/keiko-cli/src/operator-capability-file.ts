// Reads the operator capability a running UI published for `keiko task-workspace` (#4673). The file
// sits in the state directory, so it is read as an owner-private, single-link regular file through
// one descriptor, bounded before any byte is allocated, and accepted only in its one schema.
import { Buffer } from "node:buffer";
import { closeSync, constants as fsConstants, fstatSync, readSync } from "node:fs";
import { join } from "node:path";
import {
  OPERATOR_CAPABILITY_FILE_MAX_BYTES,
  OPERATOR_CAPABILITY_SCHEMA_VERSION,
  operatorCapabilityFileName,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { assertRegularSingleLinkFile, openPidFileNoFollow } from "./state-paths.js";

const OPERATOR_CAPABILITY_TOKEN = /^[A-Za-z0-9_-]{43}$/u;

export type OperatorCapabilityCustodyReason =
  | "link"
  | "not-regular"
  | "not-owner-private"
  | "too-large"
  | "unsupported-version"
  | "malformed"
  | "read-failed";

/** The capability file exists but is not one this CLI may trust; the command stops. */
export class OperatorCapabilityCustodyError extends Error {
  override readonly name = "OperatorCapabilityCustodyError";
  constructor(readonly reason: OperatorCapabilityCustodyReason) {
    super(`operator capability file refused (${reason})`);
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function openCapabilityFile(path: string): number | undefined {
  try {
    return openPidFileNoFollow(path, fsConstants.O_RDONLY);
  } catch (error) {
    const code = errorCode(error);
    // An absent file is the ordinary case of a UI that published none.
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new OperatorCapabilityCustodyError("link");
    if (error instanceof Error && error.message.includes("symlinked"))
      throw new OperatorCapabilityCustodyError("link");
    throw new OperatorCapabilityCustodyError("read-failed");
  }
}

function assertCustody(fd: number, path: string): number {
  try {
    assertRegularSingleLinkFile(fd, path);
  } catch {
    throw new OperatorCapabilityCustodyError("not-regular");
  }
  const stats = fstatSync(fd);
  const uid = process.getuid?.();
  if (process.platform !== "win32" && ((stats.mode & 0o077) !== 0 || stats.uid !== uid))
    throw new OperatorCapabilityCustodyError("not-owner-private");
  if (stats.size > OPERATOR_CAPABILITY_FILE_MAX_BYTES)
    throw new OperatorCapabilityCustodyError("too-large");
  return stats.size;
}

function readBounded(fd: number, size: number): string {
  // One byte past the measured size proves the file did not grow after it was measured.
  const bytes = Buffer.alloc(size + 1);
  let filled = 0;
  while (filled < bytes.byteLength) {
    const read = readSync(fd, bytes, filled, bytes.byteLength - filled, filled);
    if (read === 0) break;
    filled += read;
  }
  if (filled !== size) throw new OperatorCapabilityCustodyError("read-failed");
  return bytes.subarray(0, filled).toString("utf8");
}

function parseCapability(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OperatorCapabilityCustodyError("malformed");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new OperatorCapabilityCustodyError("malformed");
  const record = parsed as { readonly schemaVersion?: unknown; readonly token?: unknown };
  if (record.schemaVersion !== OPERATOR_CAPABILITY_SCHEMA_VERSION)
    throw new OperatorCapabilityCustodyError("unsupported-version");
  if (typeof record.token !== "string" || !OPERATOR_CAPABILITY_TOKEN.test(record.token))
    throw new OperatorCapabilityCustodyError("malformed");
  return record.token;
}

/** The token the UI on `port` published in `stateDir`; none when that UI published none. */
export function readOperatorCapability(stateDir: string, port: number): string | undefined {
  const path = join(stateDir, operatorCapabilityFileName(port));
  const fd = openCapabilityFile(path);
  if (fd === undefined) return undefined;
  try {
    return parseCapability(readBounded(fd, assertCustody(fd, path)));
  } finally {
    closeSync(fd);
  }
}
