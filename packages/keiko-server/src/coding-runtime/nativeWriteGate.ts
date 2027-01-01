import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/**
 * Orders the runtime's own file writes (a revert's `stage` and `clear`) against the writes a person
 * makes through Keiko (the Editor save, a rename, a delete, a create, a copy, a patch or a
 * search-and-replace apply) so that the two never run at once. The runtime writes whole files and
 * cannot be made to write conditionally, so Keiko cannot close the gap between its proof and the
 * runtime's write from inside the request. What it can do is never run a person's write inside that
 * gap: a save that arrives while the runtime writes waits and lands right after it, so the person's
 * edit wins, which is the right order. A write by a program Keiko does not control (an external
 * editor) is not ordered by this gate; that is the residual the operation notes name.
 *
 * Two writes are ordered when their roots are the same folder or one contains the other, so a Files
 * or Editor selection that is a subfolder or a parent of the run's workspace is ordered as well.
 *
 * Bounded both ways, and failing closed both ways: a person's write waits at most
 * `HUMAN_WRITE_WAIT_MS` and then does not run (`HumanWriteGateTimeoutError`, a retryable refusal); a
 * runtime write waits at most
 * `NATIVE_WRITE_WAIT_MS` for earlier runtime writes and for the person's writes already running, and
 * then throws `NativeWriteGateTimeoutError` without having sent anything.
 */
export const HUMAN_WRITE_WAIT_MS = 30_000;
export const NATIVE_WRITE_WAIT_MS = 30_000;

interface NativeWriteOwner {
  readonly workspaceRoot: string;
}

/** Told when a write gave up waiting: whose write, and how long it waited. */
export interface GateReport {
  readonly onTimeout?: ((side: "human" | "native", waitedMs: number) => void) | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export class WorkspaceWriteWaitCancelledError extends Error {
  constructor() {
    super("workspace-write-wait-cancelled");
    this.name = "WorkspaceWriteWaitCancelledError";
  }
}

export class HumanWriteGateTimeoutError extends Error {
  constructor() {
    super("human-write-gate-timeout");
    this.name = "HumanWriteGateTimeoutError";
  }
}

export class NativeWriteGateTimeoutError extends Error {
  constructor() {
    super("native-write-gate-timeout");
    this.name = "NativeWriteGateTimeoutError";
  }
}

/** One write registered with the gate, with its root normalized once. */
interface GateEntry {
  readonly key: string;
}

/** Runtime writes in arrival order: queued ones and the one running. */
const natives: GateEntry[] = [];
/** A person's writes that are running now. */
const humans = new Set<GateEntry>();
const listeners = new Set<() => void>();

/**
 * The folder a write is ordered by. `realpath.native` resolves links; it does not normalize case, so
 * the key is lowercased where the file system is case-insensitive by default (macOS, Windows). On
 * a case-sensitive volume under macOS that only orders two folders that differ by case, which is the
 * safe direction.
 */
export function gateKey(root: string): string {
  const key = realpathOfExistingAncestor(resolve(root));
  return process.platform === "darwin" || process.platform === "win32" ? key.toLowerCase() : key;
}

/**
 * A runtime turn in a folder, and who else may have written there since it started. A command, a
 * child session or a Keiko check writes files no edit of the turn names (`unnamed`); another turn
 * in the folder, or a person saving through Keiko, makes it `shared`. A settled turn stays known
 * until its run starts the next one: what is written meanwhile `interrupted` it, and counts once a
 * step continues it.
 */
export interface TurnAtWork {
  readonly key: string;
  unnamed: boolean;
  shared: boolean;
  working: boolean;
  interrupted: boolean;
}

const turns = new Set<TurnAtWork>();

function turnsIn(entry: GateEntry): TurnAtWork[] {
  return [...turns].filter((turn) => related(turn, entry));
}

/** Somebody else is about to write in `turn`'s folder. */
function writtenBesides(turn: TurnAtWork): void {
  if (turn.working) turn.shared = true;
  else turn.interrupted = true;
}

export function beginTurnAtWork(root: string): TurnAtWork {
  const key = gateKey(root);
  const turn = { key, unnamed: false, shared: false, working: false, interrupted: false };
  joinTurnAtWork(turn);
  return turn;
}

/** Puts a turn to work, again for a step that continues it. */
export function joinTurnAtWork(turn: TurnAtWork): void {
  turns.delete(turn);
  turn.shared ||= turn.interrupted || writtenByEarlierCheck(turn);
  for (const other of turnsIn(turn)) {
    writtenBesides(other);
    turn.shared ||= other.working;
  }
  turn.working = true;
  turns.add(turn);
}

/** The turn settled or never reached the runtime: it writes no more, unless a step continues it. */
export function settleTurnAtWork(turn: TurnAtWork): void {
  turn.working = false;
}

export function dropTurnAtWork(turn: TurnAtWork): void {
  turns.delete(turn);
}

/** The turns working in `root` now: a Keiko check asked for at this moment is theirs. */
export function turnsAtWorkIn(root: string): readonly TurnAtWork[] {
  return turnsIn({ key: gateKey(root) }).filter((turn) => turn.working);
}

/** A Keiko check that is running, with the turns it was asked in. */
interface UnnamedWriter extends GateEntry {
  readonly owners: readonly TurnAtWork[];
}

const unnamedWriters = new Set<UnnamedWriter>();

/**
 * Runs a Keiko tool that writes files it does not name, from the moment it calls `writes`. Its
 * writes belong to the turns it was asked in, also when it ends after them; for every other turn in
 * the folder somebody else wrote. A tool that waits or is refused before that wrote nothing.
 */
export async function runUnnamedWrite<Result>(
  root: string,
  owners: readonly TurnAtWork[],
  run: (writes: () => void) => Promise<Result>,
): Promise<Result> {
  const writer: UnnamedWriter = { key: gateKey(root), owners };
  try {
    return await run(() => {
      for (const turn of turnsIn(writer)) if (!owners.includes(turn)) writtenBesides(turn);
      unnamedWriters.add(writer);
    });
  } finally {
    // Also when it threw: its install and its earlier steps may have written by then.
    if (unnamedWriters.delete(writer)) for (const turn of owners) turn.unnamed = true;
  }
}

function writtenByEarlierCheck(turn: TurnAtWork): boolean {
  return [...unnamedWriters].some(
    (writer) => related(writer, turn) && !writer.owners.includes(turn),
  );
}

/** The real path of the nearest existing ancestor with the missing rest appended, so both sides compare alike. */
function realpathOfExistingAncestor(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realpathOfExistingAncestor(parent), basename(path));
  }
}

