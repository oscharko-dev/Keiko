import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  atomicPublishTreeSwap,
  WINDOWS_ATOMIC_RENAME_RETRY_CODES,
} from "@oscharko-dev/keiko-security/fs-atomic-rename";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { raceAbort } from "../abort-race.js";
import { correlationIdOrUnknown, UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { ServerDiagnosticSink } from "../diagnostics-log.js";
import { WINDOWS_UNDO_DIRECTORY } from "../keiko-data-folders.js";
import { processServerLogSink, processServerLogSinkFor } from "../process-log-sink.js";
import { openCodeDataDirectory, openCodeUndoRecordFits } from "./opencodeLaunchProfile.js";
import {
  openCodeRunRoot,
  recordRunStateBaseFailure,
  sweepOrphanedOpenCodeRunState,
} from "./opencodeRunStateSweep.js";
import {
  prepareWindowsRunStateCustody,
  type WindowsRunStateCustody,
} from "./windowsHelperCopyCustody.js";

// The local marker contains no path. A copy of the state at a different location gets a different
// namespace. Check the full digest inside the private base before letting the sweep touch anything.
const INSTALLATION_LENGTH = 8;
const MARK = /^\.undo-[0-9a-f]{32}$/u;
const OWNER = /^\.owner-[0-9a-f]{64}$/u;
const BASE_OUTCOMES = ["allocated", "reused", "longer", "kept", "removed"] as const;

const RUN_STATE_BASE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.run-state-base",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeWindowsRunState.recordBase",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...BASE_OUTCOMES],
    },
    passedOverCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.run-state-base.emitted-line"],
  releaseImpact: "patch",
});

/** What one launch, sweep or offline command needs beside the state folder. */
export interface WindowsRunStatePorts {
  readonly signal: AbortSignal;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  /** The run or command all lines belong to; absent for the startup sweep. */
  readonly correlationId?: string | undefined;
}

function correlationOf({ correlationId }: WindowsRunStatePorts): string {
  return correlationId === undefined
    ? UNKNOWN_CORRELATION_ID
    : correlationIdOrUnknown(correlationId);
}

function recordBase(
  ports: WindowsRunStatePorts,
  outcome: (typeof BASE_OUTCOMES)[number],
  passedOverCount = 0,
): void {
  (ports.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      RUN_STATE_BASE_OPERATION,
      { level: "info", correlationId: correlationOf(ports) },
      { outcome, passedOverCount },
    ),
  );
}

type Refusal = "ambiguous-marker" | "in-use" | "leftover-files" | "names-taken" | "not-a-folder";

/** Why the private folder is not used; anything else is an access check that did not hold. */
class RunStateBaseRefusal extends Error {
  public constructor(public readonly reason: Refusal) {
    super(`opencode-run-state-${reason}`);
  }
}

export function runStateBaseRefusalReason(error: unknown): string {
  return error instanceof RunStateBaseRefusal ? error.reason : "access-unproven";
}

function refused(reason: Refusal): never {
  throw new RunStateBaseRefusal(reason);
}

function directory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) refused("not-a-folder");
  return true;
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function isMark(path: string): boolean {
  const stat = lstatSync(path);
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size === 0;
}

interface Installation {
  readonly marker: string;
  readonly key: string;
}

function installation(local: string, create: boolean): Installation | undefined {
  if (!directory(local)) {
    if (!create) return undefined;
    mkdirSync(local, { mode: 0o700 });
  }
  const marks = readdirSync(local).filter((name) => MARK.test(name));
  if (marks.length > 1) refused("ambiguous-marker");
  let mark = marks.at(0);
  if (mark === undefined) {
    if (!create) return undefined;
    mark = `.undo-${randomBytes(16).toString("hex")}`;
    writeFileSync(join(local, mark), "", { flag: "wx", mode: 0o600 });
  }
  if (!isMark(join(local, mark))) refused("ambiguous-marker");
  const key = createHash("sha256")
    .update(realpathSync.native(local))
    .update("\0")
    .update(mark)
    .digest("hex");
  return { marker: join(local, mark), key };
}

// Each independent 40-bit slice fits in eight base-36 digits, even for a 35-unit profile.
function shortName(key: string, offset: number): string {
  return Number.parseInt(key.slice(offset, offset + 10), 16)
    .toString(36)
    .padStart(INSTALLATION_LENGTH, "0");
}

/** Where one installation's private folder may lie, and the checks that prove the way there. */
interface Place extends Installation {
  readonly parent: string;
  readonly custody: WindowsRunStateCustody;
  readonly bases: readonly string[];
}

