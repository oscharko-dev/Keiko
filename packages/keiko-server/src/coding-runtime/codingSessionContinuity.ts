import { join } from "node:path";

import type { MemoryScope } from "@oscharko-dev/keiko-contracts";

import { causeChain, keikoStackFrames, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import {
  OPEN_CODE_READINESS_TRANSPORT_CODES,
  type SessionReadFacts,
} from "./opencodeReadinessFailure.js";
import {
  CODING_SESSION_READ_FAILURE_CODES,
  type CodingWorkbenchFreshSessionReason,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { LiveCodingSessionMemoryHold } from "@oscharko-dev/keiko-contracts/bff-wire";

import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  createRetainedSessionStore,
  retainedSessionKey,
  type RetainedMemoryProvenance,
  type RetainedMemoryRefusal,
  type RetainedMemoryUse,
  type RetainedSessionStore,
  type RetentionAuditCheck,
} from "./opencodeSessionRetention.js";
import { hasActiveRetainedSchedule } from "./opencodeRetainedSchedules.js";

export type { RetainedMemoryProvenance, RetainedMemoryUse } from "./opencodeSessionRetention.js";

/**
 * Native session continuity of the Coding Workbench (S02/S03, #3904, ADR-0137 D10).
 *
 * A Coding History task is a sequence of runs, each with its own runtime process and, until now,
 * its own empty runtime session: a follow-up replayed a bounded excerpt of Coding History as hidden
 * context. When a run settles normally its runtime database is retained
 * (`opencodeSessionRetention.ts`), and the next run of the same task may resume that very session,
 * or a new task may fork it. This module is the seam between the layer that knows the request (the
 * orchestrator) and the layer that owns the runtime (the composition): the orchestrator declares
 * what a run asks for before it launches, the composition takes the declaration while it prepares
 * the run and settles what actually happened, and the orchestrator reads that to decide whether the
 * history replay is still needed. Nothing here carries authority: a continued run is minted,
 * bounded and approved exactly like a fresh one.
 */

/** Where a fork ends in its source: after its last message, or just before one of its user turns. */
export type ForkBoundary =
  | { readonly kind: "end" }
  | {
      readonly kind: "turn";
      /** Zero-based position of the user turn among the source's user turns. */
      readonly ordinal: number;
      /** How many user turns Coding History holds for the source; the runtime must agree. */
      readonly userTurnCount: number;
    };

export type ContinuityIntent =
  /**
   * `scheduled`: a scheduled wake, which posts no prompt and needs the retained session's schedules,
   * so it never falls back to a fresh session (#4698 review).
   */
  | { readonly kind: "resume"; readonly taskId: string; readonly scheduled?: true }
  | { readonly kind: "fork"; readonly sourceTaskId: string; readonly boundary: ForkBoundary };

/** The closed vocabulary of why a run did not continue a session, or why retention did not act. */
export type ContinuityReason =
  | "reasoning-history-unavailable"
  | "disabled"
  | "not-native-profile"
  | "not-succeeded"
  | "no-session"
  | "no-task"
  | "no-retained-state"
  | "wake-predecessor-fenced"
  | "expired"
  | "integrity-failed"
  | "version-changed"
  | "workspace-changed"
  | "window-shrunk"
  | "model-route-changed"
  | "schema-unknown"
  | "grant-present"
  | "credential-present"
  | "pending-input"
  | "revert-staged"
  | "session-mismatch"
  | "database-missing"
  | "database-oversized"
  | "copy-failed"
  | "agent-reset-failed"
  | "history-oversized"
  | "scratch-session-failed"
  | "fork-boundary-unresolved"
  | "fork-failed"
  | "move-failed"
  | RetainedMemoryRefusal
  /** Retention leaves the entry of a task whose scheduled wake was blocked as it was. */
  | "wake-blocked"
  /** The lease write could not prove whether the wake permitted the runtime to fire. */
  | "wake-handoff-uncertain";

export type ContinuityOutcome =
  /** The run has a fresh session; the task's history context applies as before. */
  | { readonly kind: "fresh"; readonly reason: ContinuityReason }
  | { readonly kind: "resumed" }
  | { readonly kind: "forked" }
  /**
   * A scheduled wake whose retained session cannot be continued: the run does not start, and the
   * task's retained entry with its schedules stays for the person to decide (#4698 review).
   */
  | { readonly kind: "blocked"; readonly reason: ContinuityReason };

/**
 * The one split of a blocked scheduled wake (#4698 review). A copy that failed on a filesystem or
 * database fault (a locked database, a full disk) may pass: the wake counts as a missed start and the
 * schedule's backoff applies. Every other reason says the session itself cannot be continued, and
 * the schedule pauses at once for the person. Neither starts fresh, and both keep the retained entry.
 */
export function blockedWakeMayRetry(reason: ContinuityReason): boolean {
  return reason === "copy-failed";
}

export const NO_MEMORY_PROVENANCE: RetainedMemoryProvenance = Object.freeze({
  memories: [],
  complete: true,
});

/** What Memory tells continuity: what a run received, and whether that text may continue. */
export interface SessionMemoryContinuity {
  /**
   * The memory text a run's session holds, as far as Keiko can name it: what a continued session
   * held at the run's start and what the run received since.
   */
  readonly provenanceOf: (runId: string) => RetainedMemoryProvenance;
  /**
   * The run continues a retained session that holds this memory text: surely for a resumed
   * session, only possibly for a fork, whose boundary the runtime chooses after the copy.
   */
  readonly inherit: (
    runId: string,
    scopes: readonly MemoryScope[],
    provenance: RetainedMemoryProvenance,
    certainty?: "certain" | "possible",
  ) => void;
  /** Whether a run that has not ended holds one of these memories, surely or possibly. */
  readonly heldByLiveRun: (memoryIds: readonly string[]) => LiveCodingSessionMemoryHold | undefined;
  /** Every memory still reads, unchanged and valid, within these scopes, with Memory switched on. */
  readonly holds: (
    memories: readonly RetainedMemoryUse[],
    scopes: readonly MemoryScope[],
  ) => boolean;
}

/**
 * Why a retained session may not continue for a run that may use memory in `scopes` (none when
 * the run may not use memory): its memory text is unknown, or no longer holds.
 */
export function memoryContinuationRefusal(
  memory: SessionMemoryContinuity | undefined,
  provenance: RetainedMemoryProvenance | undefined,
  scopes: readonly MemoryScope[],
): RetainedMemoryRefusal | undefined {
  if (provenance?.complete !== true) return "memory-provenance-unknown";
  if (provenance.memories.length === 0) return undefined;
  if (memory === undefined || scopes.length === 0) return "memory-withdrawn";
  return memory.holds(provenance.memories, scopes) ? undefined : "memory-withdrawn";
}

/**
 * What a person is told when a run that asked to continue its task's session started a fresh one:
 * one closed class per reason, and none where the fresh session is the configuration's choice
 * (retention off, a profile without native sessions). Exhaustive, so a new reason must be placed.
 */
const FRESH_SESSION_NOTICES: Readonly<
  Record<ContinuityReason, CodingWorkbenchFreshSessionReason | null>
> = {
  disabled: null,
  "not-native-profile": null,
  "no-retained-state": "previous-session-not-kept",
  "wake-predecessor-fenced": "wake-predecessor-fenced",
  "not-succeeded": "previous-session-not-kept",
  "no-session": "previous-session-not-kept",
  "no-task": "previous-session-not-kept",
  expired: "previous-session-not-kept",
  "database-missing": "previous-session-not-kept",
  "database-oversized": "previous-session-not-kept",
  "grant-present": "previous-session-not-kept",
  "credential-present": "previous-session-not-kept",
  "pending-input": "previous-session-not-kept",
  "revert-staged": "previous-session-not-kept",
  "history-oversized": "previous-session-not-kept",
  "reasoning-history-unavailable": "model-keeps-no-history",
  "version-changed": "runtime-changed",
  "schema-unknown": "runtime-changed",
  "model-route-changed": "runtime-changed",
  "window-shrunk": "runtime-changed",
  "workspace-changed": "workspace-changed",
  "integrity-failed": "previous-session-unusable",
  "session-mismatch": "previous-session-unusable",
  "copy-failed": "previous-session-unusable",
  "agent-reset-failed": "previous-session-unusable",
  "scratch-session-failed": "previous-session-unusable",
  "fork-boundary-unresolved": "previous-session-unusable",
  "fork-failed": "previous-session-unusable",
  "move-failed": "previous-session-unusable",
  "memory-withdrawn": "memory-changed",
  "memory-provenance-unknown": "memory-changed",
  "wake-blocked": null,
  "wake-handoff-uncertain": null,
};

/** The notice of a run's continuity outcome, or `undefined` when there is nothing to tell. */
export function freshSessionNotice(
  outcome: ContinuityOutcome | undefined,
): CodingWorkbenchFreshSessionReason | undefined {
  if (outcome?.kind !== "fresh") return undefined;
  return FRESH_SESSION_NOTICES[outcome.reason] ?? undefined;
}

export interface CodingSessionContinuity {
  /** Absent when retention is switched off; every continuation then falls back to a fresh run. */
  readonly store: RetainedSessionStore | undefined;
  /** Previously retained schedules may still be active when retention is switched off. */
  readonly blocksCheckoutBranchMove?: ((taskId: string) => boolean) | undefined;
  /** Memory's side of continuity; absent while the server has no memory vault. */
  readonly memory: () => SessionMemoryContinuity | undefined;
  /** Binds Memory once the server's memory port exists. */
  useMemory(memory: SessionMemoryContinuity | undefined): void;
  /** The Coding History task a run belongs to, once its history was begun. */
  readonly taskOfRun: (runId: string) => string | undefined;
  declare(runId: string, intent: ContinuityIntent): void;
  /** Hands the declaration to the composition once; a second take finds nothing. */
  take(runId: string): ContinuityIntent | undefined;
  settle(runId: string, outcome: ContinuityOutcome): void;
  outcome(runId: string): ContinuityOutcome | undefined;
  /**
   * The run's fresh session now exists: a fresh outcome's notice is recorded with the run, so the
   * person is told only about a session that was actually started, and still is after a restart.
   */
  freshSessionBound(runId: string): void;
  forget(runId: string): void;
}

export interface CodingSessionContinuityInput {
  readonly store?: RetainedSessionStore | undefined;
  readonly blocksCheckoutBranchMove?: CodingSessionContinuity["blocksCheckoutBranchMove"];
  readonly taskOfRun: (runId: string) => string | undefined;
  /** Where a bound fresh session's notice is kept: the run's own snapshot row. */
  readonly recordFreshSession?:
    ((runId: string, reason: CodingWorkbenchFreshSessionReason) => void) | undefined;
  /** Where a notice that could not be recorded is reported. */
  readonly activityLog?: ServerLogSink | undefined;
}

/** Only one run is live at a time; the bound keeps a run that never launched from accumulating. */
const MAX_TRACKED_RUNS = 16;

export function createCodingSessionContinuity(
  input: CodingSessionContinuityInput,
): CodingSessionContinuity {
  const intents = new Map<string, ContinuityIntent>();
  const outcomes = new Map<string, ContinuityOutcome>();
  let memory: SessionMemoryContinuity | undefined;
  const bounded = <Value>(table: Map<string, Value>, runId: string, value: Value): void => {
    table.delete(runId);
    table.set(runId, value);
    for (const oldest of table.keys()) {
      if (table.size <= MAX_TRACKED_RUNS) break;
      table.delete(oldest);
    }
  };
  return {
    store: input.store,
    blocksCheckoutBranchMove: input.blocksCheckoutBranchMove,
    memory: () => memory,
    useMemory: (bound): void => {
      memory = bound;
    },
    taskOfRun: input.taskOfRun,
    declare: (runId, intent): void => {
      bounded(intents, runId, intent);
    },
    take: (runId): ContinuityIntent | undefined => {
      const intent = intents.get(runId);
      intents.delete(runId);
      return intent;
    },
    settle: (runId, outcome): void => {
      bounded(outcomes, runId, outcome);
    },
    outcome: (runId): ContinuityOutcome | undefined => outcomes.get(runId),
    freshSessionBound: (runId): void => {
      const notice = freshSessionNotice(outcomes.get(runId));
      if (notice !== undefined) recordNotice(input, runId, notice);
    },
    forget: (runId): void => {
      intents.delete(runId);
      outcomes.delete(runId);
    },
  };
}

/**
 * The notice is bookkeeping about a session that already exists: a record that cannot be written is
 * one `failed` line, and the run continues without the notice instead of failing its readiness.
 */
function recordNotice(
  input: CodingSessionContinuityInput,
  runId: string,
  notice: CodingWorkbenchFreshSessionReason,
): void {
  try {
    input.recordFreshSession?.(runId, notice);
  } catch (error) {
    recordSessionContinuity(input.activityLog, {
      runId,
      action: "notice",
      outcome: "failed",
      error,
    });
  }
}

/**
 * `KEIKO_CODING_SESSION_RETENTION`: `off` keeps no runtime database after a run, so no task can be
 * resumed or forked natively; absent or `on` retains. An unknown value fails closed to `off`.
 */
export function sessionRetentionEnabled(value: string | undefined): boolean {
  return value === undefined || value === "on";
}

/** The environment variable that switches retention off; see `sessionRetentionEnabled`. */
export const KEIKO_CODING_SESSION_RETENTION_ENV = "KEIKO_CODING_SESSION_RETENTION";

/** Where a state directory keeps the retained entries: server-owned, beside the runs' private state. */
export function retainedSessionRoot(stateDir: string): string {
  return join(stateDir, "coding-runtime", "retained-sessions");
}

export interface StateCodingSessionContinuityInput {
  readonly stateDir: string;
  /** The value of `KEIKO_CODING_SESSION_RETENTION`. */
  readonly retention: string | undefined;
  /** The Coding History the retained entries belong to; an entry of a task it lacks is removed. */
  readonly history:
    | {
        readonly get: (id: string) => unknown;
        readonly forRun: (runId: string) => { readonly id: string } | undefined;
      }
    | undefined;
  readonly activityLog: ServerLogSink | undefined;
  readonly recordFreshSession?: CodingSessionContinuityInput["recordFreshSession"];
}

/**
 * The server's one continuity service over its state directory. Entries of tasks that no longer
 * exist and entries past their bounds are removed once now, and again with every retention.
 */
export function createStateCodingSessionContinuity(
  input: StateCodingSessionContinuityInput,
): CodingSessionContinuity {
  const retained = createRetainedSessionStore({
    root: retainedSessionRoot(input.stateDir),
    isLiveTask: (taskId) => input.history?.get(taskId) !== undefined,
  });
  const store = sessionRetentionEnabled(input.retention) ? retained : undefined;
  if (store !== undefined) pruneAtStartup(store, input.activityLog);
  return createCodingSessionContinuity({
    store,
    blocksCheckoutBranchMove: (taskId) => hasActiveRetainedSchedule(retained, taskId),
    taskOfRun: (runId) => input.history?.forRun(runId)?.id,
    recordFreshSession: input.recordFreshSession,
    activityLog: input.activityLog,
  });
}

/** A prune that cannot run is one `failed` line; the server starts, and the next retain prunes. */
function pruneAtStartup(store: RetainedSessionStore, activityLog: ServerLogSink | undefined): void {
  const runId = "session-retention-startup";
  try {
    const pruned = store.prune();
    const prunedCount = pruned.expired + pruned.orphaned + pruned.invalid + pruned.quota;
    if (prunedCount > 0 || pruned.blocked > 0) {
      recordSessionContinuity(activityLog, {
        runId,
        action: "prune",
        outcome: "pruned",
        entryCount: pruned.entryCount,
        prunedCount,
        blockedCount: pruned.blocked,
      });
    }
  } catch (error) {
    recordSessionContinuity(activityLog, {
      runId,
      action: "prune",
      outcome: "failed",
      reason: "copy-failed",
      error,
    });
  }
}

const SESSION_CONTINUITY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.session-continuity",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingSessionContinuity.recordSessionContinuity",
  diagnosticWhen: [{ field: "outcome", values: ["refused", "failed", "blocked"] }],
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["retain", "resume", "fork", "prune", "notice"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "retained",
        "retrying",
        "resumed",
        "forked",
        "pruned",
        "fresh",
        "skipped",
        "refused",
        "failed",
        "blocked",
      ],
    },
    transportCode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: OPEN_CODE_READINESS_TRANSPORT_CODES,
    },
    readFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: CODING_SESSION_READ_FAILURE_CODES,
    },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["session-list", "session-messages"],
    },
    elapsedMs: { type: "integer", dataClass: "duration", required: false },
    httpStatus: { type: "integer", dataClass: "count", required: false },
    errorClass: { type: "string", dataClass: "error-kind", required: false, maxLength: 128 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "reasoning-history-unavailable",
        "disabled",
        "not-native-profile",
        "not-succeeded",
        "no-session",
        "no-task",
        "no-retained-state",
        "wake-predecessor-fenced",
        "expired",
        "integrity-failed",
        "version-changed",
        "workspace-changed",
        "window-shrunk",
        "model-route-changed",
        "schema-unknown",
        "grant-present",
        "credential-present",
        "pending-input",
        "revert-staged",
        "session-mismatch",
        "session-read-failed",
        "database-missing",
        "database-oversized",
        "copy-failed",
        "agent-reset-failed",
        "history-oversized",
        "scratch-session-failed",
        "fork-boundary-unresolved",
        "fork-failed",
        "move-failed",
        // #4698 review: the retained session's memory text no longer holds for this run, or Keiko
        // cannot name it; the run continues with a fresh session.
        "memory-withdrawn",
        "memory-provenance-unknown",
        // An unstarted wake keeps the task's entry; an uncertain handoff cannot safely keep it.
        "wake-blocked",
        "wake-handoff-uncertain",
      ],
    },
    // A fork continued a task retained in the workspace its run's own one was provisioned from,
    // moved into the run's root by the runtime (#3903 AC4, #3902 AC3).
    relocated: { type: "boolean", dataClass: "closed-enum", required: false },
    // A digest of the Coding History task (never its id) so a retain, a resume and a fork of one
    // task read as one chain; a fork also names the task it was forked from.
    taskDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    // Which audit check made a copy `schema-unknown` (#3904): a table name class, never content.
    // `schema-drift`: the database is not the producer's persistence contract (#3908 AC4).
    auditCheck: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "kv-rows",
        "workspace-rows",
        "machine-rows",
        "job-rows",
        "blob-rows",
        "space-rows",
        "copy-unreadable",
        "audit-unreadable",
        "count-invalid",
        "schema-drift",
        "schedule-rows",
      ],
    },
    sourceTaskDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    boundary: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["end", "turn"],
    },
    databaseBytes: { type: "integer", dataClass: "count", required: false },
    messageCount: { type: "integer", dataClass: "count", required: false },
    // The subagent sessions a retained task carries under its own session (#4546).
    subagentSessionCount: { type: "integer", dataClass: "count", required: false },
    entryCount: { type: "integer", dataClass: "count", required: false },
    prunedCount: { type: "integer", dataClass: "count", required: false },
    ageMs: { type: "integer", dataClass: "duration", required: false },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
    // Entries a pruning left in place because a process holds them open; the next pruning retries.
    blockedCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-session-continuity"],
  proofIds: ["coding-runtime.session-continuity.emitted-line"],
  releaseImpact: "minor",
});