function withSeparator(key: string): string {
  return key.endsWith(sep) ? key : `${key}${sep}`;
}

/** The same folder, or one inside the other. */
function related(a: GateEntry, b: GateEntry): boolean {
  return (
    a.key === b.key ||
    withSeparator(a.key).startsWith(withSeparator(b.key)) ||
    withSeparator(b.key).startsWith(withSeparator(a.key))
  );
}

// A detached shell can write after its tool call returns. Only disposal of its owned tree
// releases its checkout. A native edit with known targets needs only those files.
const toolWrites = new Map<NativeWriteOwner, Set<string>>();
const reverting = new Map<NativeWriteOwner, GateEntry>();
const MAX_RUN_WRITE_PATHS = 1024;

function fileKeys(run: NativeWriteOwner, files: readonly string[]): readonly string[] {
  return files.length === 0
    ? [gateKey(run.workspaceRoot)]
    : files.map((file) => gateKey(join(run.workspaceRoot, file)));
}

function hasPeerTargets(run: NativeWriteOwner, keys: readonly string[]): boolean {
  for (const [peer, paths] of toolWrites) {
    if (peer === run) continue;
    for (const key of paths) {
      if (keys.some((target) => related({ key }, { key: target }))) return true;
    }
  }
  return false;
}

export function nativePeerOwnsFiles(run: NativeWriteOwner, files: readonly string[]): boolean {
  return hasPeerTargets(run, fileKeys(run, files.length === 0 ? [".git/index"] : files));
}

function proposedToolPaths(
  run: NativeWriteOwner,
  files: readonly string[],
  root: string,
): Set<string> | undefined {
  const paths = toolWrites.get(run) ?? new Set<string>();
  if (paths.has(root)) return paths;
  const requested = new Set(fileKeys(run, files));
  const combined = new Set([...paths, ...requested]);
  // A full inventory becomes a single checkout-wide claim only when that claim is available.
  if (combined.size > MAX_RUN_WRITE_PATHS || requested.has(root))
    return hasPeerTargets(run, [root]) ? undefined : new Set([root]);
  return hasPeerTargets(run, [...requested]) ? undefined : combined;
}

export type NativeWriteAdmission =
  "admitted" | "workspace-busy" | "check-unconfirmed" | "authority-refused";

/** Reserve the write before preparing its receipt. A refused preparation releases its claim. */
export function reserveNativeToolWrite(
  run: NativeWriteOwner,
  files: readonly string[],
  prepare: () => boolean,
): NativeWriteAdmission {
  const root = gateKey(run.workspaceRoot);
  if ([...reverting.values(), ...natives].some((entry) => related(entry, { key: root })))
    return "workspace-busy";
  const proposed = proposedToolPaths(run, files, root);
  if (proposed === undefined) return "workspace-busy";
  const previous = toolWrites.get(run);
  toolWrites.set(run, proposed);
  let prepared = false;
  try {
    prepared = prepare();
    return prepared ? "admitted" : "authority-refused";
  } finally {
    if (!prepared) {
      if (previous === undefined) toolWrites.delete(run);
      else toolWrites.set(run, previous);
    }
  }
}

