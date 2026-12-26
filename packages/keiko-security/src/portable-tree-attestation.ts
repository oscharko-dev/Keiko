import { createHash, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  readdirSync,
  type BigIntStats,
  type Dir,
  type Dirent,
} from "node:fs";
import { lstat, open, opendir, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  emitSecurityLogEvent,
  securityErrorKind,
  type SecurityLogSink,
  nullSecurityLogSink,
} from "./log-port.js";
import {
  inspectWindowsOwnerPrivateFilesAsync,
  WINDOWS_OWNER_PRIVATE_MAX_FILES,
  windowsOwnerPrivateDirectoryVerdict,
  windowsOwnerPrivateVerdict,
  type WindowsOwnerPrivateVerdict,
} from "./windows-owner-private.js";

const TREE_HASH_SCHEMA = "KHT1";
const MAX_TREE_ENTRIES = 60_000;
const MAX_TREE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_TREE_PATH_BYTES = 16 * 1024 * 1024;
/**
 * The largest single file a portable payload may carry. Every reader hashes or copies in fixed-size
 * chunks, so this bounds work, not memory; it stays below the tree bound. 256 MiB refused OpenCode
 * 2.4.1's Windows executable (278,383,496 bytes) and with it every Windows Coding run (#4495).
 */
export const PORTABLE_MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_FILE_BYTES = PORTABLE_MAX_FILE_BYTES;
const MAX_SELECTED_PATHS = 8;
const BUFFER_BYTES = 64 * 1024;
const ASYNC_READS_PER_YIELD = 64;
const ASYNC_IO_STEPS_PER_YIELD = 256;
// A replaced FIFO must not trap admission before its descriptor type is checked.
const PORTABLE_TREE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_TIMER_MS = 2_147_483_647;
const SHA256 = /^[a-f0-9]{64}$/u;

// What differed between the two looks at a tree, never where: no name or path leaves this module.
const TREE_DIFFERENCES = [
  "entry-count",
  "name",
  "dev",
  "ino",
  "mode",
  "nlink",
  "size",
  "mtime",
  "ctime",
  "birthtime",
  "uid",
  "gid",
  "content",
  "foreign-writer",
  "writers-unproven",
] as const;
type TreeDifference = (typeof TREE_DIFFERENCES)[number];

// Why the access lists do not show that only trusted accounts may change the tree.
const TREE_WRITER_REFUSALS = [
  "foreign-write",
  "null-dacl",
  "foreign-owner",
  "foreign-access",
  "unsupported-ace",
  "malformed-descriptor",
  "unavailable",
  "not-regular-file",
  "not-directory",
  "replaced",
  "unanswered",
  "inspection-failed",
  "too-many-entries",
] as const;
export type TreeWriterRefusal = (typeof TREE_WRITER_REFUSALS)[number];
// The refusals that found a right to write. Every other one only leaves the question open.
const FOREIGN_WRITE_REFUSALS: ReadonlySet<TreeWriterRefusal> = new Set([
  "foreign-write",
  "null-dacl",
]);

interface TreeChange {
  readonly differs: readonly TreeDifference[];
  readonly writerRefusals?: readonly TreeWriterRefusal[];
  readonly entryKind?: "directory" | "file";
}

const SECURITY_PORTABLE_TREE_ATTESTATION_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.portable-tree-attestation.failed",
  category: "security",
  owner: "keiko-security",
  emitter: "portable-tree-attestation.logAttestationFailure",
  fields: {
    driver: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["async", "sync"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    // Set when the tree changed between the two looks.
    differs: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      values: [...TREE_DIFFERENCES],
      maxLength: 16,
      maxItems: 15,
    },
    // Set beside `foreign-writer` and `writers-unproven`: every reason once, the first one found first.
    writerRefusals: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      values: [...TREE_WRITER_REFUSALS],
      maxLength: 32,
      maxItems: 13,
    },
    entryKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["directory", "file"],
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["portable-tree-attestation"],
  proofIds: ["security.portable-tree-attestation.failed.driver"],
  releaseImpact: "patch",
});

// A permission edit moves only the change time. A sidecar tree whose finished look differed in nothing
// else is read again from the start, this often; every later look must match the earlier one in
// everything but that time, and hash to the same. A change found before the look has a digest is
// refused at once: there is nothing to hold the next look against.
const MAX_REPEATS = 2;

const SECURITY_PORTABLE_TREE_ATTESTATION_REPEATED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.portable-tree-attestation.repeated",
  category: "security",
  owner: "keiko-security",
  emitter: "portable-tree-attestation.logAttestationRepeat",
  fields: {
    driver: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["async", "sync"],
    },
    attempt: { type: "integer", dataClass: "count", required: true },
    entryKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["directory", "file"],
    },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "failure-cluster",
  failureClasses: ["portable-tree-attestation"],
  proofIds: ["security.portable-tree-attestation.repeated.driver"],
  releaseImpact: "patch",
});

