import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { processServerLogSink } from "../process-log-sink.js";
import {
  recordReapStage,
  reportRuntimeCleanupFailure,
  type RuntimeCleanupContext,
} from "./codingRuntimeReapEvidence.js";
import {
  verificationProcesses,
  type VerificationOwner,
  type OwnerState,
} from "./nativeCheckOwner.js";

type Row = Record<string, SQLOutputValue>;
function readOwner(row: Row): VerificationOwner | undefined {
  const { owner_pid: pid, owner_started: started, owner_unique: unique } = row;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff)
    return undefined;
  if (typeof started !== "string" || !/^[1-9]\d{0,19}$/u.test(started)) return undefined;
  if (unique !== null && typeof unique !== "string") return undefined;
  return { pid, started, unique };
}

function evidence(row: Row, state: OwnerState, elapsed: number): void {
  if (typeof row.run_id !== "string") return;
  const outcome = { absent: "reaped", live: "running", uncertain: "unproven" } as const;
  recordReapStage(processServerLogSink(), {
    runId: row.run_id,
    stage: "verification-recovery",
    outcome: outcome[state],
    durationMs: Math.round(elapsed),
  });
}

export type RecoveryReason = "verification-running" | "verification-unconfirmed";

// If the root dies during enumeration it may have forked after the host listed PIDs.
// Establish its absence before the second enumeration can start. Share both reads
// between tokens without ever taking a third sample to manufacture a majority.
function sample(
  rows: readonly Row[],
  context?: RuntimeCleanupContext,
): (owner: VerificationOwner | undefined) => OwnerState {
  const host = rows.some((row) => row.owner_pid !== null)
    ? verificationProcesses(context, "whole-host")
    : undefined;
  let second: ReturnType<typeof verificationProcesses>;
  let sampled = false;
  return (owner): OwnerState => {
    if (!owner || !host) return "uncertain";
    const state = host.inspect(owner);
    if (state !== "absent") return state;
    if (!sampled) second = verificationProcesses(context, "whole-host");
    sampled = true;
    return second?.inspect(owner) ?? "uncertain";
  };
}

// Reconcile exactly the tokens that predate this server. Sampling outside a write transaction
// keeps a slow host reader out of SQLite's critical section. A later admission has a fresh token.
export function recoverCheckOwners(
  db: DatabaseSync,
  context?: RuntimeCleanupContext,
): (digest: string) => RecoveryReason | undefined {
  const pending = db.prepare(
    "SELECT reservation, run_id, checkout_digest, owner_pid, owner_started, owner_unique FROM coding_native_checks",
  );
  const release = db.prepare(
    "DELETE FROM coding_native_checks WHERE reservation=? AND checkout_digest=?",
  );
  const retained = new Map<string, OwnerState>();
  function refresh(rows: readonly Row[]): void {
    const start = performance.now();
    const inspect = sample(rows, context);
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
    if (!retained.size) return undefined;
    const rows = pending
      .all()
      .filter(
        (row) =>
          row.checkout_digest === digest &&
          typeof row.reservation === "string" &&
          retained.has(row.reservation),
      );
    if (!rows.length) return undefined;
    for (const row of rows) retained.delete(String(row.reservation));
    refresh(rows);
    const states = new Set(rows.map((row) => retained.get(String(row.reservation))));
    if (states.has("live")) return "verification-running";
    return states.has("uncertain") ? "verification-unconfirmed" : undefined;
  };
}

/** The identity the run's own process tracking has already recorded for its root, if it has one. */
export type RecordedRoot = (runId: string) => VerificationOwner | undefined;

function ownChild(
  runId: string,
  pid: number,
  context?: RuntimeCleanupContext,
): VerificationOwner | undefined {
  // The failure belongs to the run whose check is refused, not to the server's start.
  const own = context === undefined ? undefined : { ...context, runId };
  const host = verificationProcesses(own, "one-process");
  const owner = host?.child(pid);
  if (host !== undefined && owner === undefined)
    reportRuntimeCleanupFailure(own, "check-owner", new Error("verification-owner-unnamed"));
  return owner;
}

export function verificationRoots(
  recorded: RecordedRoot,
  context?: RuntimeCleanupContext,
): {
  track: (runId: string, pid: number) => () => void;
  lookup: (runId: string) => VerificationOwner | "check-unconfirmed" | undefined;
} {
  const owners = new Map<string, () => VerificationOwner | undefined>();
  return {
    track(runId, pid): () => void {
      // Only a native admission needs the host reader. Forget the direct-child binding on
      // exit, but keep the persisted tokens until the supervisor proves tree completion.
      let owner: VerificationOwner | undefined;
      // On Windows the run's tracking names its root soon after the start, with the time a slow
      // PowerShell needs. Until then, or if that could not be stored, one short reading has to do; it
      // holds up the whole server, and without an answer the check is refused.
      const known = (): VerificationOwner | undefined => {
        const root = recorded(runId);
        return root?.pid === pid ? root : undefined;
      };
      const identify = (): VerificationOwner | undefined =>
        (owner ??= known() ?? ownChild(runId, pid, context));
      owners.set(runId, identify);
      return (): void => {
        if (owners.get(runId) === identify) owners.delete(runId);
      };
    },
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
