import { createGitProcessRunner, gitEnv } from "@oscharko-dev/keiko-git";
import type { GitProcessResult } from "@oscharko-dev/keiko-git";
import {
  AT_HEAD,
  type GovernedIndexRecord,
  type GovernedIndexTransition,
  isGovernedIndexPath,
} from "./governedIndexPaths.js";
import { observedGitRunner } from "../gitProcessActivity.js";
import { processServerLogSink } from "../process-log-sink.js";
import { releaseAbandonedLocksBefore } from "../gitDelivery/abandonedGitLocks.js";
import { logGitIndexCleanupIncomplete } from "../gitDelivery/indexCleanupLog.js";
import {
  type GitIndexTransactionObserver,
  observeGitIndexTransactions,
  withGitIndexTransaction,
} from "@oscharko-dev/keiko-workspace/internal/git-index";
import type { CodingWorkbenchRuntimeRevertIndexOutcome } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

/**
 * What an undo does to the Git index (U-34b). The runtime restores worktree files only, so a path
 * the turn staged through Keiko's governed staging stayed staged with the content the turn gave it:
 * a commit from the Git window would then commit exactly what Keiko had just said was undone.
 *
 * The index is read, never guessed, at three moments: when the human's turn starts (`start`), when
 * the turn settles (`settled`) and when the undo runs (the live index). A path is the turn's own
 * when its index state differs between the start and the settled image. The undo puts such a path
 * back to its turn-start state, under Git's own index lock and in a private copy that replaces the
 * live index only when every touched path still holds exactly the state the turn left (a person's
 * staging after the turn is never overwritten) and every restored path then verifiably holds its
 * turn-start state. A path the person staged before the turn keeps that staging, since the
 * turn-start entry is what is restored. The "state the turn left" is never read off the end-of-turn
 * index: governed staging records the entry each of its mutations wrote, and a path is restored
 * only while the index still holds that recorded entry, so a person's own staging of the same path
 * (before the turn settled or after it) is never mistaken for the turn's. Anything that cannot be proven changes nothing and says so
 * with a closed outcome. Restore leaves the index at the turn start: the files need staging again.
 */

const ABSENT_MODE = "000000";
const READ_MAX_BYTES = 16 * 1_024 * 1_024;
const GIT_TIMEOUT_MS = 60_000;
/** Paths restored by one `git restore` invocation, so the argument vector stays bounded. */
const RESTORE_BATCH = 200;
/** Characters one Git invocation may carry (Windows caps a command line at 32,767). */
const ARGV_BUDGET_CHARS = 16_000;
/**
 * The explicit index entries (paths whose turn-start state is a person's own staging, not HEAD's)
 * one undo puts back; the rest is reported as `partial`. Each one becomes a move a Restore makes
 * again, so this bounds what the undo keeps in memory and retries. It is not a process bound:
 * the entries are written in batches (`runInBatches`).
 */
const EXPLICIT_RESTORE_MAX = 64;

export interface TurnIndexImage {
  readonly headSha: string;
  /** Every path whose index entry differs from HEAD, with the entry the index holds. */
  readonly staged: ReadonlyMap<string, string>;
}

/** What the turn's index record holds: the start, and the settled image once the turn settled. */
export interface TurnIndexRecord {
  /**
   * `undefined` inside the promise when there is no index to read (not a repository, no commit);
   * `unreadable` when there is one that cannot be proven (a conflict, an intent-to-add entry).
   */
  start: Promise<IndexRead>;
  /** Cleared when a continuation step begins: the image of an earlier step is stale from then on. */
  settled?: Promise<IndexRead> | undefined;
  /** The first error a read of this turn's index ended on, for the undo to put on the log. */
  failure?: unknown;
}

/** An index image, no index to read, or one that cannot be proven. */
export type IndexRead = TurnIndexImage | "unreadable" | undefined;

export interface TurnIndexRestoreResult {
  readonly outcome: CodingWorkbenchRuntimeRevertIndexOutcome | undefined;
  /** Paths the turn staged and the undo put back; a count, never a path. */
  readonly restoredCount: number;
}

type GitRun = (args: readonly string[]) => Promise<GitProcessResult>;

const NO_RESTORE: TurnIndexRestoreResult = { outcome: undefined, restoredCount: 0 };
const UNAVAILABLE: TurnIndexRestoreResult = { outcome: "unavailable", restoredCount: 0 };

function gitRunner(root: string, indexFile?: string): GitRun {
  const run = observedGitRunner(
    createGitProcessRunner(() => ({
      ...gitEnv(),
      GIT_LITERAL_PATHSPECS: "1",
      // A repository-configured filesystem monitor is a program; none runs for these reads.
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: "false",
      ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }),
    })),
    processServerLogSink(),
    undefined,
  );
  return (args) =>
    run(args, {
      cwd: root,
      maxBytes: READ_MAX_BYTES,
      timeoutMs: GIT_TIMEOUT_MS,
    });
}