export interface PortableTreeKht1Operation {
  readonly signal?: AbortSignal | undefined;
  readonly deadline: number;
  readonly now: () => number;
  readonly yieldControl: () => Promise<void>;
  readonly securityLogSink?: SecurityLogSink | undefined;
  /**
   * Why others than the signed-in user and Windows may change these entries, or why that is not
   * known; nothing where only those may. It is asked before each repeated look, and the tree is only
   * read again where there is no refusal; without this check (other platforms) it is never read
   * again. The signal ends with the operation's own signal or deadline.
   */
  readonly confirmWriters?: TreeWriterCheck | undefined;
}

export type TreeWriterCheck = (
  entries: readonly TreeWriterEntry[],
  signal: AbortSignal,
) => Promise<readonly TreeWriterRefusal[]>;

export interface TreeWriterEntry {
  readonly path: string;
  readonly directory: boolean;
  readonly dev: bigint;
  readonly ino: bigint;
}

export class PortableTreeAttestationError extends Error {
  public constructor(
    message: string,
    public readonly kind: "cancelled" | "integrity" | "timeout" = "integrity",
    public readonly change?: TreeChange,
  ) {
    super(message);
    this.name = "PortableTreeAttestationError";
  }
}

function fail(message: string, kind: "cancelled" | "integrity" | "timeout" = "integrity"): never {
  throw new PortableTreeAttestationError(message, kind);
}

// What a finished look saw, for the failure that found only its change times moved.
interface TreeLook {
  readonly treeSha256: string;
  readonly snapshot: TreeSnapshot;
}
const lookOfFailure = new WeakMap<Error, TreeLook>();

function failChanged(change: TreeChange, look?: TreeLook): never {
  const error = new PortableTreeAttestationError(
    "portable handoff tree changed during attestation",
    "integrity",
    change,
  );
  if (look !== undefined) lookOfFailure.set(error, look);
  throw error;
}

function assertDeadline(deadline: number): void {
  if (!Number.isSafeInteger(deadline) || deadline < 1) {
    fail("portable handoff operation deadline is invalid");
  }
}

function assertAsyncOperation(operation: PortableTreeKht1Operation): void {
  if (operation.signal?.aborted === true) {
    fail("portable handoff preparation was cancelled", "cancelled");
  }
  if (operation.now() > operation.deadline) {
    fail("portable handoff preparation timed out", "timeout");
  }
}

function assertSyncOperation(deadline: number): void {
  if (Date.now() > deadline) fail("portable handoff preparation timed out", "timeout");
}

interface TreeBudget {
  entries: number;
  pathBytes: number;
}

interface TreeEntrySnapshot {
  readonly name: string;
  readonly stat: BigIntStats;
}

interface TreeSnapshot {
  readonly directories: readonly TreeEntrySnapshot[];
  readonly files: readonly TreeEntrySnapshot[];
  readonly legacyFiles?: readonly TreeEntrySnapshot[];
}

type IoRequest =
  | { readonly kind: "lstat"; readonly path: string }
  | { readonly kind: "directory-order"; readonly path: string }
  | {
      readonly kind: "open-directory";
      readonly id: number;
      readonly path: string;
      readonly expected: BigIntStats;
    }
  | { readonly kind: "read-directory"; readonly id: number }
  | { readonly kind: "close-directory"; readonly id: number }
  | { readonly kind: "open-file"; readonly id: number; readonly path: string }
  | { readonly kind: "fstat-file"; readonly id: number }
  | { readonly kind: "read-file"; readonly id: number }
  | { readonly kind: "close-file"; readonly id: number };

export interface PortableSidecarTreeAttestation {
  readonly treeSha256: string;
  readonly selectedFileSha256?: string;
  readonly selectedFileSha256ByPath?: Readonly<Record<string, string>>;
}

type TreeMachine = Generator<IoRequest, PortableSidecarTreeAttestation, unknown>;

/** The existing portable sidecar tuple format; KHT1 uses its separate fixed projection. */
export function computePortableSidecarPayloadTreeDigest(
  entries: readonly { readonly relativePath: string; readonly sha256: string }[],
): string {
  const hash = createHash("sha256");
  const sorted = [...entries].sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath),
  );
  for (const entry of sorted) hash.update(`${entry.relativePath}\0${entry.sha256}\0`);
  return hash.digest("hex");
}

function selectedArtifactPaths(
  paths: readonly string[] | undefined,
): readonly string[] | undefined {
  if (paths === undefined) return undefined;
  if (paths.length > MAX_SELECTED_PATHS)
    fail("portable handoff selected artifact count is too large");
  const selected = [...paths];
  if (new Set(selected).size !== selected.length) fail("portable handoff selected paths repeat");
  let bytes = 0;
  for (const path of selected) {
    if (
      path.includes("\\") ||
      path.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      fail("portable handoff selected artifact path is unsafe");
    }
    bytes += Buffer.byteLength(path, "utf8");
  }
  if (bytes > MAX_TREE_PATH_BYTES) fail("portable handoff selected paths are too large");
  return selected;
}

