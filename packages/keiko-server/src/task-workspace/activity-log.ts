// Body-free server-activity-log evidence for the task-workspace lifecycle (Issue #445-#448, Epic
// #443, AGENTS.md §8).
//
// Every provision/activate/pause/resume/handoff/reconcile/repair/cleanup outcome attempts ONE
// content-free document in the EvidenceStore (evidence.ts's `appendWorkspaceLifecycleEvidence`) — but
// that ledger is a SEPARATE audit surface, keyed by event id and read back through the evidence store,
// never through `<stateDir>/logs/server.log`. Before this module, no task-workspace service emitted a
// `ServerLogEvent` at all, so the machine-reconstruction contract ADR-0173 requires of the activity log
// could not answer "did this request's workspace provision, resume, drift, fail, get repaired,
// reconciled, or cleaned up" — only the evidence ledger could, and an operator/agent reconstructing a
// defect from `server.log` alone (the documented Rule-2 path, AGENTS.md §8) has no entry point into it.
//
// `recordWorkspaceLifecycle` is the ONE shared adapter every service's central `emit`-style helper
// calls at the point it builds the matching record. It owns both the EvidenceStore append and the
// activity-log projection; a failed append emits its own correlated diagnostic before the ordinary
// lifecycle line, so a missing ledger record can never look like a fully persisted outcome.
//
// SHAPE, FOLLOWING THE ESTABLISHED CONVENTION
//
// `ServerLogCategory` (keiko-activity-log server-log.ts) is a closed union with no task-workspace
// member.
// gitDelivery already answered the same question for its own domain lifecycle lines
// (`logGitDeliveryMutation`/`logGitDeliveryPreconditionFailure`, gitDelivery/execution.ts;
// `logCommandTermination`, process-log-sink.ts): bucket under `"diagnostic"` and carry the domain in a
// namespaced `op`, rather than widening the routing union for every new domain. This module follows
// the same rule.
//
// ONE literal op, `"task-workspace.lifecycle"`, covers every one of the eight operations — mirroring
// `logGitDeliveryMutation`'s single `"git.delivery.mutation.completed"` op for every evaluated outcome
// of every git-delivery action kind, with the differentiator riding in `extra`/`errorKind` rather than
// in a combinatorial explosion of op literals (`task-workspace.provision.completed`,
// `task-workspace.provision.failed`, `task-workspace.activate.completed`, ... — sixteen-plus literals
// for eight operations × outcome-class). The single write site below uses a top-level literal const,
// so the op-catalog generator resolves the closed op without dynamic string construction. An agent
// reconstructing a run filters this one op by `extra.operation` (`provision`/`activate`/.../`cleanup`),
// then by `extra.outcome` for settled outcomes or `extra.failureKind` for a thrown rejection.
//
// `errorKind` uses the global closed activity-log taxonomy. The exact, domain-specific
// `WorkspaceLifecycleOutcome`, `WorkspaceReconciliationStatus`, or `TaskWorkspaceError.code` is
// retained independently in `extra.failureKind`, so reconstruction keeps both the cross-domain
// failure class and the original task-workspace verdict.