function placeOf(custody: WindowsRunStateCustody, binding: Installation): Place {
  const parent = join(custody.localAppData, WINDOWS_UNDO_DIRECTORY);
  const bases = [0, 10].map((offset) => join(parent, shortName(binding.key, offset)));
  return { ...binding, parent, custody, bases };
}

function ownerName({ key }: Installation): string {
  return `.owner-${key}`;
}

/** The one owner a folder names, if it names exactly one. Names alone; nothing is trusted. */
function ownerOf(base: string): string | undefined {
  const stat = lstatSync(base, { throwIfNoEntry: false });
  if (stat?.isDirectory() !== true) return undefined;
  const owners = readdirSync(base).filter((entry) => entry.startsWith(".owner-"));
  const [owner] = owners;
  if (owner === undefined || owners.length !== 1 || !OWNER.test(owner)) return undefined;
  return isMark(join(base, owner)) ? owner : undefined;
}

/**
 * Whether a folder under one of this installation's names may hold its runs: it names nobody else.
 * Without its owner file it is never opened again, but it must not be forgotten either.
 */
function unexplained(place: Place, base: string): boolean {
  if (!exists(base)) return false;
  const owner = ownerOf(base);
  return owner === undefined || owner === ownerName(place);
}

/** This installation's folder, proven private. A folder of anyone else is passed over, untouched. */
async function ownedBase(place: Place): Promise<string | undefined> {
  if (!directory(place.parent)) return undefined;
  const base = place.bases.find((path) => ownerOf(path) === ownerName(place));
  if (base === undefined) return undefined;
  await place.custody.inspect(place.parent, base);
  return base;
}

// A folder is made and taken away under this name, and carries its final name only while it is
// whole. What a stop in between leaves here is empty or holds the owner file alone, so the next
// launch or cleanup of the same installation clears it.
function stagedName(base: string): string {
  return `${base}.new`;
}

function clearStaged(place: Place, base: string): void {
  const staged = stagedName(base);
  if (!directory(staged)) return;
  const entries = readdirSync(staged);
  if (entries.some((entry) => entry !== ownerName(place))) refused("leftover-files");
  for (const entry of entries) unlinkSync(join(staged, entry));
  rmdirSync(staged);
}

function vacant(base: string): boolean {
  const stat = lstatSync(base, { throwIfNoEntry: false });
  if (stat === undefined) return true;
  if (!stat.isDirectory() || readdirSync(base).length > 0) return false;
  rmdirSync(base);
  return true;
}

async function allocateBase(place: Place, ports: WindowsRunStatePorts): Promise<string> {
  const { parent, custody, bases } = place;
  if (!directory(parent)) mkdirSync(parent, { mode: 0o700 });
  // An empty one may come from a start that stopped before it was made private.
  if (readdirSync(parent).length === 0) await custody.protect(parent);
  await custody.inspect(parent);
  const base = bases.find(vacant) ?? refused("names-taken");
  clearStaged(place, base);
  const staged = stagedName(base);
  mkdirSync(staged, { mode: 0o700 });
  await custody.protect(staged);
  await custody.inspect(parent, staged);
  writeFileSync(join(staged, ownerName(place)), "", { flag: "wx", mode: 0o600 });
  moveFolder(staged, base, ports);
  return base;
}

const busyCodes: readonly string[] = WINDOWS_ATOMIC_RENAME_RETRY_CODES;

// A virus scanner or the search indexer may hold a folder that was just written, for moments.
function moveFolder(from: string, to: string, ports: WindowsRunStatePorts): void {
  try {
    atomicPublishTreeSwap(from, to, {
      securityLogSink: processServerLogSinkFor(correlationOf(ports)),
    });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== undefined && busyCodes.includes(code)) refused("in-use");
    throw error;
  }
}

// The checks run beside the server's other work, so a launch and the sweep take turns.
let turns: Promise<unknown> = Promise.resolve();

function inTurn<Result>(signal: AbortSignal, work: () => Promise<Result>): Promise<Result> {
  const result = turns.then(() => {
    signal.throwIfAborted();
    return work();
  });
  // Only the order is kept here; the caller holds the result and its failure.
  turns = result.then(
    () => undefined,
    () => undefined,
  );
  // A start whose time is up does not wait for the one before it.
  return raceAbort(result, signal);
}

async function chooseBase(local: string, ports: WindowsRunStatePorts): Promise<string> {
  const custody = await prepareWindowsRunStateCustody(ports.signal, ports.correlationId);
  const parent = join(custody.localAppData, WINDOWS_UNDO_DIRECTORY);
  if (parent.length + 1 + INSTALLATION_LENGTH >= local.length) {
    recordBase(ports, "longer");
    return local;
  }
  const place = placeOf(custody, installation(local, true) ?? refused("ambiguous-marker"));
  const owned = await ownedBase(place);
  const base = owned ?? (await allocateBase(place, ports));
  const passedOver = place.bases.filter((path) => path !== base && exists(path)).length;
  recordBase(ports, owned === undefined ? "allocated" : "reused", passedOver);
  return base;
}