function selectedArtifactDigests(
  entries: readonly { readonly relativePath: string; readonly sha256: string }[],
  paths: readonly string[] | undefined,
): Readonly<Record<string, string>> | undefined {
  if (paths === undefined) return undefined;
  const selected = paths.map((path) => {
    const entry = entries.find((candidate) => candidate.relativePath === path);
    if (entry === undefined) fail("portable handoff selected artifact is missing");
    return [path, entry.sha256] as const;
  });
  return Object.freeze(Object.fromEntries<string>(selected));
}

function recordTreeEntry(budget: TreeBudget, name: string): void {
  budget.entries += 1;
  budget.pathBytes += Buffer.byteLength(name, "utf8");
  if (budget.entries > MAX_TREE_ENTRIES) fail("portable handoff tree has too many entries");
  if (budget.pathBytes > MAX_TREE_PATH_BYTES) fail("portable handoff tree paths are too large");
}

function treeEntryKind(entry: Dirent, stat: BigIntStats): "directory" | "file" {
  if (entry.isDirectory() && stat.isDirectory() && !stat.isSymbolicLink()) return "directory";
  if (entry.isFile() && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n) return "file";
  fail("portable handoff tree contains an unsupported entry");
}

function portablePath(root: string, name: string): string {
  return name === "" ? root : join(root, ...name.split("/"));
}

interface SnapshotTraversal {
  readonly root: string;
  readonly handles: { next: number };
  readonly files: TreeEntrySnapshot[];
  readonly directorySnapshots: TreeEntrySnapshot[];
  readonly directories: TreeEntrySnapshot[];
  readonly budget: TreeBudget;
  readonly orderedChildren?: Map<string, TreeEntrySnapshot[]>;
}

function* readSnapshotDirectory(
  traversal: SnapshotTraversal,
  directory: TreeEntrySnapshot,
): Generator<IoRequest, void, unknown> {
  const relativeDirectory = directory.name;
  const children: TreeEntrySnapshot[] = [];
  traversal.orderedChildren?.set(relativeDirectory, children);
  const id = traversal.handles.next;
  traversal.handles.next += 1;
  yield {
    kind: "open-directory",
    id,
    path: portablePath(traversal.root, relativeDirectory),
    expected: directory.stat,
  };
  try {
    for (;;) {
      const entry = (yield { kind: "read-directory", id }) as Dirent | null;
      if (entry === null) return;
      const name = relativeDirectory === "" ? entry.name : `${relativeDirectory}/${entry.name}`;
      recordTreeEntry(traversal.budget, name);
      const stat = (yield {
        kind: "lstat",
        path: portablePath(traversal.root, name),
      }) as BigIntStats;
      const kind = treeEntryKind(entry, stat);
      const snapshot = { name, stat };
      if (traversal.orderedChildren !== undefined) children.push(snapshot);
      if (kind === "directory") {
        traversal.directories.push(snapshot);
        traversal.directorySnapshots.push(snapshot);
      } else {
        traversal.files.push({ name, stat });
      }
    }
  } finally {
    yield { kind: "close-directory", id };
  }
}

function* snapshotTree(
  root: string,
  handles: { next: number },
  legacyOrder = false,
): Generator<IoRequest, TreeSnapshot, unknown> {
  const rootStat = (yield { kind: "lstat", path: root }) as BigIntStats;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    fail("portable handoff tree root is unsafe");
  }

  const files: TreeEntrySnapshot[] = [];
  const directorySnapshots: TreeEntrySnapshot[] = [{ name: "", stat: rootStat }];
  const directories: TreeEntrySnapshot[] = [{ name: "", stat: rootStat }];
  const budget: TreeBudget = { entries: 0, pathBytes: 0 };
  const orderedChildren = legacyOrder ? new Map<string, TreeEntrySnapshot[]>() : undefined;
  const traversal = {
    root,
    handles,
    files,
    directorySnapshots,
    directories,
    budget,
    ...(orderedChildren === undefined ? {} : { orderedChildren }),
  };
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory === undefined) break;
    yield* readSnapshotDirectory(traversal, directory);
  }
  const legacyFiles =
    orderedChildren === undefined
      ? undefined
      : yield* legacyDepthFirstFiles(root, files, directorySnapshots, orderedChildren);
  return {
    directories: directorySnapshots,
    files,
    ...(legacyFiles === undefined ? {} : { legacyFiles }),
  };
}

function legacyOrderHasTies(files: readonly TreeEntrySnapshot[]): boolean {
  const sorted = [...files].sort((left, right) => left.name.localeCompare(right.name));
  return sorted.some((file, index) => {
    const previous = sorted[index - 1];
    return previous?.name.localeCompare(file.name) === 0;
  });
}

function historicalChildren(
  directory: string,
  names: readonly string[],
  children: readonly TreeEntrySnapshot[],
): TreeEntrySnapshot[] {
  if (names.length !== children.length) failChanged({ differs: ["entry-count"] });
  const captured = new Map(children.map((entry) => [entry.name, entry]));
  return names.map((name) => {
    const path = directory === "" ? name : `${directory}/${name}`;
    const entry = captured.get(path);
    if (entry === undefined) failChanged({ differs: ["name"] });
    captured.delete(path);
    return entry;
  });
}