export function releaseNativeToolWrites(run: NativeWriteOwner): void {
  toolWrites.delete(run);
}

/** Closes the gap between a revert's first inspection and its last index or file operation. */
export function beginNativeRunRevert(run: NativeWriteOwner): (() => void) | undefined {
  const entry = { key: gateKey(run.workspaceRoot) };
  if ([...reverting.values()].some((other) => related(entry, other))) return undefined;
  if (nativePeerOwnsFiles(run, [".git/index"])) return undefined;
  reverting.set(run, entry);
  return () => {
    reverting.delete(run);
  };
}

function notify(): void {
  // A listener only removes itself and resolves its waiter here; the waiter registers again in a
  // later microtask, so the walk never meets an entry added during it.
  for (const listener of listeners) listener();
}

function nextChange(timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((done) => {
    const finish = (): void => {
      clearTimeout(timer);
      listeners.delete(finish);
      signal?.removeEventListener("abort", finish);
      done();
    };
    const timer = setTimeout(finish, timeoutMs);
    listeners.add(finish);
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted === true) finish();
  });
}

function requireWriteWaitActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new WorkspaceWriteWaitCancelledError();
}

/**
 * Waits until `blocked` is false, looping over every change, and runs `acquire` in the same turn the
 * check passes, so nothing can slip in between the check and the registration. `false` when the
 * budget ran out; `acquire` has not run then.
 */
async function waitWhile(
  blocked: () => boolean,
  budgetMs: number,
  acquire: () => void,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    requireWriteWaitActive(signal);
    if (!blocked()) {
      acquire();
      return true;
    }
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await nextChange(left, signal); // NOSONAR typescript:S9382 -- each wake re-reads the whole gate
  }
}

/** True while a runtime write of a related workspace is queued or running. */
export function isNativeWorkspaceWriteRunning(root: string): boolean {
  const probe: GateEntry = { key: gateKey(root) };
  return natives.some((native) => related(native, probe));
}

/** Runs one of the runtime's own file writes after earlier related ones and running person writes. */
export async function runNativeWorkspaceWrite<Result>(
  root: string,
  write: () => Promise<Result>,
  waitMs: number = NATIVE_WRITE_WAIT_MS,
  report?: GateReport,
): Promise<Result> {
  const entry: GateEntry = { key: gateKey(root) };
  natives.push(entry);
  const startedAt = Date.now();
  try {
    const ready = await waitWhile(
      () =>
        natives.slice(0, natives.indexOf(entry)).some((earlier) => related(earlier, entry)) ||
        [...humans].some((human) => related(human, entry)),
      waitMs,
      () => undefined,
      report?.abortSignal,
    );
    if (!ready) {
      report?.onTimeout?.("native", Date.now() - startedAt);
      throw new NativeWriteGateTimeoutError();
    }
    requireWriteWaitActive(report?.abortSignal);
    return await write();
  } finally {
    natives.splice(natives.indexOf(entry), 1);
    notify();
  }
}

/**
 * Waits (bounded) for every related runtime write, then runs a write the person made. Fails closed:
 * when the runtime write does not end within the bound the person's write does not run and
 * `HumanWriteGateTimeoutError` tells the route to answer with a retryable refusal.
 */
export async function runHumanWorkspaceWrite<Result>(
  root: string,
  write: () => Promise<Result>,
  waitMs: number = HUMAN_WRITE_WAIT_MS,
  report?: GateReport,
): Promise<Result> {
  const entry: GateEntry = { key: gateKey(root) };
  turnsIn(entry).forEach(writtenBesides);
  const startedAt = Date.now();
  const ready = await waitWhile(
    () => natives.some((native) => related(native, entry)),
    waitMs,
    () => {
      humans.add(entry);
    },
    report?.abortSignal,
  );
  if (!ready) {
    report?.onTimeout?.("human", Date.now() - startedAt);
    throw new HumanWriteGateTimeoutError();
  }
  try {
    requireWriteWaitActive(report?.abortSignal);
    return await write();
  } finally {
    humans.delete(entry);
    notify();
  }
}

/** Writes currently waiting inside the gate (a test seam: waiting is observable, not slept for). */
export function nativeWriteGateWaiters(): number {
  return listeners.size;
}

/** Writes the gate still holds: none once every write has finished (a test seam for cleanup). */
export function openNativeWriteGateEntries(): number {
  return natives.length + humans.size + listeners.size;
}
