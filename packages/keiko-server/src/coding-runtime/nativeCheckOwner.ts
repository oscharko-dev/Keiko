import { execFileSync, spawnSync } from "node:child_process";
import {
  darwinVerificationProcesses,
  type DarwinVerificationReading,
  type ProcessRecord,
} from "@oscharko-dev/keiko-sandbox";
import {
  resolveWindowsPowerShellExecutable,
  resolveWindowsSystemDirectory,
} from "@oscharko-dev/keiko-security";
import { decodeFrame, processQuery, type UnguardedProcessEntry } from "./windowsProcessTable.js";
import { hasUnlinkedProcess } from "./windowsForeignProcessEvidence.js";
import {
  reportRuntimeCleanupFailure,
  type RuntimeCleanupContext,
} from "./codingRuntimeReapEvidence.js";

export interface VerificationOwner {
  readonly pid: number;
  readonly started: string;
  readonly unique: string | null;
}

export type OwnerState = "live" | "absent" | "uncertain";
export interface VerificationProcesses {
  child(pid: number): VerificationOwner | undefined;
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

export function windowsOwners(rows: readonly UnguardedProcessEntry[]): VerificationProcesses {
  return {
    child(pid): VerificationOwner | undefined {
      const row = rows.find((entry) => entry.pid === pid && entry.parentPid === process.pid);
      return row && validStamp(row.createdAt)
        ? { pid, started: row.createdAt, unique: null }
        : undefined;
    },
    inspect({ pid, started, unique }): OwnerState {
      if (unique !== null || !validStamp(started) || !rows.length) return "uncertain";
      if (rows.some((row) => row.pid === pid && row.createdAt === started)) return "live";
      // A child of a reused pid is ambiguous even if the new parent appears older.
      if (rows.some((row) => row.parentPid === pid && BigInt(row.createdAt) >= BigInt(started)))
        return "uncertain";
      return hasUnlinkedProcess(started, rows) ? "uncertain" : "absent";
    },
  };
}

function windowsTable(): VerificationProcesses {
  const root = resolveWindowsSystemDirectory();
  const result = spawnSync(
    resolveWindowsPowerShellExecutable(),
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
  if (error instanceof Error && "code" in error && error.code === "ETIMEDOUT")
    failure.name = "TimeoutError";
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
    if (process.platform === "win32") return windowsTable();
    if (process.platform === "darwin") return darwinTable(scope);
    return undefined;
  } catch (error) {
    // OS exception messages, including subprocess command lines, stay outside diagnostics.
    reportRuntimeCleanupFailure(context, "check-owner", probeFailure(error));
    return undefined;
  }
}