function assertUnchangedDirectory(expected: BigIntStats, current: BigIntStats): void {
  assertOpenedDirectory(expected, current);
  assertSameEntry({ name: "", stat: expected }, { name: "", stat: current }, "directory");
}

function* restoreHistoricalDirectoryOrder(
  root: string,
  directories: readonly TreeEntrySnapshot[],
  children: Map<string, TreeEntrySnapshot[]>,
): Generator<IoRequest, void, unknown> {
  for (const directory of directories) {
    const path = portablePath(root, directory.name);
    assertUnchangedDirectory(directory.stat, (yield { kind: "lstat", path }) as BigIntStats);
    const names = (yield { kind: "directory-order", path }) as readonly string[];
    children.set(
      directory.name,
      historicalChildren(directory.name, names, children.get(directory.name) ?? []),
    );
    assertUnchangedDirectory(directory.stat, (yield { kind: "lstat", path }) as BigIntStats);
  }
}

// Stable locale sorting only depends on historical DFS input when complete paths collate equally.
// Use the original readdir owner for those ties: opendir order differs, and native order is platform-specific.
function* legacyDepthFirstFiles(
  root: string,
  capturedFiles: readonly TreeEntrySnapshot[],
  directories: readonly TreeEntrySnapshot[],
  children: Map<string, TreeEntrySnapshot[]>,
): Generator<IoRequest, readonly TreeEntrySnapshot[], unknown> {
  if (!legacyOrderHasTies(capturedFiles)) return capturedFiles;
  yield* restoreHistoricalDirectoryOrder(root, directories, children);
  const pending = [...(children.get("") ?? [])].reverse();
  const files: TreeEntrySnapshot[] = [];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry === undefined) break;
    if (entry.stat.isFile()) files.push(entry);
    else pending.push(...[...(children.get(entry.name) ?? [])].reverse());
  }
  return files;
}

function comparePortablePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function sortTreeEntries(entries: readonly TreeEntrySnapshot[]): TreeEntrySnapshot[] {
  return [...entries].sort((left, right) => comparePortablePaths(left.name, right.name));
}

function* portableTreeSnapshot(
  root: string,
  handles: { next: number },
  legacyOrder = false,
): Generator<IoRequest, TreeSnapshot, unknown> {
  const snapshot = yield* snapshotTree(root, handles, legacyOrder);
  return {
    directories: sortTreeEntries(snapshot.directories),
    files: sortTreeEntries(snapshot.files),
    ...(snapshot.legacyFiles === undefined ? {} : { legacyFiles: snapshot.legacyFiles }),
  };
}

const TREE_WIDE_DIFFERENCES = [
  "entry-count",
  "content",
  "foreign-writer",
  "writers-unproven",
] as const satisfies readonly TreeDifference[];
type EntryDifference = Exclude<TreeDifference, (typeof TREE_WIDE_DIFFERENCES)[number]>;

function isEntryDifference(field: TreeDifference): field is EntryDifference {
  return !(TREE_WIDE_DIFFERENCES as readonly TreeDifference[]).includes(field);
}

function entryDifferences(left: TreeEntrySnapshot, right: TreeEntrySnapshot): TreeDifference[] {
  const same: Readonly<Record<EntryDifference, boolean>> = {
    name: left.name === right.name,
    dev: left.stat.dev === right.stat.dev,
    ino: left.stat.ino === right.stat.ino,
    mode: left.stat.mode === right.stat.mode,
    nlink: left.stat.nlink === right.stat.nlink,
    size: left.stat.size === right.stat.size,
    mtime: left.stat.mtimeNs === right.stat.mtimeNs,
    ctime: left.stat.ctimeNs === right.stat.ctimeNs,
    birthtime: left.stat.birthtimeNs === right.stat.birthtimeNs,
    uid: left.stat.uid === right.stat.uid,
    gid: left.stat.gid === right.stat.gid,
  };
  return TREE_DIFFERENCES.filter((field) => isEntryDifference(field) && !same[field]);
}

function assertSameEntry(
  before: TreeEntrySnapshot,
  after: TreeEntrySnapshot | undefined,
  entryKind: "directory" | "file",
): void {
  const differs =
    after === undefined ? (["entry-count"] as const) : entryDifferences(before, after);
  if (differs.length > 0) failChanged({ differs, entryKind });
}

// Every entry is compared before the refusal, so it names all that differed, not only the first.
function assertSameTreeSnapshot(
  before: TreeSnapshot,
  after: TreeSnapshot,
  ignored?: "ctime",
  look?: TreeLook,
): void {
  const differs = new Set<TreeDifference>();
  let entryKind: "directory" | "file" | undefined;
  const compare = (
    kind: "directory" | "file",
    left: TreeEntrySnapshot[],
    right: TreeEntrySnapshot[],
  ): void => {
    const found = left.flatMap((entry, index) => {
      const other = right[index];
      return other === undefined ? (["entry-count"] as const) : entryDifferences(entry, other);
    });
    if (left.length !== right.length) found.push("entry-count");
    const relevant = found.filter((difference) => difference !== ignored);
    if (relevant.length > 0) entryKind ??= kind;
    for (const difference of relevant) differs.add(difference);
  };
  compare("directory", [...before.directories], [...after.directories]);
  compare("file", [...before.files], [...after.files]);
  if (entryKind !== undefined) failChanged({ differs: [...differs], entryKind }, look);
}

