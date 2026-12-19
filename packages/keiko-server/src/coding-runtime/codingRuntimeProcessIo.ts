import { createHash, type Hash } from "node:crypto";
import { win32 } from "node:path";
import {
  RUNTIME_STARTUP_ERRNOS,
  RUNTIME_STARTUP_FS_OPERATIONS,
  RUNTIME_STARTUP_PATH_ROLES,
  type RuntimeStartupFailure,
  type RuntimeStartupFields,
  type RuntimeStartupFsOperation,
  type RuntimeStartupPathRole,
} from "../diagnostics-log.js";
import { isWindowsLocalDriveFilePath } from "../windowsHostPath.js";

export const CODING_RUNTIME_MAX_LINE_BYTES = 8 * 1024;
const CODING_RUNTIME_MAX_SUMMARY_BYTES = 1_073_741_824;
const CODING_RUNTIME_MAX_SUMMARY_LINES = 1_000_000;

export type CodingRuntimeProcessIoFailure = "callback-failed" | "line-oversized" | "utf8-invalid";
export type CodingRuntimeProcessIoResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: CodingRuntimeProcessIoFailure };

export interface CodingRuntimeLineParser {
  push(chunk: Buffer | string): CodingRuntimeProcessIoResult;
  finish(): CodingRuntimeProcessIoResult;
}

export interface CodingRuntimeLineParserOptions {
  readonly onLine: (line: string) => void;
  readonly maxLineBytes?: number | undefined;
}

export interface CodingRuntimeStderrSummary {
  readonly bytes: number;
  readonly lines: number;
  readonly truncated: boolean;
  readonly overflowed: boolean;
}

export interface CodingRuntimeStderrDrainer {
  push(chunk: Buffer | string): void;
  snapshot(): CodingRuntimeStderrSummary;
}

export interface CodingRuntimeStderrDrainerOptions {
  readonly maxBytes?: number | undefined;
  readonly maxLines?: number | undefined;
  readonly summaryIntervalBytes?: number | undefined;
  readonly onSummary?: ((summary: CodingRuntimeStderrSummary) => void) | undefined;
}

export interface CodingRuntimeStartupStderr {
  push(chunk: Buffer | string): void;
  finish(): StartupObservation;
}

export type WindowsStartupPaths = Readonly<
  Partial<Record<RuntimeStartupPathRole, string | undefined>>
>;

interface StartupObservation extends RuntimeStartupFields {
  readonly runtimeStartupFailure: RuntimeStartupFailure;
}

const STARTUP_STDERR_MAX_BYTES = 16 * 1024;
const STARTUP_STDERR_MAX_LINE_BYTES = 2 * 1024;

// OpenCode prints the fatal startup cause to stderr. Match only whole error prefixes with fixed
// system codes. Paths, error prose and stack frames never become evidence.
const STARTUP_FAILURE_MATCHERS: readonly [RegExp, RuntimeStartupFailure][] = [
  [
    /^\s*(?:SQLiteError|SqliteError|SqlError):\s+(?:unable to open database file|SQLITE_CANTOPEN)\b/u,
    "database-open-failed",
  ],
  [
    /^\s*(?:Error:\s+)?(?:listen|bind) (?:EACCES|EADDRINUSE|EADDRNOTAVAIL|EPERM)\b/u,
    "listener-unavailable",
  ],
  [/^\s*(?:Error:\s+)?Cannot find (?:module|package)\b/u, "module-load-failed"],
];

const FILESYSTEM_STARTUP_ERROR =
  /^\s*(?:Error:\s+)?(?:(?<denied>EACCES|EPERM): (?:permission denied|operation not permitted)|(?<missing>ENOENT): no such file or directory), (?<operation>[a-z]+)\b/u;