import { randomUUID } from "node:crypto";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogFields,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";
import type { ServerLogEvent, ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import type {
  TaskWorkspaceDriftMarker,
  TaskWorkspaceLifecycleState,
  WorkspaceCleanupRefusalReason,
  WorkspaceReconciliationStatus,
} from "@oscharko-dev/keiko-contracts";
import { TASK_WORKSPACE_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import type { ProvenCreationTimeSupport } from "@oscharko-dev/keiko-workspace/internal/fs";
import { processServerLogSink } from "../process-log-sink.js";
import { TaskWorkspaceError, type TaskWorkspaceErrorCode } from "./errors.js";
import {
  appendWorkspaceLifecycleEvidence,
  buildWorkspaceEvent,
  WORKSPACE_LIFECYCLE_EVIDENCE_KIND,
  type WorkspaceDriftCause,
  type WorkspaceLifecycleEvidenceRecord,
  type WorkspaceLifecycleOperation,
  type WorkspaceLifecycleOutcome,
} from "./evidence.js";

// The one literal this module's shared write site carries — see the module comment for why it is one
// op rather than one per operation. Declared as a top-level UPPER_SNAKE const so the op-catalog
// generator resolves it as a literal (`generate-op-catalog.mjs`'s `collectConstStrings`) even though
// the `.write()` call references the constant rather than restating the string.
const EVIDENCE_PERSISTENCE_ERROR_KIND = "EVIDENCE_PERSISTENCE_FAILED";
const WORKSPACE_LOG_IDENTITY_PREFIX = "wsref_";
const RECORDED_FAILURE_LOG_KEYS = new WeakMap<TaskWorkspaceError, Set<string>>();

const TASK_WORKSPACE_LIFECYCLE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "task-workspace.lifecycle",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "task-workspace/activity-log.writeWorkspaceLog",
  fields: {
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "provision",
        "activate",
        "pause",
        "resume",
        "handoff",
        "reconcile",
        "repair",
        "cleanup",
        "health",
        "verify-head",
      ],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "provisioned",
        "activated",
        "resumed",
        "paused",
        "handoff-prepared",
        "blocked",
        "failed",
        "retry-required",
        "unchanged",
        "reconciled",
        "repaired",
        "operator-required",
        "cleanup-requested",
        "cleanup-completed",
        "cleanup-refused",
      ],
    },
    workspaceId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 256 },
    workspaceIdentity: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 64,
    },
    eventId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 256 },
    attempt: { type: "integer", dataClass: "count", required: false },
    worktreeCount: { type: "integer", dataClass: "count", required: false },
    reboundTaskCount: { type: "integer", dataClass: "count", required: false },
    // The branch a provisioned workspace was cut from, as a domain-separated digest: the Workbench's
    // repository and branch choice takes effect here, so support can check it without the name
    // (PR #3625 review).
    baseBranchDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    // Present only when an ordinary folder (not a repository) was selected: a folder workspace has
    // no branch, so this is how the log tells it apart from a Local checkout (owner decision
    // 2026-10-30). Absent on every repository workspace.
    workspaceKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["folder"],
    },
    // Present only when the selected repository has no commit yet (a fresh `git init`, #4491): the
    // checkout opens on its unborn branch for the first commit. Absent on every born repository.
    headState: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["unborn"],
    },
    // Present only when the request said that the person chose their own folder for this Workbench
    // (#4931). A refused selection without it is PLACE_CHOICE_REQUIRED.
    placeChoice: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["person"],
    },
    driftMarker: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "worktree-missing",
        "gitdir-mismatch",
        "head-moved",
        "branch-deleted",
        "uncommitted-changes",
        "lock-stale",
        "path-escape",
        "pointer-stale",
        "identity-schema-retired",
        "identity-unsupported",
      ],
    },
    // Which re-proof of the active-pointer read refused an in-place binding (evidence.ts).
    driftCause: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "instance-record-missing",
        "root-unregistered",
        "root-not-canonical",
        "git-state-unreadable",
        "branch-changed",
        "git-dir-identity-changed",
        "folder-identity-changed",
        "inspection-failed",
      ] satisfies readonly WorkspaceDriftCause[],
    },
    evidencePersistence: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["failed"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    frames: {
      type: "string-array",
      dataClass: "safe-platform-class",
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
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["task-workspace-lifecycle", "evidence-persistence"],
  proofIds: ["task-workspace.lifecycle.line"],
  releaseImpact: "patch",
});

const TASK_WORKSPACE_IDENTITY_PROBE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "task-workspace.identity.creation-time-probe",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "task-workspace/activity-log.logWorkspaceIdentityProbe",
  fields: {
    managedRoot: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["durable", "aliased", "absent", "inconclusive"],
    },
    repository: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["durable", "aliased", "absent", "inconclusive", "same-volume"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["workspace-identity-capability"],
  proofIds: ["task-workspace.identity.creation-time-probe.line"],
  releaseImpact: "patch",
});