function succeeded(result: GitProcessResult): boolean {
  return result.exitCode === 0 && !result.truncated;
}

/**
 * The staged changes of the index against HEAD, from `git diff-index --cached --raw`. An unmerged
 * path, a malformed record or a read that failed cannot be proven, so the whole image is `undefined`.
 */
async function readIndexImage(run: GitRun): Promise<IndexRead> {
  const headSha = await readHeadOrEmptyTree(run);
  return headSha === undefined ? undefined : readIndexAgainst(run, headSha);
}

async function readIndexAgainst(run: GitRun, headSha: string): Promise<IndexRead> {
  const raw = await run([
    "diff-index",
    "--cached",
    "-z",
    "--raw",
    "--no-renames",
    "--no-abbrev",
    headSha,
  ]);
  if (!succeeded(raw)) return "unreadable";
  const parsed = parseRawIndex(raw.stdout);
  if (parsed === undefined) return "unreadable";
  // An intent-to-add entry (`git add -N`) is recorded as an empty added file but cannot be put back
  // exactly, so an index holding one cannot be proven.
  if (await hasIntentToAdd(run, parsed.emptyAdditions)) return "unreadable";
  return { headSha, staged: parsed.staged };
}

/** The object ids of the empty tree, which an unborn branch's index is staged against. */
const EMPTY_TREE_IDS: ReadonlyMap<string, string> = new Map([
  ["sha1", "4b825dc642cb6eb9a060e54bf8d69288fbee4904"],
  ["sha256", "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"],
]);

/**
 * The commit the index is compared against: HEAD, or the empty tree in a repository whose branch
 * has no commit yet (every staged path is then an addition). `undefined` when there is no
 * repository to read.
 */
async function readHeadOrEmptyTree(run: GitRun): Promise<string | undefined> {
  const head = await run(["rev-parse", "--verify", "-q", "HEAD"]);
  const headSha = head.stdout.trim();
  if (succeeded(head) && headSha !== "") return headSha;
  const format = await run(["rev-parse", "--show-object-format"]);
  if (!succeeded(format)) return undefined;
  return EMPTY_TREE_IDS.get(format.stdout.trim());
}

const RAW_RECORD = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/u;
/** The object ids of the empty blob (SHA-1 and SHA-256 repositories). */
const EMPTY_BLOB_IDS: ReadonlySet<string> = new Set([
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
]);
const INTENT_TO_ADD_FLAG = 0x20000000;
const INTENT_TO_ADD_BATCH = 200;

interface ParsedRaw {
  readonly staged: ReadonlyMap<string, string>;
  /** Added paths holding the empty blob: the only entries that can be intent-to-add. */
  readonly emptyAdditions: readonly string[];
}

function parseRawIndex(stdout: string): ParsedRaw | undefined {
  if (stdout === "") return { staged: new Map(), emptyAdditions: [] };
  if (!stdout.endsWith("\0")) return undefined;
  const fields = stdout.slice(0, -1).split("\0");
  if (fields.length % 2 !== 0) return undefined;
  const staged = new Map<string, string>();
  const emptyAdditions: string[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const entry = parseRawRecord(fields[index], fields[index + 1]);
    if (entry === undefined) return undefined;
    staged.set(entry.path, entry.state);
    if (entry.emptyAddition) emptyAdditions.push(entry.path);
  }
  return { staged, emptyAdditions };
}

function parseRawRecord(
  header: string | undefined,
  path: string | undefined,
): { readonly path: string; readonly state: string; readonly emptyAddition: boolean } | undefined {
  const match = RAW_RECORD.exec(header ?? "");
  if (match === null || path === undefined || path === "" || match[5] === "U") return undefined;
  const emptyAddition = match[1] === ABSENT_MODE && EMPTY_BLOB_IDS.has(match[4] ?? "");
  return { path, state: `${match[2] ?? ""} ${match[4] ?? ""}`, emptyAddition };
}

/** The flags of every `size: N flags: HEX` line of `ls-files --debug`, read token by token. */
function indexEntryFlags(listing: string): number[] {
  const flags: number[] = [];
  for (const line of listing.split("\n")) {
    const [size, count, label, hex, ...rest] = line.trim().split(/\s+/u);
    if (size !== "size:" || label !== "flags:" || rest.length > 0) continue;
    if (!/^\d+$/u.test(count ?? "") || !/^[0-9a-f]+$/u.test(hex ?? "")) continue;
    flags.push(Number.parseInt(hex ?? "0", 16));
  }
  return flags;
}

