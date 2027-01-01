import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  darwinVerificationProcesses,
  type DarwinVerificationReading,
  type ProcessRecord,
} from "@oscharko-dev/keiko-sandbox";
import {
  bindSecurityLogCorrelation,
  emitWindowsProgramUnavailable,
  resolveWindowsPowerShellExecutable,
  resolveWindowsSystemDirectory,
  watchSilentWindowsPowerShell,
  windowsPowerShellHost,
  WindowsProgramHostStartError,
  WindowsProgramNotRunError,
  type SecurityLogSink,
  type WindowsPowerShellHost,
} from "@oscharko-dev/keiko-security";
import {
  decodeFrame,
  fileTimeAt,
  OWN_REPLY,
  processQuery,
  type UnguardedProcessEntry,
} from "./windowsProcessTable.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import { hasUnlinkedProcess } from "./windowsForeignProcessEvidence.js";
import {
  reportRuntimeCleanupFailure,
  type RuntimeCleanupContext,
} from "./codingRuntimeReapEvidence.js";

export interface VerificationOwner {
  readonly pid: number;
  /** The exact creation time, or on Windows also `>=` and a time it was not created before. */
  readonly started: string;
  readonly unique: string | null;
}

const NOT_BEFORE = ">=";
// The clock may be set back between the admission and the start, and Windows stamps a process with a
// coarser clock than the one Keiko reads. An earlier bound only keeps a reservation longer.
const CLOCK_MARGIN_MS = 10 * 60_000;

/**
 * A Windows process Keiko started itself, while nothing has read its exact creation time: the
 * machine may refuse or delay every process list. Node holds the process open, so its id cannot
 * change hands while it is tracked; the run that started it is older than the process.
 */
export function startedNotBefore(pid: number, epochMs: number): VerificationOwner {
  return { pid, started: NOT_BEFORE + fileTimeAt(epochMs - CLOCK_MARGIN_MS), unique: null };
}

function createdNotBefore(started: string): string {
  return started.startsWith(NOT_BEFORE) ? started.slice(NOT_BEFORE.length) : started;
}

export function validOwnerStart(started: string): boolean {
  return validStamp(createdNotBefore(started));
}

export type OwnerState = "live" | "absent" | "uncertain";
export interface VerificationProcesses {
  /** macOS: the server's own child under this id. Windows runs are named without a list. */
  child?(pid: number): VerificationOwner | undefined;
  inspect(owner: VerificationOwner): OwnerState;
}

function validStamp(value: string): boolean {
  return /^[1-9]\d{0,19}$/u.test(value);
}

// A detached grandchild can outlive both its parent and the supervisor. XNU preserves
// the original fork identity even after reparenting. A branch whose missing parent
// could be as young as the owner still needs a tree receipt.
function possibleMember(rows: readonly ProcessRecord[], unique: string): boolean {
  const identities = new Set(rows.filter((row) => !row.zombie).map((row) => row.uniqueId));
  if (identities.has(unique)) return true;
  return rows.some(
    (row) =>
      !row.zombie &&
      BigInt(row.parentUniqueId) >= BigInt(unique) &&
      !identities.has(row.parentUniqueId),
  );
}

function conflictingIdentity(
  current: ProcessRecord | undefined,
  starts: ReadonlyMap<number, string>,
  started: string,
): boolean {
  return (
    current !== undefined &&
    !current.zombie &&
    (!starts.has(current.pid) || starts.get(current.pid) === started)
  );
}

export function darwinOwners(
  rows: readonly ProcessRecord[],
  starts: ReadonlyMap<number, string>,
  complete: boolean,
): VerificationProcesses {
  const server = rows.find((row) => row.pid === process.pid);
  if (server === undefined) throw new Error("owner-table-incomplete");
  return {
    child(pid): VerificationOwner | undefined {
      const row = rows.find((entry) => entry.pid === pid);
      const started = starts.get(pid);
      if (
        !row ||
        row.zombie ||
        row.parentUniqueId !== server.uniqueId ||
        !started ||
        !validStamp(started)
      )
        return undefined;
      return { pid, started, unique: row.uniqueId };
    },
    inspect({ pid, started, unique }): OwnerState {
      if (unique === null || !validStamp(unique)) return "uncertain";
      const current = rows.find((row) => row.pid === pid);
      if (current?.uniqueId === unique && !current.zombie)
        return starts.get(pid) === started ? "live" : "uncertain";
      if (conflictingIdentity(current, starts, started)) return "uncertain";
      if (possibleMember(rows, unique)) return "uncertain";
      // A process the reading could not identify may be the one asked for, or its child.
      return complete ? "absent" : "uncertain";
    },
  };
}

// A started Keiko often outlives its launcher and is then an orphan younger than the run. It is no
// check that an earlier run left, and would otherwise keep every reservation for its whole life.
const THIS_SERVER = {
  includes: (entry: UnguardedProcessEntry): boolean => entry.pid === process.pid,
};

function createdSince(row: UnguardedProcessEntry, since: bigint): boolean {
  return BigInt(row.createdAt) >= since;
}

