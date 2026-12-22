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
  /** A non-consuming check on a lease already claimed by this exact changeset. */
  readonly allowsEffect: (request: CodingRuntimeEditorMutationLeaseRequest) => boolean;
  readonly complete: (
    request: CodingRuntimeEditorMutationLeaseRequest,
    succeeded: boolean,
    failure?: "rollback-incomplete" | EditRefusal,
  ) => boolean;
  /**
   * The human rejected the change in its review, before the commit boundary: the lease settles as
   * that decision, never as a failed mutation of the run (owner decision 2026-09-26, ADR-0124 D6).
   */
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
}

/**
 * The result of waiting for every mutation lease registered against one run to settle:
 *  - "idle-succeeded": no lease is outstanding and there is no outstanding mutation failure.
 *    A typed refusal before claim, the coordinator's own discard of an unclaimed lease and a
 *    human rejection preserve the previous outcome.
 *  - "idle-failed": no lease is outstanding and a mutation or browser review failed. A later
 *    success can clear that failure, except when the previous rollback was incomplete.
 *  - "not-idle": the wait was abandoned (aborted or disposed) while a lease was still
 *    outstanding.
 */
export type CodingRuntimeMutationIdleOutcome = "idle-succeeded" | "idle-failed" | "not-idle";
export type CodingRuntimeMutationOutcome = CodingRuntimeMutationCompletion | "cancelled";

