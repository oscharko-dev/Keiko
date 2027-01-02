import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { processServerLogSinkFor } from "./process-log-sink.js";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import { randomBytes } from "node:crypto";
import {
  inspectWindowsOwnerPrivateFiles,
  recordWindowsOwnerPrivateInspection,
  windowsOwnerPrivateVerdict,
  type WindowsOwnerPrivateFacts,
  type WindowsOwnerPrivateInspection,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  WINDOWS_ATOMIC_RENAME_BACKOFF_MS,
  WINDOWS_ATOMIC_RENAME_STATE_FILE_BACKOFF_MS,
} from "@oscharko-dev/keiko-security/fs-atomic-rename";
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
 *
 * That inspection starts a PowerShell and holds the server while it runs, so a positive answer is
 * kept for this process, for a minute at most and only while the file is the same one, unchanged
 * (`fileStamp`). A refusal and a missing answer are never kept.
 */
export const OWNER_PRIVATE_FILE_REFUSALS = [
  "not-regular-file",
  "not-owner-private",
  "too-large",
] as const;
export type OwnerPrivateFileRefusal = (typeof OWNER_PRIVATE_FILE_REFUSALS)[number];

/** A registry file Keiko refuses, with the closed reason; the message never quotes the file. */
export class OwnerPrivateFileRefused extends Error {
  public constructor(
    public readonly reason: OwnerPrivateFileRefusal,
    options?: ErrorOptions,
  ) {
    super(`owner-private-file-${reason}`, options);
    this.name = "OwnerPrivateFileRefused";
  }
}

// Which rule of the Windows check refused the file. The class name is all the Activity Log takes
// from it (`causeChain`), so the line names the rule and nothing of the file or the account.
class MalformedDescriptorRefusal extends Error {}
class ForeignOwnerRefusal extends Error {}
class NullDaclRefusal extends Error {}
class ForeignWriteRefusal extends Error {}
class ForeignAccessRefusal extends Error {}
class UnsupportedAceRefusal extends Error {}

type WindowsRefusedRule = Exclude<
  Extract<ReturnType<typeof windowsOwnerPrivateVerdict>, { readonly kind: "refused" }>["reason"],
  "not-regular-file" | "replaced" | "unavailable" | "not-directory"
>;

// A file verdict answers neither of the last two (unavailable facts are handled before it).
const WINDOWS_REFUSAL_CAUSES: Readonly<
  Record<WindowsRefusedRule, new () => Error> &
    Partial<Record<"unavailable" | "not-directory", new () => Error>>
> = {
  "malformed-descriptor": MalformedDescriptorRefusal,
  "foreign-owner": ForeignOwnerRefusal,
  "null-dacl": NullDaclRefusal,
  "foreign-write": ForeignWriteRefusal,
  "foreign-access": ForeignAccessRefusal,
  "unsupported-ace": UnsupportedAceRefusal,
};

/**
 * `not-run`: the check gave no usable answer at all (it did not start, was too slow or broke off).
 * `inconclusive`: it answered, but could not inspect this file.
 */
export const OWNER_CHECK_GAPS = ["not-run", "inconclusive"] as const;
export type OwnerCheckGap = (typeof OWNER_CHECK_GAPS)[number];

/**
 * Refused because the check has no answer for the file, not because it found the file open to others.
 * Every reader refuses it like any other file; only `readModelMemoryFile` reads on.
 */
export class OwnerPrivateFileUnproven extends OwnerPrivateFileRefused {
  public constructor(public readonly gap: OwnerCheckGap) {
    super("not-owner-private");
    this.name = "OwnerPrivateFileUnproven";
  }
}

/** Refused because the name pointed to another file while it was checked: a new try may succeed. */
export class OwnerPrivateFileReplaced extends OwnerPrivateFileRefused {
  public constructor() {
    super("not-owner-private");
    this.name = "OwnerPrivateFileReplaced";
  }
}

