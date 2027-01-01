import type { RuntimeCleanupContext } from "./codingRuntimeReapEvidence.js";
import {
  recoverCheckOwners,
  verificationRoots,
  type WindowsRunRoot,
  type RecoveryReason,
} from "./nativeCheckRecovery.js";
import { startedNotBefore } from "./nativeCheckOwner.js";
import { nativeCheckBootDigest } from "./nativeCheckBoot.js";
import { randomUUID } from "node:crypto";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import type { PrivateWorkspaceId } from "./runtimeAuthorityProjection.js";
import { decimalFileTime } from "./windowsProcessTable.js";
// Durable, content-free lifecycle ledger for coding runtimes (issue #2256).
// This port intentionally has no event/token append operation: hot-path observations stay in memory.
import type { DatabaseSync } from "node:sqlite";
import type {
  CodingWorkbenchIssueBinding,
  CodingWorkbenchModelSource,
  CodingWorkbenchMode,
  CodingWorkbenchOperatorDecision,
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchRuntimeResult,
  CodingWorkbenchRuntimeSource,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchStopCause,
  CodingWorkbenchVerificationGap,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_FRESH_SESSION_REASONS,
  type CodingWorkbenchFreshSessionReason,
  CODING_WORKBENCH_STOP_CAUSES,
  CODING_WORKBENCH_VERIFICATION_GAP_DETAILS,
  type CodingWorkbenchVerificationGapDetail,
  CODING_WORKBENCH_VERIFICATION_GAPS,
  lastAllowedCodingRunMode,
  parseCodingWorkbenchRunStartSelection,
  type CodingWorkbenchRunStartSelection,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
  validateCodingWorkbenchIssueBinding,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  CODING_WORKBENCH_OPERATOR_DECISIONS,
  isCodingWorkbenchModeWidening,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  isVerifiedCommitResult,
  type VerifiedCommitResult,
} from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import type { DraftDeliveryRecord } from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import type { ReadinessSnapshot } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import { activityLogEvent } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { isMcpServerName } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { NEVER_WORKED_CODE, NEVER_WORKED_STATE } from "./codingRunNeverWorked.js";
import type { CodingRunAdmittedIdentities } from "./codingJiraPodBinding.js";
import type { InterruptedWindowsRoot } from "./windowsRuntimeReconciliation.js";
import {
  ciReadinessFromRow,
  readinessMatchesDraft,
  createCodingRuntimeCiReadinessStore,
  type CodingRuntimeCiReadinessStore,
} from "./codingRuntimeCiReadinessStore.js";
import { createCodingRuntimeCiRepairBudgetStore } from "./codingRuntimeCiRepairBudgetStore.js";
import type { CodingRuntimeCiRepairBudgetStore } from "./codingRuntimeCiRepairBudgetTypes.js";
import {
  createGitJourneyOutcomeStore,
  type GitJourneyOutcomeStore,
} from "../gitDelivery/journeyOutcome.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { CodingHistoryStore } from "../store/codingHistory.js";
import { withImmediateTransaction } from "../store/transaction.js";
import {
  adoptDraftDeliveryFromPredecessor,
  assertDraftDeliveryForSnapshot,
  draftDeliveryFromRow,
  recordDraftDelivery,
} from "./codingRuntimeDraftDeliveryStore.js";

import { draftDeliverySourceFromRow } from "./codingRuntimeDraftDeliverySource.js";
import { createCodingRuntimeDeliveredPullRequestStore } from "./codingRuntimeDeliveredPullRequestStore.js";
import type { GitDeliveryDeliveredPullRequestPort } from "../gitDelivery/runBoundAuthority.js";
import {
  assertVerifiedCommitRuntimeBinding,
  readLastSuccessfulVerifiedCommit,
} from "./codingRuntimeVerifiedCommitAuthorityStore.js";
import { GIT_VERIFIED_COMMIT_AUTHORITY_OPERATION } from "./codingRuntimeActivityOperations.js";
import { windowsStartCheckUnanswered } from "./windowsProgramProbe.js";

const MAX_ROWS = 10_000;
type SnapshotSqlValue = string | number | null;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PAUSE_REASONS = new Set<CodingWorkbenchOperatorDecision>(CODING_WORKBENCH_OPERATOR_DECISIONS);
const STATES = new Set<CodingWorkbenchRuntimeStateName>([
  "starting",
  "ready",
  "running",
  "paused",
  "awaiting-approval",
  "stopping",
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
  "recovery-required",
  "idle",
]);
const SETTLED = new Set<CodingWorkbenchRuntimeStateName>([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
]);

// A run whose end was never proven is over as well: it keeps its own state as the note about that
// and is closed in the same write (ADR-0137 D5). No later run waits for it.
const CLOSED = new Set<CodingWorkbenchRuntimeStateName>([...SETTLED, "recovery-required"]);

type RunEnd = Pick<CodingRuntimeSnapshot, "state" | "terminalAt">;
type RunWork = RunEnd & Pick<CodingRuntimeSnapshot, "runId">;

function isAdmissibleClosedPredecessor(snapshot: CodingRuntimeSnapshot): boolean {
  return CLOSED.has(snapshot.state) && snapshot.terminalAt !== undefined;
}

export interface CodingRuntimeSnapshot {
  readonly ciReadiness?: ReadinessSnapshot;
  readonly draftDelivery?: DraftDeliveryRecord;
  readonly verifiedCommitResult?: VerifiedCommitResult;
  readonly schemaVersion: "1";
  readonly runId: string;
  readonly state: CodingWorkbenchRuntimeStateName;
  readonly revision: number;
  readonly requestedMode: CodingWorkbenchMode;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly modelSource: CodingWorkbenchModelSource;
  readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
  readonly rollbackIncomplete?: true | undefined;
  readonly processGuardUnavailable?: true | undefined;
  readonly windowsProcessTracking?: true | undefined;
  readonly windowsSandboxDeclined?: true | undefined;
  readonly processGuardUnanswered?: true | undefined;
  readonly processEnd?: ProcessEnd | undefined;
  /** The person closed the note this ended run left. */
  readonly noteClosed?: true | undefined;
  /**
   * Why a `paused` run is paused, when a governed tool asked for a decision only a local human can
   * make. Durable so a BFF restart cannot leave the operator looking at a paused run with nothing
   * saying what it waits for. Absent on every other state and on an operator-initiated pause.
   */
  readonly pauseReason?: CodingWorkbenchOperatorDecision | undefined;
  /**
   * Why a run that settled `verification-not-evidenced` has no passing check after its last change
   * (#4491). Durable so a reload or restart still names the concrete gap. Absent on every other
   * settlement and on a run settled before the column existed.
   */
  readonly verificationGap?: CodingWorkbenchVerificationGap | undefined;
  /** What the `check-failed` gap adds: the run left the failing check unchanged (U-38). */
  readonly verificationGapDetail?: CodingWorkbenchVerificationGapDetail | undefined;
  /**
   * Why a `cancelled` run ended without the person pressing Stop: Keiko was closed (U-31). Durable
   * so the restarted Workbench can say so instead of a bare "Stopped". Absent on a person's own
   * Stop and on a run settled before the column existed.
   */
  readonly stopCause?: CodingWorkbenchStopCause | undefined;
  /** A succeeded Build run that called no tool (FU-1221-08.1). */
  readonly noToolsUsed?: true | undefined;
  /** What ended a `recovery-required` run first (#4944). Shares the `failure_code` column. */
  readonly recoveryCause?: CodingWorkbenchRuntimeFailureCode | undefined;
  /**
   * The launch of this `cancelled` run met the question whether it may work without its sandbox, so
   * it never worked and its task stands where the run before it left it. Shares the `failure_code`
   * column (see {@link NEVER_WORKED_CODE}). It says nothing about the person's answer.
   */
  readonly neverWorked?: true | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly terminalAt?: string | undefined;
  readonly predecessorRunId?: string | undefined;
  readonly taskDigest: string;
  /** The run's workspace identity, also the public snapshot's `workspaceId`. Legacy rows may retain only its digest if the workspace was removed. */
  readonly workspaceId?: PrivateWorkspaceId;
  readonly workspaceDigest: string;
  readonly operatorDigest: string;
  readonly authorityDigest: string;
  readonly bindingDigest: string;
  readonly provenanceDigest: string;
  readonly patchByteCount: number;
  readonly modelRequestCount: number;
  readonly recoveryHandle?: string | undefined;
  readonly result?: CodingWorkbenchRuntimeResult | undefined;
  /**
   * Present exactly when the run was accepted for a GitHub issue (#3385). Immutable for the run's
   * life — a transition never rewrites it — and content-free: what persists is the identity and
   * revision the run was accepted against, never the issue's text.
   */
  readonly issueBinding?: CodingWorkbenchIssueBinding | undefined;
  /** Verified issue context retained for retry without imposing a delivery obligation. */
  readonly issueContextBinding?: CodingWorkbenchIssueBinding | undefined;
  /**
   * What the run was admitted with that the person consented to (Project Memory, Pods, scopes,
   * MCP servers), frozen at admission. A recovery Retry inherits it; absent on rows written
   * before schema V98, whose Retry must still state its memory choice.
   */
  readonly startSelection?: CodingWorkbenchRunStartSelection | undefined;
  /** The row holds a selection that no longer validates; a Retry of this run is refused. */
  readonly startSelectionUnreadable?: true | undefined;
  /**
   * The mode this run was last allowed (schema V99): the launch's granted mode, narrowed by any
   * accepted Resume. Read only through the contracts' `lastAllowedCodingRunMode`; absent on rows
   * written before V99.
   */
  readonly allowedMode?: CodingWorkbenchMode | undefined;
  /**
   * What the launch admitted (schema V100, server-private): the configured MCP servers by name and
   * definition digest, and the bound Jira Pod's credential identity digest. A Retry refuses a chosen
   * server whose definition differs now, and an administration grant whose Jira credential identity
   * differs or was never recorded. Absent on rows written before V100.
   */
  readonly admittedIdentities?: CodingRunAdmittedIdentities | undefined;
}

/**
 * The one rule for whether a Retry has a selection to inherit (#4698 review): a row whose frozen
 * selection cannot be read, or that never froze one (written before schema V98), has nothing, so
 * its Retry is refused and the Workbench offers none.
 */
export function retryHasNothingToInherit(
  snapshot: Pick<CodingRuntimeSnapshot, "startSelection" | "startSelectionUnreadable">,
): boolean {
  return snapshot.startSelectionUnreadable === true || snapshot.startSelection === undefined;
}

