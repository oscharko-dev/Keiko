// Startup reconciliation for managed task workspaces (Issue #447, Epic #443).
//
// This turns the durable WorkspaceInstance store (#445) and the active pointer (#446) into trustworthy
// OPERATIONAL state after restarts, partial failures, external filesystem changes, or git worktree
// drift. For each persisted instance it gathers content-free FACTS by IO — realpath containment of the
// persisted path inside the managed root (a persisted path is NEVER trusted without realpath
// verification, SC), the `.git` linked-worktree pointer state + its content-free identity, the task
// branch presence and the worktree HEAD via the narrow #445 worktree adapter, and the lock liveness —
// then defers ALL the decision logic to the pure #444/#447 contract classifier. The classification is
// persisted within LEGAL lifecycle transitions (an operational workspace whose disk state is no longer
// trustworthy is flagged `recovery-required`, never silently dropped, AC2), and one content-free
// evidence document is appended per instance.
//
// It REUSES the existing subsystems and adds none: containment is delegated to the same
// managed-root/keiko-workspace helper provisioning uses, git inspection runs through the SAME narrow
// keiko-tools worktree adapter (no `git status`, no allowlist widening), and the durable home is the
// SAME store. Restoration of the last active workspace is conservative — it never auto-selects among
// ambiguous active workspaces (SC).