// Every #445-#448 service deps bundle carries this OPTIONAL seam, mirroring
// `GitDeliveryTerminationLogSeam` (gitDelivery/execution.ts): production falls back to the process-wide
// sink below, and a test may inject a buffered one to assert on the emitted line without adding a
// mandatory field to every existing fixture.
export interface WorkspaceActivityLogSeam {
  readonly activityLog?: ServerLogSink | undefined;
}

// Outcomes that mark this line as something other than a clean success. Everything else
// (provisioned/activated/resumed/paused/handoff-prepared/reconciled/repaired) logs at `info` with no
// `errorKind`.
const FAILURE_OUTCOMES: ReadonlySet<WorkspaceLifecycleOutcome> = new Set([
  "blocked",
  "failed",
  "retry-required",
  "operator-required",
  "cleanup-refused",
]);

/** What an in-place workspace selection (Local checkout, folder) needs to record its outcome. */
export interface WorkspaceSelectionEvidenceDeps extends WorkspaceActivityLogSeam {
  readonly evidenceStore: EvidenceStore;
  readonly redactString: (value: string) => string;
  readonly now: () => number;
}

export interface WorkspaceLifecycleLogInput {
  readonly operation: WorkspaceLifecycleOperation;
  readonly outcome: WorkspaceLifecycleOutcome;
  readonly workspaceId: string;
  // Kept on this private adapter input so the formatted-line regression can exercise hostile values
  // at the final projection boundary. It is deliberately NEVER copied into `extra`: taskId is a
  // free-form API value, while workspaceId is the operation's deterministic opaque identity.
  readonly taskId: string;
  readonly correlationId: string | undefined;
  readonly parentCorrelationId?: string | undefined;
  readonly attempt: number;
  readonly durationMs: number;
  readonly worktreeCount: number;
  readonly reboundTaskCount?: number | undefined;
  // A finer-grained closed-vocabulary classification than `outcome` alone, when the caller already has
  // one in scope — a `TaskWorkspaceError.code` (e.g. `"LOCK_CONTENTION"`, `"POINTER_DRIFT"`) or
  // reconciliation's own `WorkspaceReconciliationStatus` (e.g. `"stale-pointer"`, `"unmanaged-path"`).
  // An explicit value here ALWAYS wins, even when `outcome` itself is success-classified: reconcile's
  // evidence `outcome` is a fixed "reconciled" regardless of what the live pass found, so its own
  // classification has to travel through this field or it is lost entirely. Omitted, it falls back to
  // `outcome` itself, but only when `outcome` is failure-classified — a plain success never invents an
  // failure classification out of nothing.
  readonly errorCode?: string | undefined;
  // The failure itself, when the caller has it in scope. The settled failure line is the ONLY line a
  // classified provisioning failure leaves — the rethrow path's operation-local tracker suppresses
  // the second, trace-carrying diagnostic — so the content-free cause chain and dist-anchored Keiko
  // frames (ADR-0173) must travel on this line or the cause is lost for good: a bind that failed
  // after `git worktree add` had succeeded logged `PROVISIONING_FAILED` and nothing else.
  readonly error?: unknown;
  // The classified drift marker when the outcome is a drift verdict, so the log can tell a migration
  // (`identity-schema-retired`), a platform limitation (`identity-unsupported`), a readable pointer
  // proving a different identity (`gitdir-mismatch`) and a missing or corrupt pointer
  // (`pointer-stale`) apart without the evidence store (#3376 review P2).
  readonly driftMarker?: TaskWorkspaceDriftMarker | undefined;
  // The branch a provisioned workspace was cut from. Only its digest reaches `extra`.
  readonly baseBranch?: string | undefined;
  readonly workspaceKind?: "folder" | undefined;
  readonly headState?: "unborn" | undefined;
  readonly placeChoice?: "person" | undefined;
  // Which re-proof of the active-pointer read refused an in-place binding (evidence.ts).
  readonly driftCause?: WorkspaceDriftCause | undefined;
}