/** An interrupted run is closed: its end stays open on its own record and holds nothing. */
export function isInterruptedRun(
  snapshot: CodingRuntimeSnapshot | undefined,
): snapshot is CodingRuntimeSnapshot & { readonly state: "recovery-required" } {
  return snapshot?.state === "recovery-required" && snapshot.terminalAt !== undefined;
}

/** The interrupted run a run that never worked followed: it is shown again, with its Retry. */
export function interruptedRunBehind(
  snapshots: Pick<CodingRuntimeSnapshotStore, "get">,
  run: CodingRuntimeSnapshot | undefined,
): CodingRuntimeSnapshot | undefined {
  if (run?.neverWorked !== true || run.predecessorRunId === undefined) return undefined;
  const followed = snapshots.get(run.predecessorRunId);
  return isInterruptedRun(followed) ? followed : undefined;
}

/** The ended run a window shows while none works, also after a restart. */
export function latestSettledRun(
  snapshots: Pick<CodingRuntimeSnapshotStore, "get" | "listAll">,
): CodingRuntimeSnapshot | undefined {
  const latest = snapshots.listAll(1).find((row) => row.terminalAt !== undefined);
  return interruptedRunBehind(snapshots, latest) ?? latest;
}

export interface CodingRuntimeSnapshotTransition {
  readonly state: CodingWorkbenchRuntimeStateName;
  readonly revision: number;
  readonly updatedAt: string;
  readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
  // Written on every transition, so leaving a paused run always clears the reason it was paused for.
  readonly pauseReason?: CodingWorkbenchOperatorDecision | undefined;
  // Written on every transition, so a settlement that is not a verification gap never keeps one.
  readonly verificationGap?: CodingWorkbenchVerificationGap | undefined;
  // Written on every transition, so a detail never outlives the gap it refines.
  readonly verificationGapDetail?: CodingWorkbenchVerificationGapDetail | undefined;
  // Written on every transition, so only the cancellation that Keiko's shutdown made keeps a cause.
  readonly stopCause?: CodingWorkbenchStopCause | undefined;
  /** A succeeded Build run that called no tool (FU-1221-08.1). */
  readonly noToolsUsed?: true | undefined;
  // Written on every transition, so only an open recovery names what ended the run first.
  readonly recoveryCause?: CodingWorkbenchRuntimeFailureCode | undefined;
  // Written with the cancellation itself, so no crash leaves the run ended without the mark.
  readonly neverWorked?: true | undefined;
  readonly terminalAt?: string | undefined;
  readonly patchByteCount?: number | undefined;
  readonly modelRequestCount?: number | undefined;
  readonly recoveryHandle?: string | undefined;
  readonly result?: CodingWorkbenchRuntimeResult | undefined;
  /** Kept when absent: only a Resume states the mode it allowed the run from now on. */
  readonly allowedMode?: CodingWorkbenchMode | undefined;
}

export class CodingRuntimeRetryConflict extends Error {
  constructor() {
    super("retry predecessor already has a live successor");
    this.name = "CodingRuntimeRetryConflict";
  }
}

type HistoricalDraftScope = Pick<
  CodingRuntimeSnapshot,
  "taskDigest" | "workspaceDigest" | "workspaceId" | "operatorDigest" | "issueBinding"
>;

/** A run an earlier process left without an end, and how this start found it. */
export interface ClosedInterruptedRun {
  readonly runId: string;
  readonly origin: "interrupted" | "carried-over" | "unchecked";
}

export interface NativeVerificationStore {
  readonly track?: (runId: string, pid: number) => () => void;
  readonly blockReason?: (checkout: string) => RecoveryReason | "checkout-busy" | undefined;
  /** `check-unconfirmed`: the host could not name the run's own process; no other run holds it. */
  readonly acquire: (checkout: string, runId: string) => (() => void) | "check-unconfirmed";
  /** Only a supervisor or trusted restart reconciliation with complete end evidence. */
  readonly reaped: (runId: string) => void;
  readonly busy: (checkout: string) => boolean;
}

export interface CodingRuntimeSnapshotStore {
  /** A producer can outlive the server that admitted its shell. Shared by every slot. */
  readonly nativeVerification?: NativeVerificationStore | undefined;
  /** Shared across windows. A retry may not fork a recovery chain with a live successor. */
  readonly hasActiveSuccessor?: (runId: string) => boolean;
  /** Optional only for explicitly injected legacy/test stores; absent means CI work is unavailable. */
  readonly ciReadiness?: CodingRuntimeCiReadinessStore;
  readonly ciRepairBudget?: CodingRuntimeCiRepairBudgetStore;
  /**
   * Durable, run-independent JourneyOutcome CAS projection (#3389 AC6), keyed by remote digest and
   * PR number rather than run id — reads/writes survive the originating run's termination, recovery
   * or a process restart. Optional only for explicitly injected legacy/test stores.
   */
  readonly journeyOutcomes?: GitJourneyOutcomeStore;
  /**
   * #3390: which settled run delivered a given pull request, at which head, under which envelope
   * -- the durable binding the post-delivery handoff admission (ready-for-review, merge) rests on
   * once the run-bound authority has ended with the run. Optional only for injected test stores.
   */
  readonly deliveredPullRequests?: GitDeliveryDeliveredPullRequestPort;
  readonly adoptDraftDeliveryFromPredecessor: (
    record: DraftDeliveryRecord,
    recordedAt?: string,
  ) => CodingRuntimeSnapshot;
  readonly recordDraftDelivery: (
    record: DraftDeliveryRecord,
    expectedRevision: number | null,
    recordedAt?: string,
  ) => CodingRuntimeSnapshot;
  readonly recordVerifiedCommit: (
    result: VerifiedCommitResult,
    recordedAt?: string,
  ) => CodingRuntimeSnapshot;
  /** Internal successful HEAD lineage, separate from the latest public proposal/result. */
  readonly getLastSuccessfulVerifiedCommit?: (runId: string) => VerifiedCommitResult | undefined;
  /**
   * A legacy open confirmation can still be settled in the successor transaction.
   * New confirmations have already closed their own slots.
   */
  readonly create: (snapshot: CodingRuntimeSnapshot) => CodingRuntimeSnapshot;
  /** Atomically binds a continued task on the same connection as its successor. */
  readonly createWithHistory?: (
    snapshot: CodingRuntimeSnapshot,
    taskId: string,
  ) => CodingRuntimeSnapshot;
  readonly transition: (
    runId: string,
    transition: CodingRuntimeSnapshotTransition,
  ) => CodingRuntimeSnapshot;
  readonly get: (runId: string) => CodingRuntimeSnapshot | undefined;
  /**
   * The Workbench used to display the run. Optional only for injected legacy/test stores.
   */
  readonly workbenchSlotOf?: (runId: string) => number | undefined;
  /** True only for the first incomplete rollback on this run. */
  readonly recordRollbackIncomplete?: (runId: string) => boolean;
  readonly recordProcessGuardUnavailable?: (
    runId: string,
    windowsProcessTracking?: true,
    windowsSandboxDeclined?: true,
  ) => void;
  /** Internal bootstrap identity. Only the cleanup status belongs in a snapshot. */
  readonly recordWindowsRoot?: (
    runId: string,
    root: InterruptedWindowsRoot,
    windowsSandboxDeclined?: true,
  ) => void;
  readonly readWindowsRoot?: (runId: string) => InterruptedWindowsRoot | undefined;
  /** Whether the programs of an ended run are proven gone. It never changes the run's result. */
  readonly recordProcessEnd?: (runId: string, result: ProcessEnd) => void;
  /**
   * Records why a run that asked to continue its task's session works in a fresh one, once that
   * fresh session exists. It rides on the run's own row, so it survives a restart and is removed
   * with the run. Optional only for injected legacy/test stores.
   */
  readonly recordFreshSessionReason?: (
    runId: string,
    reason: CodingWorkbenchFreshSessionReason,
  ) => void;
  /** The recorded fresh-session reason of a run, or `undefined` when there is none. */
  readonly freshSessionReason?: (runId: string) => CodingWorkbenchFreshSessionReason | undefined;
  /** Acknowledged first-prompt delivery for the exact run that started a fresh session. */
  readonly recordFreshSessionHistory?: (runId: string) => boolean;
  readonly freshSessionHistoryDispatched?: (runId: string) => boolean;
  /** Non-terminal rows, most recently updated first (`run_id` breaks ties), bounded by `limit`. */
  readonly listRecentActive: (limit?: number) => readonly CodingRuntimeSnapshot[];
  /** Every row, most recently updated first (`run_id` breaks ties), bounded by `limit`. */
  readonly listAll: (limit?: number) => readonly CodingRuntimeSnapshot[];
  /**
   * Historical draft candidates for an admitted task across Workbenches. The caller still proves
   * each draft's complete binding and local verified source. Optional only for injected stores.
   */
  readonly listHistoricalDraftCandidates?: (
    scope: HistoricalDraftScope,
    conversationId: string | undefined,
    limit: number,
  ) => readonly CodingRuntimeSnapshot[];
  /**
   * Startup only: closes every run an earlier process left without an end, never replays one, and
   * names each closed run whose leftover Windows process has not been looked for yet. `record` runs
   * for each before the change is final, so a run whose evidence cannot be written stays open and
   * the next start closes it again.
   */
  readonly closeInterruptedRuns: (
    updatedAt: string,
    record?: (closed: ClosedInterruptedRun) => void,
  ) => readonly ClosedInterruptedRun[];
  readonly delete: (runId: string) => void;
  /** Selects oldest settled rows needed to reach the 10,000-row bound without deleting them. */
  readonly listPrunableSettled: () => readonly string[];
  /** Finalizes pruning only after evidence/replay cleanup succeeds. */
  readonly deletePruned: (runIds: readonly string[]) => void;
}

