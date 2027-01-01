import { createHash } from "node:crypto";
import { lstatSync, opendirSync, realpathSync, type BigIntStats, type Dirent } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  nodeWorkspaceFs,
  readDespiteMembershipChurn,
  WorkspaceDescriptorReadError,
  type WorkspaceDescriptorUtf8Read,
} from "@oscharko-dev/keiko-workspace/internal/fs";

import { raceAbort } from "../abort-race.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { emitServerDiagnostic } from "../diagnostics-log.js";
import { isWindowsLocalDriveFilePath } from "../windowsHostPath.js";
import { errorCodeSuffix, type WindowsLaunchRefusal } from "./windowsProgramProbe.js";

import {
  resolveWithinWorkspace,
  isDenied,
  isRepositoryClaudeSkillPath,
} from "@oscharko-dev/keiko-workspace";

import {
  proveWorkspacePathAbsent,
  type WorkspacePathAbsence,
  type WorkspacePathLstat,
} from "./secureWorkspaceTextReadAbsence.js";
import {
  SECURE_WORKSPACE_TEXT_READ_MAX_BYTES,
  SECURE_WORKSPACE_TEXT_READ_MAX_PATH_BYTES,
  SECURE_WORKSPACE_TEXT_READ_MAX_ROOT_BYTES,
  decodeSecureWorkspaceReadResponse,
  decodeSecureWorkspaceText,
  encodeSecureWorkspaceReadRequest,
  encodeSecureWorkspaceSnapshotRequest,
  decodeSecureWorkspaceSnapshotResponse,
  encodeSecureWorkspaceNativeRequest,
  decodeSecureWorkspaceNativeResponse,
  decodeSecureWorkspaceNativeDirectory,
  encodeSecureWorkspaceNativeDirectory,
  SECURE_WORKSPACE_NATIVE_MAX_BYTES,
  SECURE_WORKSPACE_NATIVE_MAX_DIRECTORY_ENTRIES,
  SECURE_WORKSPACE_NATIVE_MAX_PATH_COMPONENTS,
  type SecureWorkspaceNativeFileInfo,
  type SecureWorkspaceNativeDirEntry,
  type SecureWorkspaceNativeRequest,
  type SecureWorkspaceNativeResponse,
  type SecureWorkspaceTextSnapshotInfo,
  type SecureWorkspaceReadClosedStatus,
  type SecureWorkspaceReadHelperResponse,
} from "./secureWorkspaceTextReadProtocol.js";
import {
  isValidSecureWorkspaceTextReadArtifact,
  resolveSecureWorkspaceReadArtifact,
  secureWorkspaceReadArtifactByteCap,
  secureWorkspaceReadTargetFor,
  type SecureWorkspaceTextReadArtifact,
  type SecureWorkspaceTextReadArtifactVerifier,
} from "./secureWorkspaceTextReadArtifact.js";
import {
  SECURE_WORKSPACE_TEXT_READ_MAX_LIVE,
  SECURE_WORKSPACE_TEXT_READ_TIMEOUT_MS,
  SecureWorkspaceReadProcessError,
  type SecureWorkspaceReadPlatform,
  type SecureWorkspaceTextReadProcessFactory,
} from "./secureWorkspaceTextReadProcess.js";
import { SOURCE_DIRECTORIES } from "./codingRuntimeRepositoryItemSanitizer.js";

/** Same bound as the native path component scope, sufficient for one complete ancestor load. */
export const SECURE_WORKSPACE_NATIVE_MAX_WAITERS = 64;

type SecureWorkspaceNativeOperation = SecureWorkspaceNativeRequest["operation"];

export type SecureWorkspaceTextReadFailure =
  | "unsupported-platform"
  | "workspace-unavailable"
  | "artifact-unverified"
  | "busy"
  | "cancelled"
  | "timeout"
  | "process-failed"
  | "protocol-invalid"
  | "denied"
  | "not-found"
  | "not-text"
  | "too-large"
  | "unstable";

export type SecureWorkspaceTextReadResult =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly reason: SecureWorkspaceTextReadFailure;
      /**
       * Set only when the native helper answered `access-denied`: the closed verdict of the server's
       * no-follow walk that decided between `not-found` and `denied` (`absent`, `exists`, `link`,
       * `not-directory`, `foreign-device`, `probe-failed`, `root-unusable`, `aborted`). It is how a
       * denial that was refined can be told apart in the log (#3873 review), and it never carries a
       * path or an error text. Absent for every other failure, which the walk never ran for.
       */
      readonly absence?: WorkspacePathAbsence;
    };

export type SecureWorkspaceTextSnapshotResult =
  | { readonly ok: true; readonly text: string; readonly info: SecureWorkspaceTextSnapshotInfo }
  | Extract<SecureWorkspaceTextReadResult, { readonly ok: false }>
  | { readonly ok: false; readonly reason: "snapshot-unavailable" };

export interface SecureWorkspaceTextReadRequest {
  /** Server-owned run identity; supplied by the run-scoped port, never the tool caller. */
  readonly runId?: string | undefined;
  readonly relativePath: string;
  readonly signal?: AbortSignal | undefined;
  /**
   * The one owner-approved exception to the always-on deny list a caller may name (#3903): the
   * coding runtime's repository-item admission reading `.claude/skills/<name>/SKILL.md` and listing
   * that directory (`isRepositoryClaudeSkillPath`). Every other caller leaves it absent; it never
   * covers any other path.
   */
  readonly denyListException?: "repository-claude-skill" | undefined;
}

/** The always-on deny list for one request, with the exception the request names, if any. */
function deniedFor(
  request: Pick<SecureWorkspaceTextReadRequest, "denyListException">,
  relativePath: string,
): boolean {
  if (!isDenied(relativePath)) return false;
  return !(
    request.denyListException === "repository-claude-skill" &&
    isRepositoryClaudeSkillPath(relativePath)
  );
}

export type SecureWorkspaceNativeIOFailure =
  | Extract<SecureWorkspaceTextReadResult, { readonly ok: false }>
  | { readonly ok: false; readonly reason: "native-io-unavailable" }
  | {
      readonly ok: false;
      readonly reason: "wrong-kind";
      readonly info: SecureWorkspaceNativeFileInfo;
    };

export type SecureWorkspaceNativeBytesResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly info: SecureWorkspaceNativeFileInfo }
  | SecureWorkspaceNativeIOFailure;
export type SecureWorkspaceNativeStatResult =
  | { readonly ok: true; readonly info: SecureWorkspaceNativeFileInfo }
  | SecureWorkspaceNativeIOFailure;
export type SecureWorkspaceNativeListResult =
  | {
      readonly ok: true;
      readonly entries: readonly SecureWorkspaceNativeDirEntry[];
      readonly info: SecureWorkspaceNativeFileInfo;
    }
  | SecureWorkspaceNativeIOFailure;
export interface SecureWorkspaceNativeIORequest extends SecureWorkspaceTextReadRequest {
  /** Additional veto from the same current parent owner; never grants authority. */
  readonly isCurrent?: (() => boolean) | undefined;
}
export interface SecureWorkspaceNativeBytesRequest extends SecureWorkspaceNativeIORequest {
  readonly range?: { readonly offset: number; readonly length: number };
}
/** Private, separately pinned IO primitives; no public model/IPC window or tool admission. */
export interface SecureWorkspaceNativeFileIO {
  readBytes(request: SecureWorkspaceNativeBytesRequest): Promise<SecureWorkspaceNativeBytesResult>;
  stat(request: SecureWorkspaceNativeIORequest): Promise<SecureWorkspaceNativeStatResult>;
  list(request: SecureWorkspaceNativeIORequest): Promise<SecureWorkspaceNativeListResult>;
}

type SecureWorkspaceDirectoryEntriesResult =
  | { readonly ok: true; readonly entries: readonly SecureWorkspaceNativeDirEntry[] }
  | { readonly ok: false; readonly reason: SecureWorkspaceNativeIOFailure["reason"] };

export type SecureWorkspaceDirectoryEntriesRead = (
  request: SecureWorkspaceNativeIORequest,
) => Promise<SecureWorkspaceDirectoryEntriesResult>;

const REPOSITORY_ITEM_DIRECTORIES: ReadonlySet<string> = new Set(
  Object.values(SOURCE_DIRECTORIES).flat(),
);

interface SecureWorkspaceRepositoryItemCandidates {
  readonly list: SecureWorkspaceDirectoryEntriesRead;
  readonly readText: SecureWorkspaceTextReadPort["readText"];
}