/**
 * The folder a Windows run's state goes to: the ordinary one, unless Undo's record cannot be made
 * below it. A private folder that cannot be proven never stops a run; the run then starts in the
 * ordinary place and the window says why it offers no Undo.
 */
export async function windowsRunStateBase(
  local: string,
  runId: string,
  ports: WindowsRunStatePorts,
): Promise<string> {
  const run = openCodeRunRoot(local, runId, true);
  if (openCodeUndoRecordFits(openCodeDataDirectory(run, "standalone"))) return local;
  try {
    if (exists(run)) return local;
    return await inTurn(ports.signal, () => chooseBase(local, { ...ports, correlationId: runId }));
  } catch (error) {
    // A start the person stopped is no failure; its own outcome records it.
    if (!stopped(ports.signal))
      recordRunStateBaseFailure(ports.diagnostics, error, {
        stage: "launch",
        reason: runStateBaseRefusalReason(error),
        correlationId: runId,
      });
    return local;
  }
}

function stopped(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return signal.aborted && !(reason instanceof DOMException && reason.name === "TimeoutError");
}

/** The place of an installation that has made one; a sweep never makes any. */
async function recordedPlace(
  local: string,
  ports: WindowsRunStatePorts,
): Promise<Place | undefined> {
  const binding = installation(local, false);
  if (binding === undefined) return undefined;
  return placeOf(await prepareWindowsRunStateCustody(ports.signal, ports.correlationId), binding);
}

/** Startup retains live runs. Offline maintenance enters only under the UI lifecycle guard. */
export function sweepWindowsRunState(
  local: string,
  isRetained: (runId: string) => boolean,
  ports: WindowsRunStatePorts,
): Promise<void> {
  return inTurn(ports.signal, async () => {
    const place = await recordedPlace(local, ports);
    if (place !== undefined) await sweepPlace(place, isRetained, ports);
  });
}

async function sweepPlace(
  place: Place,
  isRetained: (runId: string) => boolean,
  ports: WindowsRunStatePorts,
): Promise<void> {
  const base = await ownedBase(place);
  if (base !== undefined) {
    const counts = sweepOrphanedOpenCodeRunState({
      stateBaseRoot: base,
      isRetained,
      diagnostics: ports.diagnostics,
      shortNamesOnly: true,
    });
    if (counts.retained > 0) {
      recordBase(ports, "kept");
      return;
    }
    // No recursive removal of the installation or its shared parent: a foreign file, a changed
    // binding or a redirect leaves everything in place for the next try.
    if (readdirSync(base).length !== 1) refused("leftover-files");
    if ((await ownedBase(place)) !== base) refused("not-a-folder");
    clearStaged(place, base);
    moveFolder(base, stagedName(base), ports);
  }
  await forgetPlace(place);
  recordBase(ports, "removed");
}

async function forgetPlace(place: Place): Promise<void> {
  if (directory(place.parent)) {
    await place.custody.inspect(place.parent);
    for (const base of place.bases) clearStaged(place, base);
  }
  // Without the marker no later cleanup finds what is left.
  if (place.bases.some((base) => !vacant(base) && unexplained(place, base)))
    refused("leftover-files");
  unlinkSync(place.marker);
}

/**
 * The state-scoped CLI never enumerates the account or receives an external deletion target.
 * Rejects when something stays behind; whether the caller goes on is its own decision.
 */
export async function cleanOfflineWindowsUndo(
  ui: string,
  dryRun: boolean,
  correlationId: string = UNKNOWN_CORRELATION_ID,
): Promise<boolean> {
  const ports = { signal: AbortSignal.timeout(OFFLINE_CLEANUP_MS), correlationId };
  try {
    if (!directory(ui)) return false;
    const local = join(realpathSync.native(ui), "oc");
    if (dryRun) return installation(local, false) !== undefined;
    if (installation(local, false) === undefined) return false;
    await sweepWindowsRunState(local, () => false, ports);
    if (readdirSync(local).length === 0) rmdirSync(local);
    return true;
  } catch (error) {
    recordRunStateBaseFailure(undefined, error, {
      stage: "offline",
      reason: runStateBaseRefusalReason(error),
      correlationId,
    });
    throw error;
  }
}

// Windows may take a minute to start each of its checks on a busy machine.
const OFFLINE_CLEANUP_MS = 5 * 60_000;