// Bun 1.4.4's SystemError formatter emits the path in single quotes and appends the
// destination with " -> " for two-path operations. It does not escape embedded quotes.
const FILESYSTEM_STARTUP_PATHS = /^ '([^'\r\n]+)'(?: -> '([^'\r\n]+)')?\s*$/u;

function windowsStartupPath(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  // Compare only a canonical drive-local spelling after the DOS extended prefix.
  const path = /^\\\\\?\\[A-Za-z]:\\/u.test(value) ? value.slice(4) : value;
  if (!isWindowsLocalDriveFilePath(path)) return undefined;
  const segments = path.slice(3).split(/[\\/]/u);
  if (segments.some((segment) => /[. ]$/u.test(segment) || /[*?"<>|\p{Cc}]/u.test(segment)))
    return undefined;
  const normalized = win32.normalize(path);
  return path === value || normalized === path ? normalized : undefined;
}

function startupPathMatches(
  root: string,
  candidate: string,
  role: RuntimeStartupPathRole,
): boolean {
  const relative = win32.relative(root, candidate);
  if (relative === "") return true;
  return (
    role !== "runtime-image" &&
    relative !== ".." &&
    !relative.startsWith("..\\") &&
    !win32.isAbsolute(relative)
  );
}

type StartupFilesystemPath = Pick<
  RuntimeStartupFields,
  "runtimeStartupPathRole" | "runtimeStartupPathDisposition"
>;

function startupFilesystemPath(
  value: string | undefined,
  paths: WindowsStartupPaths,
): StartupFilesystemPath {
  const candidate = windowsStartupPath(value);
  if (candidate === undefined) return { runtimeStartupPathDisposition: "unsupported-form" };
  const [role, overlap] = RUNTIME_STARTUP_PATH_ROLES.filter((role) => {
    const root = windowsStartupPath(paths[role]);
    return root !== undefined && startupPathMatches(root, candidate, role);
  });
  if (role === undefined) return { runtimeStartupPathDisposition: "outside-known-roots" };
  if (overlap !== undefined) return { runtimeStartupPathDisposition: "conflicting" };
  return { runtimeStartupPathRole: role };
}

function classifyStartupFilesystemError(
  line: string,
  paths?: WindowsStartupPaths,
): StartupObservation | undefined {
  const match = FILESYSTEM_STARTUP_ERROR.exec(line);
  if (match === null) return undefined;
  const operation = RUNTIME_STARTUP_FS_OPERATIONS.find(
    (value) => value === match.groups?.operation,
  );
  const reportedErrno = match.groups?.denied ?? match.groups?.missing;
  const runtimeStartupErrno = RUNTIME_STARTUP_ERRNOS.find((value) => value === reportedErrno);
  if (operation === undefined || runtimeStartupErrno === undefined) return undefined;
  if (runtimeStartupErrno === "ENOENT")
    return { runtimeStartupFailure: "filesystem-path-missing", runtimeStartupErrno };
  const denial: StartupObservation = {
    runtimeStartupFailure: "filesystem-access-denied",
    runtimeStartupErrno,
  };
  if (paths === undefined) return denial;

  return { ...denial, ...filesystemDenialDetails(line.slice(match[0].length), operation, paths) };
}

function filesystemDenialDetails(
  suffix: string,
  operation: RuntimeStartupFsOperation,
  paths: WindowsStartupPaths,
): Pick<RuntimeStartupFields, "runtimeStartupFsOperation"> & StartupFilesystemPath {
  const reportedPaths = FILESYSTEM_STARTUP_PATHS.exec(suffix);
  const syscall = { runtimeStartupFsOperation: operation };
  if (reportedPaths === null) {
    return suffix.trim() === "" ? { ...syscall, runtimeStartupPathDisposition: "omitted" } : {};
  }
  if (reportedPaths[2] !== undefined)
    return { ...syscall, runtimeStartupPathDisposition: "conflicting" };
  return { ...syscall, ...startupFilesystemPath(reportedPaths[1], paths) };
}

function classifyStartupLine(
  line: string,
  paths?: WindowsStartupPaths,
): StartupObservation | undefined {
  const failure = STARTUP_FAILURE_MATCHERS.find(([pattern]) => pattern.test(line))?.[1];
  return failure === undefined
    ? classifyStartupFilesystemError(line, paths)
    : { runtimeStartupFailure: failure };
}

function combineStartupObservations(
  previous: StartupObservation | undefined,
  next: StartupObservation,
): StartupObservation {
  if (previous === undefined) return next;
  if (previous.runtimeStartupFailure !== next.runtimeStartupFailure)
    return { runtimeStartupFailure: "multiple-startup-errors" };
  const common = {
    runtimeStartupFailure: previous.runtimeStartupFailure,
    runtimeStartupErrno:
      previous.runtimeStartupErrno === next.runtimeStartupErrno
        ? previous.runtimeStartupErrno
        : undefined,
  };
  if (previous.runtimeStartupFsOperation !== next.runtimeStartupFsOperation) return common;
  if (
    previous.runtimeStartupPathRole === next.runtimeStartupPathRole &&
    previous.runtimeStartupPathDisposition === next.runtimeStartupPathDisposition
  )
    return { ...previous, ...common };
  return {
    ...common,
    runtimeStartupFsOperation: previous.runtimeStartupFsOperation,
    runtimeStartupPathDisposition: "conflicting",
  };
}

/** The start failure a drained startup observation names, or `undefined` when it names none (#4774). */
export function startupFailureCode(
  observed: RuntimeStartupFields,
): "runtime-path-lookup-denied" | undefined {
  // The operation is recorded only for a Windows launch.
  return observed.runtimeStartupErrno === "EPERM" &&
    observed.runtimeStartupFsOperation === "realpath"
    ? "runtime-path-lookup-denied"
    : undefined;
}

/** Inspects a bounded startup prefix and keeps only closed observations. */
export function createCodingRuntimeStartupStderr(
  paths?: WindowsStartupPaths,
): CodingRuntimeStartupStderr {
  let inspectedBytes = 0;
  let incomplete = false;
  let observed: StartupObservation | undefined;
  const parser = createCodingRuntimeLineParser({
    maxLineBytes: STARTUP_STDERR_MAX_LINE_BYTES,
    onLine: (line) => {
      const observation = classifyStartupLine(line, paths);
      if (observation !== undefined) observed = combineStartupObservations(observed, observation);
    },
  });
  return {
    push(chunk): void {
      if (incomplete) return;
      const remaining = STARTUP_STDERR_MAX_BYTES - inspectedBytes;
      const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.slice(0, remaining));
      const prefix = input.subarray(0, remaining);
      inspectedBytes += prefix.length;
      const parsed = parser.push(prefix);
      incomplete = !parsed.ok || input.length > remaining || chunk.length > remaining;
    },
    finish(): StartupObservation {
      if (incomplete || !parser.finish().ok)
        return { runtimeStartupFailure: "startup-output-incomplete" };
      if (inspectedBytes === 0) return { runtimeStartupFailure: "no-startup-output" };
      return observed ?? { runtimeStartupFailure: "unclassified-startup-output" };
    },
  };
}

export interface CodingRuntimeProcessSummary {
  readonly byteCount: number;
  readonly lineCount: number;
  readonly sha256: string;
  readonly truncated: boolean;
}

export interface CodingRuntimeProcessSummaryAccumulator {
  readonly push: (chunk: Buffer | string) => void;
  readonly snapshot: () => CodingRuntimeProcessSummary;
}

/** Retains no process body: only saturating counts and an incremental SHA-256 digest. */
export function createCodingRuntimeProcessSummaryAccumulator(): CodingRuntimeProcessSummaryAccumulator {
  let byteCount = 0;
  let lineCount = 0;
  let truncated = false;
  const hash: Hash = createHash("sha256");
  return {
    push(chunk): void {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      hash.update(value);
      const bytes = saturatingCount(byteCount, value.length, CODING_RUNTIME_MAX_SUMMARY_BYTES);
      const lines = saturatingCount(
        lineCount,
        countNewlines(value),
        CODING_RUNTIME_MAX_SUMMARY_LINES,
      );
      byteCount = bytes.value;
      lineCount = lines.value;
      truncated ||= bytes.truncated || lines.truncated;
    },
    snapshot(): CodingRuntimeProcessSummary {
      return { byteCount, lineCount, sha256: hash.copy().digest("hex"), truncated };
    },
  };
}

const DEFAULT_STDERR_MAX_BYTES = 1024 * 1024;
const DEFAULT_STDERR_MAX_LINES = 16 * 1024;
const DEFAULT_STDERR_SUMMARY_INTERVAL_BYTES = 64 * 1024;

export function createCodingRuntimeLineParser(
  options: CodingRuntimeLineParserOptions,
): CodingRuntimeLineParser {
  return new BoundedLineParser(options.onLine, boundedLimit(options.maxLineBytes));
}

export function createCodingRuntimeStderrDrainer(
  options: CodingRuntimeStderrDrainerOptions = {},
): CodingRuntimeStderrDrainer {
  return new CountOnlyStderrDrainer(
    boundedLimit(options.maxBytes, DEFAULT_STDERR_MAX_BYTES),
    boundedLimit(options.maxLines, DEFAULT_STDERR_MAX_LINES),
    boundedLimit(options.summaryIntervalBytes, DEFAULT_STDERR_SUMMARY_INTERVAL_BYTES),
    options.onSummary,
  );
}

class BoundedLineParser implements CodingRuntimeLineParser {
  private partial = Buffer.alloc(0);
  private failure: CodingRuntimeProcessIoFailure | undefined;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly maxLineBytes: number,
  ) {}

  push(chunk: Buffer | string): CodingRuntimeProcessIoResult {
    if (this.failure !== undefined) return failed(this.failure);
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    let offset = 0;
    while (offset < input.length) {
      const newline = input.indexOf(0x0a, offset);
      if (newline < 0) return this.append(input.subarray(offset), false);
      const result = this.append(input.subarray(offset, newline), true);
      if (!result.ok) return result;
      offset = newline + 1;
    }
    return { ok: true };
  }

  finish(): CodingRuntimeProcessIoResult {
    if (this.failure !== undefined) return failed(this.failure);
    if (this.partial.length === 0) return { ok: true };
    return this.emitPartial();
  }

  private append(segment: Buffer, complete: boolean): CodingRuntimeProcessIoResult {
    const size = this.partial.length + segment.length;
    if (size > this.maxLineBytes) return this.reject("line-oversized");
    this.partial = size === 0 ? Buffer.alloc(0) : Buffer.concat([this.partial, segment], size);
    return complete ? this.emitPartial() : { ok: true };
  }

  private emitPartial(): CodingRuntimeProcessIoResult {
    const line = this.partial;
    this.partial = Buffer.alloc(0);
    const decoded = decodeUtf8(line.at(-1) === 0x0d ? line.subarray(0, -1) : line);
    if (decoded === undefined) return this.reject("utf8-invalid");
    try {
      this.onLine(decoded);
      return { ok: true };
    } catch {
      return this.reject("callback-failed");
    }
  }

  private reject(reason: CodingRuntimeProcessIoFailure): CodingRuntimeProcessIoResult {
    this.partial = Buffer.alloc(0);
    this.failure = reason;
    return failed(reason);
  }
}

class CountOnlyStderrDrainer implements CodingRuntimeStderrDrainer {
  private bytes = 0;
  private lines = 0;
  private truncated = false;
  private overflowed = false;
  private bytesSinceSummary = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly maxLines: number,
    private readonly summaryIntervalBytes: number,
    private readonly onSummary: ((summary: CodingRuntimeStderrSummary) => void) | undefined,
  ) {}

  push(chunk: Buffer | string): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, "utf8");
    const lines = countNewlines(chunk);
    this.bytes = this.addCount(this.bytes, bytes, this.maxBytes);
    this.lines = this.addCount(this.lines, lines, this.maxLines);
    this.bytesSinceSummary = Math.min(this.summaryIntervalBytes, this.bytesSinceSummary + bytes);
    if (this.bytesSinceSummary === this.summaryIntervalBytes) this.emitSummary();
  }

  snapshot(): CodingRuntimeStderrSummary {
    return {
      bytes: this.bytes,
      lines: this.lines,
      truncated: this.truncated,
      overflowed: this.overflowed,
    };
  }

  private addCount(current: number, increment: number, maximum: number): number {
    // KEIKO-0741: `<=` (was `<`) so a chunk that exactly fills the remaining budget is NOT marked
    // truncated -- it fits. saturatingCount()'s truncating test just below uses `>`, matching this
    // symmetric boundary. Overflow (`>`) still fires only when the chunk exceeds the budget.
    if (increment <= maximum - current) return current + increment;
    this.truncated = true;
    if (increment > maximum - current) this.overflowed = true;
    return maximum;
  }

  private emitSummary(): void {
    this.bytesSinceSummary = 0;
    try {
      this.onSummary?.(this.snapshot());
    } catch {
      // Diagnostics are advisory; retaining or replaying stderr would violate the drain boundary.
    }
  }
}

function boundedLimit(value: number | undefined, fallback = CODING_RUNTIME_MAX_LINE_BYTES): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1)
    throw new TypeError("process-io-limit-invalid");
  return resolved;
}

function decodeUtf8(value: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    return undefined;
  }
}

function failed(reason: CodingRuntimeProcessIoFailure): CodingRuntimeProcessIoResult {
  return { ok: false, reason };
}

function countNewlines(chunk: Buffer | string): number {
  let count = 0;
  for (const value of chunk) if (value === 0x0a || value === "\n") count += 1;
  return count;
}

function saturatingCount(
  current: number,
  increment: number,
  maximum: number,
): { readonly value: number; readonly truncated: boolean } {
  const available = maximum - current;
  return increment > available
    ? { value: maximum, truncated: true }
    : { value: current + increment, truncated: false };
}