// How the editor route ended a mutation: applied, failed, or rejected in its review.
export interface EditRefusal {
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

function commitOutcome(
  succeeded: boolean,
  failure?: "rollback-incomplete" | EditRefusal,
): CodingRuntimeMutationCompletion {
  if (typeof failure === "object" && failure.refused === "EDIT_ROLLBACK_INCOMPLETE")
    return "rollback-incomplete";
  return failure ?? (succeeded ? "succeeded" : "failed");
}

export interface CodingRuntimeEditorMutationLeaseCoordinator {
  readonly lease: CodingRuntimeEditorMutationLeasePort;
  readonly register: (registration: CodingRuntimeEditorMutationLeaseRegistration) => boolean;
  /**
   * Abandons a lease that this coordinator's OWN caller (codingToolReadEditPorts.ts) registered
   * at prepare time but never carried to the editor route -- e.g. NO_ACTIVE_SESSION (no live
   * Workbench bridge within the bounded wait) or WORKSPACE_ACCESS_LOST. Because the true commit
   * boundary is `lease.claim()` (called from agentRoutes.ts's applyChangeset, immediately before
   * the tree is touched), a lease discarded here is UNCLAIMED by construction on every production
   * path today, so it never marks the run's mutation outcome failed: a refusal that never touched
   * the tree must not fail an otherwise successful turn (epic #3384 cascade -- a refused edit used
   * to fail the whole run with "pending-mutations-unsettled" even though nothing was pending or
   * attempted). This is intentionally distinct from `lease.discard` (the general port capability
   * every attached lease port exposes to ITS OWN caller), whose existing contract of marking the
   * outcome failed on discard is unchanged.
   */
  readonly discard: (request: CodingRuntimeEditorMutationLeaseRequest) => boolean;
  readonly revokeRun: (runId: string) => boolean;
  readonly waitForIdle: (signal: AbortSignal) => Promise<CodingRuntimeMutationIdleOutcome>;
  /** Capture before dispatch: only this exact lease's terminal effect can complete the tool. */
  readonly waitForMutation: (
    request: CodingRuntimeEditorMutationLeaseRequest,
    signal: AbortSignal,
  ) => Promise<CodingRuntimeMutationOutcome>;
  readonly dispose: () => void;
}

export interface CodingRuntimeEditorMutationLeaseCoordinatorDeps {
  readonly invocationRegistry: Pick<CodingToolInvocationRegistry, "revokeRun">;
  readonly cancelPendingByAuthorityRun: (runId: string) => number;
}

export function createCodingRuntimeEditorMutationLeaseBroker(): CodingRuntimeEditorMutationLeaseBroker {
  const ports = new Set<CodingRuntimeEditorMutationLeasePort>();
  let disposed = false;
  return {
    matches: (request): boolean => uniqueMatchingPort(ports, request, disposed) !== undefined,
    requiresReview: (request): boolean | undefined => reviewRequirement(ports, request, disposed),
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
  readonly waiters: Set<(outcome: CodingRuntimeMutationOutcome) => void>;
  claimed: boolean;
}

interface IdleWaiter {
  readonly resolve: (result: CodingRuntimeMutationIdleOutcome) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

interface MutationOutcome {
  latestSucceeded: boolean | undefined;
  rollbackIncomplete?: boolean;
}

function reviewRequirement(
  ports: ReadonlySet<CodingRuntimeEditorMutationLeasePort>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): boolean | undefined {
  const port = uniqueMatchingPort(ports, request, disposed);
  if (port === undefined) return undefined;
  try {
    return port.requiresReview(request);
  } catch {
    return undefined;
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
  try {
    return port[method](request);
  } catch {
    return false;
  }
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
  try {
    if (completion === "rejected") return port.reject(request);
    if (typeof completion === "object" || completion === "rollback-incomplete")
      return port.complete(request, false, completion);
    return port.complete(request, completion === "succeeded");
  } catch {
    return false;
  }
}

function discardMatchingPort(
  ports: ReadonlySet<CodingRuntimeEditorMutationLeasePort>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): boolean {
  const port = uniqueMatchingPort(ports, request, disposed);
  if (port === undefined) return false;
  try {
    return port.discard(request);
  } catch {
    return false;
  }
}

function uniqueMatchingPort(
  ports: ReadonlySet<CodingRuntimeEditorMutationLeasePort>,
  request: CodingRuntimeEditorMutationLeaseRequest,
  disposed: boolean,
): CodingRuntimeEditorMutationLeasePort | undefined {
  if (disposed) return undefined;
  let matched: CodingRuntimeEditorMutationLeasePort | undefined;
  try {
    for (const port of ports) {
      if (!port.matches(request)) continue;
      if (matched !== undefined) return undefined;
      matched = port;
    }
  } catch {
    return undefined;
  }
  return matched;
}

export function createCodingRuntimeEditorMutationLeaseCoordinator(
  deps: CodingRuntimeEditorMutationLeaseCoordinatorDeps,
): CodingRuntimeEditorMutationLeaseCoordinator {
  const records = new Map<string, LeaseRecord>();
  const revokedRuns = new Set<string>();
  const idleWaiters = new Set<IdleWaiter>();
  const outcome: MutationOutcome = { latestSucceeded: undefined };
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
    discard: (request): boolean =>
      discardUnclaimedLease(records, idleWaiters, outcome, request, disposed),
    revokeRun: (runId): boolean =>
      revokeRun(deps, records, revokedRuns, idleWaiters, outcome, runId, disposed),
    waitForIdle: (signal): Promise<CodingRuntimeMutationIdleOutcome> =>
      waitForIdle(records, idleWaiters, outcome, signal, disposed),
    waitForMutation: (request, signal): Promise<CodingRuntimeMutationOutcome> =>
      waitForMutation(deps, records, idleWaiters, outcome, locate(request), signal),
    dispose: (): void => {
      disposed = true;
      for (const record of records.values()) settleMutation(record, "cancelled");
      records.clear();
      settleIdleWaiters(idleWaiters, "not-idle");
    },
  };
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
  records.set(key, {
    key,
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
    waiters: new Set(),
    claimed: false,
  });
  return true;
}

function claimedAndLive(record: LeaseRecord | undefined, outcome: MutationOutcome): boolean {
  return record?.claimed === true && liveMutation(record, outcome);
}

function liveMutation(record: LeaseRecord, outcome: MutationOutcome): boolean {
  try {
    return !outcome.rollbackIncomplete && record.mutationGuard();
  } catch {
    return false;
  }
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
    return true;
  }
  records.delete(record.key);
  // Authority expired before the claim. This attempt never wrote to the tree.
  settleMutation(record, { refused: "EDIT_LEASE_REFUSED" });
  settleIfIdle(records, idleWaiters, outcome);
  return false;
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
  if (settled === "rollback-incomplete") outcome.rollbackIncomplete = true;
  if (settled !== "rejected" && (typeof settled !== "object" || record.claimed))
    outcome.latestSucceeded = !outcome.rollbackIncomplete && settled === "succeeded";
  settleMutation(record, settled);
  settleIfIdle(records, idleWaiters, outcome);
  return true;
}

// Only a claimed lease was applied; a rejection counts as the human's decision only while nothing
// was claimed, i.e. before the commit boundary.
function settledMutationOutcome(
  completion: CodingRuntimeMutationCompletion,
  claimed: boolean,
): CodingRuntimeMutationOutcome {
  if (typeof completion === "object") return completion;
  if (completion === "succeeded" || completion === "rollback-incomplete")
    return claimed ? completion : "failed";
  return completion === "rejected" && !claimed ? "rejected" : "failed";
}

// See the `discard` doc comment on `CodingRuntimeEditorMutationLeaseCoordinator`: this is the
// coordinator's OWN discard, reached only when codingToolReadEditPorts.ts abandons a lease it
// registered at prepare time but never carried past the bounded editor-session wait. On every
// production path today `record.claimed` is false here -- `claim()` only flips it true at the
// true commit boundary in agentRoutes.ts's applyChangeset, immediately before the tree is
// touched -- so this discard leaves `outcome.latestSucceeded` exactly as it was: a refusal that
// never reached that boundary must not fail an otherwise successful turn. A CLAIMED record
// reaching this path (no caller produces one today; kept for defense-in-depth) still marks the
// outcome failed, because an abandoned CLAIMED mutation is a real, unresolved change to the tree.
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
): Promise<CodingRuntimeMutationOutcome> {
  if (record === undefined) return Promise.resolve("failed");
  if (signal.aborted) {
    cancelUnclaimedMutation(deps, records, idleWaiters, outcome, record);
    return Promise.resolve("cancelled");
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      record.waiters.delete(onComplete);
      cancelUnclaimedMutation(deps, records, idleWaiters, outcome, record);
      resolve("cancelled");
    };
    const onComplete = (result: CodingRuntimeMutationOutcome): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted ? "cancelled" : result);
    };
    record.waiters.add(onComplete);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Settling the lease is not enough: the editor action for this run may ALREADY sit in the agent
// registry's bounded queue, where only a browser result or the review timeout removes it. Leaving it
// there blocks every later mutating action for the session with `MUTATION_IN_FLIGHT` until that
// timeout elapses -- a cancelled edit silently costing the run its remaining edits. `revokeRun` has
// always evicted the run's queued actions; this path must do the same.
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
  deps.cancelPendingByAuthorityRun(record.authorityRef.runId);
}

function settleMutation(record: LeaseRecord, outcome: CodingRuntimeMutationOutcome): void {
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