function uint32(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function assertOpenedFile(before: BigIntStats, opened: BigIntStats): void {
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1n ||
    !opened.isFile() ||
    opened.nlink !== 1n ||
    before.dev !== opened.dev ||
    before.ino !== opened.ino
  ) {
    fail("portable handoff artifact is unsafe");
  }
  if (opened.size > BigInt(MAX_FILE_BYTES)) fail("portable handoff artifact is too large");
}

function assertOpenedDirectory(expected: BigIntStats, current: BigIntStats): void {
  if (
    !expected.isDirectory() ||
    expected.isSymbolicLink() ||
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    expected.dev !== current.dev ||
    expected.ino !== current.ino
  ) {
    fail("portable handoff directory changed before traversal");
  }
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

function assertStableFile(
  opened: BigIntStats,
  after: BigIntStats,
  current: BigIntStats,
  bytes: number,
): void {
  if (
    BigInt(bytes) !== opened.size ||
    !sameFileIdentity(after, opened) ||
    current.dev !== opened.dev ||
    current.ino !== opened.ino
  ) {
    fail("portable handoff artifact changed");
  }
}

function* digestFile(
  path: string,
  handles: { next: number },
): Generator<IoRequest, Buffer, unknown> {
  const id = handles.next;
  handles.next += 1;
  yield { kind: "open-file", id, path };
  try {
    const before = (yield { kind: "lstat", path }) as BigIntStats;
    const opened = (yield { kind: "fstat-file", id }) as BigIntStats;
    assertOpenedFile(before, opened);
    const hash = createHash("sha256");
    let bytes = 0;
    for (;;) {
      const content = (yield { kind: "read-file", id }) as Buffer;
      if (content.byteLength === 0) break;
      bytes += content.byteLength;
      if (BigInt(bytes) > opened.size || bytes > MAX_FILE_BYTES) {
        fail("portable handoff artifact changed");
      }
      hash.update(content);
    }
    const after = (yield { kind: "fstat-file", id }) as BigIntStats;
    const current = (yield { kind: "lstat", path }) as BigIntStats;
    assertStableFile(opened, after, current, bytes);
    return hash.digest();
  } finally {
    yield { kind: "close-file", id };
  }
}

function* portableTreeMachine(
  root: string,
  projection: "kht1" | "sidecar" = "kht1",
  selectedRelativePath?: string,
  selectedRelativePaths?: readonly string[],
  earlier?: TreeLook,
): TreeMachine {
  const selectedPaths = selectedArtifactPaths(selectedRelativePaths);
  const handles = { next: 1 };
  const snapshot = yield* portableTreeSnapshot(root, handles, projection === "sidecar");
  assertMatchesEarlier(earlier, snapshot);
  const hash = createHash("sha256");
  hash.update(TREE_HASH_SCHEMA, "ascii");
  hash.update(uint32(snapshot.files.length));
  const entries: { relativePath: string; sha256: string }[] = [];
  let selectedFileSha256: string | undefined;
  let totalBytes = 0n;
  for (const file of snapshot.legacyFiles ?? snapshot.files) {
    const path = portablePath(root, file.name);
    const current = (yield { kind: "lstat", path }) as BigIntStats;
    totalBytes += current.size;
    if (totalBytes > BigInt(MAX_TREE_BYTES)) fail("portable handoff tree is too large");
    const digest = yield* digestFile(path, handles);
    if (projection === "sidecar") {
      entries.push({ relativePath: file.name, sha256: digest.toString("hex") });
    } else {
      const nameBytes = Buffer.from(file.name, "utf8");
      hash.update(uint32(nameBytes.byteLength));
      hash.update(nameBytes);
      hash.update(digest);
    }
    if (file.name === selectedRelativePath) selectedFileSha256 = digest.toString("hex");
  }
  const selectedFileSha256ByPath = selectedArtifactDigests(entries, selectedPaths);
  const attestation = {
    treeSha256:
      projection === "sidecar"
        ? computePortableSidecarPayloadTreeDigest(entries)
        : hash.digest("hex"),
    ...(selectedFileSha256 === undefined ? {} : { selectedFileSha256 }),
    ...(selectedFileSha256ByPath === undefined ? {} : { selectedFileSha256ByPath }),
  };
  assertSameContent(earlier, attestation.treeSha256);
  const after = yield* portableTreeSnapshot(root, handles);
  assertSameTreeSnapshot(snapshot, after, undefined, {
    treeSha256: attestation.treeSha256,
    snapshot: after,
  });
  return attestation;
}

interface SyncFileResource {
  readonly kind: "file";
  readonly descriptor: number;
  readonly buffer: Buffer;
}

interface SyncDirectoryResource {
  readonly kind: "directory";
  readonly handle: Dir;
}

type SyncResource = SyncFileResource | SyncDirectoryResource;

class SyncIo {
  readonly #resources = new Map<number, SyncResource>();

  public execute(request: IoRequest): unknown {
    switch (request.kind) {
      case "lstat":
        return lstatSync(request.path, { bigint: true });
      case "directory-order":
        return readdirSync(request.path);
      case "open-directory":
        this.#openDirectory(request);
        return undefined;
      case "read-directory":
        return this.#directory(request.id).handle.readSync();
      case "close-directory":
        this.#directory(request.id).handle.closeSync();
        this.#resources.delete(request.id);
        return undefined;
      case "open-file":
        this.#resources.set(request.id, {
          kind: "file",
          descriptor: openSync(request.path, PORTABLE_TREE_READ_FLAGS),
          buffer: Buffer.allocUnsafe(BUFFER_BYTES),
        });
        return undefined;
      case "fstat-file":
        return fstatSync(this.#file(request.id).descriptor, { bigint: true });
      case "read-file": {
        const file = this.#file(request.id);
        const bytes = readSync(file.descriptor, file.buffer, 0, file.buffer.length, null);
        return file.buffer.subarray(0, bytes);
      }
      case "close-file":
        closeSync(this.#file(request.id).descriptor);
        this.#resources.delete(request.id);
        return undefined;
    }
  }

  public closeAll(): void {
    for (const resource of this.#resources.values()) {
      try {
        if (resource.kind === "file") closeSync(resource.descriptor);
        else resource.handle.closeSync();
      } catch {
        // Preserve the primary attestation failure while still attempting every close.
      }
    }
    this.#resources.clear();
  }

  #file(id: number): SyncFileResource {
    const resource = this.#resources.get(id);
    if (resource?.kind !== "file") throw new Error("portable tree file handle is unavailable");
    return resource;
  }

  #directory(id: number): SyncDirectoryResource {
    const resource = this.#resources.get(id);
    if (resource?.kind !== "directory") {
      throw new Error("portable tree directory handle is unavailable");
    }
    return resource;
  }

  #openDirectory(request: Extract<IoRequest, { readonly kind: "open-directory" }>): void {
    const handle = opendirSync(request.path);
    try {
      assertOpenedDirectory(request.expected, lstatSync(request.path, { bigint: true }));
      this.#resources.set(request.id, { kind: "directory", handle });
    } catch (error) {
      try {
        handle.closeSync();
      } catch {
        // Preserve the directory-identity failure.
      }
      throw error;
    }
  }
}