/** Reads the extended index flags of the candidates; a path whose flags cannot be read counts as one. */
async function hasIntentToAdd(run: GitRun, paths: readonly string[]): Promise<boolean> {
  for (let offset = 0; offset < paths.length; offset += INTENT_TO_ADD_BATCH) {
    const batch = paths.slice(offset, offset + INTENT_TO_ADD_BATCH);
    const listing = await run(["ls-files", "--stage", "--debug", "--", ...batch]); // NOSONAR typescript:S9382 -- batches run one after the other and stop at the first flagged entry
    if (!succeeded(listing)) return true;
    const flags = indexEntryFlags(listing.stdout);
    if (flags.length !== batch.length) return true;
    if (flags.some((flag) => (flag & INTENT_TO_ADD_FLAG) !== 0)) return true;
  }
  return false;
}

/** Reads the index of the workspace; `undefined` when it is not a repository. */
export function captureTurnIndex(root: string): Promise<IndexRead> {
  return readIndexImage(gitRunner(root));
}

// A read that ended on an error leaves no image; the error waits on the record until the undo logs it.
function captureInto(root: string, record: { failure?: unknown }): Promise<IndexRead> {
  return captureTurnIndex(root).catch((error: unknown) => {
    record.failure ??= error;
    return undefined;
  });
}

/**
 * What one governed mutation changed in the index: the state before and after of every path under
 * `pathspecs` whose entry differs. Both states are read from the mutation's own index transaction,
 * while Git's `index.lock` is held: the private copy as it stood before the mutation touched it and
 * the same copy right before it replaces the live index. A person's staging can land in neither
 * moment, so it is never recorded as what Keiko wrote. `undefined` when a state cannot be proven or
 * the mutation ran no index transaction; `[]` when the mutation did not succeed.
 */
export async function readGovernedTransitions<T>(
  root: string,
  pathspecs: readonly string[],
  mutate: () => Promise<T>,
  succeeded: (value: T) => boolean,
): Promise<GovernedTransitionsRead<T>> {
  const seen: TransactionStates[] = [];
  const value = await observeGitIndexTransactions(transactionObserver(root, seen), mutate);
  if (!succeeded(value)) return { value, transitions: [] };
  const proven = seen.every((states) => states.after !== undefined);
  if (seen.length === 0 || !proven) {
    return {
      value,
      transitions: undefined,
      unproven: seen.length === 0 ? "no-transaction" : "state-missing",
    };
  }
  const transitions = mergeTransitions(seen, pathspecs);
  if (transitions !== undefined) return { value, transitions };
  return {
    value,
    transitions,
    unproven: seen.some(readFailed) ? "index-read-failed" : "index-unreadable",
  };
}

/** Why a successful mutation's index transitions could not be proven (a closed vocabulary). */
export type GovernedTransitionsUnproven =
  "no-transaction" | "state-missing" | "index-read-failed" | "index-unreadable";

/** The mutation's result and what it changed in the index; `unproven` names why that is unknown. */
export interface GovernedTransitionsRead<T> {
  readonly value: T;
  readonly transitions: readonly GovernedIndexTransition[] | undefined;
  readonly unproven?: GovernedTransitionsUnproven;
}

function readFailed({ before, after }: TransactionStates): boolean {
  return before === "failed" || after === "failed";
}

interface TransactionStates {
  before: IndexRead | "failed";
  after?: IndexRead | "failed";
}

/** Reads each transaction's index under the lock; a read that throws is an unproven state. */
function transactionObserver(root: string, seen: TransactionStates[]): GitIndexTransactionObserver {
  const readAt = async (indexPath: string): Promise<IndexRead | "failed"> => {
    try {
      return await readStagedStates(gitRunner(root, indexPath));
    } catch {
      return "failed";
    }
  };
  return {
    copied: async (indexPath): Promise<void> => {
      seen.push({ before: await readAt(indexPath) });
    },
    prepared: async (indexPath): Promise<void> => {
      const current = seen.at(-1);
      if (current !== undefined) current.after = await readAt(indexPath);
    },
  };
}

function mergeTransitions(
  seen: readonly TransactionStates[],
  pathspecs: readonly string[],
): readonly GovernedIndexTransition[] | undefined {
  const merged = new Map<string, GovernedIndexTransition>();
  for (const { before, after } of seen) {
    if (typeof before !== "object" || typeof after !== "object") return undefined;
    const paths = new Set([...before.staged.keys(), ...after.staged.keys()]);
    for (const path of [...paths].filter((name) => isGovernedIndexPath(name, pathspecs))) {
      const first = merged.get(path)?.before ?? stateOf(before, path);
      merged.set(path, { path, before: first, after: stateOf(after, path) });
    }
  }
  return [...merged.values()]
    .filter((transition) => transition.before !== transition.after)
    .sort((left, right) => compareCodeUnits(left.path, right.path));
}

