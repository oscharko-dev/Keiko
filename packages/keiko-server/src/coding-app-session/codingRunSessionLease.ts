// Inactivity protection for the session that drives a Coding Workbench run (ADR-0141 D5, #3897).
//
// A run is one explicit operation the human started, like a Chat turn, but it outlives the request
// that admitted it: a model turn can stay quiet for longer than the idle window. Without this the
// window that started a run unpaired itself mid-run (Keiko 1.3.0 test: `coding-app-session.expired`
// with reason inactivity while the run was still working). After an admitted run mutation leaves
// the run active, the requesting session holds the existing scoped operation lease until the run
// leaves an active state. Like every operation lease it protects only inactivity: revocation,
// restart, capacity eviction and the absolute lifetime still end the session at once. A rotation
// preserves active operation counts, and each release stays with the session generation it was taken on.
// The next admitted mutation replaces its tracked credential without duplicating the lease. The run-state observation below only releases; it never renews or
// extends anything, and a failure while observing releases rather than holds.

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type {
  CodingWorkbenchOperatorDecision,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";
import { MAX_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { UiHandlerDeps } from "../deps.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import {
  beginAppSessionOperation,
  resolveAppSessionReadAuthority,
} from "./appSessionReadAuthority.js";
import type { CodingAppSessionChannel } from "./sessionChannel.js";
import { readSessionCookie } from "./sessionCookie.js";

/** Poll interval for a held lease and deadline for an asynchronous run-state read. */
export const CODING_RUN_SESSION_LEASE_OBSERVATION_MS = 5_000;
const MAX_SESSIONS_PER_RUN = 4;

/** The states in which the runtime is working or waiting on a human inside the run. */
const ACTIVE_RUN_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "starting",
  "ready",
  "running",
  "awaiting-approval",
  "stopping",
]);

export function isLeaseHoldingRunState(
  state: CodingWorkbenchRuntimeStateName | undefined,
): boolean {
  return state !== undefined && ACTIVE_RUN_STATES.has(state);
}

/**
 * What a reader reports about a run: its state alone, or its state with the operator decision it is
 * paused for. A run paused for an operator decision is waiting on the human, like awaiting-approval,
 * so it keeps the lease (audit 2026-10, finding 10); a pause the human chose (no decision recorded)
 * still releases it.
 */
type RunObservation =
  | CodingWorkbenchRuntimeStateName
  | {
      readonly state: CodingWorkbenchRuntimeStateName;
      readonly pauseReason?: CodingWorkbenchOperatorDecision | undefined;
    }
  | undefined;
type RunStateReader = (
  runId: string,
  signal: AbortSignal,
) => RunObservation | Promise<RunObservation>;

function holdsLease(observation: RunObservation): boolean {
  if (typeof observation !== "object") return isLeaseHoldingRunState(observation);
  return (
    isLeaseHoldingRunState(observation.state) ||
    (observation.state === "paused" && observation.pauseReason !== undefined)
  );
}
type LeaseDeps = Pick<UiHandlerDeps, "codingAppSessionChannel" | "activityLog" | "diagnostics">;

interface SessionLease {
  readonly abort: AbortController;
  readonly release: () => void;
  // A digest of the cookie the lease was taken with; a rotation presents a different one.
  readonly credential: string;
}

interface LeasedRun {
  readonly sessions: Map<string, SessionLease>;
  runState: RunStateReader;
  diagnostics: ServerDiagnosticSink | undefined;
  observation?: PendingRunObservation | undefined;
}

interface PendingRunObservation {
  readonly cancellation: AbortController;
  readonly deadline: ReturnType<typeof setTimeout>;
}

type LeaseFailureSource =
  "coding-app-session.coding-run-lease.state" | "coding-app-session.coding-run-lease.release";