/** Run-keyed ledger shared by the server, including its process-wide recovery operations. */
export interface CodingRuntimeRunStore extends CodingRuntimeSnapshotStore {
  readonly create: (
    snapshot: CodingRuntimeSnapshot,
    workbenchSlot?: number,
  ) => CodingRuntimeSnapshot;
  readonly createWithHistory?: (
    snapshot: CodingRuntimeSnapshot,
    taskId: string,
    workbenchSlot?: number,
  ) => CodingRuntimeSnapshot;
  readonly workbenchSlotOf: (runId: string) => number | undefined;
  readonly recordFreshSessionReason: (
    runId: string,
    reason: CodingWorkbenchFreshSessionReason,
  ) => void;
  readonly freshSessionReason: (runId: string) => CodingWorkbenchFreshSessionReason | undefined;
  readonly recordFreshSessionHistory: (runId: string) => boolean;
  readonly freshSessionHistoryDispatched: (runId: string) => boolean;
  /** Whether a run that still executes uses this physical checkout. */
  readonly hasBlockingWorkspaceRun: (workspaceDigest: string, exceptRunId?: string) => boolean;
  /** Retains the Workbench's status and admission semantics using the same ledger. */
  readonly forWorkbench: (workbenchSlot: number) => CodingRuntimeSnapshotStore;
}

interface Row {
  readonly ci_readiness_record: string | null;
  readonly draft_delivery_source_receipt: string | null;
  readonly draft_delivery_record: string | null;
  readonly verified_commit_result: string | null;
  readonly run_id: string;
  readonly schema_version: string;
  readonly state: CodingWorkbenchRuntimeStateName;
  readonly revision: number;
  readonly requested_mode: CodingWorkbenchMode;
  readonly runtime_source: CodingWorkbenchRuntimeSource;
  readonly model_source: CodingWorkbenchModelSource;
  readonly failure_code: CodingWorkbenchRuntimeFailureCode | null;
  readonly pause_reason: CodingWorkbenchOperatorDecision | null;
  readonly verification_gap: CodingWorkbenchVerificationGap | null;
  readonly rollback_incomplete: number;
  readonly process_guard_unavailable: number;
  readonly windows_process_tracking: number;
  readonly windows_sandbox_declined: number;
  readonly windows_cleanup: ProcessEnd | null;
  readonly recovery_acknowledged_at: string | null;
  readonly stop_cause: CodingWorkbenchStopCause | null;
  readonly no_tools_used: number | null;
  readonly verification_gap_detail: CodingWorkbenchVerificationGapDetail | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly terminal_at: string | null;
  readonly predecessor_run_id: string | null;
  readonly task_digest: string;
  readonly workspace_id: string | null;
  readonly start_selection: string | null;
  readonly allowed_mode: CodingWorkbenchMode | null;
  readonly admitted_identities: string | null;
  readonly workspace_digest: string;
  readonly operator_digest: string;
  readonly authority_digest: string;
  readonly binding_digest: string;
  readonly provenance_digest: string;
  readonly patch_byte_count: number;
  readonly model_request_count: number;
  readonly recovery_handle: string | null;
  readonly result_status: CodingWorkbenchRuntimeResult["status"] | null;
  readonly exit_code: number | null;
  readonly stdout_byte_count: number | null;
  readonly stdout_line_count: number | null;
  readonly stdout_sha256: string | null;
  readonly stdout_truncated: number | null;
  readonly stderr_byte_count: number | null;
  readonly stderr_line_count: number | null;
  readonly stderr_sha256: string | null;
  readonly stderr_truncated: number | null;
  readonly issue_purpose: string;
  readonly issue_repository_id: string | null;
  readonly issue_remote_digest: string | null;
  readonly issue_number: number | null;
  readonly issue_id_digest: string | null;
  readonly issue_default_base_ref: string | null;
  readonly issue_content_revision_digest: string | null;
  readonly issue_binding_digest: string | null;
}

const COLUMNS =
  "run_id, schema_version, state, revision, requested_mode, runtime_source, model_source, failure_code, pause_reason, created_at, updated_at, terminal_at, recovery_acknowledged_at, predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest, binding_digest, provenance_digest, patch_byte_count, model_request_count, recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count, stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256, stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest, issue_default_base_ref, issue_content_revision_digest, issue_binding_digest, verified_commit_result, draft_delivery_record, draft_delivery_source_receipt, issue_purpose, verification_gap, stop_cause, verification_gap_detail, no_tools_used";

/**
 * Whether a ledger row is a run that still executes and holds its slot. A run whose end was never
 * proven (`recovery-required`) executes nothing here and holds nothing, so an earlier run never
 * keeps a later one from starting. The one predicate every reader of the ledger uses.
 */
export function codingRunExecutes(run: RunEnd | undefined): boolean {
  return run !== undefined && run.terminalAt === undefined && run.state !== "recovery-required";
}

// The questions a run is waiting on. The row stays `running` meanwhile, so the history reader notes
// them here. Each process asks only about its own live run, so an ended run's entry is never read.
const openQuestions = new Map<string, Set<string>>();
const MAX_RUNS_WITH_OPEN_QUESTIONS = 256;

/** Returns whether this opened or closed the question, so a repeated report is told apart. */
export function noteRunQuestion(runId: string, callId: string, open: boolean): boolean {
  const calls = openQuestions.get(runId) ?? new Set<string>();
  const changed = calls.has(callId) !== open;
  if (open) calls.add(callId);
  else calls.delete(callId);
  openQuestions.delete(runId);
  if (calls.size === 0) return changed;
  openQuestions.set(runId, calls);
  const oldest = openQuestions.keys().next();
  if (openQuestions.size > MAX_RUNS_WITH_OPEN_QUESTIONS && oldest.done !== true)
    openQuestions.delete(oldest.value);
  return changed;
}

const CHILD_QUESTION_PREFIX = "child:";

/** A subagent's question leaves no history row in the run; its asking session stands for it. */
export function noteChildQuestion(runId: string, sessionId: string): void {
  noteRunQuestion(runId, `${CHILD_QUESTION_PREFIX}${sessionId}`, true);
}

/** The subagent sessions that still have a question, as the runtime's pending forms list them. */
export function syncChildQuestions(runId: string, sessionIds: readonly string[]): void {
  for (const callId of openQuestions.get(runId) ?? [])
    if (callId.startsWith(CHILD_QUESTION_PREFIX)) noteRunQuestion(runId, callId, false);
  for (const sessionId of sessionIds) noteChildQuestion(runId, sessionId);
}

/** An executing run that is not waiting for the person. */
export function codingRunWorks(run: RunWork | undefined): boolean {
  if (run === undefined || !codingRunExecutes(run)) return false;
  return (
    run.state !== "awaiting-approval" && run.state !== "paused" && !openQuestions.has(run.runId)
  );
}

/** The highest Workbench slot a snapshot row may name (schema V95). */
export const MAX_CODING_RUNTIME_WORKBENCH_SLOT = 15;

function assertWorkbenchSlot(slot: number): void {
  if (!Number.isInteger(slot) || slot < 0 || slot > MAX_CODING_RUNTIME_WORKBENCH_SLOT) {
    throw new RangeError("workbench slot out of range");
  }
}

/**
 * The existing Workbench-scoped snapshot view. Production composes one ledger and uses its views
 * where Workbench status and admission need an affinity.
 */
export function createCodingRuntimeSnapshotStore(
  db: DatabaseSync,
  workbenchSlot = 0,
): CodingRuntimeSnapshotStore {
  return createCodingRuntimeRunStore(db).forWorkbench(workbenchSlot);
}

type ProcessEnd = "unconfirmed" | "done";
type WindowsRecoveryStore = Required<
  Pick<CodingRuntimeSnapshotStore, "recordWindowsRoot" | "readWindowsRoot" | "recordProcessEnd">
>;

function fileTime(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || decimalFileTime(value) === undefined)
    throw new TypeError("invalid Windows runtime timestamp");
  return value;
}

function checkedWindowsRoot(
  pid: unknown,
  creation: unknown,
  boot: unknown,
): InterruptedWindowsRoot {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 0xffffffff)
    throw new TypeError("invalid Windows runtime PID");
  const createdAt = fileTime(creation);
  const bootTime = fileTime(boot);
  if (bootTime !== undefined && (createdAt === undefined || BigInt(bootTime) > BigInt(createdAt)))
    throw new TypeError("inconsistent Windows runtime timestamps");
  return {
    pid,
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(bootTime === undefined ? {} : { bootTime }),
  };
}

// A PID can arrive before the first process list. Bind it immediately to this live run,
// then accept a single observation of that same process with its measured creation time.
function windowsRootStore(
  db: DatabaseSync,
  slot: number | null,
): Pick<WindowsRecoveryStore, "recordWindowsRoot" | "readWindowsRoot"> {
  const marker = db.prepare(`
    UPDATE coding_runtime_snapshots SET process_guard_unavailable = 1, windows_process_tracking = 1,
      windows_sandbox_declined = MAX(windows_sandbox_declined, ?)
    WHERE run_id = ? AND (? IS NULL OR workbench_slot = ?) AND terminal_at IS NULL
      AND state IN ('starting', 'ready', 'running', 'paused', 'awaiting-approval', 'stopping')
      AND (process_guard_unavailable = 0 OR windows_process_tracking = 1)
  `);
  const write = db.prepare(`
    INSERT INTO coding_windows_runtime_recovery (run_id, pid, created_at, boot_time)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET created_at = excluded.created_at, boot_time = excluded.boot_time
      WHERE pid = excluded.pid AND created_at IS NULL AND excluded.created_at IS NOT NULL
        AND cleanup IS NULL
  `);
  const read = db.prepare(`
    SELECT r.pid, r.created_at, r.boot_time FROM coding_windows_runtime_recovery r
    JOIN coding_runtime_snapshots s ON s.run_id = r.run_id
    WHERE r.run_id = ? AND r.pid IS NOT NULL AND (? IS NULL OR s.workbench_slot = ?)
  `);
  return {
    recordWindowsRoot(runId, root, windowsSandboxDeclined): void {
      assertId(runId, "runId");
      const { pid, createdAt, bootTime } = checkedWindowsRoot(
        root.pid,
        root.createdAt,
        root.bootTime,
      );
      withImmediateTransaction(db, () => {
        const declined = windowsSandboxDeclined === true ? 1 : 0;
        if (marker.run(declined, runId, slot, slot).changes !== 1)
          throw new Error("active Windows runtime was not found");
        if (write.run(runId, pid, createdAt ?? null, bootTime ?? null).changes !== 1)
          throw new Error("Windows runtime identity already recorded");
      });
    },
    readWindowsRoot(runId): InterruptedWindowsRoot | undefined {
      assertId(runId, "runId");
      const row = read.get(runId, slot, slot);
      if (row === undefined) return undefined;
      return checkedWindowsRoot(row.pid, row.created_at ?? undefined, row.boot_time ?? undefined);
    },
  };
}

function validProcessEnd(value: unknown): value is ProcessEnd {
  return value === "unconfirmed" || value === "done";
}