// One process against the symbolic HEAD; a branch without a commit (or any read that failed) takes
// the full read, which also tells an unborn branch from a folder that is no repository.
async function readStagedStates(run: GitRun): Promise<IndexRead> {
  const quick = await readIndexAgainst(run, "HEAD");
  return quick === "unreadable" ? readIndexImage(run) : quick;
}

/** A new human turn begins: its index start is read now. */
export function beginTurnIndex(root: string): TurnIndexRecord {
  const record: TurnIndexRecord = { start: Promise.resolve(undefined) };
  return Object.assign(record, { start: captureInto(root, record) });
}

/** How long a human turn waits for its index start before it is posted without a proven one. */
export const TURN_INDEX_START_WAIT_MS = 5_000;

/** Why the wait for a turn's index start ended without an image (a closed vocabulary). */
export type TurnIndexStartBound = "capture-timed-out" | "capture-aborted";

/** The closed causes an index start can be cut short by. */
export const TURN_INDEX_START_BOUNDS = [
  "capture-timed-out",
  "capture-aborted",
] as const satisfies readonly TurnIndexStartBound[];

/** The error the undo logs when the index start was cut short; `bound` is the closed cause. */
export class TurnIndexStartBoundError extends Error {
  readonly bound: TurnIndexStartBound;
  constructor(bound: TurnIndexStartBound) {
    super(bound);
    this.name = "TurnIndexStartBoundError";
    this.bound = bound;
  }
}

/**
 * Waits for the turn's index start, but never longer than `timeoutMs` and never past `signal`
 * (Stop). When the wait is cut short the start becomes `unreadable` for good, since a read that
 * lands after the model began to stage would describe the wrong moment: the undo then reports the
 * index `unavailable` instead of pretending a clean one. Returns the bound that cut it, if any.
 */