function reportLeaseFailure(
  run: LeasedRun,
  runId: string,
  source: LeaseFailureSource,
  error: unknown,
): void {
  emitServerDiagnostic(
    run.diagnostics,
    serverDiagnosticFromError({
      correlationId: runId,
      operation: "coding-app-session.operation.state",
      source,
      error,
      redact: () => "coding-run-lease-failed",
    }),
  );
}

// An unreadable run state never holds a session open, and never escapes the observation timer.
function runStillActive(
  runId: string,
  run: LeasedRun,
  signal: AbortSignal,
): boolean | Promise<boolean> {
  try {
    const state = run.runState(runId, signal);
    if (!(state instanceof Promise)) return holdsLease(state);
    return state.then(holdsLease, (error: unknown) => {
      if (!signal.aborted)
        reportLeaseFailure(run, runId, "coding-app-session.coding-run-lease.state", error);
      return false;
    });
  } catch (error) {
    reportLeaseFailure(run, runId, "coding-app-session.coding-run-lease.state", error);
    return false;
  }
}

function cancelObservation(run: LeasedRun): void {
  const observation = run.observation;
  if (observation === undefined) return;
  run.observation = undefined;
  clearTimeout(observation.deadline);
  observation.cancellation.abort();
}

// One failed release never keeps the run's other sessions leased.
function releaseLease(runId: string, run: LeasedRun, lease: SessionLease): void {
  try {
    lease.release();
  } catch (error) {
    reportLeaseFailure(run, runId, "coding-app-session.coding-run-lease.release", error);
  }
}

// A session the registry revoked, evicted or expired protects nothing: it gives up its place, so
// only live sessions count against the run's bound.
function hasPlace(runId: string, run: LeasedRun, deps: LeaseDeps): boolean {
  if (run.sessions.size < MAX_SESSIONS_PER_RUN) return true;
  const isSessionLive = deps.codingAppSessionChannel?.isSessionLive;
  if (isSessionLive === undefined) return false;
  for (const [sessionId, lease] of run.sessions) {
    if (isSessionLive(sessionId)) continue;
    run.sessions.delete(sessionId);
    releaseLease(runId, run, lease);
  }
  return run.sessions.size < MAX_SESSIONS_PER_RUN;
}

function credentialDigest(req: IncomingMessage): string {
  return createHash("sha256")
    .update(readSessionCookie(req) ?? "")
    .digest("hex");
}

class CodingRunSessionLeases {
  private readonly runs = new Map<string, LeasedRun>();
  private timer: ReturnType<typeof setInterval> | undefined;

  hold(input: {
    readonly deps: LeaseDeps;
    readonly req: IncomingMessage;
    readonly runId: string;
    readonly sessionId: string;
    readonly runState: RunStateReader;
  }): void {
    const run = this.runFor(input.runId, input.runState, input.deps.diagnostics);
    if (run === undefined) return;
    const credential = credentialDigest(input.req);
    const held = run.sessions.get(input.sessionId);
    if (held?.credential === credential) return;
    if (held === undefined && !hasPlace(input.runId, run, input.deps)) return;
    // Transfer the preserved lease to the credential presented by this admitted mutation.
    if (held !== undefined) releaseLease(input.runId, run, held);
    const abort = new AbortController();
    const release = beginAppSessionOperation(input.deps, input.req, abort.signal, {
      correlationId: input.runId,
      surface: "coding-run",
    });
    run.sessions.set(input.sessionId, { abort, release, credential });
    this.timer ??= this.startObserving();
  }

  /** Graph disposal: every held lease ends as aborted, and nothing keeps observing. */
  abortAll(): void {
    for (const run of this.runs.values()) {
      cancelObservation(run);
      for (const lease of run.sessions.values()) lease.abort.abort();
    }
    this.runs.clear();
    this.stopObserving();
  }