export interface WorkspaceLifecycleFailureInput {
  readonly operation: WorkspaceLifecycleOperation;
  readonly workspaceIdentitySeed: string;
  readonly correlationId: string | undefined;
  readonly parentCorrelationId?: string | undefined;
  // Some operations persist and log a classified lifecycle failure before rethrowing the same
  // rejection. Their operation-local tracker suppresses a second, less-specific diagnostic line.
  readonly failureOutcomeAlreadyRecorded?: (() => boolean) | undefined;
}

export interface RecordWorkspaceLifecycleInput {
  readonly evidenceStore: EvidenceStore;
  readonly record: WorkspaceLifecycleEvidenceRecord;
  readonly redactString: (input: string) => string;
  readonly parentCorrelationId?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly error?: unknown;
  readonly driftMarker?: TaskWorkspaceDriftMarker | undefined;
  readonly baseBranch?: string | undefined;
  readonly workspaceKind?: "folder" | undefined;
  readonly headState?: "unborn" | undefined;
  readonly placeChoice?: "person" | undefined;
}

interface WorkspaceErrorTrace {
  readonly frames?: readonly string[] | undefined;
  readonly causeChain?: readonly string[] | undefined;
}

function resolvedErrorKind(input: WorkspaceLifecycleLogInput): string | undefined {
  if (input.errorCode !== undefined) return input.errorCode;
  return FAILURE_OUTCOMES.has(input.outcome) ? input.outcome : undefined;
}

function writeWorkspaceLog(
  seam: WorkspaceActivityLogSeam,
  event: Omit<ServerLogEvent, "category" | "op">,
): void {
  const sink = seam.activityLog ?? processServerLogSink();
  const fields = {
    ...event.extra,
    ...(event.errorKind === undefined ? {} : { failureKind: event.errorKind }),
    completeness: "complete",
    loss: "none",
  } as ActivityLogFields<typeof TASK_WORKSPACE_LIFECYCLE_OPERATION>;
  sink.write(
    activityLogEvent(
      TASK_WORKSPACE_LIFECYCLE_OPERATION,
      {
        ...(event.level === undefined ? {} : { level: event.level }),
        ...(event.correlationId === undefined ? {} : { correlationId: event.correlationId }),
        ...(event.parentCorrelationId === undefined
          ? {}
          : { parentCorrelationId: event.parentCorrelationId }),
        ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
        ...(event.errorKind === undefined
          ? {}
          : { errorKind: closedWorkspaceErrorKind(event.errorKind) }),
      },
      fields,
    ),
  );
}

const TASK_WORKSPACE_ERROR_KINDS = {
  INVALID_REQUEST: "invalid-request",
  MISSING_REPOSITORY: "unavailable",
  INVALID_BASE_BRANCH: "validation-failed",
  UNSAFE_PATH: "unsafe-target",
  BRANCH_CONFLICT: "conflict",
  ACTIVE_SCHEDULES: "authority-denied",
  EXISTING_UNMANAGED_PATH: "target-exists",
  LOCK_CONTENTION: "conflict",
  RUN_ACTIVE: "conflict",
  FOLDER_IS_REPOSITORY: "validation-failed",
  PLACE_CHOICE_REQUIRED: "authority-denied",
  FOLDER_SELECTION_ATTEMPT_UNAVAILABLE: "authority-denied",
  BROWSER_SESSION_REQUIRED: "authority-denied",
  POINTER_DRIFT: "target-mutated",
  PROVISIONING_FAILED: "write-failed",
  WORKSPACE_NOT_FOUND: "unavailable",
  ILLEGAL_TRANSITION: "conflict",
  OPERATOR_APPROVAL_REQUIRED: "authority-denied",
  REPAIR_NOT_APPLICABLE: "validation-failed",
  REPAIR_FAILED: "write-failed",
  CLEANUP_NOT_ELIGIBLE: "conflict",
  CLEANUP_FAILED: "write-failed",
  IDENTITY_PROOF_FAILED: "read-failed",
  REPOSITORY_UNREACHABLE: "unavailable",
} as const satisfies Record<TaskWorkspaceErrorCode, ActivityLogErrorKind>;