export async function awaitTurnIndexStart(
  record: TurnIndexRecord,
  signal: AbortSignal,
  timeoutMs: number = TURN_INDEX_START_WAIT_MS,
): Promise<TurnIndexStartBound | undefined> {
  const pending = record.start;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const bound = new Promise<TurnIndexStartBound>((resolve) => {
    timer = setTimeout(() => {
      resolve("capture-timed-out");
    }, timeoutMs);
    onAbort = (): void => {
      resolve("capture-aborted");
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const winner = await Promise.race([pending.then(() => undefined), bound]);
    if (winner === undefined) return undefined;
    record.start = Promise.resolve("unreadable");
    record.failure ??= new TurnIndexStartBoundError(winner);
    return winner;
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/** A continuation step begins: the image the turn settled on before it no longer describes it. */
export function reopenTurnIndex(record: TurnIndexRecord | undefined): void {
  if (record !== undefined) record.settled = undefined;
}

/** The turn settled: the index as the turn left it is read now. */
export function settleTurnIndex(root: string, record: TurnIndexRecord): void {
  record.settled = captureInto(root, record);
}

/** Paths in code-unit order: deterministic and independent of the machine's locale. */
function compareCodeUnits(first: string, second: string): number {
  if (first === second) return 0;
  return first < second ? -1 : 1;
}

function stateOf(image: TurnIndexImage, path: string): string {
  return image.staged.get(path) ?? AT_HEAD;
}

function touchedPaths(start: TurnIndexImage, left: TurnIndexImage): readonly string[] {
  const paths = new Set([...start.staged.keys(), ...left.staged.keys()]);
  return [...paths]
    .filter((path) => stateOf(start, path) !== stateOf(left, path))
    .sort(compareCodeUnits);
}

/**
 * Puts the index entries of the paths the undone turn staged through governed staging
 * (`governed`) back to their turn-start state. A read or an index transaction that throws
 * propagates; the caller logs it as `unavailable`.
 */
export async function restoreTurnIndex(
  root: string,
  record: TurnIndexRecord | undefined,
  governed: GovernedIndexRecord,
  onRestored?: (moves: TurnIndexMoves) => void,
  correlationId?: string,
): Promise<TurnIndexRestoreResult> {
  const start = await record?.start;
  if (record === undefined || start === undefined) return NO_RESTORE;
  const live = await captureTurnIndex(root);
  // The turn's end state is the settled image, or the live index for a turn still running when it
  // was undone: its interrupt has ended by now, so the live index is what the turn left.
  const left = (await record.settled) ?? live;
  const images = provenImages(start, live, left);
  if (images === undefined) return UNAVAILABLE;
  if (images.live.headSha !== images.start.headSha || images.left.headSha !== images.start.headSha)
    return movedHeadOutcome(images, governed);
  return await restoreTouched(root, images, governed, onRestored, correlationId);
}

/**
 * How many index paths of the turn an undo could take back right now: the paths governed staging
 * changed whose live entry is still exactly the entry it wrote and differs from the turn start. A
 * turn that only staged or unstaged a file has no worktree change, so this count is what keeps its
 * undo offered. `0` whenever any image cannot be proven; a read that throws propagates. A turn
 * without governed staging counts nothing and reads no index: every settled run asks, and an index
 * read is a Git process on its path to `succeeded`.
 */
export async function countRestorableTurnIndexPaths(
  root: string,
  record: TurnIndexRecord | undefined,
  governed: GovernedIndexRecord,
): Promise<number> {
  if (governed.paths.length === 0) return 0;
  const start = await record?.start;
  if (record === undefined || start === undefined) return 0;
  const live = await captureTurnIndex(root);
  const left = (await record.settled) ?? live;
  const images = provenImages(start, live, left);
  if (images === undefined) return 0;
  if (images.live.headSha !== images.start.headSha || images.left.headSha !== images.start.headSha)
    return 0;
  const verdict = restoreVerdict(images, governed);
  return verdict.kind === "restore"
    ? boundedTouched(verdict.touched, images.start, governed.previous).length
    : 0;
}

/**
 * Whether the turn's index record is known to be incomplete (an unobserved or capped governed
 * mutation) for a turn whose index start was read. Independent of what the images show and of
 * `countRestorableTurnIndexPaths`, which stays a strict count: an Undo of such a turn restores
 * nothing for it and reports the index `unavailable`. Reads no Git process.
 */
export async function turnIndexIncomplete(
  record: TurnIndexRecord | undefined,
  governed: GovernedIndexRecord,
): Promise<boolean> {
  if (!governed.truncated || record === undefined) return false;
  return (await record.start) !== undefined;
}

// The turn or, after it, the person committed. Beside a person's commit, a turn that staged nothing
// has nothing to report.
function movedHeadOutcome(
  { start, left }: ProvenImages,
  governed: GovernedIndexRecord,
): TurnIndexRestoreResult {
  const stagedNothing = governed.paths.length === 0 && !governed.truncated;
  return stagedNothing && left.headSha === start.headSha
    ? NO_RESTORE
    : { outcome: "head-moved", restoredCount: 0 };
}

interface ProvenImages {
  readonly start: TurnIndexImage;
  readonly live: TurnIndexImage;
  readonly left: TurnIndexImage;
}

/** The three images, or `undefined` when any of them is missing or cannot be proven. */
function provenImages(
  start: IndexRead,
  live: IndexRead,
  left: IndexRead,
): ProvenImages | undefined {
  if (typeof start !== "object" || typeof live !== "object" || typeof left !== "object")
    return undefined;
  return { start, live, left };
}

/**
 * What an undo would do with the proven images: nothing to take back, a refusal because a person
 * restaged a path Keiko wrote, or a restore of `touched`. The one predicate both the restore and the
 * offered count read, so Undo is never offered where the restore would refuse.
 */
type RestoreVerdict =
  | { readonly kind: "nothing"; readonly unrecorded: TurnIndexRestoreResult["outcome"] }
  | { readonly kind: "changed" }
  | {
      readonly kind: "restore";
      readonly touched: readonly string[];
      readonly unrecorded: TurnIndexRestoreResult["outcome"];
    };

/** The state an undo puts a path back to: the entry before governed staging first changed it. */
function targetState(
  start: TurnIndexImage,
  previous: ReadonlyMap<string, string>,
  path: string,
): string {
  return previous.get(path) ?? stateOf(start, path);
}

/**
 * The paths an undo owns, chosen from the proven transitions governed staging recorded (the entry
 * each path held before Keiko's first mutation and the entry the mutation wrote), never from the
 * start and settled images: a turn that began on a person's staging and unstaged it back to the
 * start image still changed that path. The images only prove drift and the unrecorded changes.
 */
function ownedPaths(start: TurnIndexImage, governed: GovernedIndexRecord): readonly string[] {
  return [...governed.written]
    .filter(([path, written]) => targetState(start, governed.previous, path) !== written)
    .map(([path]) => path)
    .sort(compareCodeUnits);
}

/** The paths one restore puts back; paths staged for a person are put back one process at a time. */
function boundedTouched(
  touched: readonly string[],
  start: TurnIndexImage,
  previous: ReadonlyMap<string, string>,
): readonly string[] {
  let explicitSeen = 0;
  return touched.filter(
    (path) =>
      targetState(start, previous, path) === AT_HEAD || ++explicitSeen <= EXPLICIT_RESTORE_MAX,
  );
}

function restoreVerdict(images: ProvenImages, governed: GovernedIndexRecord): RestoreVerdict {
  const { start, live, left } = images;
  const touched = ownedPaths(start, governed);
  // A changed path the record does not name is the person's own staging, or the turn's when the
  // record was forgotten, cut or lost with a restart. It stays, and the outcome says so.
  const changed = touchedPaths(start, left);
  const unrecorded = unrecordedOutcome(
    changed.some((path) => !governed.written.has(path)),
    governed,
  );
  // An undo asked again after a restore finds the index already at the turn start: nothing to do.
  if (touched.every((path) => stateOf(live, path) === targetState(start, governed.previous, path)))
    return { kind: "nothing", unrecorded };
  // A path the person staged after Keiko wrote it is theirs: the recorded entry is gone from it.
  if (touched.some((path) => stateOf(live, path) !== governed.written.get(path)))
    return { kind: "changed" };
  return { kind: "restore", touched, unrecorded };
}

async function restoreTouched(
  root: string,
  images: ProvenImages,
  governed: GovernedIndexRecord,
  onRestored: ((moves: TurnIndexMoves) => void) | undefined,
  correlationId: string | undefined,
): Promise<TurnIndexRestoreResult> {
  const verdict = restoreVerdict(images, governed);
  if (verdict.kind === "nothing") return { outcome: verdict.unrecorded, restoredCount: 0 };
  if (verdict.kind === "changed") return { outcome: "changed-after-turn", restoredCount: 0 };
  const restorable = boundedTouched(verdict.touched, images.start, governed.previous);
  const entries = restorable.map((path) => ({
    path,
    from: governed.written.get(path) ?? AT_HEAD,
    to: targetState(images.start, governed.previous, path),
  }));
  const moves: TurnIndexMoves = { headSha: images.start.headSha, entries };
  // An index that cannot be locked or copied throws: the caller logs it and reports `unavailable`.
  const applied = await moveInTransaction(root, moves, "undo", correlationId);
  if (applied !== "applied") {
    return {
      outcome: indexOutcomeOf(applied),
      restoredCount: 0,
    };
  }
  onRestored?.(moves);
  const outcome = restorable.length < verdict.touched.length ? "partial" : "restored";
  return {
    outcome:
      outcome === "restored" && verdict.unrecorded !== undefined ? verdict.unrecorded : outcome,
    restoredCount: restorable.length,
  };
}

function unrecordedOutcome(
  any: boolean,
  governed: GovernedIndexRecord,
): TurnIndexRestoreResult["outcome"] {
  // Equal start and settled images prove nothing about an unobserved mutation in between: an
  // incomplete record is reported whatever the endpoints show.
  if (governed.truncated) return "unavailable";
  return any ? "partial" : undefined;
}

/** One path an undo moved: the entry governed staging wrote (`from`) and the entry put back (`to`). */
export interface TurnIndexMove {
  readonly path: string;
  readonly from: string;
  readonly to: string;
}

/** The exact index transitions an undo made, so a restore can make them again under the lock. */
export interface TurnIndexMoves {
  readonly headSha: string;
  readonly entries: readonly TurnIndexMove[];
}

type TransactionResult = "applied" | "changed" | "head-moved" | "flags-changed" | "failed";

/**
 * Moves every path of `moves` between its two recorded entries in a private copy of the index, under
 * Git's lock: an `undo` takes each path from the entry Keiko wrote to the entry before it, a
 * `restore` takes it back. The copy replaces the live index only when every path still holds exactly
 * the entry the move starts from (a person's staging is never overwritten) and then verifiably
 * holds the entry it was moved to.
 */
async function moveInTransaction(
  root: string,
  moves: TurnIndexMoves,
  direction: "undo" | "restore",
  correlationId: string | undefined,
): Promise<TransactionResult> {
  const expected = new Map<string, string>();
  const target = new Map<string, string>();
  for (const { path, from, to } of moves.entries) {
    expected.set(path, direction === "undo" ? from : to);
    target.set(path, direction === "undo" ? to : from);
  }
  releaseAbandonedLocksBefore("turn-index", root, processServerLogSink(), correlationId);
  return await withGitIndexTransaction(
    root,
    (transaction) =>
      moveCopy(root, transaction.temporaryIndexPath, { headSha: moves.headSha, expected, target }),
    (applied) => applied === "applied",
    undefined,
    {
      onCleanupFailure: (report): void => {
        logGitIndexCleanupIncomplete(
          processServerLogSink(),
          { caller: "turn-index-restore", refLocks: 0, directories: 0, ...report },
          correlationId,
        );
      },
    },
  );
}

/** Puts the paths an undo took back to the entries Keiko wrote, as long as the index is as the undo left it. */
export async function reapplyTurnIndexMoves(
  root: string,
  moves: TurnIndexMoves,
  correlationId?: string,
): Promise<"restored" | ReturnType<typeof indexOutcomeOf>> {
  const result = await moveInTransaction(root, moves, "restore", correlationId);
  return result === "applied" ? "restored" : indexOutcomeOf(result);
}

/** The outcome a refused transaction reports: drift, a flagged entry left alone, or unavailable. */
function indexOutcomeOf(
  result: Exclude<TransactionResult, "applied">,
): "changed-after-turn" | "head-moved" | "index-flags-changed" | "unavailable" {
  if (result === "changed") return "changed-after-turn";
  if (result === "head-moved") return result;
  return result === "flags-changed" ? "index-flags-changed" : "unavailable";
}

interface MovePlan {
  readonly headSha: string;
  readonly expected: ReadonlyMap<string, string>;
  readonly target: ReadonlyMap<string, string>;
}

async function moveCopy(
  root: string,
  indexFile: string,
  plan: MovePlan,
): Promise<TransactionResult> {
  const run = gitRunner(root, indexFile);
  const inside = await readIndexImage(run);
  if (inside === undefined || inside === "unreadable") return "failed";
  // Under the lock, on the copy that will replace the index: every path still holds exactly the
  // entry the move starts from, so a person's staging of the same path is never overwritten (the
  // end-of-turn index is no proof of what Keiko wrote).
  if (inside.headSha !== plan.headSha) return "head-moved";
  for (const [path, state] of plan.expected) if (stateOf(inside, path) !== state) return "changed";
  if (collidesOutsidePlan(inside, plan)) return "changed";
  // The entries are rewritten with `update-index --cacheinfo`, which clears skip-worktree and
  // assume-unchanged: a person's flag on a planned path is never silently dropped, so it is drift.
  const flagged = await flaggedPlanPaths(run, [...plan.expected.keys()]);
  if (flagged === undefined) return "failed";
  if (flagged) return "flags-changed";
  if (!(await applyTargetState(run, plan))) return "failed";
  return judgeAppliedCopy(inside, await readIndexImage(run), plan);
}

/**
 * Whether any of the paths carries a flag a person or a sparse checkout set on its index entry
 * (`ls-files -v` tags a plain entry `H`); `undefined` when the flags cannot be read.
 */
async function flaggedPlanPaths(
  run: GitRun,
  paths: readonly string[],
): Promise<boolean | undefined> {
  // A configured sparse checkout makes Git report every entry as plain: the flags are read as the
  // index file holds them.
  const fixed = ["-c", "core.sparseCheckout=false", "ls-files", "-v", "-z", "--"];
  for (const batch of splitBatches(paths, fixed, (path) => [path])) {
    const listed = await run([...fixed, ...batch]); // NOSONAR typescript:S9382 -- batches run one after the other and stop at the first flagged entry
    if (!succeeded(listed)) return undefined;
    if (listed.stdout.split("\0").some((record) => record !== "" && !record.startsWith("H ")))
      return true;
  }
  return false;
}

/**
 * Whether the private copy may replace the live index: every planned path holds its target entry
 * and nothing outside the plan changed. A file and a directory of one name cannot both be in the
 * index, so putting a planned path back can take a person's staged entry below (or above) it out
 * with it; such a collision is drift with the person's staging and the copy is never promoted.
 */
function judgeAppliedCopy(
  inside: TurnIndexImage,
  after: IndexRead,
  plan: MovePlan,
): TransactionResult {
  if (typeof after !== "object" || after.headSha !== plan.headSha) return "failed";
  if (![...plan.target].every(([path, state]) => stateOf(after, path) === state)) return "failed";
  return outsidePlanUnchanged(inside, after, plan.target) ? "applied" : "changed";
}

function outsidePlanUnchanged(
  before: TurnIndexImage,
  after: TurnIndexImage,
  target: ReadonlyMap<string, string>,
): boolean {
  const paths = new Set([...before.staged.keys(), ...after.staged.keys()]);
  return [...paths].every(
    (path) => target.has(path) || stateOf(before, path) === stateOf(after, path),
  );
}

/** One recorded index entry (`mode oid`) for a path, ready for `update-index --cacheinfo`. */
interface ExplicitEntry {
  readonly path: string;
  readonly mode: string;
  readonly cacheInfo: string;
}

function explicitEntry(path: string, state: string): ExplicitEntry | undefined {
  const [mode, oid] = state.split(" ");
  if (mode === undefined || oid === undefined) return undefined;
  return { path, mode, cacheInfo: `${mode},${oid},${path}` };
}

/**
 * Whether a planned entry would share its place in the index with a person's staged entry outside
 * the plan: a file where the person staged something below the same name, or something below a name
 * where the person staged a file. Git cannot hold both, so the plan is drift with the person's
 * staging, and nothing of theirs is removed to make room.
 */
function collidesOutsidePlan(inside: TurnIndexImage, plan: MovePlan): boolean {
  const staged = new Set<string>();
  const directories = new Set<string>();
  for (const [path, state] of inside.staged) {
    if (plan.target.has(path) || state.startsWith(`${ABSENT_MODE} `)) continue;
    staged.add(path);
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1))
      directories.add(path.slice(0, at));
  }
  return [...plan.target].some(([path, state]) => {
    if (state.startsWith(`${ABSENT_MODE} `)) return false;
    if (directories.has(path)) return true;
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1))
      if (staged.has(path.slice(0, at))) return true;
    return false;
  });
}