  private runFor(
    runId: string,
    runState: RunStateReader,
    diagnostics: ServerDiagnosticSink | undefined,
  ): LeasedRun | undefined {
    const existing = this.runs.get(runId);
    if (existing !== undefined) {
      // The mutation has fresher state than a read admitted before it.
      cancelObservation(existing);
      existing.runState = runState;
      existing.diagnostics = diagnostics;
      return existing;
    }
    // Run-addressed routes can share the primary channel. Release rows already observed terminal
    // before counting them against the supported run concurrency.
    if (this.runs.size >= MAX_PARALLEL_SESSION_LIMIT) this.observe();
    if (this.runs.size >= MAX_PARALLEL_SESSION_LIMIT) return undefined;
    const run: LeasedRun = { sessions: new Map(), runState, diagnostics };
    this.runs.set(runId, run);
    return run;
  }

  private startObserving(): ReturnType<typeof setInterval> {
    const timer = setInterval(() => {
      this.observe();
    }, CODING_RUN_SESSION_LEASE_OBSERVATION_MS);
    timer.unref();
    return timer;
  }

  private stopObserving(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private observe(): void {
    for (const [runId, run] of this.runs) {
      if (run.observation === undefined) this.observeRun(runId, run);
    }
  }

  private observeRun(runId: string, run: LeasedRun): void {
    const cancellation = new AbortController();
    const active = runStillActive(runId, run, cancellation.signal);
    if (!(active instanceof Promise)) {
      this.reduceObservedLease(runId, run, active);
      return;
    }
    const deadline = setTimeout(() => {
      reportLeaseFailure(
        run,
        runId,
        "coding-app-session.coding-run-lease.state",
        new Error("run-state-observation-timeout"),
      );
      cancelObservation(run);
      this.reduceObservedLease(runId, run, false);
    }, CODING_RUN_SESSION_LEASE_OBSERVATION_MS);
    deadline.unref();
    const observation = { cancellation, deadline };
    run.observation = observation;
    void active.then((isActive) => {
      if (run.observation !== observation) return;
      run.observation = undefined;
      clearTimeout(deadline);
      this.reduceObservedLease(runId, run, isActive);
    });
  }

  private reduceObservedLease(runId: string, run: LeasedRun, active: boolean): void {
    if (active) return;
    this.runs.delete(runId);
    for (const lease of run.sessions.values()) releaseLease(runId, run, lease);
    if (this.runs.size === 0) this.stopObserving();
  }
}

// One set per composed channel, so independently composed servers never share leases (the
// KEIKO-0838 graph-scoping rule); the set goes away with its channel.
const leasesByChannel = new WeakMap<CodingAppSessionChannel, CodingRunSessionLeases>();

function leasesFor(channel: CodingAppSessionChannel): CodingRunSessionLeases {
  let leases = leasesByChannel.get(channel);
  if (leases === undefined) {
    leases = new CodingRunSessionLeases();
    leasesByChannel.set(channel, leases);
  }
  return leases;
}

/**
 * Keep the requesting session active while the run an admitted mutation answered for is active.
 * Absent channel, an unauthenticated request, a settled run and a credential already holding this
 * run's lease change nothing.
 */
export function holdAppSessionForCodingRun(
  deps: LeaseDeps,
  req: IncomingMessage,
  snapshot: {
    readonly runId?: string | undefined;
    readonly state: CodingWorkbenchRuntimeStateName;
    readonly pauseReason?: CodingWorkbenchOperatorDecision | undefined;
  },
  runState: RunStateReader,
): void {
  const channel = deps.codingAppSessionChannel;
  const runId = snapshot.runId;
  if (channel === undefined || runId === undefined || !holdsLease(snapshot)) return;
  const session = resolveAppSessionReadAuthority(deps, req);
  if (session === undefined) return;
  leasesFor(channel).hold({ deps, req, runId, sessionId: session.sessionId, runState });
}

/** Graph disposal: end every run lease this channel holds. */
export function abortCodingRunSessionLeases(channel: CodingAppSessionChannel | undefined): void {
  if (channel !== undefined) leasesByChannel.get(channel)?.abortAll();
}