const RECONCILIATION_ERROR_KINDS = {
  healthy: "internal",
  "run-owned": "conflict",
  missing: "unavailable",
  drifted: "target-mutated",
  locked: "conflict",
  "partially-created": "target-mutated",
  "stale-pointer": "target-mutated",
  "unmanaged-path": "unsafe-target",
  "recovery-required": "target-mutated",
} as const satisfies Record<WorkspaceReconciliationStatus, ActivityLogErrorKind>;

const CLEANUP_REFUSAL_ERROR_KINDS = {
  "ownership-unproven": "authority-denied",
  "path-escape": "unsafe-target",
  "lock-live": "conflict",
  "worktree-dirty": "conflict",
  "not-eligible-state": "conflict",
} as const satisfies Record<WorkspaceCleanupRefusalReason, ActivityLogErrorKind>;

const ROUTINE_WORKSPACE_ERROR_KINDS: Readonly<Record<string, ActivityLogErrorKind>> = {
  blocked: "validation-failed",
  failed: "internal",
  "retry-required": "unavailable",
  "operator-required": "authority-denied",
  "cleanup-refused": "conflict",
};

const WORKSPACE_ERROR_KINDS: Readonly<Record<string, ActivityLogErrorKind>> = {
  ...TASK_WORKSPACE_ERROR_KINDS,
  ...RECONCILIATION_ERROR_KINDS,
  ...CLEANUP_REFUSAL_ERROR_KINDS,
  ...ROUTINE_WORKSPACE_ERROR_KINDS,
};

function closedWorkspaceErrorKind(errorKind: string): ActivityLogErrorKind {
  if (errorKind === EVIDENCE_PERSISTENCE_ERROR_KIND) return "durability-failed";
  return WORKSPACE_ERROR_KINDS[errorKind] ?? "internal";
}

type SelectionFacts = Pick<
  WorkspaceLifecycleLogInput,
  "headState" | "placeChoice" | "workspaceKind"
>;

/** What a selection says about itself; a fact nobody stated leaves no field. */
function selectionFacts(input: WorkspaceLifecycleLogInput): SelectionFacts {
  const { headState, placeChoice, workspaceKind } = input;
  return {
    ...(workspaceKind && { workspaceKind }),
    ...(headState && { headState }),
    ...(placeChoice && { placeChoice }),
  };
}

// The ONE projection for a settled #445-#448 lifecycle outcome. `recordWorkspaceLifecycle` below owns
// the paired EvidenceStore append; direct callers exist only for the projection's focused unit tests.
export function logWorkspaceLifecycle(
  seam: WorkspaceActivityLogSeam,
  input: WorkspaceLifecycleLogInput,
): void {
  const errorKind = resolvedErrorKind(input);
  writeWorkspaceLog(seam, {
    level: errorKind === undefined ? "info" : "warn",
    correlationId: correlationIdOrUnknown(input.correlationId),
    ...(input.parentCorrelationId === undefined
      ? {}
      : { parentCorrelationId: input.parentCorrelationId }),
    durationMs: input.durationMs,
    ...(errorKind === undefined ? {} : { errorKind }),
    extra: {
      operation: input.operation,
      outcome: input.outcome,
      workspaceId: input.workspaceId,
      attempt: input.attempt,
      worktreeCount: input.worktreeCount,
      ...(input.reboundTaskCount === undefined ? {} : { reboundTaskCount: input.reboundTaskCount }),
      ...(input.driftMarker === undefined ? {} : { driftMarker: input.driftMarker }),
      ...(input.baseBranch === undefined
        ? {}
        : { baseBranchDigest: baseBranchDigest(input.baseBranch) }),
      ...selectionFacts(input),
      ...(input.driftCause === undefined ? {} : { driftCause: input.driftCause }),
      ...(input.error === undefined ? {} : errorTrace(input.error)),
    },
  });
}

