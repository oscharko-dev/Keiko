import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { processServerLogSink } from "../process-log-sink.js";
import {
  recordReapStage,
  reportRuntimeCleanupFailure,
  type RuntimeCleanupContext,
} from "./codingRuntimeReapEvidence.js";
import {
  verificationProcesses,
  validOwnerStart,
  type VerificationOwner,
  type OwnerState,
} from "./nativeCheckOwner.js";

type Row = Record<string, SQLOutputValue>;
function readOwner(row: Row): VerificationOwner | undefined {
  const { owner_pid: pid, owner_started: started, owner_unique: unique } = row;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff)
    return undefined;
  if (typeof started !== "string" || !validOwnerStart(started)) return undefined;
  if (unique !== null && typeof unique !== "string") return undefined;
  return { pid, started, unique };
}

/** `unreadable`: the host gave no process list at all, so nothing was learned about any process. */
type Observation = OwnerState | "unreadable";

function evidence(row: Row, state: Observation, elapsed: number): void {
  if (typeof row.run_id !== "string") return;
  const outcome = {
    absent: "reaped",
    live: "running",
    uncertain: "unproven",
    unreadable: "unproven",
  } as const;
  recordReapStage(processServerLogSink(), {
    runId: row.run_id,
    stage: "verification-recovery",
    outcome: outcome[state],
    durationMs: Math.round(elapsed),
  });
}

export type RecoveryReason =
  "verification-running" | "verification-unconfirmed" | "verification-unreadable";

// If the root dies during enumeration it may have forked after the host listed PIDs.
// Establish its absence before the second enumeration can start. Share both reads
// between tokens without ever taking a third sample to manufacture a majority.
function sample(
  rows: readonly Row[],
  context?: RuntimeCleanupContext,
): (owner: VerificationOwner | undefined) => Observation {
  const host = rows.some((row) => row.owner_pid !== null)
    ? verificationProcesses(context, "whole-host")
    : undefined;
  let second: ReturnType<typeof verificationProcesses>;
  let sampled = false;
  return (owner): Observation => {
    if (!owner) return "uncertain";
    if (!host) return "unreadable";
    const state = host.inspect(owner);
    if (state !== "absent") return state;
    if (!sampled) second = verificationProcesses(context, "whole-host");
    sampled = true;
    return second?.inspect(owner) ?? "unreadable";
  };
}

// Reconcile exactly the tokens that no live run of this server can still give back: those that
// predate it, and those a run left whose process has ended without a receipt for its whole tree.
// Sampling outside a write transaction keeps a slow host reader out of SQLite's critical section.
export function recoverCheckOwners(
  db: DatabaseSync,
  ended: (runId: string) => boolean,
  context?: RuntimeCleanupContext,
): (digest: string) => RecoveryReason | undefined {
  const pending = db.prepare(
    "SELECT reservation, run_id, checkout_digest, owner_pid, owner_started, owner_unique FROM coding_native_checks",
  );
  const release = db.prepare(
    "DELETE FROM coding_native_checks WHERE reservation=? AND checkout_digest=?",
  );
  const retained = new Map<string, Observation>();
  function refresh(rows: readonly Row[], own = context): void {
    const start = performance.now();
    const inspect = sample(rows, own);
    for (const row of rows) {
      const state = inspect(readOwner(row));
      if (typeof row.reservation !== "string" || typeof row.checkout_digest !== "string") continue;
      if (state === "absent") release.run(row.reservation, row.checkout_digest);
      else retained.set(row.reservation, state);
      evidence(row, state, performance.now() - start);
    }
  }
  const previous = pending.all();
  if (previous.length) refresh(previous);
  return (digest): RecoveryReason | undefined => {
    const rows = pending
      .all()
      .filter(
        (row) =>
          row.checkout_digest === digest &&
          typeof row.reservation === "string" &&
          (retained.has(row.reservation) || (typeof row.run_id === "string" && ended(row.run_id))),
      );
    if (!rows.length) return undefined;
    for (const row of rows) retained.delete(String(row.reservation));
    // A failed reading belongs to the run whose check is asked about, not to the server's start.
    const runId = rows[0]?.run_id;
    refresh(rows, context && typeof runId === "string" ? { ...context, runId } : context);
    const states = new Set(rows.map((row) => retained.get(String(row.reservation))));
    if (states.has("live")) return "verification-running";
    if (states.has("uncertain")) return "verification-unconfirmed";
    return states.has("unreadable") ? "verification-unreadable" : undefined;
  };
}

/**
 * Names the process a Windows run was started as from what Keiko holds itself, without a process
 * list: a policy may refuse every list, and a slow PowerShell would hold up the whole server.
 */
export type WindowsRunRoot = (runId: string, pid: number) => VerificationOwner;

function ownChild(
  runId: string,
  pid: number,
  context?: RuntimeCleanupContext,
): VerificationOwner | undefined {
  // The failure belongs to the run whose check is refused, not to the server's start.
  const own = context === undefined ? undefined : { ...context, runId };
  const host = verificationProcesses(own, "one-process");
  const owner = host?.child?.(pid);
  if (host !== undefined && owner === undefined)
    reportRuntimeCleanupFailure(own, "check-owner", new Error("verification-owner-unnamed"));
  return owner;
}

export function verificationRoots(
  windowsRoot: WindowsRunRoot,
  context?: RuntimeCleanupContext,
): {
  track: (runId: string, pid: number) => () => void;
  /** The run's own process has ended here; what it started may still be running. */
  ended: (runId: string) => boolean;
  lookup: (runId: string) => VerificationOwner | "check-unconfirmed" | undefined;
} {
  const owners = new Map<string, () => VerificationOwner | undefined>();
  const ended = new Set<string>();
  return {
    track(runId, pid): () => void {
      ended.delete(runId);
      // Only a native admission needs the host reader. Forget the direct-child binding on
      // exit, but keep the persisted tokens until the supervisor proves tree completion.
      let owner: VerificationOwner | undefined;
      const identify = (): VerificationOwner | undefined => {
        if (process.platform === "win32") return windowsRoot(runId, pid);
        owner ??= ownChild(runId, pid, context);
        return owner;
      };
      owners.set(runId, identify);
      return (): void => {
        if (owners.get(runId) !== identify) return;
        owners.delete(runId);
        ended.add(runId);
      };
    },
    ended: (runId): boolean => ended.has(runId),
    lookup(runId): VerificationOwner | "check-unconfirmed" | undefined {
      const identify = owners.get(runId);
      const owner = identify?.();
      // A refused OS observation can be retried before dispatch. It must not turn a tracked
      // run into a new ownerless reservation that only a reboot could recover.
      if (!owner && (process.platform === "win32" || process.platform === "darwin"))
        return "check-unconfirmed";
      return owner;
    },
  };
}