function windowsRecoveryStore(db: DatabaseSync, slot: number | null): WindowsRecoveryStore {
  const advance = db.prepare(`
    UPDATE coding_runtime_snapshots SET revision = revision + 1
    WHERE run_id = ? AND (? IS NULL OR workbench_slot = ?) AND terminal_at IS NOT NULL
  `);
  // An unproven end can be proven later. A proven one stays closed.
  const write = db.prepare(`
    INSERT INTO coding_windows_runtime_recovery (run_id, cleanup) VALUES (?, ?)
    ON CONFLICT(run_id) DO UPDATE SET cleanup = excluded.cleanup WHERE cleanup IS NOT 'done'
  `);
  return {
    ...windowsRootStore(db, slot),
    recordProcessEnd(runId, result): void {
      assertId(runId, "runId");
      if (!validProcessEnd(result)) throw new TypeError("invalid process end");
      withImmediateTransaction(db, () => {
        if (advance.run(runId, slot, slot).changes !== 1)
          throw new Error("ended run was not found");
        if (write.run(runId, result).changes !== 1)
          throw new Error("process end is already proven");
      });
    },
  };
}

// Synchronously committed before dispatch. Neither a lost server nor a timestamp proves exit.
// libuv uses a host monotonic counter on Darwin and Windows. A strictly lower reading at
// startup than at dispatch rules out continuity of that kernel. A higher reading alone proves
// nothing. Do not compare wall clocks or consider a lease expired because it is old.
function recoverNativeChecks(db: DatabaseSync, context?: RuntimeCleanupContext): void {
  if (db.prepare("SELECT 1 FROM coding_native_checks LIMIT 1").get() === undefined) return;
  const boot = nativeCheckBootDigest(context);
  // Refresh surviving rows at restart. A reboot after an early admission can then still be
  // recognized after the next startup. Read under the writer lock so a concurrent insert is safe.
  withImmediateTransaction(db, () => {
    const current = process.hrtime.bigint();
    db.prepare("DELETE FROM coding_native_checks WHERE host_uptime > ? OR boot_digest <> ?").run(
      current,
      boot,
    );
    db.prepare(
      "UPDATE coding_native_checks SET host_uptime = ?, boot_digest = coalesce(boot_digest, ?)",
    ).run(current, boot);
  });
}

// The run's own process tracking stores the exact creation time as soon as PowerShell has given a list.
// Until then, and where that never happens, the time the run was admitted is the earliest possible one.
// A ledger without that run still has a bound: no child is older than this server.
function windowsRootOwner(db: DatabaseSync): WindowsRunRoot {
  const admitted = db.prepare("SELECT created_at FROM coding_runtime_snapshots WHERE run_id = ?");
  const root = db.prepare(
    `SELECT pid, created_at FROM coding_windows_runtime_recovery
     WHERE run_id = ? AND pid IS NOT NULL AND created_at IS NOT NULL AND cleanup IS NULL`,
  );
  return (runId, pid) => {
    const row = root.get(runId);
    const recorded = row && checkedWindowsRoot(row.pid, row.created_at, undefined);
    if (recorded?.pid === pid && recorded.createdAt !== undefined)
      return { pid, started: recorded.createdAt, unique: null };
    const since = Date.parse(String(admitted.get(runId)?.created_at));
    return startedNotBefore(pid, Number.isNaN(since) ? performance.timeOrigin : since);
  };
}