export interface SessionContinuityRecord extends Partial<SessionReadFacts> {
  readonly runId: string;
  /** `notice`: recording a bound fresh session's notice with its run. */
  readonly action: "retain" | "resume" | "fork" | "prune" | "notice";
  readonly outcome:
    | "retained"
    | "retrying"
    | "resumed"
    | "forked"
    | "pruned"
    | "fresh"
    | "skipped"
    | "refused"
    | "failed"
    | "blocked";
  readonly reason?: ContinuityReason | "session-read-failed";
  /** Hashed before it is written. */
  readonly taskId?: string;
  readonly sourceTaskId?: string;
  readonly boundary?: ForkBoundary["kind"];
  readonly relocated?: boolean;
  readonly databaseBytes?: number;
  readonly messageCount?: number;
  readonly subagentSessionCount?: number;
  readonly entryCount?: number;
  readonly prunedCount?: number;
  readonly blockedCount?: number;
  readonly ageMs?: number;
  readonly auditCheck?: RetentionAuditCheck;
  /** The failure behind a `failed` outcome; only its class, frames and cause chain are written. */
  readonly error?: unknown;
}

/**
 * One body-free line per continuity decision: what was asked, what happened and why, with counts
 * and byte sizes. No task id, path, session id or message text ever enters it. A refusal is a
 * warning with its closed reason; a failure also carries the Keiko frames and cause chain.
 */
export function recordSessionContinuity(
  activityLog: ServerLogSink | undefined,
  record: SessionContinuityRecord,
): void {
  const { runId, taskId, sourceTaskId, error, ...rest } = record;
  const failed = record.outcome === "failed";
  const refused = record.outcome === "refused" || record.outcome === "blocked";
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      SESSION_CONTINUITY_OPERATION,
      {
        correlationId: correlationIdOrUnknown(runId),
        ...(failed || refused
          ? {
              level: "warn",
              errorKind: failed ? "internal" : "validation-failed",
            }
          : {}),
      } as const,
      {
        runId,
        ...rest,
        ...(taskId === undefined ? {} : { taskDigest: retainedSessionKey(taskId) }),
        ...(sourceTaskId === undefined
          ? {}
          : { sourceTaskDigest: retainedSessionKey(sourceTaskId) }),
        ...(error === undefined
          ? {}
          : { frames: keikoStackFrames(error), causeChain: causeChain(error) }),
      },
    ),
  );
}