function errorTrace(error: unknown): WorkspaceErrorTrace {
  const frames = keikoStackFrames(error);
  const causes = causeChain(error);
  return {
    ...(frames.length === 0 ? {} : { frames }),
    ...(causes.length === 0 ? {} : { causeChain: causes }),
  };
}

/** The digest a support reader compares a known branch name against; never the name itself. */
export function baseBranchDigest(baseBranch: string): string {
  return sha256Hex(`task-workspace-base-branch-v1\0${baseBranch}`);
}

function workspaceLogIdentity(workspaceId: string): string {
  const digest = sha256Hex(`task-workspace-log-v1\0${workspaceId}`).slice(0, 24);
  return `${WORKSPACE_LOG_IDENTITY_PREFIX}${digest}`;
}

function logWorkspaceEvidencePersistenceFailure(
  seam: WorkspaceActivityLogSeam,
  record: WorkspaceLifecycleEvidenceRecord,
  parentCorrelationId: string | undefined,
  error: unknown,
): void {
  writeWorkspaceLog(seam, {
    level: "error",
    correlationId: correlationIdOrUnknown(record.event.correlationId),
    ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
    errorKind: EVIDENCE_PERSISTENCE_ERROR_KIND,
    extra: {
      operation: record.operation,
      outcome: record.outcome,
      workspaceId: record.event.workspaceId,
      eventId: record.event.eventId,
      evidencePersistence: "failed",
      ...errorTrace(error),
    },
  });
}

export function recordWorkspaceLifecycle(
  seam: WorkspaceActivityLogSeam,
  input: RecordWorkspaceLifecycleInput,
): void {
  const { record } = input;
  appendWorkspaceLifecycleEvidence(input.evidenceStore, record, input.redactString, (error) => {
    logWorkspaceEvidencePersistenceFailure(seam, record, input.parentCorrelationId, error);
  });
  logWorkspaceLifecycle(seam, {
    operation: record.operation,
    outcome: record.outcome,
    workspaceId: record.event.workspaceId,
    taskId: record.event.taskId,
    correlationId: record.event.correlationId,
    parentCorrelationId: input.parentCorrelationId,
    attempt: record.attempt,
    durationMs: record.durationMs,
    worktreeCount: record.worktreeCount,
    errorCode: input.errorCode,
    error: input.error,
    driftMarker: input.driftMarker,
    baseBranch: input.baseBranch,
    workspaceKind: input.workspaceKind,
    headState: input.headState,
    placeChoice: input.placeChoice,
  });
}

/** One in-place selection outcome (Local checkout or folder), activated or rejected. */
export interface WorkspaceSelectionOutcome {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly correlationId: string | undefined;
  readonly startedAt: number;
  readonly fromState?: TaskWorkspaceLifecycleState | undefined;
  readonly error?: TaskWorkspaceError | undefined;
  readonly baseBranch?: string | undefined;
  readonly workspaceKind?: "folder" | undefined;
  readonly headState?: "unborn" | undefined;
  readonly placeChoice?: "person" | undefined;
}

export function recordWorkspaceSelection(
  deps: WorkspaceSelectionEvidenceDeps,
  input: WorkspaceSelectionOutcome,
): void {
  const { error } = input;
  const recordedAt = deps.now();
  recordWorkspaceLifecycle(deps, {
    evidenceStore: deps.evidenceStore,
    redactString: deps.redactString,
    record: {
      kind: WORKSPACE_LIFECYCLE_EVIDENCE_KIND,
      schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
      recordedAt,
      operation: "activate",
      outcome: error?.outcome ?? "activated",
      attempt: 1,
      durationMs: Math.max(0, recordedAt - input.startedAt),
      worktreeCount: 0,
      event: buildWorkspaceEvent({
        eventId: randomUUID(),
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        type: error === undefined ? "activated" : "transition-rejected",
        at: new Date(recordedAt).toISOString(),
        correlationId: correlationIdOrUnknown(input.correlationId),
        fromState: input.fromState,
        toState: error === undefined ? "active" : undefined,
      }),
    },
    baseBranch: input.baseBranch,
    workspaceKind: input.workspaceKind,
    headState: input.headState,
    placeChoice: input.placeChoice,
    errorCode: error?.code,
    error,
  });
}