import { assertManagedWorkspaceInstance } from "./managed-root.js";
import { existsSync, realpathSync } from "node:fs";
import { detectWorkspaceAt, resolveWithinWorkspace } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { assertContainedRealPathWithinOwnedRoot } from "@oscharko-dev/keiko-workspace/internal/owned-root";
import type {
  GitWorktreeAdapter,
  WorktreeListEntry,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type {
  TaskWorkspaceLifecycleState,
  WorkspaceEventType,
  WorkspaceInstance,
  WorkspaceReconciliationEntry,
  WorkspaceReconciliationFacts,
  WorkspaceReconciliationOutcome,
  WorkspaceReconciliationReport,
} from "@oscharko-dev/keiko-contracts";
import {
  TASK_WORKSPACE_SCHEMA_VERSION,
  classifyWorkspaceReconciliation,
  deriveReconciliationEntry,
  reconciliationHealth,
  reconciliationRequiresRecoveryFlag,
  resolveActiveRestoration,
  validateTaskWorkspaceTransition,
  type WorkspaceRunHoldObservation,
  type WorkspaceRunHoldReason,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { deriveRepositoryId } from "./naming.js";
import { inspectManagedGitdirIdentityOutcome, managedIdentityDriftFor } from "./gitdir-identity.js";
import { lockIsLive, resolveLockTtl } from "./locks.js";
import { workspaceKey } from "./mutex.js";
import { correlationIdOrUnknown } from "../correlation.js";
import {
  logWorkspaceLifecycle,
  logWorkspaceLifecycleFailure,
  recordWorkspaceLifecycle,
  runWithWorkspaceLifecycleFailureLogging,
} from "./activity-log.js";
import { asRepositoryUnreachable, TaskWorkspaceError, WorkspaceRunHoldError } from "./errors.js";
import { buildWorkspaceEvent, WORKSPACE_LIFECYCLE_EVIDENCE_KIND } from "./evidence.js";
import type {
  WorkspaceReconciliationService,
  WorkspaceReconciliationServiceDeps,
  WorkspaceWriteAdmission,
} from "./types.js";

interface ReconcileCtx {
  readonly deps: WorkspaceReconciliationServiceDeps;
  readonly lockTtlMs: number;
  // The triggering operation's correlation id, so the worktree adapter's termination evidence joins
  // the same timeline as every other line of that operation (AGENTS.md §8). It lives on the CTX, not
  // in each helper's signature: the ctx is already threaded everywhere the adapter is built, so this
  // needed no new parameter on any private function (PR #3355 review, P2).
  readonly correlationId: string;
  // Present only when a detached operation was spawned by another operation, such as startup
  // reconciliation spawned by server bootstrap. It never leaks onto request-driven reconciliations.
  readonly parentCorrelationId?: string | undefined;
  // The server's write guard (parallel Workbenches, 2026-12-12), when the pass runs on request.
  readonly admit?: WorkspaceWriteAdmission | undefined;
  // Hold evidence belongs to this live report. The durable workspace rows stay as they were.
  readonly heldObservations?: Map<string, WorkspaceRunHoldObservation>;
}

// The result of reconciling a single instance: the freshly persisted record plus the pure outcome.
export interface ReconcileInstanceResult {
  readonly instance: WorkspaceInstance;
  readonly outcome: WorkspaceReconciliationOutcome;
}

function isoFrom(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

// Realpath-aware containment check delegated to keiko-workspace (same engine provisioning uses).
// Contained when the persisted managed path still resolves inside the managed root after symlink
// resolution; any escape OR an unverifiable parent chain is treated conservatively as not-contained,
// so reconciliation never trusts a persisted path it cannot prove (SC). The refusal keeps the error
// that disproved containment: the reconcile line carries its class and Keiko frames, so a support
// report tells a lexical escape, a relocated managed root and an unreadable parent chain apart
// (#4410: a Windows report held 20 `path-escape` lines and nothing that said why).
type ContainmentProof =
  { readonly contained: true } | { readonly contained: false; readonly failure: unknown };

function isContained(managedRoot: string, worktreePath: string): ContainmentProof {
  try {
    resolveWithinWorkspace(managedRoot, worktreePath);
    assertContainedRealPathWithinOwnedRoot(
      nodeWorkspaceFs,
      managedRoot,
      worktreePath,
      "managed worktree path",
    );
    return { contained: true };
  } catch (error) {
    // The refusal is carried as the cause, so the line's cause chain names the engine's own class
    // (PathEscapeError, PathDeniedError, or a filesystem error) without its message or path.
    return {
      contained: false,
      failure: new TaskWorkspaceError("UNSAFE_PATH", "managed worktree path is not contained", [], {
        cause: error,
      }),
    };
  }
}

function realpathOrSelf(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

// Finds the porcelain worktree-list entry whose path resolves to the managed worktree path. Compares
// realpaths so a symlinked managed root still matches the canonical path git reports.
function findWorktreeEntry(
  worktrees: readonly WorktreeListEntry[],
  worktreePath: string,
): WorktreeListEntry | undefined {
  const target = realpathOrSelf(worktreePath);
  return worktrees.find((entry) => realpathOrSelf(entry.path) === target);
}

export interface FactsAndHead {
  readonly facts: WorkspaceReconciliationFacts;
  readonly observedHead: string | undefined;
  // The repository's worktree count as the adapter listed it — a real measurement for the
  // evidence line — or 0 when the list was not consulted because the managed worktree is gone.
  readonly worktreeCount: number;
  // The error that disproved containment, when the persisted path was not proven contained. Only
  // its class and Keiko frames reach the log; never its message or the path.
  readonly containmentFailure?: unknown;
}

// Either an already-resolved repository worktree-list snapshot (every caller that fetches it
// immediately before calling gatherFacts, with no intervening await: gatherInstanceReconciliationFacts,
// reconcileSingleInstance) OR a lazy factory that reconcileImpl's per-instance `ws:<workspaceId>`
// critical section uses instead, so the list is only ever fetched once that instance's lock is held.
type WorktreesSource = readonly WorktreeListEntry[] | (() => Promise<readonly WorktreeListEntry[]>);

async function resolveWorktrees(source: WorktreesSource): Promise<readonly WorktreeListEntry[]> {
  return typeof source === "function" ? source() : source;
}

interface LockFacts {
  readonly lockPresent: boolean;
  readonly lockLive: boolean;
  readonly lockedByOtherActor: boolean;
}

// `actor` scopes lock ownership: in a system reconciliation pass it is undefined, so ANY live lock
// defers (status `locked`); for a repair re-classification it is the requesting actor, so only a
// foreign live lock defers.
function computeLockFacts(
  lock: WorkspaceInstance["lock"],
  nowMs: number,
  ttlMs: number,
  actor: string | undefined,
): LockFacts {
  const lockLive = lockIsLive(lock, nowMs, ttlMs);
  return {
    lockPresent: lock !== null,
    lockLive,
    lockedByOtherActor: lockLive && (actor === undefined || lock?.owner !== actor),
  };
}

// Gathers the content-free reconciliation facts for one instance. `worktrees` accepts either shape
// WorktreesSource documents — an already-resolved array, or a lazy factory — and is resolved (fetching
// it, for the lazy shape) ONLY when `worktreeDirExists` is true, since that is the one fact that ever
// consults it (findWorktreeEntry).
// The identity half of the facts: the live proof's outcome and the one verdict every boundary
// shares. A worktree that is gone proves nothing.
function identityFacts(
  instance: WorkspaceInstance,
  worktreeDirExists: boolean,
): Pick<
  WorkspaceReconciliationFacts,
  | "gitPointerPresent"
  | "gitdirIdentityMatches"
  | "gitdirIdentitySchemaRetired"
  | "gitdirIdentityUnsupported"
> {
  const identityOutcome = worktreeDirExists
    ? inspectManagedGitdirIdentityOutcome(instance.managedWorktreePath, instance.repositoryRoot)
    : ({ kind: "unproven" } as const);
  const identity =
    identityOutcome.kind === "identified" ? identityOutcome.inspection.identity : undefined;
  // The same verdict the access boundary and the provisioning resume use, so live reconciliation
  // cannot re-label a migration or a platform limitation as a replaced pointer and overwrite the
  // marker provisioning persisted.
  // A proof that could not run throws the classified IDENTITY_PROOF_FAILED here; the live pass and
  // the health report isolate it per instance, repair and cleanup fail closed on it.
  const drift = managedIdentityDriftFor(identityOutcome, instance.gitdirIdentity);
  return {
    // A pointer that IS there but sits on a volume without creation time is present; only a
    // missing or malformed pointer is not. Without this the platform limitation collapses into
    // `pointer-stale` one branch earlier and its own marker never fires.
    gitPointerPresent: identityOutcome.kind !== "unproven",
    gitdirIdentityMatches: identity !== undefined && identity === instance.gitdirIdentity,
    gitdirIdentitySchemaRetired: drift === "schema-retired",
    gitdirIdentityUnsupported: drift === "unsupported",
  };
}

// `listWorktrees` is the ONE question fact-gathering asks about the repository ITSELF rather than
// about a single row, so its failure — and only its failure — is classified here as the
// repository-wide REPOSITORY_UNREACHABLE the group latch keys on. Every other adapter call on this
// path carries a row-local operand (`localBranchExists(instance.taskBranch)`), and a rejection from
// one of those says nothing about the repository (PR #3381 review P2).
async function listWorktreesOrUnreachable(
  worktrees: WorktreesSource,
): Promise<readonly WorktreeListEntry[]> {
  try {
    return await resolveWorktrees(worktrees);
  } catch (error) {
    throw repositoryUnreachable(error);
  }
}

// The repository's worktree list — consulted only for a worktree that still exists on disk — and
// the managed worktree's entry in it.
async function listedWorktrees(
  worktrees: WorktreesSource,
  instance: WorkspaceInstance,
  worktreeDirExists: boolean,
): Promise<{ readonly worktreeCount: number; readonly observedHead: string | undefined }> {
  if (!worktreeDirExists) return { worktreeCount: 0, observedHead: undefined };
  const listed = await listWorktreesOrUnreachable(worktrees);
  return {
    worktreeCount: listed.length,
    observedHead: findWorktreeEntry(listed, instance.managedWorktreePath)?.head,
  };
}

async function gatherFacts(
  ctx: ReconcileCtx,
  adapter: GitWorktreeAdapter,
  worktrees: WorktreesSource,
  instance: WorkspaceInstance,
  nowMs: number,
  actor: string | undefined,
): Promise<FactsAndHead> {
  const containment = isContained(ctx.deps.managedRoot, instance.managedWorktreePath);
  const pathContained = containment.contained;
  const worktreeDirExists = pathContained && existsSync(instance.managedWorktreePath);
  const identity = identityFacts(instance, worktreeDirExists);
  const taskBranchPresent = worktreeDirExists
    ? await adapter.localBranchExists(instance.taskBranch)
    : false;
  const { worktreeCount, observedHead } = await listedWorktrees(
    worktrees,
    instance,
    worktreeDirExists,
  );
  const lock = computeLockFacts(instance.lock, nowMs, ctx.lockTtlMs, actor);
  return {
    observedHead,
    worktreeCount,
    ...(containment.contained ? {} : { containmentFailure: containment.failure }),
    facts: {
      lifecycleState: instance.lifecycleState,
      pathContained,
      worktreeDirExists,
      ...identity,
      taskBranchPresent,
      headMatches:
        instance.lastVerifiedHead === undefined || instance.lastVerifiedHead === observedHead,
      // Worktree cleanliness is NOT live-detected: the narrow #445 adapter has no `git status` verb and
      // widening it would weaken the governed-mutation boundary. A previously recorded dirty signal is
      // preserved so it still surfaces; live cleanliness is #448's responsibility.
      uncommittedChanges: instance.driftMarkers.includes("uncommitted-changes"),
      lockPresent: lock.lockPresent,
      lockLive: lock.lockLive,
      lockedByOtherActor: lock.lockedByOtherActor,
    },
  };
}

function reconcileEventType(
  outcome: WorkspaceReconciliationOutcome,
  flaggedRecovery: boolean,
): WorkspaceEventType {
  if (flaggedRecovery) return "recovery-flagged";
  if (outcome.driftMarkers.length > 0) return "drift-detected";
  return "health-changed";
}

// What one instance's pass measured: how long the fact-gathering and classification took, and how
// many worktrees the repository listed. Both were placeholder zeros before (audit, 2026-09-03).
interface ReconcileMeasurement {
  readonly durationMs: number;
  readonly worktreeCount: number;
}

interface ReconcileEvidenceInput {
  readonly instance: WorkspaceInstance;
  readonly fromState: TaskWorkspaceLifecycleState;
  readonly outcome: WorkspaceReconciliationOutcome;
  readonly flaggedRecovery: boolean;
  readonly nowMs: number;
  // The triggering operation's own correlation id: either the explicit-refresh request or the
  // detached startup reconciliation job. Lower-level reusable callers may still omit it and receive
  // the sanctioned UNKNOWN_CORRELATION_ID fallback rather than a persisted workspace identity.
  readonly correlationId: string | undefined;
  readonly measurement: ReconcileMeasurement;
  // The error that disproved containment; its class and frames ride on the line (#4410).
  readonly containmentFailure?: unknown;
}

function emitReconcileEvidence(ctx: ReconcileCtx, input: ReconcileEvidenceInput): void {
  const { instance, fromState, outcome, flaggedRecovery, nowMs, correlationId, measurement } =
    input;
  const resolvedCorrelationId = correlationIdOrUnknown(correlationId);
  const event = buildWorkspaceEvent({
    eventId: ctx.deps.newId(),
    workspaceId: instance.workspaceId,
    taskId: instance.taskId,
    type: reconcileEventType(outcome, flaggedRecovery),
    at: isoFrom(nowMs),
    correlationId: resolvedCorrelationId,
    fromState,
    toState: instance.lifecycleState,
    health: instance.health,
    ...(outcome.driftMarkers.length > 0 ? { driftMarkers: outcome.driftMarkers } : {}),
  });
  recordWorkspaceLifecycle(ctx.deps, {
    evidenceStore: ctx.deps.evidenceStore,
    // The primary marker rides on the activity-log line too, so `server.log` alone tells a
    // migration, a platform limitation and a replacement apart (#3376 review).
    ...(outcome.driftMarkers[0] === undefined ? {} : { driftMarker: outcome.driftMarkers[0] }),
    record: {
      kind: WORKSPACE_LIFECYCLE_EVIDENCE_KIND,
      schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
      recordedAt: nowMs,
      operation: "reconcile",
      outcome: "reconciled",
      attempt: 1,
      durationMs: measurement.durationMs,
      worktreeCount: measurement.worktreeCount,
      event,
    },
    redactString: ctx.deps.redactString,
    parentCorrelationId: ctx.parentCorrelationId,
    errorCode: outcome.status === "healthy" ? undefined : outcome.status,
    ...(input.containmentFailure === undefined ? {} : { error: input.containmentFailure }),
  });
}

// Decides whether this pass must flag the instance into `recovery-required` — only when the contract's
// own transition table permits the move; otherwise the lifecycle state is unchanged. Extracted from
// reconcileWithContext to keep that function under the repo's per-function line budget (AGENTS.md §6).
function resolveReconciledTargetState(
  facts: WorkspaceReconciliationFacts,
  outcome: WorkspaceReconciliationOutcome,
  fromState: TaskWorkspaceLifecycleState,
): TaskWorkspaceLifecycleState {
  if (!reconciliationRequiresRecoveryFlag(outcome.status, fromState)) return fromState;
  const transition = validateTaskWorkspaceTransition({
    from: fromState,
    to: "recovery-required",
    context: {
      lockHeldByActor: false,
      pathContained: facts.pathContained,
      worktreeClean: false,
      branchReady: false,
      providerReady: false,
      operatorApproved: false,
    },
  });
  return transition.ok ? "recovery-required" : fromState;
}

// Classifies one instance against pre-fetched git state, persists the classification within a legal
// transition, and appends evidence. Pure decision-making is delegated to the contract; this only does
// IO + persistence.
function reconcileWithContext(
  ctx: ReconcileCtx,
  gathered: FactsAndHead,
  instance: WorkspaceInstance,
  // When this instance's pass began (before fact-gathering), for the measured duration.
  startedAtMs: number,
  correlationId: string | undefined,
): ReconcileInstanceResult {
  const { facts, observedHead } = gathered;
  const nowMs = ctx.deps.now();
  const outcome = classifyWorkspaceReconciliation(facts);
  const health = reconciliationHealth(outcome.status);
  const fromState = instance.lifecycleState;
  const targetState = resolveReconciledTargetState(facts, outcome, fromState);
  const iso = isoFrom(nowMs);
  const persisted = ctx.deps.store.upsert({
    ...instance,
    lifecycleState: targetState,
    health,
    driftMarkers: outcome.driftMarkers,
    recoveryHints: outcome.recoveryHints,
    lastVerifiedAt: iso,
    updatedAt: iso,
    ...(outcome.status === "healthy" && observedHead !== undefined
      ? { lastVerifiedHead: observedHead }
      : {}),
  });
  emitReconcileEvidence(ctx, {
    instance: persisted,
    fromState,
    outcome,
    flaggedRecovery: targetState !== fromState,
    nowMs,
    correlationId,
    measurement: {
      durationMs: Math.max(0, nowMs - startedAtMs),
      worktreeCount: gathered.worktreeCount,
    },
    ...(gathered.containmentFailure === undefined
      ? {}
      : { containmentFailure: gathered.containmentFailure }),
  });
  return { instance: persisted, outcome };
}

// Gathers the content-free reconciliation facts for one instance against a PRE-FETCHED adapter +
// worktree list, WITHOUT persisting or classifying. Exported so the #448 health service can build the
// same WorkspaceReconciliationFacts the reconciler uses (no second containment/git engine) and then
// layer its live dirty + ownership signals on top.
export function gatherInstanceReconciliationFacts(
  deps: WorkspaceReconciliationServiceDeps,
  adapter: GitWorktreeAdapter,
  worktrees: readonly WorktreeListEntry[],
  instance: WorkspaceInstance,
  nowMs: number,
  actor?: string,
  correlationId?: string,
): Promise<FactsAndHead> {
  const ctx: ReconcileCtx = {
    deps,
    lockTtlMs: resolveLockTtl(deps.lockTtlMs),
    correlationId: correlationIdOrUnknown(correlationId),
  };
  return gatherFacts(ctx, adapter, worktrees, instance, nowMs, actor);
}

// Reconciles a SINGLE instance end to end (builds its own adapter + worktree list). Exported so the
// repair service re-classifies an instance through the exact same fact-gathering and persistence path.
export async function reconcileSingleInstance(
  deps: WorkspaceReconciliationServiceDeps,
  instance: WorkspaceInstance,
  nowMs: number,
  actor?: string,
  correlationId?: string,
  // The caller's write guard: runs after the last await, right before the reconciled row is stored,
  // and refuses by throwing, so a refused caller leaves the row exactly as it was.
  admitWrite?: () => void,
): Promise<ReconcileInstanceResult> {
  assertManagedWorkspaceInstance(instance);
  const ctx: ReconcileCtx = {
    deps,
    lockTtlMs: resolveLockTtl(deps.lockTtlMs),
    correlationId: correlationIdOrUnknown(correlationId),
  };
  const { adapter, worktrees } = await consultRepository(
    ctx.deps,
    instance.repositoryRoot,
    ctx.correlationId,
  );
  const gathered = await gatherFacts(ctx, adapter, worktrees, instance, nowMs, actor);
  admitWrite?.();
  return reconcileWithContext(ctx, gathered, instance, nowMs, correlationId);
}

/**
 * The commit one managed worktree's HEAD currently reports, or `undefined` when the repository
 * lists no entry for it.
 *
 * Observed through the SAME repository consultation and the SAME porcelain entry match `gatherFacts`
 * classifies against (`findWorktreeEntry`), because the value is written back to
 * `instance.lastVerifiedHead` and the next pass compares `observedHead` to exactly that field. A head
 * read any other way (a second git verb, a different path spelling) could persist a value the
 * classifier never produces, and `head-moved` would fire again on the very next pass — the defect
 * this observation exists to close (#3382).
 *
 * Fails the same way the pass does: an unreachable repository throws the classified retryable
 * REPOSITORY_UNREACHABLE, never a bare rejection.
 */
export async function observeManagedWorktreeHead(
  deps: Pick<WorkspaceReconciliationServiceDeps, "createAdapter">,
  instance: WorkspaceInstance,
  correlationId: string,
): Promise<string | undefined> {
  const { worktrees } = await consultRepository(deps, instance.repositoryRoot, correlationId);
  return findWorktreeEntry(worktrees, instance.managedWorktreePath)?.head;
}

interface RepositoryConsultation {
  readonly adapter: GitWorktreeAdapter;
  readonly worktrees: readonly WorktreeListEntry[];
}

// The single-instance path's repository consultation, classified by the SAME rule the pass and the
// health report apply. An operator-approved repair runs against a repository root that can be exactly
// as unavailable as the pass's — an unmounted network volume, a root that vanished, a denied path —
// and the adapter build plus the worktree listing are the two calls that meet it. Left bare, that
// failure reached `runWithWorkspaceLifecycleFailureLogging` (which logs only a TaskWorkspaceError)
// unclassified: no `task-workspace.lifecycle` line for the repair's correlation id, and the route's
// `mapped === undefined` branch turned it into a generic 500 (PR #3381 review). Classified here it is
// the same retryable REPOSITORY_UNREACHABLE, with its frames and cause chain, that ADR-0091 D4
// documents for every pass.
async function consultRepository(
  deps: Pick<WorkspaceReconciliationServiceDeps, "createAdapter">,
  repositoryRoot: string,
  correlationId: string,
): Promise<RepositoryConsultation> {
  try {
    const adapter = deps.createAdapter(detectWorkspaceAt(repositoryRoot), correlationId);
    return { adapter, worktrees: await adapter.listWorktrees() };
  } catch (error) {
    throw repositoryUnreachable(error);
  }
}

function entryFromInstance(
  instance: WorkspaceInstance,
  heldObservation?: WorkspaceRunHoldObservation,
): WorkspaceReconciliationEntry {
  return deriveReconciliationEntry({
    ...(heldObservation === undefined ? {} : { heldObservation }),
    workspaceId: instance.workspaceId,
    taskId: instance.taskId,
    lifecycleState: instance.lifecycleState,
    health: instance.health,
    driftMarkers: instance.driftMarkers,
    recoveryHints: instance.recoveryHints,
    ...(instance.lastVerifiedAt !== undefined ? { lastVerifiedAt: instance.lastVerifiedAt } : {}),
  });
}

// The active pointer is a SINGLETON across every repository, while a pass may be SCOPED to one
// (`reconcile(root)`, which is what every UI bind and restore sends). Resolving the restoration
// against the scoped entry list alone made a pointer that simply belongs to a different repository
// indistinguishable from one whose workspace is gone — and on the live path `clearDangling` then
// DELETED it, so a failed bind for repository A left the application unbound from the perfectly
// valid workspace it held in repository B (PR #3381 review P1).
//
// A pointer outside this pass's scope is not dangling, so the question is asked of the GLOBAL store
// instead: the pointer's own persisted row is appended to the restoration input when the scoped
// list does not already carry it. Only a pointer whose workspace exists nowhere is still
// `cleared-dangling`. `entries` stays scoped — the caller asked for one repository's report — and
// the appended row is derived by the same `entryFromInstance` the read-only `report()` uses, so an
// out-of-scope pointer is classified from persisted state rather than claimed verified by a pass
// that never looked at it.
function restorationEntries(
  ctx: ReconcileCtx,
  entries: readonly WorkspaceReconciliationEntry[],
  pointerWorkspaceId: string | undefined,
): readonly WorkspaceReconciliationEntry[] {
  if (pointerWorkspaceId === undefined || pointerWorkspaceId.length === 0) return entries;
  if (entries.some((entry) => entry.workspaceId === pointerWorkspaceId)) return entries;
  const persisted = ctx.deps.store.getById(pointerWorkspaceId);
  return persisted === undefined ? entries : [...entries, entryFromInstance(persisted)];
}

// Builds the report from a set of instances. `clearDangling` is true ONLY on the live reconcile path:
// clearing a dangling pointer is a state mutation, so the read-only report() must never perform it (it
// still REPORTS the `cleared-dangling` kind; the next live reconcile or getActive() self-heals it).
function buildReport(
  ctx: ReconcileCtx,
  instances: readonly WorkspaceInstance[],
  nowMs: number,
  clearDangling: boolean,
): WorkspaceReconciliationReport {
  const entries = instances.map((instance) =>
    entryFromInstance(instance, ctx.heldObservations?.get(instance.workspaceId)),
  );
  const pointer = ctx.deps.activePointerStore.get();
  const restoration = resolveActiveRestoration(
    pointer?.workspaceId,
    restorationEntries(ctx, entries, pointer?.workspaceId),
  );
  if (clearDangling && restoration.kind === "cleared-dangling") {
    ctx.deps.activePointerStore.clear();
  }
  return {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    generatedAt: isoFrom(nowMs),
    entries,
    activeRestoration: restoration,
  };
}

function instancesFor(
  deps: WorkspaceReconciliationServiceDeps,
  repositoryRoot: string | undefined,
): readonly WorkspaceInstance[] {
  const rows =
    repositoryRoot === undefined || repositoryRoot.length === 0
      ? deps.store.listAll()
      : deps.store.listByRepository(deriveRepositoryId(repositoryRoot));
  return rows.filter((instance) => instance.executionLocation !== "local");
}

// Live reconcile: group the in-scope instances by repository root so each repository's adapter is built
// once, reconcile every instance, then build the report from the freshly persisted records. The git
// worktree list is NOT fetched here — see the per-instance comment below for why it moved inside the
// lock.
async function reconcileImpl(
  operationCtx: ReconcileCtx,
  repositoryRoot: string | undefined,
  correlationId: string | undefined,
): Promise<WorkspaceReconciliationReport> {
  const ctx = { ...operationCtx, heldObservations: new Map<string, WorkspaceRunHoldObservation>() };
  const instances = instancesFor(ctx.deps, repositoryRoot);
  const byRepo = new Map<string, WorkspaceInstance[]>();
  for (const instance of instances) {
    const group = byRepo.get(instance.repositoryRoot) ?? [];
    group.push(instance);
    byRepo.set(instance.repositoryRoot, group);
  }
  const reconciled: WorkspaceInstance[] = [];
  for (const [root, group] of byRepo) {
    const adapter = adapterForRepository(ctx, root, group, correlationId);
    if (adapter === undefined) {
      // The repository could not be consulted at all (its root vanished, a denied path): every row
      // of that repository is carried forward unverified and the pass continues with the next one.
      reconciled.push(...group.map(carriedForward));
      continue;
    }
    reconciled.push(
      ...(await /* NOSONAR typescript:S9382 -- one repository at a time bounds the git spawns. */ reconcileRepositoryGroup(
        ctx,
        adapter,
        group,
        correlationId,
      )),
    );
  }
  return buildReport(ctx, reconciled, ctx.deps.now(), true);
}

// A repository the adapter cannot consult AT ALL is ONE fact about that repository, not one fact per
// row. This latch is the group-scoped memory of it: the first UNCLASSIFIED gathering failure sets it,
// and every remaining row of the group is carried forward without a second git spawn and without a
// duplicate line — so ADR-0091 D4's "logged once as the retryable `REPOSITORY_UNREACHABLE`" is what a
// 20-workspace repository actually produces, the shape `health.ts`'s `evaluateRepositoryGroup` already
// had. Before this, a vanished root wrote N warn lines and spawned git N times for the same fact,
// while the health report wrote one (PR #3381 review).
//
// A CLASSIFIED failure never latches: `IDENTITY_PROOF_FAILED` is a fact about ONE worktree, so the
// next row of the same repository is still gathered, classified and persisted.
//
// The SUCCESSFUL listing is deliberately NOT memoized, and this is the whole reason the latch carries
// the failure rather than the list: the PR #3348 review finding requires every row to classify against
// the worktree list observed AFTER its own `ws:<workspaceId>` lock, so a snapshot shared across the
// group would reintroduce exactly the staleness that fix closed for every instance after the first.
// A repository that cannot be consulted has no fresh observation to lose.
interface RepositoryReachability {
  readonly unreachable: () => boolean;
  readonly markUnreachable: () => void;
}

function repositoryReachability(): RepositoryReachability {
  let unreachable = false;
  return {
    unreachable: (): boolean => unreachable,
    markUnreachable: (): void => {
      unreachable = true;
    },
  };
}

// Every row of one repository, in order, against that repository's already-built adapter.
async function reconcileRepositoryGroup(
  ctx: ReconcileCtx,
  adapter: GitWorktreeAdapter,
  group: readonly WorkspaceInstance[],
  correlationId: string | undefined,
): Promise<readonly WorkspaceInstance[]> {
  const reachability = repositoryReachability();
  const reconciled: WorkspaceInstance[] = [];
  for (const instance of group) {
    if (reachability.unreachable()) {
      // The repository is already known unreachable for this pass: nothing here can be verified, so
      // the row is carried forward exactly as the adapter-build failure above carries its group.
      reconciled.push(carriedForward(instance));
      continue;
    }
    // Serialize the WHOLE per-instance critical section — re-read, fact-gathering, classification, and
    // the persisted write — under the SAME `ws:<workspaceId>` key every other mutating workspace flow
    // uses (#449, ADR-0093 D1), matching repair.ts's "advisory check -> live reconcile -> lock acquire
    // -> strategy mutation" and cleanup.ts's "re-check persisted liveness inside the critical section"
    // (KEIKO-0996, #3339). Both facts this pass classifies against are read AFTER the lock is held,
    // never before it: `fresh` re-reads the store row from inside the callback (a concurrent
    // activate/pause/repair/cleanup that mutated or deleted the workspace while this pass awaited the
    // lock is observed, not clobbered — and a deleted row is skipped rather than resurrected), and
    // `gatherFacts` is handed a LAZY `() => adapter.listWorktrees()` factory instead of a pre-fetched
    // snapshot. A PR #3348 review finding caught that the first version of this fix widened the lock
    // around fact-gathering but still fed it the SAME worktree list captured once per repository BEFORE
    // any instance in the group acquired its lock, so `observedHead`/`headMatches` could still be
    // classified against pre-mutation git state for an instance further down the group. gatherFacts only
    // invokes the factory when THIS instance's worktree still exists on disk (worktreeDirExists is
    // itself always live), so the documented common case — a backlog of paused instances whose worktree
    // is already gone — costs zero `listWorktrees` spawns, and a live worktree costs exactly one FRESH
    // spawn, taken under its own lock. ADR-0093 D4 bounds live worktrees to single digits per repository
    // in the realistic operating envelope (not the N=200 backlog scale that scale.test.ts seeds), so
    // this cannot reintroduce the O(N) `listWorktrees` blow-up the repository-grouping guard catches.
    // Deliberately NOT applied to reconcileSingleInstance: repair.ts already holds this exact key for
    // its whole operation and re-enters reconcileSingleInstance inside it (locking there would
    // self-deadlock), and that path already fetches its worktree list fresh immediately before use with
    // no intervening await, so it has no equivalent staleness gap to close.
    const result =
      await /* NOSONAR typescript:S9382 -- rows run in order: the reachability latch reads the previous row. */ reconcileOneOrCarryForward(
        ctx,
        adapter,
        reachability,
        instance,
        correlationId,
      );
    if (result !== undefined) reconciled.push(result);
  }
  return reconciled;
}

// The pass reports a row it could not verify as itself with health `unknown`: nothing is written,
// the last classification stands, and the report says so honestly.
//
// `unknown` is the whole signal, and the contract reads it: `reconciliationStatusFromInstance` maps
// it to `recovery-required`, so the entry cannot come back `healthy` and `resolveActiveRestoration`
// cannot report the active pointer as `restored` onto it. Before that mapping existed the report
// answered `healthy` for an unverifiable row — an adapter failure used to abort the whole pass, so
// the UI's restore-verification failed closed; isolating the failure per repository turned that into
// a claimed-verified binding against a worktree whose repository was unreachable (PR #3381 review).
function carriedForward(instance: WorkspaceInstance): WorkspaceInstance {
  return { ...instance, health: "unknown" };
}

// A failure that is not one of this module's classified errors — the adapter could not spawn
// because the repository root is gone, a path was denied, a store write failed — is logged as the
// retryable REPOSITORY_UNREACHABLE with its frames and cause chain under the pass's correlation. It
// was previously re-thrown out of the per-instance boundary, which aborted the whole pass: every
// repository after the failing one in iteration order was silently never reconciled, and the
// startup caller's catch swallowed all of it into one diagnostic line (audit finding, 2026-09-03).
function repositoryUnreachable(error: unknown): TaskWorkspaceError {
  return asRepositoryUnreachable(error, "reconciliation could not consult the repository");
}

// Whether a gathering failure was raised by a REPOSITORY-WIDE operation. Only the repository-wide
// call sites mint this classification (`listWorktreesOrUnreachable`, and `consultRepository` on the
// single-instance path); an unclassified rejection from a row-local adapter call arrives here bare
// and is therefore never mistaken for a verdict about the repository.
function isRepositoryWideFailure(error: unknown): boolean {
  return error instanceof TaskWorkspaceError && error.code === "REPOSITORY_UNREACHABLE";
}

// Builds the repository's adapter, or logs why it could not be built and returns undefined so the
// caller carries that repository's rows forward instead of aborting the pass.
function adapterForRepository(
  ctx: ReconcileCtx,
  root: string,
  group: readonly WorkspaceInstance[],
  correlationId: string | undefined,
): GitWorktreeAdapter | undefined {
  try {
    return ctx.deps.createAdapter(detectWorkspaceAt(root), ctx.correlationId);
  } catch (error) {
    logWorkspaceLifecycleFailure(
      ctx.deps,
      {
        operation: "reconcile",
        workspaceIdentitySeed: group[0]?.workspaceId ?? deriveRepositoryId(root),
        correlationId,
        parentCorrelationId: ctx.parentCorrelationId,
      },
      repositoryUnreachable(error),
    );
    return undefined;
  }
}

// A row a provision is writing right now. That provision holds the row's `ws:` key for its whole
// checkout, so while its lock is live the pass neither waits for it nor writes.
function provisioningInFlight(
  ctx: ReconcileCtx,
  workspaceId: string,
): WorkspaceInstance | undefined {
  const row = ctx.deps.store.getById(workspaceId);
  if (row?.lifecycleState !== "provisioning" || row.lock?.reason !== "provisioning")
    return undefined;
  return lockIsLive(row.lock, ctx.deps.now(), ctx.lockTtlMs) ? row : undefined;
}

/** The report says `locked`, as a live lock always has; the row stays the provision's to write. */
function reportProvisioningRow(ctx: ReconcileCtx, row: WorkspaceInstance): WorkspaceInstance {
  logWorkspaceLifecycle(ctx.deps, {
    operation: "reconcile",
    outcome: "blocked",
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    correlationId: ctx.correlationId,
    parentCorrelationId: ctx.parentCorrelationId,
    attempt: 1,
    durationMs: 0,
    worktreeCount: 0,
    errorCode: "LOCK_CONTENTION",
  });
  return { ...row, health: "locked-out" };
}

// One instance of the live pass. A row whose live facts cannot be gathered — a proof that could
// not run (IDENTITY_PROOF_FAILED), an adapter that could not spawn, a denied path — is logged with
// its frames under this run's correlation and carried forward unchanged: the last classification
// stands until the facts can be gathered again, so one unreadable worktree or unreachable
// repository never aborts the reconciliation of every other workspace (Cursor review on f50133b95;
// widened from the identity-proof failure to every gathering failure by the 2026-09-03 audit).
// Only the gathering is isolated: a failure to persist or evidence the verdict is not a fact about
// the repository and propagates under its own name, never relabelled as an unreachable repository.
async function reconcileOneOrCarryForward(
  ctx: ReconcileCtx,
  adapter: GitWorktreeAdapter,
  reachability: RepositoryReachability,
  instance: WorkspaceInstance,
  correlationId: string | undefined,
): Promise<WorkspaceInstance | undefined> {
  return runWithWorkspaceLifecycleFailureLogging(
    ctx.deps,
    {
      operation: "reconcile",
      workspaceIdentitySeed: instance.workspaceId,
      correlationId,
      parentCorrelationId: ctx.parentCorrelationId,
    },
    async () => {
      const inFlight = provisioningInFlight(ctx, instance.workspaceId);
      if (inFlight !== undefined) return reportProvisioningRow(ctx, inFlight);
      return ctx.deps.mutex.runExclusive(
        [workspaceKey(instance.workspaceId)],
        async (): Promise<WorkspaceInstance | undefined> => {
          const fresh = ctx.deps.store.getById(instance.workspaceId);
          if (fresh === undefined) return undefined;
          const nowMs = ctx.deps.now();
          const gathered = await gatherFactsOrLogFailure(
            ctx,
            adapter,
            reachability,
            fresh,
            nowMs,
            correlationId,
          );
          // The persisted classification stands (nothing is written), but THIS report says so
          // honestly: the carried entry reports health `unknown` — this pass could not verify the
          // row — without persisting a drift that was not observed (#3376 review).
          if (gathered === undefined) return carriedForward(fresh);
          const hold = workspaceWriteHold(ctx, fresh);
          if (hold !== undefined) return runHeldRow(ctx, fresh, gathered, nowMs, hold);
          return reconcileWithContext(ctx, gathered, fresh, nowMs, correlationId).instance;
        },
      );
    },
  );
}

/** Keep the durable row while the report carries the observed binding and exact hold. */
function runHeldRow(
  ctx: ReconcileCtx,
  fresh: WorkspaceInstance,
  gathered: FactsAndHead,
  startedAtMs: number,
  reason: WorkspaceRunHoldReason,
): WorkspaceInstance {
  // The write is already blocked. An advisory lock must not hide a broken binding in the report.
  const heldObservation = {
    reason,
    outcome: classifyWorkspaceReconciliation({ ...gathered.facts, lockedByOtherActor: false }),
  };
  ctx.heldObservations?.set(fresh.workspaceId, heldObservation);
  const entry = entryFromInstance(fresh, heldObservation);
  logWorkspaceLifecycle(ctx.deps, {
    operation: "reconcile",
    outcome: "blocked",
    workspaceId: fresh.workspaceId,
    taskId: fresh.taskId,
    correlationId: ctx.correlationId,
    parentCorrelationId: ctx.parentCorrelationId,
    attempt: 1,
    durationMs: Math.max(0, ctx.deps.now() - startedAtMs),
    worktreeCount: gathered.worktreeCount,
    errorCode: "RUN_ACTIVE",
    driftMarker: entry.status === "run-owned" ? undefined : entry.driftMarkers[0],
  });
  return fresh;
}

/**
 * Whether the server's write guard admits storing this row's classification. The guard runs after
 * the fact gathering's last await, in the same synchronous turn as the write. A refusal (a
 * Workbench's run uses the workspace) is a fact about this row, logged once, never a failed pass;
 * any other error still fails the row.
 */
function workspaceWriteHold(
  ctx: ReconcileCtx,
  instance: WorkspaceInstance,
): WorkspaceRunHoldReason | undefined {
  try {
    ctx.admit?.({ kind: "workspace-binding", workspaceId: instance.workspaceId });
    return undefined;
  } catch (error) {
    if (!(error instanceof TaskWorkspaceError) || error.code !== "RUN_ACTIVE") throw error;
    return error instanceof WorkspaceRunHoldError ? error.reason : "runtime-slot-held";
  }
}

// The live facts of one row, or `undefined` once the failure to gather them is on the log: a
// classified failure under its own code, an unclassified one as REPOSITORY_UNREACHABLE — the only
// thing an unclassified error inside the adapter and filesystem reads can mean.
async function gatherFactsOrLogFailure(
  ctx: ReconcileCtx,
  adapter: GitWorktreeAdapter,
  reachability: RepositoryReachability,
  instance: WorkspaceInstance,
  nowMs: number,
  correlationId: string | undefined,
): Promise<FactsAndHead | undefined> {
  try {
    return await gatherFacts(
      ctx,
      adapter,
      () => adapter.listWorktrees(),
      instance,
      nowMs,
      undefined,
    );
  } catch (error) {
    const classified = error instanceof TaskWorkspaceError ? error : repositoryUnreachable(error);
    // The latch is a fact about the REPOSITORY, so only a failure of a repository-wide operation
    // may set it: the adapter build (handled by `adapterForRepository`, which carries the whole
    // group) and `listWorktrees`, which classifies itself at its own call site. Latching on the
    // CLASSIFICATION instead let a row-local failure suppress the repository: the durable
    // validator accepts any non-empty `taskBranch`, the real adapter throws
    // `GitWorktreeOperandError` for a malformed one, and that rejection — normalised here to
    // REPOSITORY_UNREACHABLE — skipped every later healthy row of the same repository, which the
    // deterministic row order then made permanent (PR #3381 review P2).
    // A row-local failure stays isolated: it is logged and this row alone is carried forward.
    if (isRepositoryWideFailure(error)) reachability.markUnreachable();
    logWorkspaceLifecycleFailure(
      ctx.deps,
      {
        operation: "reconcile",
        workspaceIdentitySeed: instance.workspaceId,
        correlationId,
        parentCorrelationId: ctx.parentCorrelationId,
      },
      classified,
    );
    return undefined;
  }
}

export function createWorkspaceReconciliationService(
  deps: WorkspaceReconciliationServiceDeps,
): WorkspaceReconciliationService {
  const lockTtlMs = resolveLockTtl(deps.lockTtlMs);
  // Built PER OPERATION, not once per service: the ids belong to the request or detached job, and a
  // service-lifetime ctx is exactly what forced the previous UNKNOWN_CORRELATION_ID here.
  const ctxFor = (
    correlationId: string | undefined,
    parentCorrelationId?: string,
    admit?: WorkspaceWriteAdmission,
  ): ReconcileCtx => ({
    deps,
    lockTtlMs,
    correlationId: correlationIdOrUnknown(correlationId),
    ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
    ...(admit === undefined ? {} : { admit }),
  });
  return {
    // Pure read over persisted rows — no child process, so no termination evidence to join.
    report: (repositoryRoot?: string): WorkspaceReconciliationReport =>
      buildReport(ctxFor(undefined), instancesFor(deps, repositoryRoot), deps.now(), false),
    reconcile: (
      repositoryRoot?: string,
      correlationId?: string,
      parentCorrelationId?: string,
      admit?: WorkspaceWriteAdmission,
    ): Promise<WorkspaceReconciliationReport> =>
      reconcileImpl(
        ctxFor(correlationId, parentCorrelationId, admit),
        repositoryRoot,
        correlationId,
      ),
  };
}