interface AsyncFileResource {
  readonly kind: "file";
  readonly handle: FileHandle;
  readonly buffer: Buffer;
}

interface AsyncDirectoryResource {
  readonly kind: "directory";
  readonly handle: Dir;
}

type AsyncResource = AsyncFileResource | AsyncDirectoryResource;

class AsyncIo {
  readonly #resources = new Map<number, AsyncResource>();

  public async execute(request: IoRequest): Promise<unknown> {
    switch (request.kind) {
      case "lstat":
        return await lstat(request.path, { bigint: true });
      case "directory-order":
        return await readdir(request.path);
      case "open-directory":
        await this.#openDirectory(request);
        return undefined;
      case "read-directory":
        return await this.#resource(request.id, "directory").handle.read();
      case "close-directory":
        await this.#resource(request.id, "directory").handle.close();
        this.#resources.delete(request.id);
        return undefined;
      case "open-file":
        this.#resources.set(request.id, {
          kind: "file",
          handle: await open(request.path, PORTABLE_TREE_READ_FLAGS),
          buffer: Buffer.allocUnsafe(BUFFER_BYTES),
        });
        return undefined;
      case "fstat-file":
        return await this.#resource(request.id, "file").handle.stat({ bigint: true });
      case "read-file": {
        const file = this.#resource(request.id, "file");
        const result = await file.handle.read(file.buffer, 0, file.buffer.length, null);
        return file.buffer.subarray(0, result.bytesRead);
      }
      case "close-file":
        await this.#resource(request.id, "file").handle.close();
        this.#resources.delete(request.id);
        return undefined;
    }
  }

  public async closeAll(): Promise<void> {
    const resources = [...this.#resources.values()];
    this.#resources.clear();
    await Promise.allSettled(
      resources.map(async (resource) => {
        await resource.handle.close();
      }),
    );
  }

  #resource(id: number, kind: "file"): AsyncFileResource;
  #resource(id: number, kind: "directory"): AsyncDirectoryResource;
  #resource(id: number, kind: AsyncResource["kind"]): AsyncResource {
    const resource = this.#resources.get(id);
    if (resource?.kind !== kind) {
      throw new Error(`portable tree ${kind} handle is unavailable`);
    }
    return resource;
  }

  async #openDirectory(
    request: Extract<IoRequest, { readonly kind: "open-directory" }>,
  ): Promise<void> {
    const handle = await opendir(request.path);
    try {
      assertOpenedDirectory(request.expected, await lstat(request.path, { bigint: true }));
      this.#resources.set(request.id, { kind: "directory", handle });
    } catch (error) {
      try {
        await handle.close();
      } catch {
        // Preserve the directory-identity failure.
      }
      throw error;
    }
  }
}