/**
 * Applies the plan's target states to the private copy in a fixed order: entries leaving the index
 * first, then the entries written explicitly. A removal before an addition is what lets a file
 * replace a directory (or the reverse) in one plan. A path whose target is HEAD's own entry is
 * resolved against HEAD first (`headEntries`) and then written like any other entry, or removed when
 * HEAD has none: `git restore --staged` over a batch that mixes a file with its former children
 * fails on the child HEAD does not hold. Each step runs in bounded batches, never one process per
 * path.
 */
async function applyTargetState(run: GitRun, plan: MovePlan): Promise<boolean> {
  const atHead: string[] = [];
  const removals: string[] = [];
  const additions: ExplicitEntry[] = [];
  for (const [path, state] of plan.target) {
    if (state === AT_HEAD) {
      atHead.push(path);
      continue;
    }
    const entry = explicitEntry(path, state);
    if (entry === undefined) return false;
    if (entry.mode === ABSENT_MODE) removals.push(path);
    else additions.push(entry);
  }
  const held = await headEntries(run, plan.headSha, atHead);
  if (held === undefined) return false;
  for (const path of atHead) {
    const entry = held.get(path);
    if (entry === undefined) removals.push(path);
    else additions.push(entry);
  }
  return (
    (await runInBatches(
      removals,
      ["update-index", "--force-remove", "--"],
      (path) => [path],
      run,
    )) &&
    (await runInBatches(
      additions,
      ["update-index", "--add"],
      (entry) => ["--cacheinfo", entry.cacheInfo],
      run,
    ))
  );
}