export function logWorkspaceLifecycleFailure(
  seam: WorkspaceActivityLogSeam,
  input: WorkspaceLifecycleFailureInput,
  error: TaskWorkspaceError,
): void {
  writeWorkspaceLog(seam, {
    level: error.outcome === "failed" ? "error" : "warn",
    correlationId: correlationIdOrUnknown(input.correlationId),
    ...(input.parentCorrelationId === undefined
      ? {}
      : { parentCorrelationId: input.parentCorrelationId }),
    errorKind: error.code,
    extra: {
      operation: input.operation,
      workspaceIdentity: workspaceLogIdentity(input.workspaceIdentitySeed),
      ...errorTrace(error),
    },
  });
}

function failureLogKey(input: WorkspaceLifecycleFailureInput): string {
  // Nested service boundaries can derive different fallback identity seeds for the same invalid
  // request (for example lifecycle sees an empty workspaceId while provisioning uses
  // "invalid-activation"). The thrown error object's identity already scopes this propagation; the
  // operation + correlation pair prevents a genuinely different nested operation from disappearing.
  return `${input.operation}\0${correlationIdOrUnknown(input.correlationId)}`;
}

function failureLogWasRecorded(
  input: WorkspaceLifecycleFailureInput,
  error: TaskWorkspaceError,
): boolean {
  return (
    RECORDED_FAILURE_LOG_KEYS.get(error)?.has(failureLogKey(input)) === true ||
    input.failureOutcomeAlreadyRecorded?.() === true
  );
}

function markFailureLogRecorded(
  input: WorkspaceLifecycleFailureInput,
  error: TaskWorkspaceError,
): void {
  const key = failureLogKey(input);
  const recorded = RECORDED_FAILURE_LOG_KEYS.get(error);
  if (recorded === undefined) RECORDED_FAILURE_LOG_KEYS.set(error, new Set([key]));
  else recorded.add(key);
}

export async function runWithWorkspaceLifecycleFailureLogging<T>(
  seam: WorkspaceActivityLogSeam,
  input: WorkspaceLifecycleFailureInput,
  action: () => T | Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof TaskWorkspaceError) {
      if (!failureLogWasRecorded(input, error)) logWorkspaceLifecycleFailure(seam, input, error);
      markFailureLogRecorded(input, error);
    }
    throw error;
  }
}

// The managed-identity mint proves every volume the identity hashes once per provision: the managed
// root by probe, the repository read-only (or `same-volume`). The verdicts are evidence of their
// own: a later `identity-unsupported` or a spurious `pointer-stale` on an aliasing volume is
// reconstructed from this line, not guessed (#3376 review P2).
export function logWorkspaceIdentityProbe(
  seam: WorkspaceActivityLogSeam,
  input: {
    readonly correlationId: string | undefined;
    readonly support: ProvenCreationTimeSupport;
  },
): void {
  const sink = seam.activityLog ?? processServerLogSink();
  const durable =
    input.support.managedRoot === "durable" &&
    (input.support.repository === "durable" || input.support.repository === "same-volume");
  sink.write(
    activityLogEvent(
      TASK_WORKSPACE_IDENTITY_PROBE_OPERATION,
      {
        level: durable ? "info" : "warn",
        correlationId: correlationIdOrUnknown(input.correlationId),
      },
      { managedRoot: input.support.managedRoot, repository: input.support.repository },
    ),
  );
}