export function windowsOwners(rows: readonly UnguardedProcessEntry[]): VerificationProcesses {
  return {
    inspect({ pid, started, unique }): OwnerState {
      if (unique !== null || !validOwnerStart(started) || !rows.length) return "uncertain";
      if (rows.some((row) => row.pid === pid && row.createdAt === started)) return "live";
      const earliest = createdNotBefore(started);
      const since = BigInt(earliest);
      // Without the exact time a later holder of the id cannot be told from the owner itself.
      if (earliest !== started && rows.some((row) => row.pid === pid && createdSince(row, since)))
        return "uncertain";
      // A child of a reused pid is ambiguous even if the new parent appears older.
      if (rows.some((row) => row.parentPid === pid && createdSince(row, since))) return "uncertain";
      return hasUnlinkedProcess(earliest, rows, THIS_SERVER) ? "uncertain" : "absent";
    },
  };
}

// What this start shows about the machine's PowerShell counts for every later one (ADR-0182 D7): where
// application control ends it or puts a message in its place, each further start opens another window.
function learn(
  machine: WindowsPowerShellHost,
  result: SpawnSyncReturns<Buffer>,
): Error | undefined {
  if (stalled(result.error)) return new WindowsProgramHostStartError();
  if (result.error !== undefined || result.status === null) return result.error;
  if (OWN_REPLY.test(result.stdout.toString("latin1", 0, 9))) {
    machine.answered = true;
    return undefined;
  }
  machine.endedWithoutAnswer();
  return new WindowsProgramNotRunError("host-ended");
}

function stalled(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ETIMEDOUT";
}

// The same line that every other Windows program of Keiko leaves when it did not run (ADR-0182).
function reportNotRun(context: RuntimeCleanupContext | undefined, failure: Error): void {
  emitWindowsProgramUnavailable(logOf(context), "process-table", failure);
}

function logOf(context: RuntimeCleanupContext | undefined): SecurityLogSink | undefined {
  return bindSecurityLogCorrelation(processServerLogSink(), correlationIdOrUnknown(context?.runId));
}

function windowsTable(context: RuntimeCleanupContext | undefined): VerificationProcesses {
  const root = resolveWindowsSystemDirectory();
  const executable = resolveWindowsPowerShellExecutable();
  const machine = windowsPowerShellHost(executable);
  if (machine.refusal !== undefined) {
    const refused = new WindowsProgramNotRunError(machine.refusal);
    reportNotRun(context, refused);
    throw refused;
  }
  const result = spawnSync(
    executable,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-OutputFormat",
      "Text",
      "-Command",
      processQuery(false),
    ],
    {
      input: "snapshot\r\n",
      timeout: 5000,
      windowsHide: true,
      cwd: root,
      maxBuffer: 16 * 1024 * 1024,
      env: { SystemRoot: root, WINDIR: root, SystemDrive: root.slice(0, 2) },
    },
  );
  const failure = learn(machine, result);
  if (failure !== undefined) reportNotRun(context, failure);
  // Until a slow host has answered once, no further question holds up the server.
  if (failure instanceof WindowsProgramHostStartError)
    watchSilentWindowsPowerShell(executable, "process-table", logOf(context), machine);
  const rows =
    result.status === 0 && !result.error ? decodeFrame(result.stdout, 1, result.pid) : undefined;
  if (!rows) throw result.error ?? new Error("verification-table-unavailable");
  return windowsOwners(rows);
}

// Each reading takes some 30 ms. A program that starts or ends meanwhile leaves a gap in it, which
// the next reading rarely has.
const COMPLETE_READING_ATTEMPTS = 3;

function darwinTable(scope: VerificationScope): VerificationProcesses {
  const read = (): DarwinVerificationReading =>
    darwinVerificationProcesses((file, args, options) =>
      execFileSync(file, args, {
        ...options,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      }),
    );
  let reading = read();
  for (let i = 1; scope === "whole-host" && !reading.complete && i < COMPLETE_READING_ATTEMPTS; i++)
    reading = read();
  return darwinOwners(reading.table.records, reading.starts, reading.complete);
}

// The class alone tells a reader that stalled from one whose answer was unusable.
function probeFailure(error: unknown): Error {
  const failure = new Error("verification-probe-failed");
  if (stalled(error)) failure.name = "TimeoutError";
  return failure;
}

/**
 * What the answer rests on. Identifying a process that runs needs only its own row; proving that
 * one is gone needs a reading without gaps.
 */
export type VerificationScope = "one-process" | "whole-host";

export function verificationProcesses(
  context: RuntimeCleanupContext | undefined,
  scope: VerificationScope,
): VerificationProcesses | undefined {
  try {
    if (process.platform === "win32") return windowsTable(context);
    if (process.platform === "darwin") return darwinTable(scope);
    return undefined;
  } catch (error) {
    // OS exception messages, including subprocess command lines, stay outside diagnostics.
    reportRuntimeCleanupFailure(context, "check-owner", probeFailure(error));
    return undefined;
  }
}