function nativeVerificationStore(
  db: DatabaseSync,
  context?: RuntimeCleanupContext,
): NativeVerificationStore {
  const owners = verificationRoots(windowsRootOwner(db), context);
  const marker = db.prepare(
    `INSERT INTO coding_native_checks (checkout_digest, reservation, run_id, host_uptime, boot_digest,
      owner_pid, owner_started, owner_unique) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const remove = db.prepare(
    "DELETE FROM coding_native_checks WHERE checkout_digest = ? AND reservation = ?",
  );
  const held = db.prepare("SELECT 1 FROM coding_native_checks WHERE checkout_digest = ? LIMIT 1");
  const clear = db.prepare("DELETE FROM coding_native_checks WHERE run_id = ?");
  recoverNativeChecks(db, context);
  const reconcile = recoverCheckOwners(db, owners.ended, context);
  function blockReason(checkout: string): RecoveryReason | "checkout-busy" | undefined {
    const digest = sha256Hex(checkout);
    const reason = reconcile(digest);
    return held.get(digest) === undefined ? undefined : (reason ?? "checkout-busy");
  }
  return {
    track: owners.track,
    blockReason,
    reaped: (runId): void => {
      clear.run(runId);
    },
    acquire: (checkout, runId): (() => void) | "check-unconfirmed" => {
      const digest = sha256Hex(checkout);
      const token = randomUUID();
      const owner = owners.lookup(runId);
      if (owner === "check-unconfirmed") return owner;
      marker.run(
        digest,
        token,
        runId,
        process.hrtime.bigint(),
        nativeCheckBootDigest(context),
        owner?.pid ?? null,
        owner?.started ?? null,
        owner?.unique ?? null,
      );
      return (): void => {
        remove.run(digest, token);
      };
    },
    busy: (checkout): boolean => blockReason(checkout) !== undefined,
  };
}

// Prepared statements must remain co-located with the closed store operations they support.
// eslint-disable-next-line max-lines-per-function
export function createCodingRuntimeRunStore(
  db: DatabaseSync,
  codingHistory?: Pick<CodingHistoryStore, "bindRun">,
  cleanup?: RuntimeCleanupContext,
): CodingRuntimeRunStore {
  const readColumns = `${COLUMNS}, ci_readiness_record, workspace_id, start_selection, allowed_mode,
    admitted_identities, rollback_incomplete, process_guard_unavailable, windows_process_tracking,
    windows_sandbox_declined,
    (SELECT cleanup FROM coding_windows_runtime_recovery
      WHERE run_id = coding_runtime_snapshots.run_id) AS windows_cleanup`;
  const get = db.prepare(`SELECT ${readColumns} FROM coding_runtime_snapshots WHERE run_id = ?`);
  const listActive = db.prepare(
    `SELECT ${readColumns} FROM coding_runtime_snapshots WHERE terminal_at IS NULL AND (? IS NULL OR workbench_slot = ?) ORDER BY updated_at DESC, run_id LIMIT ?`,
  );
  const workspaceCandidates = db.prepare(
    `SELECT ${readColumns} FROM coding_runtime_snapshots WHERE terminal_at IS NULL AND workspace_digest = ? AND run_id IS NOT ? ORDER BY run_id`,
  );
  const workspaceHolders = (
    digest: string,
    exceptRunId?: string,
  ): readonly CodingRuntimeSnapshot[] =>
    rows(workspaceCandidates.all(digest, exceptRunId ?? null) as unknown as Row[]).filter(
      codingRunExecutes,
    );
  const listAll = db.prepare(
    `SELECT ${readColumns} FROM coding_runtime_snapshots WHERE (? IS NULL OR workbench_slot = ?) ORDER BY updated_at DESC, run_id LIMIT ?`,
  );
  const listHistoricalDrafts = db.prepare(`
    SELECT ${readColumns} FROM coding_runtime_snapshots
    WHERE task_digest = $taskDigest AND workspace_digest = $workspaceDigest
      AND operator_digest = $operatorDigest
      AND ($workspaceId IS NULL OR workspace_id IS NULL OR workspace_id = $workspaceId)
      AND (CASE WHEN issue_purpose = 'context' THEN NULL ELSE issue_binding_digest END) IS $issueBindingDigest
      AND ($conversationId IS NULL OR run_id IN (
        SELECT run_id FROM coding_history_runs WHERE chat_id = $conversationId
      ))
      AND state = 'recovery-required' AND terminal_at IS NOT NULL
      AND draft_delivery_record IS NOT NULL
    ORDER BY updated_at DESC, run_id LIMIT $limit
  `);
  const insert = db.prepare(
    `INSERT INTO coding_runtime_snapshots (${COLUMNS}, workbench_slot, workspace_id, start_selection, allowed_mode, admitted_identities) VALUES (${COLUMNS.split(
      ", ",
    )
      .map(() => "?")
      .join(", ")}, ?, ?, ?, ?, ?)`,
  );
  const update = db.prepare(
    `UPDATE coding_runtime_snapshots SET state=?, revision=?, updated_at=?, failure_code=?, pause_reason=?, verification_gap=?, stop_cause=?, verification_gap_detail=?, no_tools_used=?, terminal_at=?, patch_byte_count=?, model_request_count=?, recovery_handle=?, result_status=?, exit_code=?, stdout_byte_count=?, stdout_line_count=?, stdout_sha256=?, stdout_truncated=?, stderr_byte_count=?, stderr_line_count=?, stderr_sha256=?, stderr_truncated=?, allowed_mode=? WHERE run_id=?`,
  );
  const remove = db.prepare("DELETE FROM coding_runtime_snapshots WHERE run_id = ?");
  const slotOf = db.prepare("SELECT workbench_slot FROM coding_runtime_snapshots WHERE run_id = ?");
  // While a run is ending, its pending transition owns the next revision. A late first
  // receipt on a settled run advances the revision itself without changing the ending time.
  const markIncomplete = db.prepare(`
    UPDATE coding_runtime_snapshots SET rollback_incomplete = 1,
      revision = revision + CASE WHEN terminal_at IS NOT NULL OR state = 'recovery-required'
        THEN 1 ELSE 0 END
    WHERE run_id = ? AND rollback_incomplete = 0 AND (? IS NULL OR workbench_slot = ?)
  `);
  const recordRollback = (runId: string, slot: number | null): boolean =>
    markIncomplete.run(runId, slot, slot).changes === 1;
  const recordProcessGuardUnavailable = db.prepare(
    "UPDATE coding_runtime_snapshots SET process_guard_unavailable = 1, windows_process_tracking = MAX(windows_process_tracking, ?), windows_sandbox_declined = MAX(windows_sandbox_declined, ?) WHERE run_id = ?",
  );
  const freshReasonOf = db.prepare(
    "SELECT fresh_session_reason FROM coding_runtime_snapshots WHERE run_id = ?",
  );
  // No revision bump: the run's next transition (it is still starting) publishes the fact, and an
  // out-of-band bump would race the orchestrator's own revision.
  const recordFreshReason = db.prepare(
    "UPDATE coding_runtime_snapshots SET fresh_session_reason = ? WHERE run_id = ?",
  );

  const recordFreshHistory = db.prepare(
    "UPDATE coding_runtime_snapshots SET fresh_history_dispatched = 1 WHERE run_id = ? AND fresh_session_reason IS NOT NULL AND fresh_history_dispatched = 0",
  );
  const freshHistoryOf = db.prepare(
    "SELECT fresh_history_dispatched FROM coding_runtime_snapshots WHERE run_id = ?",
  );

  const one = (runId: string): CodingRuntimeSnapshot | undefined =>
    map(get.get(runId) as Row | undefined);
  // Walk backwards from at most sixteen holders. UNION closes even a malformed cycle.
  const lineage = db.prepare(`
    WITH RECURSIVE owners(holder, ancestor) AS (
      SELECT run_id, predecessor_run_id FROM coding_runtime_snapshots
        WHERE terminal_at IS NULL AND predecessor_run_id IS NOT NULL
      UNION
      SELECT owners.holder, parent.predecessor_run_id FROM owners
        JOIN coding_runtime_snapshots parent ON parent.run_id = owners.ancestor
        WHERE parent.predecessor_run_id IS NOT NULL
    )
    SELECT holder FROM owners WHERE ancestor = ?
  `);
  const hasActiveSuccessor = (runId: string): boolean =>
    lineage
      .all(runId)
      .some(({ holder }) => typeof holder === "string" && codingRunExecutes(one(holder)));
  const requireClosed = (runId: string): CodingRuntimeSnapshot => {
    const predecessor = one(runId);
    if (predecessor === undefined) throw new Error("predecessor runtime snapshot was not found");
    if (!isAdmissibleClosedPredecessor(predecessor))
      throw new Error("predecessor runtime snapshot was not settled");
    return predecessor;
  };
  const assertPredecessor = (runId: string): void => {
    if (requireClosed(runId).state === "recovery-required" && hasActiveSuccessor(runId))
      throw new CodingRuntimeRetryConflict();
  };
  const createSnapshot = (
    snapshot: CodingRuntimeSnapshot,
    workbenchSlot: number,
    taskId?: string,
  ): CodingRuntimeSnapshot => {
    assertWorkbenchSlot(workbenchSlot);
    assertInitialSnapshot(snapshot);
    const { predecessorRunId } = snapshot;
    const argumentsForInsert = [
      ...values(snapshot),
      workbenchSlot,
      snapshot.workspaceId ?? null,
      snapshot.startSelection === undefined ? null : JSON.stringify(snapshot.startSelection),
      snapshot.allowedMode ?? null,
      snapshot.admittedIdentities === undefined
        ? null
        : JSON.stringify(snapshot.admittedIdentities),
    ];
    if (predecessorRunId === undefined && taskId === undefined) {
      insert.run(...argumentsForInsert);
      return snapshot;
    }
    return withImmediateTransaction(db, () => {
      if (predecessorRunId !== undefined) assertPredecessor(predecessorRunId);
      insert.run(...argumentsForInsert);
      // The task must own the admitted run even if writing its first intent fails later.
      if (taskId !== undefined) codingHistory?.bindRun(taskId, snapshot.runId);
      return snapshot;
    });
  };
  const store: CodingRuntimeRunStore = {
    ...windowsRecoveryStore(db, null),
    nativeVerification: nativeVerificationStore(db, cleanup),
    recordRollbackIncomplete: (runId): boolean => recordRollback(runId, null),
    hasActiveSuccessor,
    ciReadiness: createCodingRuntimeCiReadinessStore(db, { get: one }),
    ciRepairBudget: createCodingRuntimeCiRepairBudgetStore({
      db,
      snapshots: { get: one },
      activityLog: processServerLogSink(),
    }),
    journeyOutcomes: createGitJourneyOutcomeStore(db),
    deliveredPullRequests: createCodingRuntimeDeliveredPullRequestStore(db),
    adoptDraftDeliveryFromPredecessor: (record, recordedAt): CodingRuntimeSnapshot =>
      adoptDraftDeliveryFromPredecessor(db, one, record, recordedAt),
    recordDraftDelivery: (record, expectedRevision, recordedAt): CodingRuntimeSnapshot =>
      recordDraftDelivery(db, one, record, expectedRevision, recordedAt),
    recordVerifiedCommit: (result, recordedAt): CodingRuntimeSnapshot =>
      recordVerifiedCommit(db, one, result, recordedAt),
    getLastSuccessfulVerifiedCommit: (runId): VerifiedCommitResult | undefined =>
      readLastSuccessfulVerifiedCommit(db, one(runId)),
    create: (snapshot, workbenchSlot = 0): CodingRuntimeSnapshot =>
      createSnapshot(snapshot, workbenchSlot),
    ...(codingHistory === undefined
      ? {}
      : {
          createWithHistory: (
            snapshot: CodingRuntimeSnapshot,
            taskId: string,
            workbenchSlot = 0,
          ): CodingRuntimeSnapshot => createSnapshot(snapshot, workbenchSlot, taskId),
        }),
    // The closed store operation keeps SQL binding adjacent to its validated state transition.
    // eslint-disable-next-line complexity
    transition(runId, transition): CodingRuntimeSnapshot {
      assertId(runId, "runId");
      assertTransition(transition);
      const current = one(runId);
      if (!current) throw new Error("runtime snapshot was not found");
      if (transition.revision <= current.revision)
        throw new Error("runtime revision must increase");
      const next: CodingRuntimeSnapshot = {
        ...current,
        ...transition,
        failureCode: transition.failureCode,
        // Written, never merged: a run leaving `paused` must lose the reason it was paused for,
        // which a spread of `current` would otherwise carry into every later state.
        pauseReason: transition.pauseReason,
        verificationGap: transition.verificationGap,
        stopCause: transition.stopCause,
        noToolsUsed: transition.noToolsUsed,
        recoveryCause: transition.recoveryCause,
        neverWorked: transition.neverWorked,
        verificationGapDetail: transition.verificationGapDetail,
        terminalAt: CLOSED.has(transition.state)
          ? (transition.terminalAt ?? transition.updatedAt)
          : undefined,
        patchByteCount: transition.patchByteCount ?? current.patchByteCount,
        modelRequestCount: transition.modelRequestCount ?? current.modelRequestCount,
        recoveryHandle: transition.recoveryHandle ?? current.recoveryHandle,
        result: transition.result ?? current.result,
        allowedMode: monotonicAllowedMode(current.allowedMode, transition.allowedMode),
      };
      assertSnapshot(next);
      update.run(
        next.state,
        next.revision,
        next.updatedAt,
        storedFailureCode(next),
        next.pauseReason ?? null,
        ...settlementReasonValues(next),
        next.terminalAt ?? null,
        next.patchByteCount,
        next.modelRequestCount,
        next.recoveryHandle ?? null,
        ...resultValues(next.result),
        next.allowedMode ?? null,
        runId,
      );
      return next;
    },
    get: one,
    workbenchSlotOf: (runId): number | undefined =>
      (slotOf.get(runId) as { workbench_slot: number } | undefined)?.workbench_slot,
    recordProcessGuardUnavailable(runId, windowsProcessTracking, windowsSandboxDeclined): void {
      const { changes } = recordProcessGuardUnavailable.run(
        windowsProcessTracking === true ? 1 : 0,
        windowsSandboxDeclined === true ? 1 : 0,
        runId,
      );
      if (changes !== 1) throw new Error("runtime snapshot was not found");
    },
    recordFreshSessionReason(runId, reason): void {
      assertId(runId, "runId");
      if (!CODING_WORKBENCH_FRESH_SESSION_REASONS.includes(reason))
        throw new Error("invalid freshSessionReason");
      if (recordFreshReason.run(reason, runId).changes !== 1)
        throw new Error("runtime snapshot was not found");
    },
    freshSessionReason: (runId): CodingWorkbenchFreshSessionReason | undefined =>
      freshReasonFromRow(
        (freshReasonOf.get(runId) as { fresh_session_reason: unknown } | undefined)
          ?.fresh_session_reason,
      ),
    recordFreshSessionHistory: (runId): boolean => recordFreshHistory.run(runId).changes === 1,
    freshSessionHistoryDispatched: (runId): boolean =>
      (freshHistoryOf.get(runId) as { fresh_history_dispatched: unknown } | undefined)
        ?.fresh_history_dispatched === 1,
    hasBlockingWorkspaceRun: (workspaceDigest, exceptRunId): boolean =>
      workspaceHolders(workspaceDigest, exceptRunId).length > 0,
    listRecentActive: (limit = 100): readonly CodingRuntimeSnapshot[] =>
      rows(listActive.all(null, null, assertLimit(limit)) as unknown as Row[]),
    listAll: (limit = 100): readonly CodingRuntimeSnapshot[] =>
      rows(listAll.all(null, null, assertLimit(limit)) as unknown as Row[]),
    listHistoricalDraftCandidates: (
      scope,
      conversationId,
      limit,
    ): readonly CodingRuntimeSnapshot[] =>
      rows(
        listHistoricalDrafts.all({
          $taskDigest: scope.taskDigest,
          $workspaceDigest: scope.workspaceDigest,
          $workspaceId: scope.workspaceId ?? null,
          $operatorDigest: scope.operatorDigest,
          $issueBindingDigest: scope.issueBinding?.bindingDigest ?? null,
          $conversationId: conversationId ?? null,
          $limit: assertLimit(limit),
        }) as unknown as Row[],
      ),
    closeInterruptedRuns: (updatedAt, record): readonly ClosedInterruptedRun[] =>
      closeInterruptedRuns(db, updatedAt, null, record),
    forWorkbench(workbenchSlot): CodingRuntimeSnapshotStore {
      assertWorkbenchSlot(workbenchSlot);
      return {
        ...store,
        ...windowsRecoveryStore(db, workbenchSlot),
        recordRollbackIncomplete: (runId): boolean => recordRollback(runId, workbenchSlot),
        create: (snapshot): CodingRuntimeSnapshot => createSnapshot(snapshot, workbenchSlot),
        ...(codingHistory === undefined
          ? {}
          : {
              createWithHistory: (
                snapshot: CodingRuntimeSnapshot,
                taskId: string,
              ): CodingRuntimeSnapshot => createSnapshot(snapshot, workbenchSlot, taskId),
            }),
        listRecentActive: (limit = 100): readonly CodingRuntimeSnapshot[] =>
          rows(
            listActive.all(workbenchSlot, workbenchSlot, assertLimit(limit)) as unknown as Row[],
          ),
        listAll: (limit = 100): readonly CodingRuntimeSnapshot[] =>
          rows(listAll.all(workbenchSlot, workbenchSlot, assertLimit(limit)) as unknown as Row[]),
        closeInterruptedRuns: (updatedAt, record): readonly ClosedInterruptedRun[] =>
          closeInterruptedRuns(db, updatedAt, workbenchSlot, record),
      };
    },
    delete(runId): void {
      assertId(runId, "runId");
      remove.run(runId);
    },
    listPrunableSettled(): readonly string[] {
      const count = (
        db.prepare("SELECT COUNT(*) AS count FROM coding_runtime_snapshots").get() as {
          count: number;
        }
      ).count;
      const excess = Math.max(0, count - MAX_ROWS);
      return excess === 0
        ? []
        : (
            db
              .prepare(
                "SELECT parent.run_id FROM coding_runtime_snapshots parent WHERE parent.terminal_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM coding_runtime_snapshots child WHERE child.predecessor_run_id = parent.run_id) ORDER BY parent.terminal_at, parent.updated_at, parent.run_id LIMIT ?",
              )
              .all(excess) as { run_id: string }[]
          ).map((row) => row.run_id);
    },
    deletePruned(runIds): void {
      if (runIds.length === 0) return;
      db.exec("BEGIN");
      try {
        const del = db.prepare(
          "DELETE FROM coding_runtime_snapshots AS parent WHERE run_id=? AND terminal_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM coding_runtime_snapshots child WHERE child.predecessor_run_id = parent.run_id)",
        );
        for (const id of runIds) {
          assertId(id, "runId");
          del.run(id);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return store;
}

function closeInterruptedRuns(
  db: DatabaseSync,
  updatedAt: string,
  workbenchSlot: number | null,
  record: ((closed: ClosedInterruptedRun) => void) | undefined,
): readonly ClosedInterruptedRun[] {
  assertIso(updatedAt, "updatedAt");
  const inSlot = "(? IS NULL OR workbench_slot = ?)";
  return withImmediateTransaction(db, () => {
    // Version 1.7.2 and older kept a run open until a person confirmed it, so several can wait.
    const open = db
      .prepare(
        `SELECT run_id, state FROM coding_runtime_snapshots
          WHERE ${inSlot} AND terminal_at IS NULL ORDER BY run_id`,
      )
      .all(workbenchSlot, workbenchSlot) as unknown as Pick<Row, "run_id" | "state">[];
    // A check another process never finished proved nothing. Leaving it open would hold its run.
    db.exec(
      "UPDATE coding_windows_runtime_recovery SET cleanup = 'unconfirmed' WHERE cleanup = 'pending'",
    );
    // These runs ended while Keiko still ran. Their leftover process is looked for again now.
    const unchecked = db
      .prepare(
        `SELECT run_id FROM coding_runtime_snapshots JOIN coding_windows_runtime_recovery USING (run_id)
          WHERE ${inSlot} AND terminal_at IS NOT NULL AND windows_process_tracking = 1
            AND (cleanup = 'unconfirmed' OR (cleanup IS NULL AND state = 'recovery-required'))
          ORDER BY terminal_at DESC, run_id LIMIT 20`,
      )
      .all(workbenchSlot, workbenchSlot) as unknown as Pick<Row, "run_id">[];
    // A restart interrupts the human wait along with the run. Only the recovery state
    // and its own cause survive, so a later read never presents a wait nobody is holding.
    const interrupt = db.prepare(
      "UPDATE coding_runtime_snapshots SET state='recovery-required', failure_code='recovery-required', pause_reason=NULL, verification_gap=NULL, stop_cause=NULL, verification_gap_detail=NULL, no_tools_used=NULL, revision=revision+1, updated_at=?, terminal_at=? WHERE run_id=?",
    );
    const close = db.prepare(
      "UPDATE coding_runtime_snapshots SET revision=revision+1, terminal_at=? WHERE run_id=?",
    );
    const closed = open.map(({ run_id: runId, state }): ClosedInterruptedRun => {
      const carriedOver = state === "recovery-required";
      // An older run keeps its place in the window's order.
      if (carriedOver) close.run(updatedAt, runId);
      else interrupt.run(updatedAt, updatedAt, runId);
      return { runId, origin: carriedOver ? "carried-over" : "interrupted" };
    });
    if (record !== undefined) closed.forEach(record);
    return [
      ...closed,
      ...unchecked.map(({ run_id: runId }) => ({ runId, origin: "unchecked" }) as const),
    ];
  });
}

// A recovery always reads `recovery-required`, so its row has room for the cause that came first
// (#4944). The state tells the two readings of the column apart.
function storedFailureCode(
  snapshot: CodingRuntimeSnapshot,
): CodingWorkbenchRuntimeFailureCode | null {
  if (snapshot.neverWorked === true) return NEVER_WORKED_CODE;
  return snapshot.recoveryCause ?? snapshot.failureCode ?? null;
}

function failureFromRow(
  row: Row,
): Pick<CodingRuntimeSnapshot, "failureCode" | "recoveryCause" | "neverWorked"> {
  if (row.failure_code === null) return {};
  if (row.state === NEVER_WORKED_STATE && row.failure_code === NEVER_WORKED_CODE)
    return { neverWorked: true };
  return row.state === "recovery-required" && row.failure_code !== "recovery-required"
    ? { failureCode: "recovery-required", recoveryCause: row.failure_code }
    : { failureCode: row.failure_code };
}

// The values of the settlement-reason columns, in the order `update` binds them.
function settlementReasonValues(snapshot: CodingRuntimeSnapshot): readonly SnapshotSqlValue[] {
  return [
    snapshot.verificationGap ?? null,
    snapshot.stopCause ?? null,
    snapshot.verificationGapDetail ?? null,
    snapshot.noToolsUsed === true ? 1 : null,
  ];
}

// The columns that say why a run settled: the verification gap (#4491) and the stop cause (U-31).
function settlementReasons(
  row: Row,
): Pick<
  CodingRuntimeSnapshot,
  "verificationGap" | "verificationGapDetail" | "stopCause" | "rollbackIncomplete" | "noToolsUsed"
> {
  return {
    ...(row.verification_gap ? { verificationGap: row.verification_gap } : {}),
    ...(row.verification_gap_detail ? { verificationGapDetail: row.verification_gap_detail } : {}),
    ...(row.rollback_incomplete === 1 ? { rollbackIncomplete: true } : {}),
    ...(row.stop_cause ? { stopCause: row.stop_cause } : {}),
    ...(row.no_tools_used === 1 ? { noToolsUsed: true } : {}),
  };
}

function guardStatus(
  row: Row,
): Pick<
  CodingRuntimeSnapshot,
  | "processGuardUnavailable"
  | "windowsProcessTracking"
  | "windowsSandboxDeclined"
  | "processGuardUnanswered"
  | "processEnd"
  | "noteClosed"
> {
  return {
    ...(row.process_guard_unavailable === 1 ? { processGuardUnavailable: true } : {}),
    ...(row.windows_process_tracking === 1 ? { windowsProcessTracking: true } : {}),
    ...(row.windows_sandbox_declined === 1 ? { windowsSandboxDeclined: true } : {}),
    ...(row.process_guard_unavailable === 1 && windowsStartCheckUnanswered(row.run_id)
      ? { processGuardUnanswered: true }
      : {}),
    ...(row.windows_cleanup === null ? {} : { processEnd: row.windows_cleanup }),
    ...(row.terminal_at !== null && row.recovery_acknowledged_at !== null
      ? { noteClosed: true }
      : {}),
  };
}

function map(row: Row | undefined): CodingRuntimeSnapshot | undefined {
  if (!row) return undefined;
  const value: CodingRuntimeSnapshot = {
    schemaVersion: "1",
    ...guardStatus(row),
    runId: row.run_id,
    state: row.state,
    revision: row.revision,
    requestedMode: row.requested_mode,
    runtimeSource: row.runtime_source,
    modelSource: row.model_source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    taskDigest: row.task_digest,
    ...admissionFromRow(row),
    workspaceDigest: row.workspace_digest,
    operatorDigest: row.operator_digest,
    authorityDigest: row.authority_digest,
    bindingDigest: row.binding_digest,
    provenanceDigest: row.provenance_digest,
    patchByteCount: row.patch_byte_count,
    modelRequestCount: row.model_request_count,
    ...failureFromRow(row),
    ...(row.pause_reason ? { pauseReason: row.pause_reason } : {}),
    ...settlementReasons(row),
    ...(row.terminal_at ? { terminalAt: row.terminal_at } : {}),
    ...(row.predecessor_run_id ? { predecessorRunId: row.predecessor_run_id } : {}),
    ...(row.recovery_handle ? { recoveryHandle: row.recovery_handle } : {}),
    ...(runtimeResult(row) === undefined ? {} : { result: runtimeResult(row) }),
    ...persistedIssue(row),
    ...verifiedCommitFromRow(row.verified_commit_result),
    ...draftDeliveryFromRow(row.draft_delivery_record),
  };
  assertSnapshot(value);
  draftDeliverySourceFromRow(value, row.draft_delivery_source_receipt);
  return projectStoredReadiness(value, row.ci_readiness_record);
}

/**
 * A run's allowed mode only ever narrows (#4698 review): a transition that states a broader mode
 * than the row holds is a defect upstream, and the write fails closed rather than widening it.
 */
function monotonicAllowedMode(
  stored: CodingWorkbenchMode | undefined,
  stated: CodingWorkbenchMode | undefined,
): CodingWorkbenchMode | undefined {
  if (stated === undefined) return stored;
  if (isCodingWorkbenchModeWidening(lastAllowedCodingRunMode({ allowedMode: stored }), stated))
    throw new TypeError("coding run allowed mode can only narrow");
  return stated;
}

// What the run was admitted with and allowed since: workspace, selection and narrowed mode.
function admissionFromRow(
  row: Pick<Row, "workspace_id" | "start_selection" | "allowed_mode" | "admitted_identities">,
): Pick<
  CodingRuntimeSnapshot,
  | "workspaceId"
  | "startSelection"
  | "startSelectionUnreadable"
  | "allowedMode"
  | "admittedIdentities"
> {
  const selection = startSelectionFromRow(row.start_selection);
  const identities = admittedIdentitiesFromRow(row.admitted_identities);
  return {
    ...(row.workspace_id === null ? {} : { workspaceId: privateWorkspaceId(row.workspace_id) }),
    ...selection,
    ...(row.allowed_mode === null ? {} : { allowedMode: row.allowed_mode }),
    ...admittedIdentitiesFields(identities),
  };
}

// A record that no longer reads leaves a Retry nothing it could check, so it is refused.
function admittedIdentitiesFields(
  identities: CodingRunAdmittedIdentities | "unreadable" | undefined,
): Pick<CodingRuntimeSnapshot, "startSelectionUnreadable" | "admittedIdentities"> {
  if (identities === "unreadable") return { startSelectionUnreadable: true };
  return identities === undefined ? {} : { admittedIdentities: identities };
}

const IDENTITY_DIGEST = /^[0-9a-f]{64}$/u;

function admittedIdentitiesFromRow(
  value: string | null,
): CodingRunAdmittedIdentities | "unreadable" | undefined {
  if (value === null) return undefined;
  let stored: unknown;
  try {
    stored = JSON.parse(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return "unreadable";
  }
  return parseAdmittedIdentities(stored) ?? "unreadable";
}

function parseAdmittedIdentities(stored: unknown): CodingRunAdmittedIdentities | undefined {
  if (!isPlainRecord(stored) || !isPlainRecord(stored.mcpServers)) return undefined;
  if (Object.keys(stored).some((key) => key !== "mcpServers" && key !== "jiraPod"))
    return undefined;
  const { mcpServers, jiraPod } = stored;
  const servers = Object.entries(mcpServers);
  const serversRead = servers.every(
    ([name, digest]) => isMcpServerName(name) && isIdentityDigest(digest),
  );
  if (!serversRead || (jiraPod !== undefined && !isIdentityDigest(jiraPod))) return undefined;
  return Object.freeze({
    mcpServers: Object.freeze(Object.fromEntries(servers) as Record<string, string>),
    ...(jiraPod === undefined ? {} : { jiraPod }),
  });
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentityDigest(value: unknown): value is string {
  return typeof value === "string" && IDENTITY_DIGEST.test(value);
}

// The result columns of one transition, in the UPDATE statement's order.
function resultValues(
  result: CodingWorkbenchRuntimeResult | undefined,
): readonly (string | number | null)[] {
  if (result === undefined) return [null, null, null, null, null, null, null, null, null, null];
  return [
    result.status,
    result.exitCode ?? null,
    result.output.byteCount,
    result.output.lineCount,
    result.output.sha256,
    Number(result.output.truncated),
    result.error.byteCount,
    result.error.lineCount,
    result.error.sha256,
    Number(result.error.truncated),
  ];
}

function projectStoredReadiness(
  value: CodingRuntimeSnapshot,
  encoded: string | null,
): CodingRuntimeSnapshot {
  const readiness = ciReadinessFromRow(encoded).ciReadiness;
  return readiness !== undefined && readinessMatchesDraft(readiness, value.draftDelivery)
    ? { ...value, ciReadiness: readiness }
    : value;
}

// A persisted selection that no longer passes the start request's own field rules keeps the row
// readable (one bad row must not break lists or bootstrap) but marks it: a Retry never inherits
// consent the server cannot prove it froze, so it refuses that predecessor.
function startSelectionFromRow(
  value: string | null,
): Pick<CodingRuntimeSnapshot, "startSelection" | "startSelectionUnreadable"> {
  if (value === null) return {};
  let stored: unknown;
  try {
    stored = JSON.parse(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { startSelectionUnreadable: true };
  }
  const parsed = parseCodingWorkbenchRunStartSelection(stored);
  return parsed.ok ? { startSelection: parsed.value } : { startSelectionUnreadable: true };
}

function verifiedCommitFromRow(value: string | null): {
  readonly verifiedCommitResult?: VerifiedCommitResult;
} {
  if (value === null) return {};
  const parsed: unknown = JSON.parse(value);
  if (!isVerifiedCommitResult(parsed)) throw new TypeError("invalid persisted verified commit");
  return { verifiedCommitResult: parsed };
}

// CAS: the WHERE clause's `IS ?` predicates pin the write to the exact prior bytes this call
// observed, so a second writer that raced in between (propose/execute/reconcile can all reach this
// path) never silently overwrites — its own predicate no longer matches and it throws instead
// (#3384 batch-1 B3-6). The write also advances `revision`/`updated_at` like every other mutating
// transition on this row (closeInterruptedRuns below), so a poller or SSE catch-up observes
// a new fact rather than a same-revision no-op (#3384 batch-1 B5-6).
function recordVerifiedCommit(
  db: DatabaseSync,
  read: (runId: string) => CodingRuntimeSnapshot | undefined,
  result: VerifiedCommitResult,
  recordedAt: string = new Date().toISOString(),
): CodingRuntimeSnapshot {
  if (!isVerifiedCommitResult(result)) throw new TypeError("invalid verified commit result");
  assertIso(recordedAt, "recordedAt");
  const current = requireSnapshot(read(result.runId));
  assertVerifiedCommitRuntimeBinding(current, result);
  const previous = readLastSuccessfulVerifiedCommit(db, current);
  const retained = result.status === "succeeded" ? result : previous;
  const priorRow = db
    .prepare(
      "SELECT verified_commit_result, last_successful_verified_commit FROM coding_runtime_snapshots WHERE run_id = ?",
    )
    .get(result.runId) as
    | { verified_commit_result: string | null; last_successful_verified_commit: string | null }
    | undefined;
  if (priorRow === undefined) throw new TypeError("runtime snapshot was not found");
  const update = db
    .prepare(
      "UPDATE coding_runtime_snapshots SET verified_commit_result = ?, last_successful_verified_commit = ?, revision = revision + 1, updated_at = ? WHERE run_id = ? AND verified_commit_result IS ? AND last_successful_verified_commit IS ?",
    )
    .run(
      JSON.stringify(result),
      retained === undefined ? null : JSON.stringify(retained),
      recordedAt,
      result.runId,
      priorRow.verified_commit_result,
      priorRow.last_successful_verified_commit,
    );
  if (Number(update.changes) !== 1) throw new TypeError("concurrent verified commit update");
  if (retained !== undefined)
    processServerLogSink().write(
      activityLogEvent(
        GIT_VERIFIED_COMMIT_AUTHORITY_OPERATION,
        { correlationId: result.runId },
        {
          phase: "retained",
          runId: result.runId,
          proposalId: retained.proposalId,
          ...(retained.headSha === undefined ? {} : { headSha: retained.headSha }),
        },
      ),
    );
  return requireSnapshot(read(result.runId));
}

// All seven columns present, or none: a row with some of them is not a generic run and not a
// bound one, and projecting it as either would let a run silently lose or invent its issue. It is
// refused as the corruption it is.
function persistedIssue(
  row: Row,
): Pick<CodingRuntimeSnapshot, "issueBinding" | "issueContextBinding"> {
  if (row.issue_purpose !== "context" && row.issue_purpose !== "delivery")
    throw new TypeError("Invalid stored issue purpose");
  const binding = issueBindingFromRow(row);
  if (binding === undefined) return {};
  return row.issue_purpose === "context"
    ? { issueContextBinding: binding }
    : { issueBinding: binding };
}
function issueBindingFromRow(row: Row): CodingWorkbenchIssueBinding | undefined {
  const columns = [
    row.issue_repository_id,
    row.issue_remote_digest,
    row.issue_number,
    row.issue_id_digest,
    row.issue_default_base_ref,
    row.issue_content_revision_digest,
    row.issue_binding_digest,
  ];
  const present = columns.filter((column) => column !== null).length;
  if (present === 0) return undefined;
  if (present !== columns.length) throw new Error("partially persisted issue binding");
  return {
    schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
    repositoryId: String(row.issue_repository_id),
    remoteDigest: String(row.issue_remote_digest),
    issueNumber: Number(row.issue_number),
    issueIdDigest: String(row.issue_id_digest),
    defaultBaseRef: String(row.issue_default_base_ref),
    contentRevisionDigest: String(row.issue_content_revision_digest),
    bindingDigest: String(row.issue_binding_digest),
  };
}
function rows(values: Row[]): readonly CodingRuntimeSnapshot[] {
  return values.map((row) => requireSnapshot(map(row)));
}

function requireSnapshot(snapshot: CodingRuntimeSnapshot | undefined): CodingRuntimeSnapshot {
  if (snapshot === undefined) throw new Error("runtime snapshot was not found");
  return snapshot;
}
function values(v: CodingRuntimeSnapshot): readonly SnapshotSqlValue[] {
  return [
    v.runId,
    v.schemaVersion,
    v.state,
    v.revision,
    v.requestedMode,
    v.runtimeSource,
    v.modelSource,
    storedFailureCode(v),
    v.pauseReason ?? null,
    v.createdAt,
    v.updatedAt,
    v.terminalAt ?? null,
    null, // `recovery_acknowledged_at`: a new run has no closed note.
    v.predecessorRunId ?? null,
    v.taskDigest,
    v.workspaceDigest,
    v.operatorDigest,
    v.authorityDigest,
    v.bindingDigest,
    v.provenanceDigest,
    v.patchByteCount,
    v.modelRequestCount,
    v.recoveryHandle ?? null,
    ...runtimeResultValues(v.result),
    ...snapshotIssueValues(v),
    v.verifiedCommitResult === undefined ? null : JSON.stringify(v.verifiedCommitResult),
    v.draftDelivery === undefined ? null : JSON.stringify(v.draftDelivery),
    null, // Only the draft operation can create its internal verified source receipt.
    ...closingValues(v),
  ];
}

// The columns that close the row: its issue purpose, the concrete gap when the run settled without a
// passing check (#4491), and the stop cause when Keiko's shutdown cancelled it (U-31).
function closingValues(snapshot: CodingRuntimeSnapshot): readonly SnapshotSqlValue[] {
  return [
    snapshot.issueContextBinding === undefined ? "delivery" : "context",
    snapshot.verificationGap ?? null,
    snapshot.stopCause ?? null,
    snapshot.verificationGapDetail ?? null,
    snapshot.noToolsUsed === true ? 1 : null,
  ];
}

function snapshotIssueValues(snapshot: CodingRuntimeSnapshot): readonly SnapshotSqlValue[] {
  return issueBindingValues(snapshot.issueBinding ?? snapshot.issueContextBinding);
}

function issueBindingValues(
  binding: CodingWorkbenchIssueBinding | undefined,
): readonly SnapshotSqlValue[] {
  if (binding === undefined) return [null, null, null, null, null, null, null];
  return [
    binding.repositoryId,
    binding.remoteDigest,
    binding.issueNumber,
    binding.issueIdDigest,
    binding.defaultBaseRef,
    binding.contentRevisionDigest,
    binding.bindingDigest,
  ];
}

function runtimeResultValues(
  result: CodingWorkbenchRuntimeResult | undefined,
): readonly SnapshotSqlValue[] {
  if (result === undefined) return [null, null, null, null, null, null, null, null, null, null];
  return [
    result.status,
    result.exitCode,
    result.output.byteCount,
    result.output.lineCount,
    result.output.sha256,
    Number(result.output.truncated),
    result.error.byteCount,
    result.error.lineCount,
    result.error.sha256,
    Number(result.error.truncated),
  ];
}
function assertInitialSnapshot(snapshot: CodingRuntimeSnapshot): void {
  assertSnapshot(snapshot);
  if (snapshot.rollbackIncomplete !== undefined)
    throw new TypeError("Incomplete restoration requires its own edit receipt");
  if (snapshot.processEnd !== undefined) throw new TypeError("A process end requires an ended run");
  if (snapshot.ciReadiness !== undefined)
    throw new TypeError("CI readiness requires its owning observation operation");
}

function assertSnapshot(v: CodingRuntimeSnapshot): void {
  assertId(v.runId, "runId");
  if (!hasSchemaVersion(v.schemaVersion) || !STATES.has(v.state))
    throw new Error("invalid runtime snapshot state");
  if (!Number.isSafeInteger(v.revision) || v.revision < 0) throw new Error("invalid revision");
  assertIso(v.createdAt, "createdAt");
  assertIso(v.updatedAt, "updatedAt");
  if (v.terminalAt) assertIso(v.terminalAt, "terminalAt");
  if (v.predecessorRunId) assertId(v.predecessorRunId, "predecessorRunId");
  if (v.recoveryHandle) assertId(v.recoveryHandle, "recoveryHandle");
  assertSnapshotBinding(v);
  assertSnapshotCounts(v);
  if (v.result !== undefined) assertRuntimeResult(v.result);
  assertSnapshotIssue(v);
  assertOptionalVerifiedCommit(v);
  assertOptionalDraftDelivery(v);
  assertPauseReason(v);
  assertVerificationGap(v);
  assertStopCause(v);
  assertNoToolsUsed(v);
  assertRecoveryCause(v);
  assertNeverWorked(v);
  assertVerificationGapDetail(v);
}

function assertSnapshotIssue(v: CodingRuntimeSnapshot): void {
  assertIssueBinding(v.issueBinding);
  assertIssueBinding(v.issueContextBinding);
  if (v.issueBinding !== undefined && v.issueContextBinding !== undefined)
    throw new TypeError("Issue context and delivery bindings are mutually exclusive");
}

// A pause reason on any other state would describe a wait the run is not in, and the row would then
// outlive the decision it names. Fails closed here rather than being silently dropped on write, so
// a caller that forgets to clear it is a defect the store reports instead of absorbing.
function assertPauseReason(v: CodingRuntimeSnapshot): void {
  if (v.pauseReason === undefined) return;
  if (!PAUSE_REASONS.has(v.pauseReason)) throw new Error("invalid pauseReason");
  if (v.state !== "paused") throw new Error("pauseReason is only valid while paused");
}

// A gap names why a run ended `verification-not-evidenced`; on any other row it would describe a
// failure the run did not have, so the store refuses it instead of persisting a contradiction.
function assertVerificationGap(v: CodingRuntimeSnapshot): void {
  if (v.verificationGap === undefined) return;
  if (!CODING_WORKBENCH_VERIFICATION_GAPS.includes(v.verificationGap))
    throw new Error("invalid verificationGap");
  if (v.failureCode !== "verification-not-evidenced")
    throw new Error("verificationGap is only valid with verification-not-evidenced");
}

// A detail refines the `check-failed` gap alone; beside any other gap the store refuses it.
function assertVerificationGapDetail(v: CodingRuntimeSnapshot): void {
  if (v.verificationGapDetail === undefined) return;
  if (!CODING_WORKBENCH_VERIFICATION_GAP_DETAILS.includes(v.verificationGapDetail))
    throw new Error("invalid verificationGapDetail");
  if (v.verificationGap !== "check-failed")
    throw new Error("verificationGapDetail is only valid with the check-failed gap");
}

// A stop cause explains a cancellation; on any other row it would describe an ending the run did not
// have, so the store refuses it instead of persisting a contradiction.
function assertNoToolsUsed(v: CodingRuntimeSnapshot): void {
  if (v.noToolsUsed !== undefined && v.state !== "succeeded")
    throw new Error("noToolsUsed is only valid on a succeeded run");
}

function assertStopCause(v: CodingRuntimeSnapshot): void {
  if (v.stopCause === undefined) return;
  if (!CODING_WORKBENCH_STOP_CAUSES.includes(v.stopCause)) throw new Error("invalid stopCause");
  if (v.state !== "cancelled") throw new Error("stopCause is only valid on a cancelled run");
}

function assertRecoveryCause(v: CodingRuntimeSnapshot): void {
  if (v.recoveryCause === undefined) return;
  if (v.state !== "recovery-required" || v.failureCode !== "recovery-required")
    throw new Error("recoveryCause is only valid on a run that requires recovery");
}

// A cancelled run has no failure of its own, so the code beside it can only be the mark.
function assertNeverWorked(v: CodingRuntimeSnapshot): void {
  if (v.neverWorked === undefined) return;
  if (v.state !== "cancelled" || v.failureCode !== undefined)
    throw new Error("neverWorked is only valid on a cancelled run without a failure");
}

function assertOptionalDraftDelivery(snapshot: CodingRuntimeSnapshot): void {
  if (snapshot.draftDelivery !== undefined)
    assertDraftDeliveryForSnapshot(snapshot, snapshot.draftDelivery);
}

function assertOptionalVerifiedCommit(snapshot: CodingRuntimeSnapshot): void {
  if (snapshot.verifiedCommitResult === undefined) return;
  if (!isVerifiedCommitResult(snapshot.verifiedCommitResult))
    throw new TypeError("invalid verified commit result");
  assertVerifiedCommitRuntimeBinding(snapshot, snapshot.verifiedCommitResult);
}

function assertIssueBinding(binding: CodingWorkbenchIssueBinding | undefined): void {
  if (binding === undefined) return;
  if (!validateCodingWorkbenchIssueBinding(binding).ok)
    throw new TypeError("invalid issue binding");
}

function runtimeResult(row: Row): CodingWorkbenchRuntimeResult | undefined {
  if (
    row.result_status === null ||
    row.stdout_byte_count === null ||
    row.stdout_line_count === null ||
    row.stdout_sha256 === null ||
    row.stdout_truncated === null ||
    row.stderr_byte_count === null ||
    row.stderr_line_count === null ||
    row.stderr_sha256 === null ||
    row.stderr_truncated === null
  )
    return undefined;
  return {
    status: row.result_status,
    exitCode: row.exit_code,
    output: {
      byteCount: row.stdout_byte_count,
      lineCount: row.stdout_line_count,
      sha256: row.stdout_sha256,
      truncated: row.stdout_truncated === 1,
    },
    error: {
      byteCount: row.stderr_byte_count,
      lineCount: row.stderr_line_count,
      sha256: row.stderr_sha256,
      truncated: row.stderr_truncated === 1,
    },
  };
}

function assertRuntimeResult(result: CodingWorkbenchRuntimeResult): void {
  if (!["cancelled", "failed", "signalled", "succeeded"].includes(result.status)) {
    throw new Error("invalid runtime result status");
  }
  if (
    result.exitCode !== null &&
    (!Number.isSafeInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255)
  ) {
    throw new Error("invalid runtime exit code");
  }
  assertProcessSummary(result.output);
  assertProcessSummary(result.error);
}

function assertProcessSummary(summary: CodingWorkbenchRuntimeResult["output"]): void {
  if (!DIGEST.test(summary.sha256) || typeof summary.truncated !== "boolean") {
    throw new Error("invalid runtime process summary");
  }
  if (!validSnapshotCount(summary.byteCount, 1_073_741_824)) {
    throw new Error("invalid runtime process byte count");
  }
  if (!validSnapshotCount(summary.lineCount, 1_000_000)) {
    throw new Error("invalid runtime process line count");
  }
}

function validSnapshotCount(value: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function hasSchemaVersion(value: string): boolean {
  return value === "1";
}

function assertSnapshotBinding(v: CodingRuntimeSnapshot): void {
  if (v.workspaceId !== undefined) assertId(v.workspaceId, "workspaceId");
  for (const [name, digest] of Object.entries({
    taskDigest: v.taskDigest,
    workspaceDigest: v.workspaceDigest,
    operatorDigest: v.operatorDigest,
    authorityDigest: v.authorityDigest,
    bindingDigest: v.bindingDigest,
    provenanceDigest: v.provenanceDigest,
  }))
    if (!DIGEST.test(digest)) throw new Error(`invalid ${name}`);
}

function assertSnapshotCounts(v: CodingRuntimeSnapshot): void {
  for (const [name, count, max] of [
    ["patchByteCount", v.patchByteCount, 1_073_741_824],
    ["modelRequestCount", v.modelRequestCount, 1_000_000],
  ] as const)
    if (!Number.isSafeInteger(count) || count < 0 || count > max)
      throw new Error(`invalid ${name}`);
}
function assertTransition(v: CodingRuntimeSnapshotTransition): void {
  if (!STATES.has(v.state)) throw new Error("invalid runtime snapshot state");
  if (!Number.isSafeInteger(v.revision) || v.revision < 0) throw new Error("invalid revision");
  assertIso(v.updatedAt, "updatedAt");
  if (v.terminalAt) assertIso(v.terminalAt, "terminalAt");
  if (v.recoveryHandle) assertId(v.recoveryHandle, "recoveryHandle");
}
function assertId(value: string, name: string): void {
  if (!SAFE_ID.test(value)) throw new Error(`invalid ${name}`);
}
export function assertIso(value: string, name: string): void {
  if (!ISO_UTC.test(value) || Number.isNaN(Date.parse(value))) throw new Error(`invalid ${name}`);
}
function assertLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ROWS)
    throw new Error("invalid list limit");
  return value;
}

/** A stored reason outside the closed set reads as none: the notice is shown only when known. */
function freshReasonFromRow(value: unknown): CodingWorkbenchFreshSessionReason | undefined {
  return CODING_WORKBENCH_FRESH_SESSION_REASONS.find((reason) => reason === value);
}
