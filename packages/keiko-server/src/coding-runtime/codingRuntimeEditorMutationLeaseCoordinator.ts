import { approvalRequestIsLive, bindApprovalRequest } from "./approvalRequest.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { describeError, emitServerDiagnostic } from "../diagnostics-log.js";
import type {
  EditorAgentConflictCode,
  EditorAgentFailureCode,
} from "@oscharko-dev/keiko-contracts";
import type { CodingSafeActivityEditRefusalReason } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import {
  matchesEditIdentity,
  type EditIdentity,
  type RegisteredEditIdentity,
} from "./runtimeEditIdentity.js";
import { isProjectedWorkspaceId } from "./runtimeAuthorityProjection.js";

import type { CodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";

const MAX_LIVE_LEASES = 64;
const MAX_ACTIVE_LEASE_PORTS = 64;

export type CodingRuntimeEditorMutationLeaseRequest = EditIdentity;

export interface CodingRuntimeEditorMutationLeasePort {
  readonly matches: (request: CodingRuntimeEditorMutationLeaseRequest) => boolean;
  readonly requiresReview: (
    request: CodingRuntimeEditorMutationLeaseRequest,
  ) => boolean | undefined;
  readonly claim: (request: CodingRuntimeEditorMutationLeaseRequest) => boolean;
  /** The exact lifetime a retry can wait on. Missing or ambiguous owners cannot retry. */
  readonly claimedSignal?: (
    request: CodingRuntimeEditorMutationLeaseRequest,
  ) => AbortSignal | undefined;
  /** A non-consuming check on a lease already claimed by this exact changeset. */
  readonly allowsEffect: (request: CodingRuntimeEditorMutationLeaseRequest) => boolean;
  readonly complete: (
    request: CodingRuntimeEditorMutationLeaseRequest,
    succeeded: boolean,
    failure?: "rollback-incomplete" | EditRefusal,
  ) => boolean;
  // Rejecting a review before claim records the person's decision. It does not fail the run's
  // mutation (owner decision 2026-09-26, ADR-0124 D6).
  readonly reject: (request: CodingRuntimeEditorMutationLeaseRequest) => boolean;
  readonly discard: (request: CodingRuntimeEditorMutationLeaseRequest) => boolean;
}

export interface CodingRuntimeEditorMutationLeaseBroker extends CodingRuntimeEditorMutationLeasePort {
  readonly attach: (port: CodingRuntimeEditorMutationLeasePort) => (() => void) | undefined;
  readonly dispose: () => void;
}

export interface CodingRuntimeEditorMutationLeaseRegistration extends RegisteredEditIdentity {
  readonly requiresReview: boolean;
  readonly mutationGuard: () => boolean;
  /** A successful claim ends the human decision, even while the write is still pending. */
  readonly onReviewClaimed?: (() => void) | undefined;
}

/**
 * The result of waiting for every mutation lease registered against one run to settle:
 *  - "idle-succeeded": no lease is outstanding and there is no outstanding mutation failure.
 *    A typed refusal before claim, the coordinator's own discard of an unclaimed lease and a
 *    human rejection or a confirmed no-write or rollback preserve the previous outcome.
 *  - "idle-failed": no lease is outstanding and a mutation or browser review failed. A later
 *    success can clear that failure, except when the previous rollback was incomplete.
 *  - "not-idle": the wait was abandoned (aborted or disposed) while a lease was still
 *    outstanding.
 */
export type CodingRuntimeMutationIdleOutcome = "idle-succeeded" | "idle-failed" | "not-idle";
export type CodingRuntimeMutationOutcome = CodingRuntimeMutationCompletion | "cancelled";

// The private cause follows this exact lease, including a failed write after approval.
export interface EditRefusal {
  /** The change review ran out of time undecided; nothing was applied. */
  readonly reviewExpired?: true;
  /** A previous attempt left known bytes and a retry stopped during fresh admission. */
  readonly retryDeclined?: true;
  /** The writer's failed sharing probe. Live UI only, never Activity Log evidence. */
  readonly windowsSharingPath?: string;
  readonly affectedRelativePath?: string;
  readonly refused:
    | EditorAgentConflictCode
    | EditorAgentFailureCode
    | Exclude<
        Extract<CodingSafeActivityEditRefusalReason, `EDIT_${string}`>,
        "EDIT_MUTATION_FAILED"
      >;
}

export type CodingRuntimeMutationCompletion =
  "succeeded" | "failed" | "rejected" | "rollback-incomplete" | EditRefusal;

function isIncompleteMutation(outcome: CodingRuntimeMutationOutcome): boolean {
  return (
    outcome === "rollback-incomplete" ||
    (typeof outcome === "object" && outcome.refused === "EDIT_ROLLBACK_INCOMPLETE")
  );
}

function commitOutcome(
  succeeded: boolean,
  failure?: "rollback-incomplete" | EditRefusal,
): CodingRuntimeMutationCompletion {
  if (
    typeof failure === "object" &&
    isIncompleteMutation(failure) &&
    failure.affectedRelativePath === undefined
  )
    return "rollback-incomplete";
  return failure ?? (succeeded ? "succeeded" : "failed");
}

export interface CodingRuntimeEditorMutationLeaseCoordinator {
  readonly lease: CodingRuntimeEditorMutationLeasePort;
  readonly register: (registration: CodingRuntimeEditorMutationLeaseRegistration) => boolean;
  /**
   * Abandon a prepared lease. A lost browser reply can follow an actual submission.
   * In that case evict only its own still-pending review. A claimed write already has
   * an owner and will report its own result, as will any previous settlement.
   */
  readonly discard: (
    request: CodingRuntimeEditorMutationLeaseRequest,
    phase?: "submitted",
  ) => boolean;
  readonly revokeRun: (runId: string) => boolean;
  readonly waitForIdle: (signal: AbortSignal) => Promise<CodingRuntimeMutationIdleOutcome>;
  /** Capture before dispatch: only this exact lease's terminal effect can complete the tool. */
  readonly waitForMutation: (
    request: CodingRuntimeEditorMutationLeaseRequest,
    signal: AbortSignal,
    // The effect owner needs the final receipt even when the caller stopped waiting.
    waitFor?: "effect",
  ) => Promise<CodingRuntimeMutationOutcome>;
  readonly dispose: () => void;
}

export interface CodingRuntimeEditorMutationLeaseCoordinatorDeps {
  /** The synchronous editor transaction records incomplete restoration before answering. */
  readonly recordRollbackIncomplete?: (runId: string) => void;
  readonly invocationRegistry: Pick<CodingToolInvocationRegistry, "revokeRun">;
  readonly cancelPendingByAuthorityRun: (
    runId: string,
    only?: Pick<EditIdentity, "actionId" | "sessionId" | "idempotencyKey">,
  ) => number;
}

export function createCodingRuntimeEditorMutationLeaseBroker(): CodingRuntimeEditorMutationLeaseBroker {
  const ports = new Set<CodingRuntimeEditorMutationLeasePort>();
  let disposed = false;
  return {
    matches: (request): boolean => uniqueMatchingPort(ports, request, disposed) !== undefined,
    requiresReview: (request): boolean | undefined => reviewRequirement(ports, request, disposed),
    claimedSignal: (request) =>
      guardedLease(request, "effect", undefined, () =>
        uniqueMatchingPort(ports, request, disposed)?.claimedSignal?.(request),
      ),
    claim: (request): boolean => checkMatchingPort(ports, request, disposed, "claim"),
    allowsEffect: (request): boolean => checkMatchingPort(ports, request, disposed, "allowsEffect"),
    complete: (request, succeeded, failure): boolean =>
      completeMatchingPort(ports, request, commitOutcome(succeeded, failure), disposed),
    reject: (request): boolean => completeMatchingPort(ports, request, "rejected", disposed),
    discard: (request): boolean => discardMatchingPort(ports, request, disposed),
    attach: (port): (() => void) | undefined => {
      if (disposed || ports.size >= MAX_ACTIVE_LEASE_PORTS || ports.has(port)) return undefined;
      ports.add(port);
      let attached = true;
      return (): void => {
        if (!attached) return;
        attached = false;
        ports.delete(port);
      };
    },
    dispose: (): void => {
      disposed = true;
      ports.clear();
    },
  };
}

interface LeaseRecord extends CodingRuntimeEditorMutationLeaseRegistration {
  readonly key: string;
  readonly lifetime: AbortController;
  readonly waiters: Set<(outcome: CodingRuntimeMutationOutcome) => void>;
  claimed: boolean;
}

interface IdleWaiter {
  readonly resolve: (result: CodingRuntimeMutationIdleOutcome) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

interface MutationOutcome {
  readonly recordRollbackIncomplete?: ((runId: string) => void) | undefined;
  latestSucceeded: boolean | undefined;
  rollbackIncomplete?: boolean;
}

function initialMutationOutcome({
  recordRollbackIncomplete,
}: CodingRuntimeEditorMutationLeaseCoordinatorDeps): MutationOutcome {
  return { latestSucceeded: undefined, recordRollbackIncomplete };
}

function reviewRequirement(
  ports: ReadonlySet<CodingRuntimeEditorMutationLeasePort>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): boolean | undefined {
  const port = uniqueMatchingPort(ports, request, disposed);
  if (port === undefined) return undefined;
  return guardedLease(request, "requiresReview", undefined, () => port.requiresReview(request));
}

// Literal sources keep these closed stages identifiable in a redacted support report.
const LEASE_SOURCES = {
  guard: { source: "coding-runtime.edit-lease.guard" },
  matches: { source: "coding-runtime.edit-lease.matches" },
  requiresReview: { source: "coding-runtime.edit-lease.requiresReview" },
  claim: { source: "coding-runtime.edit-lease.claim" },
  effect: { source: "coding-runtime.edit-lease.effect" },
  complete: { source: "coding-runtime.edit-lease.complete" },
  reject: { source: "coding-runtime.edit-lease.reject" },
  discard: { source: "coding-runtime.edit-lease.discard" },
} as const;

function guardedLease<T>(
  request: Pick<EditIdentity, "runId">,
  stage: keyof typeof LEASE_SOURCES,
  denied: T,
  perform: () => T,
): T {
  let runId: string | undefined;
  try {
    runId = request.runId;
    return perform();
  } catch (error) {
    const { errorClass, frames, causeChain } = describeError(error);
    emitServerDiagnostic(undefined, {
      correlationId: correlationIdOrUnknown(runId),
      timestamp: new Date().toISOString(),
      operation: "coding-runtime.edit-lease",
      source: LEASE_SOURCES[stage].source,
      errorClass,
      frames,
      causeChain,
      message: "server-operation-failed",
    });
    return denied;
  }
}

function checkMatchingPort(
  ports: ReadonlySet<CodingRuntimeEditorMutationLeasePort>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
  method: "claim" | "allowsEffect",
): boolean {
  const port = uniqueMatchingPort(ports, request, disposed);
  if (port === undefined) return false;
  return guardedLease(request, method === "claim" ? "claim" : "effect", false, () =>
    port[method](request),
  );
}

// Settling a lease is one operation whichever way it ended, so a rejection takes the same path to
// the matching port as a completion.
function completeMatchingPort(
  ports: ReadonlySet<CodingRuntimeEditorMutationLeasePort>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  completion: CodingRuntimeMutationCompletion,
  disposed: boolean,
): boolean {
  const port = uniqueMatchingPort(ports, request, disposed);
  if (port === undefined) return false;
  return guardedLease(request, completion === "rejected" ? "reject" : "complete", false, () => {
    if (completion === "rejected") return port.reject(request);
    if (typeof completion === "object" || completion === "rollback-incomplete")
      return port.complete(request, false, completion);
    return port.complete(request, completion === "succeeded");
  });
}

function discardMatchingPort(
  ports: ReadonlySet<CodingRuntimeEditorMutationLeasePort>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): boolean {
  const port = uniqueMatchingPort(ports, request, disposed);
  if (port === undefined) return false;
  return guardedLease(request, "discard", false, () => port.discard(request));
}

function uniqueMatchingPort(
  ports: ReadonlySet<CodingRuntimeEditorMutationLeasePort>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): CodingRuntimeEditorMutationLeasePort | undefined {
  if (disposed) return undefined;
  return guardedLease(request, "matches", undefined, () => {
    let matched: CodingRuntimeEditorMutationLeasePort | undefined;
    for (const port of ports) {
      if (!port.matches(request)) continue;
      if (matched !== undefined) return undefined;
      matched = port;
    }
    return matched;
  });
}

function claimedLifetime(record: LeaseRecord | undefined): AbortSignal | undefined {
  return record?.claimed ? record.lifetime.signal : undefined;
}

export function createCodingRuntimeEditorMutationLeaseCoordinator(
  deps: CodingRuntimeEditorMutationLeaseCoordinatorDeps,
): CodingRuntimeEditorMutationLeaseCoordinator {
  const records = new Map<string, LeaseRecord>();
  const revokedRuns = new Set<string>();
  const idleWaiters = new Set<IdleWaiter>();
  const outcome: MutationOutcome = initialMutationOutcome(deps);
  let disposed = false;
  const settle = (
    request: CodingRuntimeEditorMutationLeaseRequest,
    completion: CodingRuntimeMutationCompletion,
  ): boolean => completeRecord(records, idleWaiters, outcome, request, completion, disposed);
  const locate = (request: CodingRuntimeEditorMutationLeaseRequest): LeaseRecord | undefined =>
    findRecord(records, request, disposed);
  const lease: CodingRuntimeEditorMutationLeasePort = {
    matches: (request): boolean => locate(request) !== undefined,
    requiresReview: (request): boolean | undefined => locate(request)?.requiresReview,
    claimedSignal: (request): AbortSignal | undefined => claimedLifetime(locate(request)),
    claim: (request): boolean => claimRecord(records, idleWaiters, outcome, request, disposed),
    allowsEffect: (request): boolean => claimedAndLive(locate(request), outcome),
    complete: (request, succeeded, failure): boolean =>
      settle(request, commitOutcome(succeeded, failure)),
    reject: (request): boolean => settle(request, "rejected"),
    discard: (request): boolean => settle(request, "failed"),
  };
  return {
    lease,
    register: (registration): boolean =>
      !outcome.rollbackIncomplete && registerRecord(records, revokedRuns, registration, disposed),
    discard: (request, phase): boolean => {
      if (phase === "submitted" && locate(request)?.claimed) return false;
      const discarded = discardUnclaimedLease(records, idleWaiters, outcome, request, disposed);
      if (discarded && phase === "submitted")
        deps.cancelPendingByAuthorityRun(request.authorityRef.runId, request);
      return discarded;
    },
    revokeRun: (runId): boolean =>
      revokeRun(deps, records, revokedRuns, idleWaiters, outcome, runId, disposed),
    waitForIdle: (signal): Promise<CodingRuntimeMutationIdleOutcome> =>
      waitForIdle(records, idleWaiters, outcome, signal, disposed),
    waitForMutation: (request, signal, waitFor): Promise<CodingRuntimeMutationOutcome> =>
      waitForMutation(deps, records, idleWaiters, outcome, locate(request), signal, waitFor),
    dispose: (): void => {
      disposed = true;
      withdrawReviews(deps, records);
      settleIdleWaiters(idleWaiters, "not-idle");
    },
  };
}

function withdrawReviews(
  deps: CodingRuntimeEditorMutationLeaseCoordinatorDeps,
  records: Map<string, LeaseRecord>,
): void {
  for (const record of records.values()) {
    settleMutation(record, "cancelled");
    deps.cancelPendingByAuthorityRun(record.runId, record);
  }
  records.clear();
}

function registerRecord(
  records: Map<string, LeaseRecord>,
  revokedRuns: ReadonlySet<string>,
  registration: CodingRuntimeEditorMutationLeaseRegistration,
  disposed: boolean,
): boolean {
  const key = recordKey(registration);
  if (
    disposed ||
    revokedRuns.has(registration.authorityRef.runId) ||
    records.size >= MAX_LIVE_LEASES ||
    records.has(key) ||
    !validRegistration(registration)
  ) {
    return false;
  }
  const record: LeaseRecord = {
    key,
    lifetime: new AbortController(),
    authorityRef: { ...registration.authorityRef },
    runId: registration.runId,
    envelopeDigest: registration.envelopeDigest,
    sessionId: registration.sessionId,
    workspaceId: registration.workspaceId,
    workspaceRootDigest: registration.workspaceRootDigest,
    actionId: registration.actionId,
    idempotencyKey: registration.idempotencyKey,
    requiresReview: registration.requiresReview,
    mutationGuard: registration.mutationGuard,
    onReviewClaimed: registration.onReviewClaimed,
    waiters: new Set(),
    claimed: false,
  };
  bindApprovalRequest(record, record.lifetime.signal);
  records.set(key, record);
  return true;
}

function claimedAndLive(record: LeaseRecord | undefined, outcome: MutationOutcome): boolean {
  return record?.claimed === true && liveMutation(record, outcome);
}

function liveMutation(record: LeaseRecord, outcome: MutationOutcome): boolean {
  return (
    !outcome.rollbackIncomplete &&
    approvalRequestIsLive(record) &&
    guardedLease(record, "guard", false, () => record.mutationGuard())
  );
}

function claimRecord(
  records: Map<string, LeaseRecord>,
  idleWaiters: Set<IdleWaiter>,
  outcome: MutationOutcome,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): boolean {
  const record = findRecord(records, request, disposed);
  if (record === undefined || record.claimed) return false;
  if (liveMutation(record, outcome)) {
    record.claimed = true;
    if (record.requiresReview && record.onReviewClaimed)
      guardedLease(record, "claim", undefined, record.onReviewClaimed);
    return true;
  }
  records.delete(record.key);
  // Authority expired before the claim. This attempt never wrote to the tree.
  settleMutation(record, { refused: "EDIT_LEASE_REFUSED" });
  settleIfIdle(records, idleWaiters, outcome);
  return false;
}

// Only the owner of the synchronous write can attest that it changed nothing or fully restored
// the previous contents. A missing receipt is still a failure, even after a previous clean attempt.
function unchangedAfterWrite(answer: EditRefusal): boolean {
  return (
    answer.retryDeclined === true ||
    answer.refused === "EDIT_WRITE_NOT_APPLIED" ||
    answer.refused === "EDIT_WRITE_ROLLED_BACK" ||
    answer.refused === "EDIT_CANCELLED_ROLLED_BACK" ||
    answer.refused === "EDIT_LEASE_ROLLED_BACK" ||
    answer.refused === "EDIT_LEASE_REFUSED" ||
    answer.refused === "CANCELLED"
  );
}

function preservesMutationOutcome(
  settled: CodingRuntimeMutationOutcome,
  claimed: boolean,
): boolean {
  return (
    settled === "rejected" ||
    (typeof settled === "object" && (!claimed || unchangedAfterWrite(settled)))
  );
}

function completeRecord(
  records: Map<string, LeaseRecord>,
  idleWaiters: Set<IdleWaiter>,
  outcome: MutationOutcome,
  request: CodingRuntimeEditorMutationLeaseRequest,
  completion: CodingRuntimeMutationCompletion,
  disposed: boolean,
): boolean {
  const record = findRecord(records, request, disposed);
  if (record === undefined || !records.delete(record.key)) return false;
  const settled = settledMutationOutcome(completion, record.claimed);
  // A change the human rejected in its review never reached the tree, so it is no failed mutation
  // of the run: a run whose last edit was rejected must still be able to succeed.
  // An unrelated in-flight success cannot prove that the earlier tree was restored.
  const incomplete = isIncompleteMutation(settled);
  if (incomplete) outcome.rollbackIncomplete = true;
  if (!preservesMutationOutcome(settled, record.claimed))
    outcome.latestSucceeded = !outcome.rollbackIncomplete && settled === "succeeded";
  settleMutation(record, settled);
  settleIfIdle(records, idleWaiters, outcome);
  // No await between the write and this record. A delayed HTTP reply must not race
  // the terminal status that the window reads before closing its live subscription.
  if (incomplete) outcome.recordRollbackIncomplete?.(record.runId);
  return true;
}

// Only a claimed lease was applied; a rejection counts as the human's decision only while nothing
// was claimed, i.e. before the commit boundary.
function settledMutationOutcome(
  completion: CodingRuntimeMutationCompletion,
  claimed: boolean,
): CodingRuntimeMutationOutcome {
  if (typeof completion === "object")
    return isIncompleteMutation(completion) && !claimed ? "failed" : completion;
  if (completion === "succeeded" || completion === "rollback-incomplete")
    return claimed ? completion : "failed";
  return completion === "rejected" && !claimed ? "rejected" : "failed";
}

// A preclaim refusal cannot change the run's previous mutation outcome. Explicit
// abandonment of a claimed effect still signals an unresolved workspace change.
function discardUnclaimedLease(
  records: Map<string, LeaseRecord>,
  idleWaiters: Set<IdleWaiter>,
  outcome: MutationOutcome,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): boolean {
  const record = findRecord(records, request, disposed);
  if (record === undefined || !records.delete(record.key)) return false;
  settleMutation(record, "failed");
  if (record.claimed) outcome.latestSucceeded = false;
  settleIfIdle(records, idleWaiters, outcome);
  return true;
}

function revokeRun(
  deps: CodingRuntimeEditorMutationLeaseCoordinatorDeps,
  records: Map<string, LeaseRecord>,
  revokedRuns: Set<string>,
  idleWaiters: Set<IdleWaiter>,
  outcome: MutationOutcome,
  runId: string,
  disposed: boolean,
): boolean {
  if (disposed || revokedRuns.has(runId)) return false;
  revokedRuns.add(runId);
  deps.invocationRegistry.revokeRun(runId);
  for (const [key, record] of records) {
    if (record.authorityRef.runId === runId) {
      records.delete(key);
      settleMutation(record, "cancelled");
    }
  }
  outcome.latestSucceeded = false;
  settleIfIdle(records, idleWaiters, outcome);
  deps.cancelPendingByAuthorityRun(runId);
  return true;
}

function waitForMutation(
  deps: CodingRuntimeEditorMutationLeaseCoordinatorDeps,
  records: Map<string, LeaseRecord>,
  idleWaiters: Set<IdleWaiter>,
  outcome: MutationOutcome,
  record: LeaseRecord | undefined,
  signal: AbortSignal,
  waitFor?: "effect",
): Promise<CodingRuntimeMutationOutcome> {
  if (record === undefined) return Promise.resolve("failed");
  if (signal.aborted) {
    cancelUnclaimedMutation(deps, records, idleWaiters, outcome, record);
    return Promise.resolve("cancelled");
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      if (waitFor === "effect" && record.claimed) {
        // Wake a waiting replacement, retaining the owner's final receipt even on Stop.
        record.lifetime.abort();
        return;
      }
      record.waiters.delete(onComplete);
      cancelUnclaimedMutation(deps, records, idleWaiters, outcome, record);
      resolve("cancelled");
    };
    const onComplete = (result: CodingRuntimeMutationOutcome): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted && waitFor !== "effect" ? "cancelled" : result);
    };
    record.waiters.add(onComplete);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Withdraw only the review that owned this lease. Another edit may already
// be waiting in the same window when the old call receives its late reply.
function cancelUnclaimedMutation(
  deps: CodingRuntimeEditorMutationLeaseCoordinatorDeps,
  records: Map<string, LeaseRecord>,
  idleWaiters: Set<IdleWaiter>,
  outcome: MutationOutcome,
  record: LeaseRecord,
): void {
  if (record.claimed || records.get(record.key) !== record) return;
  records.delete(record.key);
  settleMutation(record, "cancelled");
  settleIfIdle(records, idleWaiters, outcome);
  deps.cancelPendingByAuthorityRun(record.authorityRef.runId, record);
}

function settleMutation(record: LeaseRecord, outcome: CodingRuntimeMutationOutcome): void {
  record.lifetime.abort();
  for (const waiter of record.waiters) waiter(outcome);
  record.waiters.clear();
}

function waitForIdle(
  records: ReadonlyMap<string, LeaseRecord>,
  waiters: Set<IdleWaiter>,
  outcome: MutationOutcome,
  signal: AbortSignal,
  disposed: boolean,
): Promise<CodingRuntimeMutationIdleOutcome> {
  if (disposed || signal.aborted) return Promise.resolve("not-idle");
  if (records.size === 0) return Promise.resolve(idleOutcome(outcome));
  return new Promise((resolve) => {
    const waiter: IdleWaiter = {
      resolve,
      signal,
      onAbort: (): void => {
        settleIdleWaiter(waiters, waiter, "not-idle");
      },
    };
    waiters.add(waiter);
    signal.addEventListener("abort", waiter.onAbort, { once: true });
  });
}

function idleOutcome(outcome: MutationOutcome): CodingRuntimeMutationIdleOutcome {
  return outcome.latestSucceeded === false ? "idle-failed" : "idle-succeeded";
}

function settleIfIdle(
  records: ReadonlyMap<string, LeaseRecord>,
  waiters: Set<IdleWaiter>,
  outcome: MutationOutcome,
): void {
  if (records.size === 0) settleIdleWaiters(waiters, idleOutcome(outcome));
}

function settleIdleWaiters(
  waiters: Set<IdleWaiter>,
  result: CodingRuntimeMutationIdleOutcome,
): void {
  // Snapshot before iterating: settling a waiter may synchronously register a NEW waiter, which
  // must wait for the next settle pass instead of running inside this one.
  const snapshot = Array.from(waiters);
  for (const waiter of snapshot) settleIdleWaiter(waiters, waiter, result);
}

function settleIdleWaiter(
  waiters: Set<IdleWaiter>,
  waiter: IdleWaiter,
  result: CodingRuntimeMutationIdleOutcome,
): void {
  if (!waiters.delete(waiter)) return;
  waiter.signal.removeEventListener("abort", waiter.onAbort);
  waiter.resolve(result);
}

function findRecord(
  records: ReadonlyMap<string, LeaseRecord>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): LeaseRecord | undefined {
  if (disposed) return undefined;
  const record = records.get(recordKey(request));
  return record !== undefined && matchesEditIdentity(record, request) ? record : undefined;
}

function recordKey(request: EditIdentity): string {
  return `${request.authorityRef.runId}\u0000${request.actionId}\u0000${request.idempotencyKey}`;
}

function validRegistration(registration: CodingRuntimeEditorMutationLeaseRegistration): boolean {
  return (
    registration.authorityRef.runId.length > 0 &&
    /^[a-f0-9]{64}$/u.test(registration.authorityRef.envelopeDigest) &&
    matchesEditIdentity(registration, registration) &&
    registration.sessionId.length > 0 &&
    isProjectedWorkspaceId(registration.workspaceId) &&
    /^[a-f0-9]{64}$/u.test(registration.workspaceRootDigest) &&
    registration.actionId.length > 0 &&
    registration.idempotencyKey.length > 0
  );
}