export interface SecureWorkspaceTextReadPort {
  readonly forRun?: (runId: string) => SecureWorkspaceTextReadPort;
  /**
   * Runs the reader's Windows start check ahead of the first read; reads nothing. While it is
   * pending, reads wait for it before they take a slot or their time limit starts.
   */
  readonly warmStartCheck?: (
    correlationId: string | undefined,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly nativeFileIO?: SecureWorkspaceNativeFileIO;
  /**
   * The entries of one folder, only for names that the person is told and that no run and no model
   * receives. Where the reader is unavailable or lists no folder (Windows), the server lists the
   * folder itself, under the checks of its other contained reads.
   */
  readonly listNames?: SecureWorkspaceNativeFileIO["list"];
  /** A verified Windows text reader for one repository Markdown scan. */
  readonly repositoryItemCandidates?: (
    signal: AbortSignal,
  ) => Promise<SecureWorkspaceRepositoryItemCandidates | undefined>;
  /**
   * The text of one workspace-relative file, or the closed reason it could not be read.
   *
   * `denied` is a path the always-on deny list refuses (answered whether or not it exists), a path
   * that is not a valid workspace-relative one, or one the secure read refused and that the server
   * could not prove absent: it exists, or a link, a file used as a directory, another device or an
   * unusable root is in the way. `not-found` means exactly one thing: a no-follow walk under the
   * live root proved the path absent after the helper refused it (F27, #3876). It is the precondition
   * of a file creation and of a rename target, and it never reaches past a link.
   */
  readText(request: SecureWorkspaceTextReadRequest): Promise<SecureWorkspaceTextReadResult>;
  /** Optional same-descriptor text facet. Capability is separately pinned on the helper identity. */
  readTextSnapshot?(
    request: SecureWorkspaceTextReadRequest,
  ): Promise<SecureWorkspaceTextSnapshotResult>;
}

export function workspaceReadForRun(
  port: SecureWorkspaceTextReadPort,
  runId: string,
): SecureWorkspaceTextReadPort {
  return port.forRun?.(runId) ?? port;
}

/**
 * The whole-file digest `keiko_workspace_read` reports and every hash-bound edit is checked
 * against (#3612): one formula, owned by the read port both the tool result and the replacement
 * materializer read through, so the two sides of a precondition cannot drift apart (#3873 review).
 */
export function secureWorkspaceTextDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The secure read answers only while the run's exact workspace is the one the port proves,
 * checked before AND after the read (#3873 review). `isRunWorkspace` is an additional check; a read
 * it refuses answers with the caller's closed `refusal`. One bracket for every run-scoped read
 * through the host port: the auxiliary ports and the repository-instructions loader.
 */
export function exactWorkspaceRead(
  source: SecureWorkspaceTextReadPort,
  isRunWorkspace: () => boolean,
  refusal: SecureWorkspaceTextReadFailure,
  runId?: string,
): SecureWorkspaceTextReadPort {
  const port = runId === undefined ? source : workspaceReadForRun(source, runId);
  const readSnapshot = port.readTextSnapshot?.bind(port);
  const nativeIO = port.nativeFileIO;
  const { listNames, repositoryItemCandidates } = port;
  return {
    ...(listNames === undefined
      ? {}
      : { listNames: exactListing(listNames.bind(port), isRunWorkspace, refusal) }),
    ...(repositoryItemCandidates === undefined
      ? {}
      : {
          repositoryItemCandidates: async (
            signal,
          ): Promise<SecureWorkspaceRepositoryItemCandidates | undefined> => {
            if (!isRunWorkspace()) return undefined;
            const source = await repositoryItemCandidates.call(port, signal);
            if (source === undefined || !isRunWorkspace()) return undefined;
            return {
              list: exactListing(source.list, isRunWorkspace, refusal),
              readText: exactTextRead(source.readText, isRunWorkspace, refusal),
            };
          },
        }),
    ...(nativeIO === undefined
      ? {}
      : { nativeFileIO: exactNativeFileIO(nativeIO, isRunWorkspace, refusal) }),
    readText: exactTextRead(port.readText.bind(port), isRunWorkspace, refusal),
    ...(readSnapshot === undefined
      ? {}
      : {
          readTextSnapshot: async (
            request: SecureWorkspaceTextReadRequest,
          ): Promise<SecureWorkspaceTextSnapshotResult> => {
            if (!isRunWorkspace()) return { ok: false, reason: refusal };
            const result = await readSnapshot(request);
            return isRunWorkspace() ? result : { ok: false, reason: refusal };
          },
        }),
  };
}

export interface SecureWorkspaceTextReadDeps {
  /** Workbench only. Verification failures and reader replies remain authoritative. */
  readonly allowContainedReadOnLaunchRefusal?: boolean | undefined;
  /** Re-proves the selected run's binding for every admitted read. */
  readonly resolveWorkspaceRoot: (
    runId: string | undefined,
  ) => string | undefined | Promise<string | undefined>;
  readonly artifact: SecureWorkspaceTextReadArtifact;
  readonly artifactVerifier: SecureWorkspaceTextReadArtifactVerifier;
  readonly processFactory: SecureWorkspaceTextReadProcessFactory;
  readonly platform?: SecureWorkspaceReadPlatform | undefined;
  /** Test seam for the absence walk's metadata probe; production uses `node:fs/promises` `lstat`. */
  readonly lstat?: WorkspacePathLstat | undefined;
}

export function createSecureWorkspaceTextReadPort(
  deps: SecureWorkspaceTextReadDeps,
): SecureWorkspaceTextReadPort {
  return new SecureWorkspaceTextReadPortImpl(deps);
}

const READER_UNAVAILABLE = {
  missing: "ReaderMissing",
  "policy-refused": "ReaderPolicyRefused",
  "launch-refused": "ReaderLaunchRefused",
  "probe-waiting": "ReaderProbeWaiting",
  "probe-mismatch": "ReaderProbeWrongReply",
  "probe-silent-exit": "ReaderProbeNoReply",
  "no-listing": "ReaderWithoutListing",
} as const;

type WindowsReaderFallback = WindowsLaunchRefusal | "launch-refused" | "probe-waiting";

interface ContainedTextInput {
  readonly root: string;
  readonly relativePath: string;
  readonly signal: AbortSignal;
  readonly runId: string | undefined;
  readonly unavailable: keyof typeof READER_UNAVAILABLE;
  readonly byteCap: number;
  readonly snapshot: boolean;
}

type ContainedTextResult =
  | Extract<SecureWorkspaceTextReadResult, { readonly ok: false }>
  | Extract<SecureWorkspaceTextSnapshotResult, { readonly ok: true }>;

type ContainedFileFailure = Extract<ContainedTextResult, { readonly ok: false }>;
type ContainedFileResult =
  | { readonly ok: true; readonly bytes: Buffer; readonly info: SecureWorkspaceTextSnapshotInfo }
  | ContainedFileFailure;

function recordContainedRead(
  input: Pick<ContainedTextInput, "runId" | "unavailable">,
  result: { readonly ok: boolean },
  operation: "TEXT" | "BYTES" | "STAT" | "LIST" = "TEXT",
  cause?: unknown,
): void {
  emitServerDiagnostic(undefined, {
    correlationId: correlationIdOrUnknown(input.runId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.workspace-read",
    source: "secure-workspace-text-read.contained",
    errorClass: READER_UNAVAILABLE[input.unavailable],
    message: "secure-read-contained",
    // The reply says no more than "denied"; a busy or unreadable file is told apart here.
    code: operation + (result.ok ? "_READ" : `_REFUSED${containedCauseSuffix(cause)}`),
    diagnosticOutcome: "routine",
  });
}

function containedCauseSuffix(cause: unknown): string {
  return cause instanceof WorkspaceDescriptorReadError
    ? `_${cause.reason.toUpperCase().replaceAll("-", "_")}`
    : errorCodeSuffix(cause);
}

function rootIdentity(root: string, target: string): string | undefined {
  if (
    !isAbsolute(root) ||
    resolve(root) !== root ||
    Buffer.from(root, "utf8").toString("utf8") !== root
  )
    return undefined;
  if (process.platform === "win32" && !isWindowsLocalDriveFilePath(target)) return undefined;
  // The native canonical name resolves mapped shares to their UNC spelling. Refuse any alias
  // before opening the file, including paths whose lexical spelling starts with a drive letter.
  if (nodeWorkspaceFs.realPath(root) !== root) return undefined;
  const stat = nodeWorkspaceFs.stat(root);
  if (!stat.isDirectory || stat.isSymbolicLink) return undefined;
  return stat.fileIdentity;
}

function acceptableDescriptor(stat: WorkspaceDescriptorUtf8Read["stat"], rootId: string): boolean {
  return (
    stat.isFile &&
    !stat.isSymbolicLink &&
    stat.hardLinkCount === 1 &&
    stat.fileIdentity?.split(":")[0] === rootId.split(":")[0]
  );
}

function descriptorResult(read: WorkspaceDescriptorUtf8Read, rootId: string): ContainedFileResult {
  const { bytes, stat, sizeBytes } = read;
  if (bytes === undefined || !acceptableDescriptor(stat, rootId))
    return { ok: false, reason: "denied" };
  const { mtimeMs } = stat;
  if (
    bytes.length !== sizeBytes ||
    sizeBytes !== stat.size ||
    mtimeMs === undefined ||
    !Number.isFinite(mtimeMs)
  )
    return { ok: false, reason: "unstable" };
  return { ok: true, bytes, info: Object.freeze({ type: "file", size: sizeBytes, mtimeMs }) };
}

function descriptorFailure(cause: unknown): Extract<ContainedTextResult, { readonly ok: false }> {
  if (cause instanceof WorkspaceDescriptorReadError) {
    if (cause.reason === "too-large") return { ok: false, reason: "too-large" };
    if (cause.reason === "changed" || cause.reason === "directory-membership-changed")
      return { ok: false, reason: "unstable" };
  }
  return { ok: false, reason: "denied" };
}

/**
 * Called only after the Workbench has admitted the run and its relative path. The no-follow
 * walk can establish absence for an edit. A positive read must also pass the workspace port's
 * independent parent lineage, canonical name, single-link and complete descriptor checks.
 */
async function readContainedDescriptor(
  input: Pick<ContainedTextInput, "root" | "relativePath" | "signal" | "byteCap">,
): Promise<ContainedFileResult> {
  const { root, relativePath, signal, byteCap } = input;
  const target = resolveWithinWorkspace(root, relativePath);
  const identity = rootIdentity(root, target);
  if (identity === undefined) return { ok: false, reason: "workspace-unavailable" };
  const absence = await proveWorkspacePathAbsent({ root, relativePath, signal });
  if (signal.aborted) return { ok: false, reason: "cancelled" };
  if (rootIdentity(root, target) !== identity)
    return { ok: false, reason: "workspace-unavailable" };
  if (absence !== "exists")
    return { ok: false, reason: absence === "absent" ? "not-found" : "denied", absence };
  const read = nodeWorkspaceFs.readFileUtf8WithinRootSameDescriptor;
  if (read === undefined) return { ok: false, reason: "denied" };
  const descriptor = read(root, target, byteCap, "reject", "complete");
  let keepBytes = false;
  try {
    if (rootIdentity(root, target) !== identity)
      return { ok: false, reason: "workspace-unavailable" };
    const result = descriptorResult(descriptor, identity);
    keepBytes = result.ok;
    return result;
  } finally {
    if (!keepBytes) descriptor.bytes?.fill(0);
  }
}

type ContainedBytesResult =
  | { readonly ok: true; readonly bytes: Buffer; readonly info: SecureWorkspaceNativeFileInfo }
  | ContainedFileFailure;

interface DirectorySnapshot {
  readonly identities: readonly string[];
  readonly times: readonly string[];
  readonly leaf: BigIntStats;
}

function directorySnapshot(root: string, relativePath: string): DirectorySnapshot | undefined {
  const identities: string[] = [];
  const times: string[] = [];
  let path = root;
  let leaf = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (leaf === undefined) return undefined;
  const device = leaf.dev;
  for (const part of ["", ...relativePath.split("/").filter(Boolean)]) {
    if (part !== "") {
      path = join(path, part);
      leaf = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (leaf === undefined) return undefined;
    }
    if (!leaf.isDirectory() || leaf.isSymbolicLink() || leaf.dev !== device)
      throw new WorkspaceDescriptorReadError("outside-root");
    if (realpathSync.native(path) !== path) throw new WorkspaceDescriptorReadError("changed");
    identities.push([leaf.dev, leaf.ino, leaf.birthtimeNs].join(":"));
    times.push([leaf.ctimeNs, leaf.mtimeNs].join(":"));
  }
  return { identities, times, leaf };
}

function directoryEntryType(entry: Dirent): SecureWorkspaceNativeDirEntry["type"] {
  if (entry.isSymbolicLink()) return "symlink";
  if (entry.isDirectory()) return "directory";
  return entry.isFile() ? "file" : "other";
}

function boundedDirectoryEntries(
  path: string,
): readonly SecureWorkspaceNativeDirEntry[] | undefined {
  const stream = opendirSync(path);
  const entries: SecureWorkspaceNativeDirEntry[] = [];
  try {
    for (let entry = stream.readSync(); entry !== null; entry = stream.readSync()) {
      if (entries.length >= SECURE_WORKSPACE_NATIVE_MAX_DIRECTORY_ENTRIES) return undefined;
      entries.push({ name: entry.name, type: directoryEntryType(entry) });
    }
    return entries;
  } finally {
    stream.closeSync();
  }
}

function readContainedDirectory(root: string, relativePath: string): ContainedBytesResult {
  return readDespiteMembershipChurn(() => readContainedDirectoryOnce(root, relativePath));
}

function readContainedDirectoryOnce(root: string, relativePath: string): ContainedBytesResult {
  const target = resolveWithinWorkspace(root, relativePath);
  if (rootIdentity(root, target) === undefined)
    return { ok: false, reason: "workspace-unavailable" };
  const before = directorySnapshot(root, relativePath);
  if (before === undefined) return { ok: false, reason: "not-found" };
  const entries = boundedDirectoryEntries(target);
  const after = directorySnapshot(root, relativePath);
  if (
    after === undefined ||
    !before.identities.every((identity, index) => identity === after.identities[index])
  )
    return { ok: false, reason: "unstable" };
  if (!before.times.every((time, index) => time === after.times[index]))
    throw new WorkspaceDescriptorReadError("directory-membership-changed");
  if (entries === undefined) return { ok: false, reason: "too-large" };
  return {
    ok: true,
    bytes: encodeSecureWorkspaceNativeDirectory(entries),
    info: { type: "directory", size: Number(after.leaf.size), mtimeMs: Number(after.leaf.mtimeMs) },
  };
}

function decodeContainedText(file: ContainedFileResult, snapshot: boolean): ContainedTextResult {
  if (!file.ok) return file;
  try {
    const value = decodeSecureWorkspaceText(file.bytes, snapshot);
    return value.ok ? { ...value, info: file.info } : value;
  } finally {
    file.bytes.fill(0);
  }
}

async function readContainedText(input: ContainedTextInput): Promise<ContainedTextResult> {
  try {
    const result = decodeContainedText(await readContainedDescriptor(input), input.snapshot);
    recordContainedRead(input, result);
    return result;
  } catch (cause) {
    const failure = descriptorFailure(cause);
    recordContainedRead(input, failure, "TEXT", cause);
    return failure;
  }
}

interface ContainedReaderDeps extends Pick<
  SecureWorkspaceTextReadDeps,
  "resolveWorkspaceRoot" | "platform"
> {
  readonly unavailable: "missing" | "policy-refused";
}

interface ContainedReadOptions {
  readonly unavailable: ContainedTextInput["unavailable"];
  readonly byteCap: number;
  readonly expectedRoot?: string;
  readonly signal: AbortSignal;
  readonly snapshot: boolean;
}

function allowedContainedPath(request: SecureWorkspaceTextReadRequest, allowRoot = false): boolean {
  const path = request.relativePath;
  return (
    (path === "" ? allowRoot : isSecureWorkspaceTextRelativePath(path)) &&
    isSecureWorkspaceNativeRelativePath(path) &&
    !deniedFor(request, path)
  );
}

function supportedContainedTarget(platform: SecureWorkspaceReadPlatform | undefined): boolean {
  const target = secureWorkspaceReadTargetFor(
    platform ?? { os: process.platform, arch: process.arch },
  );
  return target !== undefined && target !== "linux-x64";
}

// The same text policy and run bracket apply to a discovered absence and a verified launch
// refusal. Neither grants the private native bytes, range, stat or directory protocol.
async function containedRead(
  deps: Pick<SecureWorkspaceTextReadDeps, "resolveWorkspaceRoot" | "platform">,
  request: SecureWorkspaceTextReadRequest,
  options: ContainedReadOptions,
): Promise<ContainedTextResult> {
  const { relativePath, runId } = request;
  return inContainedRun(deps, request, options, (root) =>
    readContainedText({ ...options, root, relativePath, runId }),
  );
}

/** The bracket of every contained read: policy, platform, then the live run before and after it. */
async function inContainedRun<T extends { readonly ok: boolean }>(
  deps: Pick<SecureWorkspaceTextReadDeps, "resolveWorkspaceRoot" | "platform">,
  request: SecureWorkspaceTextReadRequest,
  { signal, expectedRoot }: Pick<ContainedReadOptions, "signal" | "expectedRoot">,
  read: (root: string) => T | Promise<T>,
): Promise<T | ContainedFileFailure> {
  const { runId } = request;
  if (!allowedContainedPath(request)) return { ok: false, reason: "denied" };
  if (!supportedContainedTarget(deps.platform))
    return { ok: false, reason: "unsupported-platform" };
  if (callerCancelled(signal)) return processRunFailure(undefined, signal, request.signal);
  const root = await resolveLiveWorkspaceRoot(deps.resolveWorkspaceRoot, runId);
  if (root === undefined || (expectedRoot !== undefined && root !== expectedRoot))
    return { ok: false, reason: "workspace-unavailable" };
  if (callerCancelled(signal)) return processRunFailure(undefined, signal, request.signal);
  const result = await read(root);
  if ((await resolveLiveWorkspaceRoot(deps.resolveWorkspaceRoot, runId)) !== root)
    return { ok: false, reason: "workspace-unavailable" };
  return callerCancelled(signal) ? processRunFailure(undefined, signal, request.signal) : result;
}

async function containedListing(
  deps: ContainedReaderDeps,
  request: SecureWorkspaceNativeIORequest,
): Promise<SecureWorkspaceNativeListResult> {
  if (request.isCurrent?.() === false) return { ok: false, reason: "denied" };
  const { unavailable } = deps;
  const signal = readSignal(request.signal);
  const listed = await inContainedRun(deps, request, { signal }, (root) => {
    const input = { runId: request.runId, unavailable };
    try {
      const result = readContainedDirectory(root, request.relativePath);
      recordContainedRead(input, result, "LIST");
      return result;
    } catch (cause) {
      const failure = descriptorFailure(cause);
      recordContainedRead(input, failure, "LIST", cause);
      return failure;
    }
  });
  return nativeListResult(listed, request);
}

/** Only an explicit Workbench discovery verdict admits operation without the optional reader. */
export function createContainedWorkspaceTextReadPort(
  deps: ContainedReaderDeps,
): SecureWorkspaceTextReadPort {
  let live = 0;
  async function counted<T>(work: () => Promise<T>): Promise<T | ContainedFileFailure> {
    if (live >= SECURE_WORKSPACE_TEXT_READ_MAX_LIVE) return { ok: false, reason: "busy" };
    live += 1;
    try {
      return await work();
    } finally {
      live -= 1;
    }
  }
  const read = (
    request: SecureWorkspaceTextReadRequest,
    snapshot: boolean,
  ): Promise<ContainedTextResult> =>
    counted(() =>
      containedRead(deps, request, {
        snapshot,
        signal: readSignal(request.signal),
        unavailable: deps.unavailable,
        byteCap: SECURE_WORKSPACE_TEXT_READ_MAX_BYTES,
      }),
    );
  function bind(runId?: string): SecureWorkspaceTextReadPort {
    const capture = <T extends SecureWorkspaceTextReadRequest>(request: T): T => ({
      ...request,
      runId: runId ?? request.runId,
    });
    return {
      readText: async (request): Promise<SecureWorkspaceTextReadResult> => {
        const result = await read(capture(request), false);
        return result.ok ? { ok: true, text: result.text } : result;
      },
      readTextSnapshot: (request) => read(capture(request), true),
      listNames: (request) => counted(() => containedListing(deps, capture(request))),
    };
  }
  return { ...bind(), forRun: bind };
}

/** The listing purpose is set by the server port, before a request reaches the reader. */
interface CapturedNativeRequest extends SecureWorkspaceNativeBytesRequest {
  readonly containedListing?: "notice" | "repository-candidates";
}

type TextReadMode = "text" | "verified-text" | "snapshot";

interface NativeSlotWaiter {
  readonly signal: AbortSignal;
  readonly abort: () => void;
  readonly finish: (acquired: boolean) => void;
}

class SecureWorkspaceTextReadPortImpl implements SecureWorkspaceTextReadPort {
  private live = 0;
  /** Eight running plus at most sixty-four waiting; overflow remains an explicit technical refusal. */
  private readonly nativeWaiters: NativeSlotWaiter[] = [];

  public readonly nativeFileIO: SecureWorkspaceNativeFileIO;

  private warming?: Promise<void> | undefined;

  public async warmStartCheck(
    correlationId: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    this.warming ??= this.checkStart(correlationId).finally(() => {
      this.warming = undefined;
    });
    await this.warmingSettled(signal);
  }

  /** False only when the caller ended the wait; a check that could not run is the read's to report. */
  private async warmingSettled(callerSignal: AbortSignal | undefined): Promise<boolean> {
    if (this.warming === undefined) return true;
    if (callerSignal === undefined) await this.warming;
    else {
      // Only the caller's own end rejects here: the check itself never does.
      await raceAbort(this.warming, callerSignal).catch(() => undefined);
    }
    return callerSignal?.aborted !== true;
  }

  // Never rejects: whatever keeps the early check from running, the read itself reports.
  private async checkStart(correlationId: string | undefined): Promise<void> {
    const signal = new AbortController().signal;
    try {
      const verified = await resolveTextReader(this.deps, signal);
      if (verified === undefined || verified === "missing") return;
      await readerStartRefusal(this.deps, verified, signal, correlationId);
    } catch (error) {
      emitServerDiagnostic(undefined, {
        correlationId: correlationIdOrUnknown(correlationId),
        timestamp: new Date().toISOString(),
        operation: "coding-runtime.workspace-read",
        source: "secure-workspace-text-read.early-check",
        errorClass: "ReaderEarlyCheckFailed",
        message: "workspace-read-failed",
        code: `CHECK_FAILED${errorCodeSuffix(error)}`,
      });
    }
  }

  public forRun(runId: string): SecureWorkspaceTextReadPort {
    return {
      readText: (request) => this.readText({ ...request, runId }),
      readTextSnapshot: (request) => this.readTextSnapshot({ ...request, runId }),
      nativeFileIO: {
        readBytes: (request) => this.nativeFileIO.readBytes({ ...request, runId }),
        stat: (request) => this.nativeFileIO.stat({ ...request, runId }),
        list: (request) => this.nativeFileIO.list({ ...request, runId }),
      },
      listNames: (request) => this.listNames({ ...request, runId }),
      repositoryItemCandidates: (signal) => this.prepareRepositoryItemCandidates(runId, signal),
    };
  }

  public constructor(private readonly deps: SecureWorkspaceTextReadDeps) {
    this.nativeFileIO = Object.freeze({
      readBytes: (request: SecureWorkspaceNativeBytesRequest) =>
        this.nativeRead(captureNativeRequest(request), "read"),
      stat: async (
        request: SecureWorkspaceNativeIORequest,
      ): Promise<SecureWorkspaceNativeStatResult> => {
        const result = await this.nativeRead(captureNativeRequest(request), "stat");
        return result.ok ? { ok: true, info: result.info } : result;
      },
      list: async (
        request: SecureWorkspaceNativeIORequest,
      ): Promise<SecureWorkspaceNativeListResult> => {
        const captured = captureNativeRequest(request);
        const result = await this.nativeRead(captured, "list");
        return nativeListResult(result, captured);
      },
    });
  }

  public readonly listNames = async (
    request: SecureWorkspaceNativeIORequest,
  ): Promise<SecureWorkspaceNativeListResult> => {
    return this.listForPurpose(request, "notice");
  };

  private async prepareRepositoryItemCandidates(
    runId: string,
    signal: AbortSignal,
  ): Promise<SecureWorkspaceRepositoryItemCandidates | undefined> {
    if (
      this.deps.allowContainedReadOnLaunchRefusal !== true ||
      this.deps.artifact.target !== "win32-x64" ||
      this.deps.processFactory.probeWindowsStart === undefined ||
      callerCancelled(signal)
    )
      return undefined;
    const material = await resolveVerifiedReadMaterial(this.deps, runId);
    if (
      !material.ok ||
      material.verifiedArtifact.nativeProtocol !== undefined ||
      callerCancelled(signal)
    )
      return undefined;
    const refusal = await readerStartRefusal(this.deps, material.verifiedArtifact, signal, runId);
    if (refusal !== undefined || callerCancelled(signal)) return undefined;
    return {
      list: async (request): Promise<SecureWorkspaceDirectoryEntriesResult> => {
        if (!REPOSITORY_ITEM_DIRECTORIES.has(request.relativePath))
          return { ok: false, reason: "denied" };
        const result = await this.listForPurpose({ ...request, runId }, "repository-candidates");
        return result.ok
          ? { ok: true, entries: result.entries }
          : { ok: false, reason: result.reason };
      },
      readText: (request) => this.read({ ...request, runId }, "verified-text"),
    };
  }

  private async listForPurpose(
    request: SecureWorkspaceNativeIORequest,
    containedListing: NonNullable<CapturedNativeRequest["containedListing"]>,
  ): Promise<SecureWorkspaceNativeListResult> {
    const captured = { ...captureNativeRequest(request), containedListing };
    return nativeListResult(await this.nativeRead(captured, "list"), captured);
  }

  private async nativeRead(
    request: CapturedNativeRequest,
    operation: SecureWorkspaceNativeOperation,
  ): Promise<SecureWorkspaceNativeBytesResult> {
    if (!validNativeRequest(request, operation)) return { ok: false, reason: "denied" };
    if (request.signal?.aborted === true) return { ok: false, reason: "cancelled" };
    const platform = this.deps.platform ?? { os: process.platform, arch: process.arch };
    if (secureWorkspaceReadTargetFor(platform) === undefined)
      return { ok: false, reason: "unsupported-platform" };
    if (!(await this.warmingSettled(request.signal)))
      return processRunFailure(undefined, readSignal(request.signal), request.signal);
    return this.nativeGuarded(request, operation, readSignal(request.signal));
  }

  private async nativeGuarded(
    request: CapturedNativeRequest,
    operation: SecureWorkspaceNativeOperation,
    signal: AbortSignal,
  ): Promise<SecureWorkspaceNativeBytesResult> {
    const material = await resolveVerifiedReadMaterial(this.deps, request.runId);
    if (!material.ok) return material;
    if (!this.supportsNativeOperation(material.verifiedArtifact))
      return { ok: false, reason: "native-io-unavailable" };
    if (callerCancelled(signal)) return processRunFailure(undefined, signal, request.signal);
    if (request.isCurrent?.() === false) return { ok: false, reason: "denied" };
    const artifact = Object.freeze({ ...material.verifiedArtifact });
    if (!(await this.acquireNativeSlot(signal))) {
      return callerCancelled(signal)
        ? processRunFailure(undefined, signal, request.signal)
        : { ok: false, reason: "busy" };
    }
    try {
      return await this.nativeAcquired(
        request,
        operation,
        signal,
        material.workspaceRoot,
        artifact,
      );
    } finally {
      this.releaseSlot();
    }
  }

  private supportsNativeOperation(artifact: SecureWorkspaceTextReadArtifact): boolean {
    return (
      artifact.nativeProtocol === "KSR3/KSS3" ||
      (this.deps.allowContainedReadOnLaunchRefusal === true && artifact.target === "win32-x64")
    );
  }

  private async nativeAcquired(
    request: CapturedNativeRequest,
    operation: SecureWorkspaceNativeOperation,
    signal: AbortSignal,
    root: string,
    artifact: SecureWorkspaceTextReadArtifact,
  ): Promise<SecureWorkspaceNativeBytesResult> {
    const verified = await resolveSecureWorkspaceReadArtifact(
      artifact,
      this.deps.platform ?? { os: process.platform, arch: process.arch },
      this.deps.artifactVerifier,
    );
    if (verified === undefined) return { ok: false, reason: "artifact-unverified" };
    const refusal = await this.nativePreflight(request, signal, root);
    if (refusal !== undefined) return refusal;
    const start = await readerStartRefusal(this.deps, verified, request.signal, request.runId);
    const budget = readSignal(request.signal);
    if (budget.aborted || start === "probe-failed")
      return processRunFailure(undefined, budget, request.signal);
    if (start !== undefined) {
      if (request.containedListing === "repository-candidates")
        return { ok: false, reason: "native-io-unavailable" };
      return this.nativeContainedRead(request, operation, budget, root, verified, start);
    }
    if (verified.nativeProtocol !== "KSR3/KSS3")
      return request.containedListing === undefined
        ? { ok: false, reason: "native-io-unavailable" }
        : this.nativeContainedRead(request, operation, budget, root, verified, "no-listing");
    return this.nativeRequest(request, operation, budget, root, verified);
  }

  private async nativeContainedRead(
    request: SecureWorkspaceNativeBytesRequest,
    operation: SecureWorkspaceNativeOperation,
    signal: AbortSignal,
    root: string,
    verified: SecureWorkspaceTextReadArtifact,
    unavailable: WindowsReaderFallback | "no-listing",
  ): Promise<SecureWorkspaceNativeBytesResult> {
    if (!allowedContainedPath(request, operation === "list"))
      return { ok: false, reason: "denied" };
    const checked = await resolveTextReader(this.deps, signal);
    if (checked === undefined || checked === "missing")
      return { ok: false, reason: "artifact-unverified" };
    const preflight = await this.nativePreflight(request, signal, root);
    if (preflight !== undefined) return preflight;
    const input = {
      root,
      signal,
      unavailable,
      runId: request.runId,
      relativePath: request.relativePath,
      byteCap: secureWorkspaceReadArtifactByteCap(verified),
    };
    let result: SecureWorkspaceNativeBytesResult;
    let failure: unknown;
    try {
      const data =
        operation === "list"
          ? readContainedDirectory(root, request.relativePath)
          : await readContainedDescriptor(input);
      result = await this.finishContainedNative(request, operation, signal, root, data);
    } catch (cause) {
      failure = cause;
      result = descriptorFailure(cause);
    }
    recordContainedRead(input, result, CONTAINED_NATIVE_LOG_OPERATION[operation], failure);
    return result;
  }

  private async finishContainedNative(
    request: SecureWorkspaceNativeBytesRequest,
    operation: SecureWorkspaceNativeOperation,
    signal: AbortSignal,
    root: string,
    file: ContainedBytesResult,
  ): Promise<SecureWorkspaceNativeBytesResult> {
    if (!file.ok) return file;
    try {
      const refusal = await this.nativePreflight(request, signal, root);
      if (refusal !== undefined) return refusal;
      const slice = containedFileRange(operation, file.bytes, request.range);
      return { ok: true, info: file.info, bytes: Buffer.from(slice) };
    } finally {
      file.bytes.fill(0);
    }
  }

  private async nativeRequest(
    request: SecureWorkspaceNativeBytesRequest,
    operation: SecureWorkspaceNativeOperation,
    signal: AbortSignal,
    root: string,
    verified: SecureWorkspaceTextReadArtifact,
  ): Promise<SecureWorkspaceNativeBytesResult> {
    const input: SecureWorkspaceNativeRequest = {
      root,
      relativePath: request.relativePath,
      operation,
      ...(operation === "read" && request.range !== undefined ? { range: request.range } : {}),
    };
    const frame = encodeSecureWorkspaceNativeRequest(input);
    try {
      return await this.nativeRun(request, input, verified, frame, signal);
    } finally {
      frame.fill(0);
    }
  }

  private async nativePreflight(
    request: SecureWorkspaceNativeBytesRequest,
    signal: AbortSignal,
    root: string,
  ): Promise<Extract<SecureWorkspaceTextReadResult, { readonly ok: false }> | undefined> {
    if (callerCancelled(signal)) return processRunFailure(undefined, signal, request.signal);
    if ((await resolveLiveWorkspaceRoot(this.deps.resolveWorkspaceRoot, request.runId)) !== root)
      return { ok: false, reason: "workspace-unavailable" };
    if (callerCancelled(signal)) return processRunFailure(undefined, signal, request.signal);
    return request.isCurrent?.() === false ? { ok: false, reason: "denied" } : undefined;
  }

  private acquireNativeSlot(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.live < SECURE_WORKSPACE_TEXT_READ_MAX_LIVE && this.nativeWaiters.length === 0) {
      this.live += 1;
      return Promise.resolve(true);
    }
    if (this.nativeWaiters.length >= SECURE_WORKSPACE_NATIVE_MAX_WAITERS)
      return Promise.resolve(false);
    return new Promise((finish) => {
      const waiter: NativeSlotWaiter = {
        signal,
        finish,
        abort: (): void => {
          this.removeNativeWaiter(waiter);
        },
      };
      this.nativeWaiters.push(waiter);
      signal.addEventListener("abort", waiter.abort, { once: true });
      if (signal.aborted) this.removeNativeWaiter(waiter);
    });
  }

  private removeNativeWaiter(waiter: NativeSlotWaiter): void {
    const index = this.nativeWaiters.indexOf(waiter);
    if (index === -1) return;
    this.nativeWaiters.splice(index, 1);
    waiter.signal.removeEventListener("abort", waiter.abort);
    waiter.finish(false);
  }

  private releaseSlot(): void {
    this.live -= 1;
    while (this.live < SECURE_WORKSPACE_TEXT_READ_MAX_LIVE && this.nativeWaiters.length > 0) {
      const waiter = this.nativeWaiters.shift();
      if (waiter === undefined) return;
      waiter.signal.removeEventListener("abort", waiter.abort);
      if (!waiter.signal.aborted) this.live += 1;
      waiter.finish(!waiter.signal.aborted);
    }
  }

  private async nativeRun(
    request: SecureWorkspaceNativeBytesRequest,
    input: SecureWorkspaceNativeRequest,
    artifact: SecureWorkspaceTextReadArtifact,
    frame: Uint8Array,
    signal: AbortSignal,
  ): Promise<SecureWorkspaceNativeBytesResult> {
    let response: Uint8Array;
    try {
      response = await this.deps.processFactory
        .create(artifact)
        .run({ stdin: frame, signal, correlationId: request.runId });
    } catch (error) {
      return processRunFailure(error, signal, request.signal);
    }
    try {
      if (callerCancelled(signal)) return processRunFailure(undefined, signal, request.signal);
      if (
        (await resolveLiveWorkspaceRoot(this.deps.resolveWorkspaceRoot, request.runId)) !==
        input.root
      )
        return { ok: false, reason: "workspace-unavailable" };
      if (callerCancelled(signal)) return processRunFailure(undefined, signal, request.signal);
      if (request.isCurrent?.() === false) return { ok: false, reason: "denied" };
      const decoded = decodeNativeHelperResponse(response, input);
      if (decoded.kind === "access-denied")
        return await refinedAccessDenial(input.root, input.relativePath, signal, this.deps.lstat);
      return decoded.result;
    } finally {
      response.fill(0);
    }
  }

  public readText(request: SecureWorkspaceTextReadRequest): Promise<SecureWorkspaceTextReadResult> {
    return this.read(request, "text");
  }

  public readTextSnapshot(
    request: SecureWorkspaceTextReadRequest,
  ): Promise<SecureWorkspaceTextSnapshotResult> {
    return this.read(request, "snapshot");
  }

  private read(
    request: SecureWorkspaceTextReadRequest,
    mode: "text" | "verified-text",
  ): Promise<SecureWorkspaceTextReadResult>;
  private read(
    request: SecureWorkspaceTextReadRequest,
    mode: "snapshot",
  ): Promise<SecureWorkspaceTextSnapshotResult>;
  private async read(
    request: SecureWorkspaceTextReadRequest,
    mode: TextReadMode,
  ): Promise<SecureWorkspaceTextReadResult | SecureWorkspaceTextSnapshotResult> {
    // The always-on deny list (ADR-0005 D3) is the wrapper's own, not only its callers': the helper
    // has no policy and reads a `.env` it can open, and the read-only child passes the model's path
    // straight through. A denied path answers `denied` before anything touches the filesystem, so
    // it is the same answer whether or not the path exists and cannot be used to probe for it.
    if (
      !isSecureWorkspaceTextRelativePath(request.relativePath) ||
      deniedFor(request, request.relativePath)
    ) {
      return { ok: false, reason: "denied" };
    }
    if (request.signal?.aborted === true) return { ok: false, reason: "cancelled" };
    const platform = this.deps.platform ?? { os: process.platform, arch: process.arch };
    if (secureWorkspaceReadTargetFor(platform) === undefined)
      return { ok: false, reason: "unsupported-platform" };
    if (!(await this.warmingSettled(request.signal))) return { ok: false, reason: "cancelled" };
    if (this.live >= SECURE_WORKSPACE_TEXT_READ_MAX_LIVE) return { ok: false, reason: "busy" };
    this.live += 1;
    try {
      const captured =
        this.deps.allowContainedReadOnLaunchRefusal === true ? { ...request } : request;
      return await this.readTextGuarded(captured, mode);
    } finally {
      this.releaseSlot();
    }
  }

  private async readTextGuarded(
    request: SecureWorkspaceTextReadRequest,
    mode: TextReadMode,
  ): Promise<SecureWorkspaceTextReadResult | SecureWorkspaceTextSnapshotResult> {
    const snapshot = mode === "snapshot";
    const verifiedOnly = mode === "verified-text";
    const deps = verifiedOnly
      ? { ...this.deps, allowContainedReadOnLaunchRefusal: false }
      : this.deps;
    const workspaceRoot = await resolveLiveWorkspaceRoot(deps.resolveWorkspaceRoot, request.runId);
    if (workspaceRoot === undefined) return { ok: false, reason: "workspace-unavailable" };
    const verifiedArtifact = await resolveTextReader(deps, request.signal);
    if (request.signal?.aborted === true) return { ok: false, reason: "cancelled" };
    if (verifiedArtifact === undefined) return { ok: false, reason: "artifact-unverified" };
    if (verifiedArtifact === "missing")
      return this.readContained(request, workspaceRoot, {
        signal: readSignal(request.signal),
        snapshot,
        unavailable: "missing",
      });
    // The start check has its own limit; the time a read may take begins with its verdict.
    const refusal = await readerStartRefusal(deps, verifiedArtifact, request.signal, request.runId);
    const signal = readSignal(request.signal);
    const read = { signal, snapshot };
    if (signal.aborted || refusal === "probe-failed")
      return processRunFailure(undefined, signal, request.signal);
    if (refusal !== undefined)
      return this.readAfterProbeRefusal(request, workspaceRoot, { ...read, unavailable: refusal });
    return this.readWithHelper(
      request,
      { workspaceRoot, verifiedArtifact },
      { ...read, verifiedOnly },
    );
  }

  private async readAfterProbeRefusal(
    request: SecureWorkspaceTextReadRequest,
    workspaceRoot: string,
    read: Pick<ContainedReadOptions, "signal" | "snapshot" | "unavailable">,
  ): Promise<SecureWorkspaceTextReadResult | SecureWorkspaceTextSnapshotResult> {
    const checked = await resolveTextReader(this.deps, read.signal);
    if (read.signal.aborted) return processRunFailure(undefined, read.signal, request.signal);
    if (checked === undefined) return { ok: false, reason: "artifact-unverified" };
    return this.readContained(request, workspaceRoot, {
      ...read,
      unavailable: checked === "missing" ? "missing" : read.unavailable,
    });
  }

  private async readWithHelper(
    request: SecureWorkspaceTextReadRequest,
    material: { workspaceRoot: string; verifiedArtifact: SecureWorkspaceTextReadArtifact },
    read: { signal: AbortSignal; snapshot: boolean; verifiedOnly: boolean },
  ): Promise<SecureWorkspaceTextReadResult | SecureWorkspaceTextSnapshotResult> {
    const { workspaceRoot, verifiedArtifact } = material;
    const { signal, snapshot } = read;
    if (snapshot && verifiedArtifact.snapshotProtocol !== "KSR2/KSS2")
      return { ok: false, reason: "snapshot-unavailable" };
    const encode = snapshot
      ? encodeSecureWorkspaceSnapshotRequest
      : encodeSecureWorkspaceReadRequest;
    const frame = encode({
      root: workspaceRoot,
      relativePath: request.relativePath,
      byteCap: secureWorkspaceReadArtifactByteCap(verifiedArtifact),
    });
    try {
      let response: Uint8Array;
      try {
        response = await this.deps.processFactory
          .create(verifiedArtifact)
          .run({ stdin: frame, signal, correlationId: request.runId });
      } catch (error) {
        return read.verifiedOnly
          ? processRunFailure(error, signal, request.signal)
          : await this.readAfterLoss(request, workspaceRoot, read, error);
      }
      return await this.finishTextRead(request, material, { response, ...read });
    } finally {
      frame.fill(0);
    }
  }

  private async readAfterLoss(
    request: SecureWorkspaceTextReadRequest,
    workspaceRoot: string,
    read: { signal: AbortSignal; snapshot: boolean },
    error: unknown,
  ): Promise<SecureWorkspaceTextReadResult | SecureWorkspaceTextSnapshotResult> {
    const { signal } = read;
    const unavailable = readerLoss(this.deps, error);
    if (unavailable === undefined || signal.aborted)
      return processRunFailure(error, signal, request.signal);
    const checked = await resolveTextReader(this.deps, signal);
    if (callerCancelled(signal)) return processRunFailure(error, signal, request.signal);
    if (checked === undefined) return { ok: false, reason: "artifact-unverified" };
    if (unavailable === "missing" && checked !== "missing")
      return processRunFailure(error, signal, request.signal);
    return this.readContained(request, workspaceRoot, {
      ...read,
      unavailable: checked === "missing" ? "missing" : unavailable,
    });
  }

  private async readContained(
    request: SecureWorkspaceTextReadRequest,
    expectedRoot: string,
    read: Pick<ContainedReadOptions, "signal" | "snapshot" | "unavailable">,
  ): Promise<SecureWorkspaceTextReadResult | SecureWorkspaceTextSnapshotResult> {
    const result = await containedRead(this.deps, request, {
      ...read,
      expectedRoot,
      byteCap: secureWorkspaceReadArtifactByteCap(this.deps.artifact),
    });
    return result.ok && !read.snapshot ? { ok: true, text: result.text } : result;
  }

  private async finishTextRead(
    request: SecureWorkspaceTextReadRequest,
    material: { workspaceRoot: string; verifiedArtifact: SecureWorkspaceTextReadArtifact },
    read: { response: Uint8Array; signal: AbortSignal; snapshot: boolean },
  ): Promise<SecureWorkspaceTextReadResult | SecureWorkspaceTextSnapshotResult> {
    const { workspaceRoot, verifiedArtifact } = material;
    const { response, signal, snapshot } = read;
    if (snapshot && signal.aborted) {
      response.fill(0);
      return processRunFailure(undefined, signal, request.signal);
    }
    if (
      request.runId !== undefined &&
      (await resolveLiveWorkspaceRoot(this.deps.resolveWorkspaceRoot, request.runId)) !==
        workspaceRoot
    ) {
      response.fill(0);
      return { ok: false, reason: "workspace-unavailable" };
    }
    const answer = snapshot
      ? decodeSnapshotHelperResponse(response)
      : decodeHelperResponse(response, secureWorkspaceReadArtifactByteCap(verifiedArtifact));
    if (answer.kind === "settled") return answer.result;
    return refinedAccessDenial(workspaceRoot, request.relativePath, signal, this.deps.lstat);
  }
}

function readSignal(callerSignal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(SECURE_WORKSPACE_TEXT_READ_TIMEOUT_MS);
  return callerSignal === undefined ? timeout : AbortSignal.any([callerSignal, timeout]);
}

function processRunFailure(
  error: unknown,
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): Extract<SecureWorkspaceTextReadResult, { readonly ok: false }> {
  if (error instanceof SecureWorkspaceReadProcessError && error.reason === "protocol-invalid")
    return { ok: false, reason: "protocol-invalid" };
  if (!signal.aborted) return { ok: false, reason: "process-failed" };
  return { ok: false, reason: callerCancelled(callerSignal) ? "cancelled" : "timeout" };
}

// What the helper said, with the one answer that is not yet a result kept apart: `access-denied` is
// the helper's single word for every path it could not open, so it is refined below, never mapped.
type HelperAnswer =
  | { readonly kind: "settled"; readonly result: SecureWorkspaceTextReadResult }
  | { readonly kind: "access-denied" };

type MappedHelperStatus = Exclude<SecureWorkspaceReadClosedStatus, "access-denied">;

type MappedHelperResponse =
  { readonly status: "ok"; readonly bytes: Uint8Array } | { readonly status: MappedHelperStatus };

function isMappedResponse(
  decoded: SecureWorkspaceReadHelperResponse,
): decoded is MappedHelperResponse {
  return decoded.status !== "access-denied";
}

function decodeHelperResponse(response: Uint8Array, byteCap: number): HelperAnswer {
  try {
    const decoded = decodeSecureWorkspaceReadResponse(response);
    if (decoded.status === "ok" && decoded.bytes.byteLength > byteCap) {
      return { kind: "settled", result: { ok: false, reason: "protocol-invalid" } };
    }
    return isMappedResponse(decoded)
      ? { kind: "settled", result: mappedHelperResult(decoded) }
      : { kind: "access-denied" };
  } catch {
    return { kind: "settled", result: { ok: false, reason: "protocol-invalid" } };
  } finally {
    response.fill(0);
  }
}

function mappedHelperResult(decoded: MappedHelperResponse): SecureWorkspaceTextReadResult {
  if (decoded.status !== "ok") return { ok: false, reason: helperFailure(decoded.status) };
  const text = decodeSecureWorkspaceText(decoded.bytes);
  return text.ok ? { ok: true, text: text.text } : { ok: false, reason: text.reason };
}

/**
 * Settles the helper's `access-denied` as `not-found` when the server can prove the path absent, and
 * as `denied` otherwise (F27, #3876).
 *
 * The helper answers `access-denied` for every path it cannot open and has no not-found status, so a
 * path that was never there came back `denied` and a file could not be created through the
 * replacement form. The helper is neither changed nor skipped: it is asked first, every other status
 * keeps its own mapping (an `invalid-path` stays `denied` whatever the filesystem holds), and only its
 * `access-denied` is refined. The refinement is the no-follow walk of `proveWorkspacePathAbsent`
 * under the same live root the helper was given: it never follows a link, never leaves the root's
 * device, and answers `not-found` only on a missing component below a chain of real directories.
 * Whatever it cannot decide stays the helper's `denied`, so a path that exists, a link, a file used as
 * a directory and an unusable root keep their denial. The deny list was applied before the helper
 * ran, so a denied path never gets here and the answer never tells whether it exists.
 *
 * The walk's closed verdict rides out with the result as `absence` (#3873 review): both answers came
 * from the helper's single `access-denied`, and a denial that cannot be told from another in the log
 * leaves an operator unable to say whether a creation was refused because the path was there, linked,
 * on another device, unprobeable or aborted.
 */
async function refinedAccessDenial(
  workspaceRoot: string,
  relativePath: string,
  signal: AbortSignal,
  lstat: WorkspacePathLstat | undefined,
): Promise<Extract<SecureWorkspaceTextReadResult, { readonly ok: false }>> {
  const absence = await proveWorkspacePathAbsent({
    root: workspaceRoot,
    relativePath,
    signal,
    lstat,
  });
  return { ok: false, reason: absence === "absent" ? "not-found" : "denied", absence };
}

async function resolveLiveWorkspaceRoot(
  resolve: SecureWorkspaceTextReadDeps["resolveWorkspaceRoot"],
  runId: string | undefined,
): Promise<string | undefined> {
  try {
    const root = await resolve(runId);
    return isUsableWorkspaceRoot(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

function callerCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

// `access-denied` is not here: it is refined by `refinedAccessDenial`, never mapped.
function helperFailure(status: MappedHelperStatus): SecureWorkspaceTextReadFailure {
  switch (status) {
    case "malformed-request":
      return "protocol-invalid";
    case "unsupported-platform":
      return "unsupported-platform";
    case "invalid-path":
      return "denied";
    case "not-regular":
      return "not-text";
    case "content-too-large":
      return "too-large";
    case "content-not-text":
      return "not-text";
    case "changed-during-read":
      return "unstable";
    case "io-failure":
      return "process-failed";
  }
}

export function isSecureWorkspaceTextRelativePath(value: string): boolean {
  if (
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > SECURE_WORKSPACE_TEXT_READ_MAX_PATH_BYTES ||
    value.includes("\0") ||
    // Drive-qualified (`C:/…`) and NTFS alternate-data-stream (`file:stream`) forms are never
    // workspace-relative; rejecting the colon keeps win32 resolution inside the workspace.
    value.includes(":") ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.startsWith("\\")
  )
    return false;
  const components = value.split("/");
  return components.every(
    (component) =>
      component.length > 0 && component !== "." && component !== ".." && !component.includes("\\"),
  );
}

function isUsableWorkspaceRoot(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= SECURE_WORKSPACE_TEXT_READ_MAX_ROOT_BYTES
  );
}

function decodeSnapshotHelperResponse(
  response: Uint8Array,
):
  | { readonly kind: "settled"; readonly result: SecureWorkspaceTextSnapshotResult }
  | { readonly kind: "access-denied" } {
  try {
    const decoded = decodeSecureWorkspaceSnapshotResponse(response);
    if (decoded.status === "access-denied") return { kind: "access-denied" };
    if (decoded.status !== "ok")
      return { kind: "settled", result: { ok: false, reason: helperFailure(decoded.status) } };
    // Preserve physical UTF-8 bytes in rich snapshots; legacy text reads retain their BOM handling.
    const text = decodeSecureWorkspaceText(decoded.bytes, true);
    return {
      kind: "settled",
      result: text.ok ? { ok: true, text: text.text, info: decoded.info } : text,
    };
  } catch {
    return { kind: "settled", result: { ok: false, reason: "protocol-invalid" } };
  } finally {
    response.fill(0);
  }
}

// Only the Workbench text path admits a missing Windows reader. Never infer absence
// from a failed signature, digest, path or identity check.
async function resolveTextReader(
  deps: SecureWorkspaceTextReadDeps,
  signal: AbortSignal | undefined,
): Promise<SecureWorkspaceTextReadArtifact | "missing" | undefined> {
  const platform = deps.platform ?? { os: process.platform, arch: process.arch };
  if (
    deps.allowContainedReadOnLaunchRefusal === true &&
    secureWorkspaceReadTargetFor(platform) === "win32-x64" &&
    isValidSecureWorkspaceTextReadArtifact(deps.artifact, "win32-x64") &&
    (await deps.processFactory.missing?.(deps.artifact, signal))
  )
    return "missing";
  return resolveSecureWorkspaceReadArtifact(deps.artifact, platform, deps.artifactVerifier);
}

async function readerStartRefusal(
  deps: SecureWorkspaceTextReadDeps,
  verified: SecureWorkspaceTextReadArtifact,
  callerSignal: AbortSignal | undefined,
  runId: string | undefined,
): Promise<WindowsReaderFallback | "probe-failed" | undefined> {
  const factory = deps.processFactory;
  if (deps.allowContainedReadOnLaunchRefusal !== true || verified.target !== "win32-x64")
    return undefined;
  try {
    const signal = callerSignal ?? new AbortController().signal;
    const verdict = await factory.probeWindowsStart?.(verified, signal, runId);
    if (verdict === "started") return undefined;
    return verdict === "spawn-refused" ? "launch-refused" : verdict;
  } catch {
    // A probe error gives no proof of application control. Keep the read closed.
    return "probe-failed";
  }
}

function readerLoss(
  deps: SecureWorkspaceTextReadDeps,
  error: unknown,
): ContainedReadOptions["unavailable"] | undefined {
  if (
    deps.allowContainedReadOnLaunchRefusal !== true ||
    !(error instanceof SecureWorkspaceReadProcessError)
  )
    return undefined;
  const platform = deps.platform ?? { os: process.platform, arch: process.arch };
  if (error.reason === "launch-refused") return "launch-refused";
  return error.reason === "launch-missing" && secureWorkspaceReadTargetFor(platform) === "win32-x64"
    ? "missing"
    : undefined;
}

async function resolveVerifiedReadMaterial(
  deps: SecureWorkspaceTextReadDeps,
  runId: string | undefined,
): Promise<
  | {
      readonly ok: true;
      readonly workspaceRoot: string;
      readonly verifiedArtifact: SecureWorkspaceTextReadArtifact;
    }
  | { readonly ok: false; readonly reason: "workspace-unavailable" | "artifact-unverified" }
> {
  const platform = deps.platform ?? { os: process.platform, arch: process.arch };
  const workspaceRoot = await resolveLiveWorkspaceRoot(deps.resolveWorkspaceRoot, runId);
  if (workspaceRoot === undefined) return { ok: false, reason: "workspace-unavailable" };
  const verifiedArtifact = await resolveSecureWorkspaceReadArtifact(
    deps.artifact,
    platform,
    deps.artifactVerifier,
  );
  return verifiedArtifact === undefined
    ? { ok: false, reason: "artifact-unverified" }
    : { ok: true, workspaceRoot, verifiedArtifact };
}

export function isSecureWorkspaceNativeRelativePath(value: string): boolean {
  if (
    Buffer.from(value, "utf8").toString("utf8") !== value ||
    value.includes("\0") ||
    value.startsWith("/") ||
    Buffer.byteLength(value, "utf8") > SECURE_WORKSPACE_TEXT_READ_MAX_PATH_BYTES
  )
    return false;
  if (value === "") return true;
  const parts = value.split("/");
  return (
    parts.length <= SECURE_WORKSPACE_NATIVE_MAX_PATH_COMPONENTS &&
    parts.every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function isSecureWorkspaceNativeRange(
  range: SecureWorkspaceNativeBytesRequest["range"],
): boolean {
  return (
    range === undefined ||
    (Number.isSafeInteger(range.offset) &&
      range.offset >= 0 &&
      Number.isSafeInteger(range.length) &&
      range.length >= 0 &&
      range.length <= SECURE_WORKSPACE_NATIVE_MAX_BYTES &&
      Number.isSafeInteger(range.offset + range.length))
  );
}

function nativeResult(
  decoded: SecureWorkspaceNativeResponse,
  request: SecureWorkspaceNativeRequest,
): SecureWorkspaceNativeBytesResult {
  if (decoded.status === "wrong-kind") {
    const invalid =
      request.operation === "stat" ||
      (request.operation === "read" && decoded.info.type === "file") ||
      (request.operation === "list" && decoded.info.type === "directory");
    return invalid
      ? { ok: false, reason: "protocol-invalid" }
      : { ok: false, reason: "wrong-kind", info: decoded.info };
  }
  if (decoded.status === "access-denied") return { ok: false, reason: "denied" };
  if (decoded.status !== "ok") return { ok: false, reason: helperFailure(decoded.status) };
  if (!validNativeContent(decoded, request)) return { ok: false, reason: "protocol-invalid" };
  return { ok: true, bytes: Buffer.from(decoded.bytes), info: decoded.info };
}

function validNativeContent(
  decoded: Extract<SecureWorkspaceNativeResponse, { readonly status: "ok" }>,
  request: SecureWorkspaceNativeRequest,
): boolean {
  if (request.operation === "stat") return decoded.bytes.byteLength === 0;
  if (request.operation === "list") return decoded.info.type === "directory";
  if (decoded.info.type !== "file") return false;
  const size =
    request.range === undefined
      ? decoded.info.size
      : Math.min(request.range.length, Math.max(0, decoded.info.size - request.range.offset));
  return decoded.bytes.byteLength === size;
}

const CONTAINED_NATIVE_LOG_OPERATION = { read: "BYTES", stat: "STAT", list: "LIST" } as const;

function containedFileRange(
  operation: SecureWorkspaceNativeOperation,
  bytes: Buffer,
  range: SecureWorkspaceNativeBytesRequest["range"],
): Buffer {
  if (operation === "stat") return bytes.subarray(0, 0);
  if (operation === "list" || range === undefined) return bytes;
  return bytes.subarray(range.offset, range.offset + range.length);
}

function nativeListResult(
  result: SecureWorkspaceNativeBytesResult,
  request: SecureWorkspaceNativeIORequest,
): SecureWorkspaceNativeListResult {
  if (!result.ok) return result;
  const { relativePath } = request;
  try {
    const entries = decodeSecureWorkspaceNativeDirectory(result.bytes).filter(
      (entry) =>
        !deniedFor(request, relativePath === "" ? entry.name : `${relativePath}/${entry.name}`),
    );
    return { ok: true, entries: Object.freeze(entries), info: result.info };
  } catch {
    return { ok: false, reason: "protocol-invalid" };
  } finally {
    result.bytes.fill(0);
  }
}

function exactNativeFileIO(
  io: SecureWorkspaceNativeFileIO,
  current: () => boolean,
  refusal: SecureWorkspaceTextReadFailure,
): SecureWorkspaceNativeFileIO {
  const read = io.readBytes.bind(io),
    stat = io.stat.bind(io),
    list = io.list.bind(io);
  return Object.freeze({
    readBytes: async (
      request: SecureWorkspaceNativeBytesRequest,
    ): Promise<SecureWorkspaceNativeBytesResult> => {
      if (!current()) return { ok: false, reason: refusal };
      const result = await read(captureNativeRequest(request, current));
      if (current()) return result;
      if (result.ok) result.bytes.fill(0);
      return { ok: false, reason: refusal };
    },
    stat: async (
      request: SecureWorkspaceNativeIORequest,
    ): Promise<SecureWorkspaceNativeStatResult> => {
      if (!current()) return { ok: false, reason: refusal };
      const result = await stat(captureNativeRequest(request, current));
      return current() ? result : { ok: false, reason: refusal };
    },
    list: exactListing(list, current, refusal),
  });
}

function exactTextRead(
  read: SecureWorkspaceTextReadPort["readText"],
  current: () => boolean,
  refusal: SecureWorkspaceTextReadFailure,
): SecureWorkspaceTextReadPort["readText"] {
  return async (request) => {
    if (!current()) return { ok: false, reason: refusal };
    const result = await read(request);
    return current() ? result : { ok: false, reason: refusal };
  };
}

function exactListing<Result>(
  list: (request: SecureWorkspaceNativeIORequest) => Promise<Result>,
  current: () => boolean,
  refusal: SecureWorkspaceTextReadFailure,
): (
  request: SecureWorkspaceNativeIORequest,
) => Promise<Result | { readonly ok: false; readonly reason: SecureWorkspaceTextReadFailure }> {
  return async (request) => {
    if (!current()) return { ok: false, reason: refusal };
    const result = await list(captureNativeRequest(request, current));
    return current() ? result : { ok: false, reason: refusal };
  };
}

function validNativeRequest(
  request: SecureWorkspaceNativeBytesRequest,
  operation: SecureWorkspaceNativeOperation,
): boolean {
  return (
    isSecureWorkspaceNativeRelativePath(request.relativePath) &&
    !deniedFor(request, request.relativePath) &&
    isSecureWorkspaceNativeRange(request.range) &&
    (operation === "read" || request.range === undefined)
  );
}

function decodeNativeHelperResponse(
  response: Uint8Array,
  request: SecureWorkspaceNativeRequest,
):
  | { readonly kind: "settled"; readonly result: SecureWorkspaceNativeBytesResult }
  | { readonly kind: "access-denied" } {
  try {
    const decoded = decodeSecureWorkspaceNativeResponse(response);
    return decoded.status === "access-denied"
      ? { kind: "access-denied" }
      : { kind: "settled", result: nativeResult(decoded, request) };
  } catch {
    return { kind: "settled", result: { ok: false, reason: "protocol-invalid" } };
  }
}

function captureNativeRequest(
  request: SecureWorkspaceNativeBytesRequest,
  current?: () => boolean,
): SecureWorkspaceNativeBytesRequest {
  const relativePath = request.relativePath;
  const signal = request.signal;
  const range = request.range;
  const guard = request.isCurrent;
  const exception = request.denyListException;
  return Object.freeze({
    relativePath,
    ...(request.runId === undefined ? {} : { runId: request.runId }),
    ...(signal === undefined ? {} : { signal }),
    ...(exception === "repository-claude-skill" ? { denyListException: exception } : {}),
    ...(range === undefined ? {} : { range: Object.freeze({ ...range }) }),
    ...(current === undefined && guard === undefined
      ? {}
      : { isCurrent: (): boolean => current?.() !== false && guard?.() !== false }),
  });
}