/** A file that could not be read just now, after every try. Nothing is known about its content. */
export class ModelMemoryFileUnread extends Error {
  public constructor(cause: unknown) {
    super("model-memory-file-unread", { cause });
    this.name = "ModelMemoryFileUnread";
  }
}

/** A failed owner check says nothing about the stored entries. Keep the original diagnostic. */
export function isUnreadModelMemory(
  error: unknown,
): error is ModelMemoryFileUnread | OwnerPrivateFileRefused {
  return (
    error instanceof ModelMemoryFileUnread ||
    (error instanceof OwnerPrivateFileRefused && error.reason === "not-owner-private")
  );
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

export interface ModelMemoryBytes {
  readonly bytes: Buffer;
  /** Set when the owner check had no answer and the content is used without it. */
  readonly ownerCheck?: OwnerCheckGap | undefined;
}

// Each request can create a fresh choice reader. After a refusal, require a positive check of this
// name before accepting bytes again in this process, even if the next inspection cannot run.
const refusedModelFiles = new Set<string>();

/** Whether a model file of this process is refused for its permissions and still where it was. */
export function hasRefusedModelFile(): boolean {
  return [...refusedModelFiles].some((path) => existsSync(path));
}

/**
 * Called before a model file is written or withdrawn: what Keiko refuses to read it also never
 * overwrites or deletes. A refused file is moved aside under a new name, bytes and permissions
 * unchanged. A rename that fails stops the write.
 */
export function setRefusedModelFileAside(
  path: string,
  maxBytes: number,
  reportUnreadable: (error: unknown) => void,
): boolean {
  try {
    readModelMemoryFile(path, maxBytes, "request");
    return false;
  } catch (error) {
    reportUnreadable(error);
    // Refused now or earlier in this process; a file merely held by another program is not.
    if (!refusedModelFiles.has(path)) return false;
  }
  renameSync(path, `${path}.refused-${String(Date.now())}-${randomBytes(4).toString("hex")}`);
  refusedModelFiles.delete(path);
  return true;
}

/**
 * The files that remember a person's models, and no other file (ADR-0171 D2): the record of
 * activated models and the model chosen last on each surface. When the owner check has no answer, their content is
 * used without one, so a PC that refuses or delays PowerShell does not forget the models. They hold
 * digests only, and their readers accept nothing that does not match the configured models. A file
 * the check found not private stays refused.
 *
 * A file another program holds for a moment is read again; `start` may wait longer for it than a
 * request. One that stays unreadable throws `ModelMemoryFileUnread`.
 */
export function readModelMemoryFile(
  path: string,
  maxBytes: number,
  when: "start" | "request",
): ModelMemoryBytes | undefined {
  assertOwnerPrivateHostPath(path, process.platform);
  const waits =
    when === "start"
      ? WINDOWS_ATOMIC_RENAME_BACKOFF_MS
      : WINDOWS_ATOMIC_RENAME_STATE_FILE_BACKOFF_MS;
  let last: unknown;
  let replaced = false;
  for (const wait of waits) {
    pauseFor(wait);
    try {
      const record = readModelMemoryOnce(path, maxBytes);
      refusedModelFiles.delete(path);
      return record;
    } catch (error) {
      if (isFinalRefusal(error)) throw rememberRefusal(path, error);
      last = error;
      // Every such try starts a new inspection, so a name that keeps changing gets one more, not all.
      if (error instanceof OwnerPrivateFileReplaced) {
        if (replaced) break;
        replaced = true;
      }
    }
  }
  rememberRefusal(path, last);
  throw new ModelMemoryFileUnread(last);
}

/** Notes a file refused by the owner check, or one this account may not open. */
function rememberRefusal(path: string, error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const refused = isFinalRefusal(error) && isUnreadModelMemory(error);
  if (refused || code === "EACCES" || code === "EPERM") refusedModelFiles.add(path);
  return error;
}

/** A refusal that reading again cannot change; a file replaced meanwhile is worth another read. */
function isFinalRefusal(error: unknown): boolean {
  return error instanceof OwnerPrivateFileRefused && !(error instanceof OwnerPrivateFileReplaced);
}

function pauseFor(waitMs: number): void {
  if (waitMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
}

function readModelMemoryOnce(path: string, maxBytes: number): ModelMemoryBytes | undefined {
  let ownerCheck: OwnerCheckGap | undefined;
  const bytes = readChecked(path, maxBytes, (named) => {
    const check = ownerPrivateCheckFor([named]);
    return (descriptor, stat): void => {
      try {
        check(named)(descriptor, stat);
      } catch (error) {
        if (!(error instanceof OwnerPrivateFileUnproven)) throw error;
        if (refusedModelFiles.has(named))
          throw new OwnerPrivateFileRefused("not-owner-private", { cause: error });
        assertNamedFile(named, descriptor);
        ownerCheck = error.gap;
      }
    };
  });
  return bytes === undefined ? undefined : { bytes, ownerCheck };
}

// Without the inspection nothing binds the descriptor to the name, and Windows opens through a link:
// the opened file must still be the regular file at this path.
function assertNamedFile(path: string, descriptor: number): void {
  const named = lstatSync(path, { bigint: true });
  if (!named.isFile()) throw new OwnerPrivateFileRefused("not-regular-file");
  const opened = fstatSync(descriptor, { bigint: true });
  if (named.dev !== opened.dev || named.ino !== opened.ino) throw new OwnerPrivateFileReplaced();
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
  const check = ownerPrivateCheckFor(paths, options);
  return {
    read: (path, maxBytes): Buffer | undefined => {
      assertOwnerPrivateHostPath(path, platform);
      return readChecked(path, maxBytes, check);
    },
  };
}

function ownerPrivateCheckFor(
  paths: readonly string[],
  options: OwnerPrivateReaderOptions = {},
): (path: string) => OwnerPrivateCheck {
  return (options.platform ?? process.platform) === "win32"
    ? windowsCheck(paths, options.inspect ?? inspectWindowsOwnerPrivateFiles)
    : posixCheck;
}

function readChecked(
  path: string,
  maxBytes: number,
  check: (path: string) => OwnerPrivateCheck,
): Buffer | undefined {
  const probe = lstatSync(path, { throwIfNoEntry: false });
  if (probe === undefined) return undefined;
  if (!probe.isFile()) throw new OwnerPrivateFileRefused("not-regular-file");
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

// Bounds what the stamp cannot see: a change time set back by hand, or one a network share reports late.
export const PROVEN_FILE_KEPT_MS = 60_000;
const PROVEN_FILES_MAX = 4_096;

interface ProvenFile {
  readonly stamp: string;
  readonly inspectedAt: number;
}

type ProvenFiles = Map<string, ProvenFile>;

// Per inspector, so that an injected inspection never answers for another one.
const provenFiles = new WeakMap<typeof inspectWindowsOwnerPrivateFiles, ProvenFiles>();

function provenFilesOf(inspect: typeof inspectWindowsOwnerPrivateFiles): ProvenFiles {
  const kept = provenFiles.get(inspect);
  if (kept !== undefined) return kept;
  const created: ProvenFiles = new Map();
  provenFiles.set(inspect, created);
  return created;
}

// Another file at the path has another index. A write, a new security descriptor or a new link moves
// the change time. Without an index nothing names the file, and nothing is kept.
function fileStamp(stat: BigIntStats | undefined): string | undefined {
  if (stat === undefined || stat.ino === 0n) return undefined;
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size, stat.nlink].join(":");
}

function isProven(proven: ProvenFiles, path: string, stamp: string | undefined): boolean {
  const kept = proven.get(path);
  if (kept === undefined) return false;
  if (kept.stamp === stamp && performance.now() - kept.inspectedAt < PROVEN_FILE_KEPT_MS)
    return true;
  proven.delete(path);
  return false;
}

interface InspectedFiles {
  readonly answer: WindowsOwnerPrivateInspection;
  /** Taken before the inspection: a file changed since is judged again by the next read. */
  readonly stamps: readonly (string | undefined)[];
  readonly inspectedAt: number;
}

function inspectFiles(
  paths: readonly string[],
  inspect: typeof inspectWindowsOwnerPrivateFiles,
): InspectedFiles {
  const stamps = paths.map((path) =>
    fileStamp(lstatSync(path, { bigint: true, throwIfNoEntry: false })),
  );
  const inspectedAt = performance.now();
  return { answer: inspectOrRefuse(paths, inspect), stamps, inspectedAt };
}

function assertInspectedPrivate(
  facts: WindowsOwnerPrivateFacts,
  principal: WindowsOwnerPrivateInspection["principal"],
  opened: BigIntStats,
): void {
  if (facts.kind === "unavailable") throw new OwnerPrivateFileUnproven("inconclusive");
  const verdict = windowsOwnerPrivateVerdict(facts, principal, opened);
  if (verdict.kind === "owner-private") return;
  if (verdict.reason === "replaced") throw new OwnerPrivateFileReplaced();
  if (verdict.reason === "not-regular-file") throw new OwnerPrivateFileRefused("not-regular-file");
  const Rule = WINDOWS_REFUSAL_CAUSES[verdict.reason];
  throw new OwnerPrivateFileRefused(
    "not-owner-private",
    Rule === undefined ? undefined : { cause: new Rule() },
  );
}

function keep(
  proven: ProvenFiles,
  path: string,
  opened: BigIntStats,
  inspection: InspectedFiles,
  index: number,
): void {
  const stamp = inspection.stamps[index];
  if (stamp === undefined || stamp !== fileStamp(opened)) return;
  if (proven.size >= PROVEN_FILES_MAX) proven.clear();
  proven.set(path, { stamp, inspectedAt: inspection.inspectedAt });
}

function windowsCheck(
  paths: readonly string[],
  inspect: typeof inspectWindowsOwnerPrivateFiles,
): (path: string) => OwnerPrivateCheck {
  const existing = paths.filter(
    (path) =>
      isWindowsLocalDriveFilePath(path) && lstatSync(path, { throwIfNoEntry: false })?.isFile(),
  );
  const proven = provenFilesOf(inspect);
  let inspection: InspectedFiles | undefined;
  return (path) => (descriptor) => {
    const index = existing.indexOf(path);
    if (index < 0) throw new OwnerPrivateFileRefused("not-owner-private");
    if (isProven(proven, path, fileStamp(fstatSync(descriptor, { bigint: true })))) return;
    inspection ??= inspectFiles(existing, inspect);
    const facts = inspection.answer.files[index] ?? { kind: "unavailable" };
    const opened = fstatSync(descriptor, { bigint: true });
    assertInspectedPrivate(facts, inspection.answer.principal, opened);
    keep(proven, path, opened, inspection, index);
  };
}

// An inspection that cannot run at all proves nothing: every file is refused (owner decision), and
// only the files that remember models are then read without it (`readModelMemoryFile`).
function inspectOrRefuse(
  paths: readonly string[],
  inspect: typeof inspectWindowsOwnerPrivateFiles,
): WindowsOwnerPrivateInspection {
  const log = processServerLogSinkFor(UNKNOWN_CORRELATION_ID);
  const startedAt = performance.now();
  try {
    const inspection = inspect(paths, { securityLogSink: log });
    recordWindowsOwnerPrivateInspection(log, paths.length, performance.now() - startedAt);
    return inspection;
  } catch {
    // The inspection has already recorded why it could not run (security.windows-owner-private.refused).
    throw new OwnerPrivateFileUnproven("not-run");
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