/** HEAD's own entry for each path it holds as a file (or submodule); a path HEAD lacks is absent. */
async function headEntries(
  run: GitRun,
  headSha: string,
  paths: readonly string[],
): Promise<ReadonlyMap<string, ExplicitEntry> | undefined> {
  const found = new Map<string, ExplicitEntry>();
  const wanted = new Set(paths);
  for (const batch of splitBatches(paths, ["ls-tree", "-z", headSha, "--"], (path) => [path])) {
    const listed = await run(["ls-tree", "-z", headSha, "--", ...batch]); // NOSONAR typescript:S9382 -- batches run one after the other and stop at the first failed listing
    if (!succeeded(listed)) return undefined;
    for (const record of listed.stdout.split("\0")) {
      const tab = record.indexOf("\t");
      const [mode, type, oid] = record.slice(0, Math.max(tab, 0)).split(" ");
      const path = record.slice(tab + 1);
      if (
        tab < 0 ||
        type === "tree" ||
        !wanted.has(path) ||
        mode === undefined ||
        oid === undefined
      )
        continue;
      found.set(path, { path, mode, cacheInfo: `${mode},${oid},${path}` });
    }
  }
  return found;
}

/**
 * Splits `items` into batches for one Git command. A batch ends at RESTORE_BATCH items or when its
 * whole command line, the `fixed` leading tokens and every item's tokens, would pass
 * ARGV_BUDGET_CHARS. The count is the characters plus one separator per token: a bound, not the
 * exact length the operating system measures. An item larger than the budget runs alone.
 */
function splitBatches<T>(
  items: readonly T[],
  fixed: readonly string[],
  tokens: (item: T) => readonly string[],
): readonly (readonly T[])[] {
  const weigh = (parts: readonly string[]): number =>
    parts.reduce((sum, part) => sum + part.length + 1, 0);
  const base = weigh(fixed);
  const batches: T[][] = [];
  let chars = base;
  for (const item of items) {
    const cost = weigh(tokens(item));
    const last = batches.at(-1);
    if (last === undefined || last.length >= RESTORE_BATCH || chars + cost > ARGV_BUDGET_CHARS) {
      batches.push([item]);
      chars = base + cost;
    } else {
      last.push(item);
      chars += cost;
    }
  }
  return batches;
}

/** Runs one Git command per batch of `items` (see `splitBatches`); stops at the first failure. */
async function runInBatches<T>(
  items: readonly T[],
  fixed: readonly string[],
  tokens: (item: T) => readonly string[],
  run: GitRun,
): Promise<boolean> {
  for (const batch of splitBatches(items, fixed, tokens)) {
    if (!succeeded(await run([...fixed, ...batch.flatMap(tokens)]))) return false; // NOSONAR typescript:S9382 -- each batch mutates the one index after the previous one succeeded
  }
  return true;
}