function runTreeMachineSync(
  machine: TreeMachine,
  deadline: number,
): PortableSidecarTreeAttestation {
  assertDeadline(deadline);
  const io = new SyncIo();
  let response: unknown;
  try {
    for (;;) {
      assertSyncOperation(deadline);
      const step = machine.next(response);
      if (step.done) return step.value;
      response = io.execute(step.value);
    }
  } finally {
    io.closeAll();
  }
}

async function runTreeMachineAsync(
  machine: TreeMachine,
  operation: PortableTreeKht1Operation,
): Promise<PortableSidecarTreeAttestation> {
  assertDeadline(operation.deadline);
  const io = new AsyncIo();
  let response: unknown;
  let readSteps = 0;
  let ioSteps = 0;
  try {
    for (;;) {
      assertAsyncOperation(operation);
      const step = machine.next(response);
      if (step.done) return step.value;
      response = await io.execute(step.value); // NOSONAR typescript:S9382 -- each step depends on the answer before it
      if (step.value.kind === "read-file") readSteps += 1;
      ioSteps += 1;
      if (readSteps >= ASYNC_READS_PER_YIELD || ioSteps >= ASYNC_IO_STEPS_PER_YIELD) {
        readSteps = 0;
        ioSteps = 0;
        await operation.yieldControl(); // NOSONAR typescript:S9382 -- the pause between steps is the purpose
      }
    }
  } finally {
    await io.closeAll();
  }
}

function changeFields(error: unknown): Partial<TreeChange> {
  return error instanceof PortableTreeAttestationError ? (error.change ?? {}) : {};
}

// The look to hold the next one against, where every entry differed in its change time alone.
function repeatableLook(error: unknown): TreeLook | undefined {
  if (!(error instanceof PortableTreeAttestationError)) return undefined;
  const differs = error.change?.differs;
  return differs?.length === 1 && differs[0] === "ctime" ? lookOfFailure.get(error) : undefined;
}

function assertMatchesEarlier(earlier: TreeLook | undefined, snapshot: TreeSnapshot): void {
  if (earlier !== undefined) assertSameTreeSnapshot(earlier.snapshot, snapshot, "ctime");
}

function assertSameContent(earlier: TreeLook | undefined, digest: string): void {
  if (earlier !== undefined && earlier.treeSha256 !== digest) {
    failChanged({ differs: ["content"] });
  }
}

function writerRefusal(verdict: WindowsOwnerPrivateVerdict): readonly TreeWriterRefusal[] {
  return verdict.kind === "refused" ? [verdict.reason] : [];
}

/** Reads each entry's access list and names every reason not to trust it, each once. */
export async function windowsTreeWriterRefusals(
  entries: readonly TreeWriterEntry[],
  signal: AbortSignal,
  securityLogSink: SecurityLogSink,
  inspect = inspectWindowsOwnerPrivateFilesAsync,
): Promise<readonly TreeWriterRefusal[]> {
  if (entries.length > WINDOWS_OWNER_PRIVATE_MAX_FILES) return ["too-many-entries"];
  const { principal, files } = await inspect(
    entries.map((entry) => entry.path),
    { securityLogSink },
    signal,
  );
  const refusals = entries.flatMap((entry, index): readonly TreeWriterRefusal[] => {
    const facts = files[index];
    if (facts === undefined) return ["unanswered"];
    return writerRefusal(
      entry.directory
        ? windowsOwnerPrivateDirectoryVerdict(facts, principal, entry)
        : windowsOwnerPrivateVerdict(facts, principal, entry),
    );
  });
  return [...new Set(refusals)];
}

function writerCheck(operation: PortableTreeKht1Operation): TreeWriterCheck | undefined {
  if (operation.confirmWriters !== undefined) return operation.confirmWriters;
  if (process.platform !== "win32") return undefined;
  return (entries, signal) =>
    windowsTreeWriterRefusals(entries, signal, operation.securityLogSink ?? nullSecurityLogSink());
}

function operationSignal(operation: PortableTreeKht1Operation): AbortSignal {
  const remainingMs = Math.ceil(operation.deadline - operation.now());
  const expiry = AbortSignal.timeout(Math.min(Math.max(1, remainingMs), MAX_TIMER_MS));
  return operation.signal === undefined ? expiry : AbortSignal.any([operation.signal, expiry]);
}

// Asked before the tree is read again, never after: whoever could still write when the earlier look
// ended may have done so since, and the look that follows reads what they left. An access list that
// cannot be read answers nothing, so it refuses too. A stop or an expired deadline during the read
// stays what it is.
async function assertTrustedWriters(
  root: string,
  { snapshot }: TreeLook,
  confirm: TreeWriterCheck,
  operation: PortableTreeKht1Operation,
): Promise<void> {
  const entry =
    (directory: boolean) =>
    (seen: TreeEntrySnapshot): TreeWriterEntry => ({
      path: portablePath(root, seen.name),
      directory,
      dev: seen.stat.dev,
      ino: seen.stat.ino,
    });
  const entries = [...snapshot.directories.map(entry(true)), ...snapshot.files.map(entry(false))];
  const signal = operationSignal(operation);
  const writerRefusals = await confirm(entries, signal).catch((): readonly TreeWriterRefusal[] => [
    "inspection-failed",
  ]);
  assertAsyncOperation(operation);
  if (signal.aborted) fail("portable handoff preparation timed out", "timeout");
  if (writerRefusals.length === 0) return;
  const foreign = writerRefusals.some((refusal) => FOREIGN_WRITE_REFUSALS.has(refusal));
  failChanged({ differs: [foreign ? "foreign-writer" : "writers-unproven"], writerRefusals });
}

function logAttestationRepeat(
  sink: SecurityLogSink | undefined,
  attempt: number,
  error: unknown,
): void {
  const entryKind = changeFields(error).entryKind;
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      SECURITY_PORTABLE_TREE_ATTESTATION_REPEATED_OPERATION,
      { level: "warn" },
      { driver: "async", attempt, ...(entryKind === undefined ? {} : { entryKind }) },
    ),
  );
}

function logAttestationFailure(
  sink: SecurityLogSink | undefined,
  driver: "async" | "sync",
  error: unknown,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      SECURITY_PORTABLE_TREE_ATTESTATION_FAILED_OPERATION,
      { level: "error", errorKind: attestationErrorKind(error) },
      { driver, failureKind: securityErrorKind(error), ...changeFields(error) },
    ),
  );
}

function attestationErrorKind(error: unknown): "cancelled" | "timeout" | "validation-failed" {
  if (!(error instanceof PortableTreeAttestationError)) return "validation-failed";
  if (error.kind === "cancelled") return "cancelled";
  if (error.kind === "timeout") return "timeout";
  return "validation-failed";
}

export async function hashPortableTreeKht1(
  root: string,
  operation: PortableTreeKht1Operation,
): Promise<string> {
  try {
    return (await runTreeMachineAsync(portableTreeMachine(root), operation)).treeSha256;
  } catch (error) {
    logAttestationFailure(operation.securityLogSink, "async", error);
    throw error;
  }
}

/** Full stable content attestation in the approved legacy sidecar format, sharing the KHT1 IO owner. */
export async function attestPortableSidecarTree(
  root: string,
  selectedRelativePath: string,
  operation: PortableTreeKht1Operation,
  selectedRelativePaths?: readonly string[],
): Promise<PortableSidecarTreeAttestation> {
  const look = (earlier?: TreeLook): Promise<PortableSidecarTreeAttestation> =>
    runTreeMachineAsync(
      portableTreeMachine(root, "sidecar", selectedRelativePath, selectedRelativePaths, earlier),
      operation,
    );
  try {
    return await settledLook(root, operation, look);
  } catch (error) {
    logAttestationFailure(operation.securityLogSink, "async", error);
    throw error;
  }
}

/** Looks again where only change times moved and nobody else may write, at most `MAX_REPEATS` times. */
async function settledLook(
  root: string,
  operation: PortableTreeKht1Operation,
  look: (earlier?: TreeLook) => Promise<PortableSidecarTreeAttestation>,
  earlier?: TreeLook,
  attempt = 1,
): Promise<PortableSidecarTreeAttestation> {
  try {
    return await look(earlier);
  } catch (error) {
    const repeatable = repeatableLook(error);
    const confirm = writerCheck(operation);
    if (repeatable === undefined || confirm === undefined || attempt > MAX_REPEATS) throw error;
    await assertTrustedWriters(root, repeatable, confirm, operation);
    logAttestationRepeat(operation.securityLogSink, attempt, error);
    return settledLook(root, operation, look, repeatable, attempt + 1);
  }
}

/** Fresh stable sidecar content evidence for callers with an existing synchronous boundary. */
export function attestPortableSidecarTreeSync(
  root: string,
  selectedRelativePath: string,
  deadline: number,
  securityLogSink?: SecurityLogSink,
  selectedRelativePaths?: readonly string[],
): PortableSidecarTreeAttestation {
  try {
    return runTreeMachineSync(
      portableTreeMachine(root, "sidecar", selectedRelativePath, selectedRelativePaths),
      deadline,
    );
  } catch (error) {
    logAttestationFailure(securityLogSink, "sync", error);
    throw error;
  }
}

export function attestPortableTreeKht1Sync(
  root: string,
  expectedSha256: string,
  deadline: number,
  securityLogSink?: SecurityLogSink,
): void {
  try {
    if (!SHA256.test(expectedSha256)) fail("portable handoff tree digest is invalid");
    const actual = Buffer.from(
      runTreeMachineSync(portableTreeMachine(root), deadline).treeSha256,
      "hex",
    );
    const expected = Buffer.from(expectedSha256, "hex");
    if (!timingSafeEqual(actual, expected)) fail("portable handoff tree digest mismatch");
  } catch (error) {
    logAttestationFailure(securityLogSink, "sync", error);
    throw error;
  }
}
