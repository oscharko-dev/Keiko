// Active task-workspace binding + lifecycle-action service (Issue #446, Epic #443).
//
// This is the cross-surface binding AUTHORITY. It owns the singleton active pointer (active-store.ts)
// and the operator-driven switch / pause / resume / handoff-preparation actions. The WorkspaceBinding
// every surface consumes is DERIVED from the active instance (binding.ts) — there is one derivation,
// never a recomputed second copy of the root, so a switch atomically retargets all surfaces.
//
// It REUSES #445 and does NOT duplicate any worktree / lock / transition engine (SC1):
//   - setActive / resume delegate the lifecycle walk into `active` to provisioning.activate(), which
//     already gates validateTaskWorkspaceTransition, resolves preconditions, persists, emits evidence,
//     and rejects drift; this service only then records the active pointer.
//   - pause / prepareHandoff load the instance, resolve the #444 TaskWorkspaceTransitionContext,
//     gate validateTaskWorkspaceTransition, persist through the SAME store, and append the SAME
//     content-free lifecycle evidence.
//
// The worktree-clean precondition is derived from the persisted instance's drift markers
// (uncommitted-changes ⇒ dirty) — the SAME signal the switcher renders as the dirty badge — so the
// service stays within the deliberately narrow #445 worktree adapter (no `git status` subcommand, no
// adapter allowlist widening). Live re-verification of cleanliness is #447/#448's responsibility.

import type {
  TaskWorkspaceDriftMarker,
  TaskWorkspaceLifecycleState,
  TaskWorkspaceTransitionContext,
  WorkspaceEventType,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import {
  isLegalTaskWorkspaceTransition,
  planWorkspaceRecoveryHints,
  TASK_WORKSPACE_SCHEMA_VERSION,
  validateTaskWorkspaceTransition,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { buildBinding } from "./binding.js";
import { assertSafeFieldValue } from "./field-safety.js";
import { deriveManagedWorktreePath, deriveRepositoryId } from "./naming.js";
import {
  assertManagedWorkspaceInstance,
  isManagedTargetContained,
  managedTargetExists,
} from "./managed-root.js";
import { lockIsLive, resolveLockTtl } from "./locks.js";
import { activePointerKey, workspaceKey } from "./mutex.js";
import { TaskWorkspaceError, type TaskWorkspaceErrorCode } from "./errors.js";
import {
  liveManagedIdentityDrift,
  managedIdentityDriftMarker,
  managedIdentityDriftMessage,
  type ManagedIdentityDrift,
} from "./gitdir-identity.js";
import { correlationIdOrUnknown } from "../correlation.js";
import {
  logWorkspaceLifecycle,
  logWorkspaceLifecycleFailure,
  recordWorkspaceLifecycle,
  runWithWorkspaceLifecycleFailureLogging,
} from "./activity-log.js";
import {
  buildWorkspaceEvent,
  WORKSPACE_LIFECYCLE_EVIDENCE_KIND,
  type WorkspaceLifecycleOperation,
  type WorkspaceLifecycleOutcome,
} from "./evidence.js";
import type {
  ActiveWorkspaceView,
  SetActiveWorkspaceRequest,
  WorkspaceLifecycleActionRequest,
  WorkspaceLifecycleActionResult,
  WorkspaceLifecycleService,
  WorkspaceLifecycleServiceDeps,
} from "./types.js";

const MAX_FIELD_LENGTH = 512;

interface LifecycleCtx {
  readonly deps: WorkspaceLifecycleServiceDeps;
  readonly lockTtlMs: number;
}

// Mirrors the direct transitions this service performs (active→paused, *→handoff-ready) to the
// matching content-free operation/outcome/event-type triple recorded in evidence.
interface DirectTransitionSpec {
  readonly to: TaskWorkspaceLifecycleState;
  readonly operation: WorkspaceLifecycleOperation;
  readonly outcome: WorkspaceLifecycleOutcome;
  readonly eventType: WorkspaceEventType;
  readonly clearPointerIfActive: boolean;
  // Exposing a readiness state (handoff-ready) re-proves the managed identity first; pausing a
  // drifted workspace must stay possible, so it does not.
  readonly requiresIdentityProof: boolean;
}

function isBoundedNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_LENGTH;
}

function isoFrom(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

function emit(
  ctx: LifecycleCtx,
  input: {
    readonly operation: WorkspaceLifecycleOperation;
    readonly outcome: WorkspaceLifecycleOutcome;
    readonly type: WorkspaceEventType;
    readonly instance: WorkspaceInstance;
    readonly fromState: TaskWorkspaceLifecycleState;
    readonly nowMs: number;
    // The triggering request's own correlation id (WorkspaceLifecycleActionRequest.correlationId).
    // Falls back to UNKNOWN_CORRELATION_ID — never the workspace's own identity, which would make
    // every event across this workspace's whole life look like the SAME operation (AGENTS.md §8).
    readonly correlationId?: string | undefined;
    readonly errorCode?: string | undefined;
    readonly driftMarker?: TaskWorkspaceDriftMarker | undefined;
  },
): void {
  const correlationId = correlationIdOrUnknown(input.correlationId);
  const event = buildWorkspaceEvent({
    eventId: ctx.deps.newId(),
    workspaceId: input.instance.workspaceId,
    taskId: input.instance.taskId,
    type: input.type,
    at: isoFrom(input.nowMs),
    correlationId,
    fromState: input.fromState,
    toState: input.instance.lifecycleState,
  });
  recordWorkspaceLifecycle(ctx.deps, {
    evidenceStore: ctx.deps.evidenceStore,
    record: {
      kind: WORKSPACE_LIFECYCLE_EVIDENCE_KIND,
      schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
      recordedAt: input.nowMs,
      operation: input.operation,
      outcome: input.outcome,
      attempt: 1,
      durationMs: 0,
      worktreeCount: 0,
      event,
    },
    redactString: ctx.deps.redactString,
    errorCode: input.errorCode,
    driftMarker: input.driftMarker,
  });
}

function loadInstance(ctx: LifecycleCtx, workspaceId: string): WorkspaceInstance {
  if (!isBoundedNonEmpty(workspaceId)) {
    throw new TaskWorkspaceError("INVALID_REQUEST", "invalid workspaceId");
  }
  const instance = ctx.deps.store.getById(workspaceId);
  if (instance === undefined) {
    throw new TaskWorkspaceError("WORKSPACE_NOT_FOUND", "workspace not found");
  }
  assertManagedWorkspaceInstance(instance);
  return instance;
}

// The persisted path must be the one this workspace identity derives. Containment is checked
// separately and first (a path outside the managed root is the contract's `path-escape` fact and is
// persisted as such); this is the residual lexical check for a contained path.
function isDerivedManagedPath(ctx: LifecycleCtx, instance: WorkspaceInstance): boolean {
  const expected = deriveManagedWorktreePath({
    managedRoot: ctx.deps.managedRoot,
    repositoryId: instance.repositoryId,
    workspaceId: instance.workspaceId,
  });
  return instance.managedWorktreePath === expected;
}

// Readiness transitions refuse a row whose persisted path is not contained or not the derived one
// before any proof moves it; the active READ classifies the same facts marker by marker instead
// (see canExposeBinding).
function assertBindableManagedPath(ctx: LifecycleCtx, instance: WorkspaceInstance): void {
  if (
    !isDerivedManagedPath(ctx, instance) ||
    !isManagedTargetContained(ctx.deps.managedRoot, instance.managedWorktreePath)
  ) {
    throw new TaskWorkspaceError(
      "POINTER_DRIFT",
      "persisted managed worktree path is not bindable",
    );
  }
}

function canExposeBinding(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  correlationId: string | undefined,
): boolean {
  if (instance.lifecycleState !== "active" && instance.lifecycleState !== "handoff-ready") {
    // A persisted pointer can name a workspace a later pass moved out of the bindable states (a
    // startup reconcile flagged it `recovery-required`). The caller clears the pointer; without a
    // line here the operator's "my active workspace vanished after the restart" had no trace in
    // the log at all (observed live, 2026-09-03).
    logWorkspaceLifecycle(ctx.deps, {
      operation: "activate",
      outcome: "blocked",
      workspaceId: instance.workspaceId,
      taskId: instance.taskId,
      correlationId,
      attempt: 1,
      durationMs: 0,
      worktreeCount: 0,
      errorCode: "ILLEGAL_TRANSITION",
    });
    return false;
  }
  // Classifying checks first, in the order reconciliation persists the same facts: a persisted path
  // outside the managed root is the contract's `path-escape` (what a live pass writes for
  // `!pathContained`), a vanished tree is `worktree-missing`, and the identity verdict carries its
  // own marker — so a row that cannot be bound never stays `active`/`healthy` with no hint for the
  // operator (CodeRabbit, PR #3381).
  if (!isManagedTargetContained(ctx.deps.managedRoot, instance.managedWorktreePath)) {
    flagReadTimeDrift(ctx, instance, "path-escape", correlationId);
    return false;
  }
  if (!managedTargetExists(instance.managedWorktreePath)) {
    flagReadTimeDrift(ctx, instance, "worktree-missing", correlationId);
    return false;
  }
  // The persisted pointer may predate the current identity rule (an upgrade window before the
  // detached reconcile has run) or point at a replaced tree: no binding leaves this service on
  // path existence alone (#3376 review P1). The refusal is flagged on the row and logged; the
  // pointer is cleared by the caller exactly as for any other non-bindable instance.
  const drift = identityDriftOf(ctx, instance);
  if (drift !== "matches") {
    flagReadTimeDrift(ctx, instance, managedIdentityDriftMarker(drift), correlationId);
    return false;
  }
  // The residual: a contained tree that exists and proves THIS identity, persisted under a path the
  // identity does not derive. No marker in the closed vocabulary describes a spelling, and a live
  // pass would call the row healthy, so borrowing one would report an incident that did not happen
  // (#3376 review). It gets the line, not a row — and the binding is still refused.
  if (!isDerivedManagedPath(ctx, instance)) {
    logReadTimeRefusal(ctx, instance, correlationId, "POINTER_DRIFT");
    return false;
  }
  return true;
}

// A read-time refusal with no drift marker of its own. A synchronous read-time check: `attempt`,
// `durationMs` and `worktreeCount` are the line's required shape, not measurements of this refusal.
function logReadTimeRefusal(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  correlationId: string | undefined,
  errorCode: TaskWorkspaceErrorCode,
): void {
  logWorkspaceLifecycle(ctx.deps, {
    operation: "activate",
    outcome: "blocked",
    workspaceId: instance.workspaceId,
    taskId: instance.taskId,
    correlationId,
    attempt: 1,
    durationMs: 0,
    worktreeCount: 0,
    errorCode,
  });
}

// The active-pointer read refuses a binding, so the STORE has to agree with the pointer the caller
// is about to clear. Logging the refusal alone left inventory showing `lifecycleState: "active"`,
// `health: "healthy"` and empty `driftMarkers` while `GET /active` was already unbound — and Repair
// only appears where a recovery hint exists, so the operator saw an active-looking workspace with no
// way to fix it until the next startup reconcile happened to run (PR #3381 review).
//
// Same drift row a readiness transition writes, through the same owner, so the two refusals cannot
// describe one fact differently. Safe from a read: `getActiveImpl` is entirely synchronous, so its
// re-read-classify-write is one event-loop turn (it already clears the pointer store the same way),
// and reconciliation remains the authority that re-derives the row from live facts afterwards.
function flagReadTimeDrift(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  marker: TaskWorkspaceDriftMarker,
  correlationId: string | undefined,
): void {
  persistDriftRow(ctx, instance, "activate", marker, ctx.deps.now(), correlationId);
}

// The live four-way verdict, or the injected one in tests. A proof that could not run arrives as the
// classified, retryable IDENTITY_PROOF_FAILED (thrown by the classifier itself) and is left alone:
// the active read answers it — never an unbound application, which would drop the pointer on a
// transient EIO, and never a raw 500 — and a readiness transition refuses without touching the row.
// The read path is synchronous and not wrapped by the lifecycle failure logger, so a proof that could
// not run is logged here once — errorKind, frames, cause chain, the request's correlation — before
// it is rethrown for the route's classified 503 (#3376 review).
function exposableOrThrow(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  correlationId: string | undefined,
): boolean {
  try {
    return canExposeBinding(ctx, instance, correlationId);
  } catch (error) {
    if (error instanceof TaskWorkspaceError) {
      logWorkspaceLifecycleFailure(
        ctx.deps,
        { operation: "activate", workspaceIdentitySeed: instance.workspaceId, correlationId },
        error,
      );
    }
    throw error;
  }
}

function identityDriftOf(ctx: LifecycleCtx, instance: WorkspaceInstance): ManagedIdentityDrift {
  const prove = ctx.deps.identityDrift;
  if (prove !== undefined) return prove(instance);
  return liveManagedIdentityDrift(
    instance.managedWorktreePath,
    instance.repositoryRoot,
    instance.gitdirIdentity,
  );
}

// The admission order matters (#3376 review): legality first — a transition the contract forbids
// (a terminal workspace cannot hand off) is refused as ILLEGAL_TRANSITION before any proof could move
// the row; then the live lock — another actor's lock refuses as LOCK_CONTENTION before the proof
// could flag the row and clear that lock; then the Workbench write guard — a workspace a run uses
// is refused before the identity proof could flag its row (parallel Workbenches, 2026-12-12); only
// then the identity proof. All of it runs in one synchronous section, so nothing claims the
// workspace between the guard and the transition's write.
function admitTransition(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  spec: DirectTransitionSpec,
  request: WorkspaceLifecycleActionRequest,
  nowMs: number,
): TaskWorkspaceTransitionContext {
  if (!isLegalTaskWorkspaceTransition(instance.lifecycleState, spec.to)) {
    throw new TaskWorkspaceError(
      "ILLEGAL_TRANSITION",
      `cannot ${spec.operation} workspace from ${instance.lifecycleState}`,
    );
  }
  const context = resolveTransitionContext(ctx, instance, request.requestedBy, nowMs);
  request.admit?.({ kind: "workspace-transition", workspaceId: instance.workspaceId });
  assertIdentityCurrentFor(ctx, instance, spec, nowMs, request.correlationId);
  return context;
}

function assertIdentityCurrentFor(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  spec: DirectTransitionSpec,
  nowMs: number,
  correlationId: string | undefined,
): void {
  if (!spec.requiresIdentityProof) return;
  const drift = identityDriftOf(ctx, instance);
  if (drift !== "matches") flagTransitionDrift(ctx, instance, spec, nowMs, correlationId, drift);
}

// The drift row a refusal leaves behind: `recovery-required` with the classified marker and its
// recovery hint, the lock released, and the `drift-detected` event (and its activity-log line)
// carrying the marker. ONE owner, because a readiness transition and the active-pointer read must
// leave the row in exactly the same shape for the same fact — the same shape provisioning's
// activation gives it.
function persistDriftRow(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  operation: WorkspaceLifecycleOperation,
  marker: TaskWorkspaceDriftMarker,
  nowMs: number,
  correlationId: string | undefined,
): void {
  const drifted = ctx.deps.store.upsert({
    ...instance,
    lifecycleState: "recovery-required",
    health: marker === "worktree-missing" ? "missing" : "drifted",
    lock: null,
    updatedAt: isoFrom(nowMs),
    driftMarkers: [marker],
    recoveryHints: planWorkspaceRecoveryHints([marker]),
  });
  emit(ctx, {
    operation,
    outcome: "retry-required",
    type: "drift-detected",
    instance: drifted,
    fromState: instance.lifecycleState,
    nowMs,
    correlationId,
    errorCode: "POINTER_DRIFT",
    driftMarker: marker,
  });
}

// A readiness transition found a retired, unsupported or changed identity: the row is flagged for
// recovery with the classified marker and its hint, the event carries the marker, and the request
// is refused.
function flagTransitionDrift(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  spec: DirectTransitionSpec,
  nowMs: number,
  correlationId: string | undefined,
  drift: ManagedIdentityDrift,
): never {
  persistDriftRow(
    ctx,
    instance,
    spec.operation,
    managedIdentityDriftMarker(drift),
    nowMs,
    correlationId,
  );
  throw new TaskWorkspaceError("POINTER_DRIFT", managedIdentityDriftMessage(drift));
}

// The LAST refusal on the active read that clears the pointer, and the one that stayed silent after
// the three inside `canExposeBinding` were given lines: the server-owned identity repair seam is not
// wired, or it threw. Either way the caller drops the binding and the application goes unbound, so an
// operator's "my active workspace vanished after the restart" needs the same trace here as everywhere
// else — the bare `catch { return false; }` lost the reason for good (AGENTS.md §7/§8, PR #3381
// review). A classified failure keeps its own code, frames and cause chain; nothing else about the
// read changes: it still fails closed rather than exposing a root verification cannot authorize.
function activeIdentityAvailable(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  correlationId: string | undefined,
): boolean {
  const ensureIdentity = ctx.deps.provisioning.ensureIdentity;
  if (ensureIdentity === undefined) {
    logIdentityRepairFailure(ctx, instance, correlationId, identityRepairUnavailable());
    return false;
  }
  try {
    ensureIdentity(instance);
    return true;
  } catch (error) {
    logIdentityRepairFailure(ctx, instance, correlationId, error);
    return false;
  }
}

// A seam this server does not carry cannot repair anything: the same code the provisioning seam
// itself raises when an identity registration cannot be completed, so the log keeps one vocabulary
// for "the managed identity could not be established" regardless of which half was missing.
function identityRepairUnavailable(): TaskWorkspaceError {
  return new TaskWorkspaceError(
    "PROVISIONING_FAILED",
    "managed workspace identity repair is unavailable",
  );
}

function logIdentityRepairFailure(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  correlationId: string | undefined,
  error: unknown,
): void {
  logWorkspaceLifecycleFailure(
    ctx.deps,
    { operation: "activate", workspaceIdentitySeed: instance.workspaceId, correlationId },
    error instanceof TaskWorkspaceError
      ? error
      : new TaskWorkspaceError(
          "PROVISIONING_FAILED",
          "managed workspace identity repair failed",
          [],
          { cause: error },
        ),
  );
}

// Resolves the #444 transition context for a direct (pause / handoff) action. The actor holds the
// mutation lock by construction unless ANOTHER actor holds a live lock (then it is contention, not a
// transition rejection). worktree-clean is the persisted drift signal; path-contained is the managed
// worktree still being present on disk.
function resolveTransitionContext(
  ctx: LifecycleCtx,
  instance: WorkspaceInstance,
  requestedBy: string,
  nowMs: number,
): TaskWorkspaceTransitionContext {
  if (lockIsLive(instance.lock, nowMs, ctx.lockTtlMs) && instance.lock?.owner !== requestedBy) {
    throw new TaskWorkspaceError("LOCK_CONTENTION", "workspace is locked by another actor");
  }
  return {
    lockHeldByActor: true,
    pathContained:
      isManagedTargetContained(ctx.deps.managedRoot, instance.managedWorktreePath) &&
      managedTargetExists(instance.managedWorktreePath),
    worktreeClean: !instance.driftMarkers.includes("uncommitted-changes"),
    branchReady: true,
    providerReady: false,
    operatorApproved: false,
  };
}

function runDirectTransition(
  ctx: LifecycleCtx,
  request: WorkspaceLifecycleActionRequest,
  spec: DirectTransitionSpec,
): WorkspaceLifecycleActionResult {
  if (!isBoundedNonEmpty(request.requestedBy)) {
    throw new TaskWorkspaceError("INVALID_REQUEST", "requestedBy is required");
  }
  assertSafeFieldValue(request.requestedBy, "requestedBy");
  const instance = loadInstance(ctx, request.workspaceId);
  const nowMs = ctx.deps.now();
  const context = admitTransition(ctx, instance, spec, request, nowMs);
  const validation = validateTaskWorkspaceTransition({
    from: instance.lifecycleState,
    to: spec.to,
    context,
  });
  if (!validation.ok) {
    throw new TaskWorkspaceError(
      "ILLEGAL_TRANSITION",
      `cannot ${spec.operation} workspace from ${instance.lifecycleState}`,
      validation.reasons,
    );
  }
  const fromState = instance.lifecycleState;
  const persisted = ctx.deps.store.upsert({
    ...instance,
    lifecycleState: spec.to,
    lock: null,
    updatedAt: isoFrom(nowMs),
  });
  if (
    spec.clearPointerIfActive &&
    ctx.deps.activePointerStore.get()?.workspaceId === persisted.workspaceId
  ) {
    ctx.deps.activePointerStore.clear();
  }
  emit(ctx, {
    operation: spec.operation,
    outcome: spec.outcome,
    type: spec.eventType,
    instance: persisted,
    fromState,
    nowMs,
    correlationId: request.correlationId,
  });
  return { instance: persisted, binding: buildBinding(persisted) };
}

// The activation writes the target's row, so the guard checks that row too: a Workbench cannot
// select a task workspace another Workbench's run works in (no Workbench starts a task another
// Workbench holds live, owner decision 2026-12-12); the same repository stays open in several.
function activationAdmission(request: SetActiveWorkspaceRequest): () => void {
  return (): void => {
    request.admit?.({ kind: "pointer" });
    request.admit?.({ kind: "workspace-transition", workspaceId: request.workspaceId });
  };
}

async function setActiveImpl(
  ctx: LifecycleCtx,
  request: SetActiveWorkspaceRequest,
): Promise<ActiveWorkspaceView> {
  if (!isBoundedNonEmpty(request.requestedBy)) {
    throw new TaskWorkspaceError("INVALID_REQUEST", "requestedBy is required");
  }
  // requestedBy is persisted as the active-pointer `setBy`; reject control/zero-width/bidi here so the
  // operator-visible pointer can never carry a spoofed actor name.
  assertSafeFieldValue(request.requestedBy, "requestedBy");
  // The write guard before anything changes, so a refusal leaves the target and its lock as they
  // were; it runs again right before the pointer write (see SetActiveWorkspaceRequest).
  request.admit?.({ kind: "pointer" });
  // Delegate the lifecycle walk (paused/active → active, drift + lock checks, persistence, evidence)
  // to the #445 service. That call already serializes on the target's `ws:` key (#449, ADR-0093 D1), so
  // we must NOT re-acquire `ws:` here — the in-process mutex is not reentrant. Only on success do we
  // record the active pointer — the switch is atomic from the surfaces' view because the derived binding
  // flips in one persisted step.
  // activate validates the workspace under its lock; avoid an unlocked duplicate store read here.
  const result = await ctx.deps.provisioning.activate({
    workspaceId: request.workspaceId,
    // taskId "" intentionally skips activate's optional taskId cross-check — at switch time identity is
    // the workspaceId only, and the store lookup by workspaceId is the authoritative identity gate.
    taskId: "",
    requestedBy: request.requestedBy,
    acquireLock: request.acquireLock,
    correlationId: request.correlationId,
    // The activation writes the target's row, so the guard also checks that row is free.
    ...(request.admit === undefined ? {} : { admit: activationAdmission(request) }),
  });
  // The pointer flip is serialized per repository under the `active:` key so two concurrent switches in
  // the same repository cannot tear the singleton pointer write. Sequenced AFTER activate (whose `ws:`
  // lock has already drained), never nested inside it. Because `ws:` was released between activate and
  // here, a concurrent pause/abandon/cleanup on the same workspace may have moved it out of `active`; we
  // RE-VERIFY the live state inside the `active:` critical section before binding the singleton pointer,
  // so the switch can never durably advertise a paused/abandoned task as active (#449 AC1, ADR-0093 D1).
  // getById + set are synchronous here, so no flow can interleave between the check and the write.
  const pointer = await ctx.deps.mutex.runExclusive(
    [activePointerKey(result.instance.repositoryId)],
    () => {
      const current = ctx.deps.store.getById(result.instance.workspaceId);
      if (current?.lifecycleState !== "active") {
        throw new TaskWorkspaceError(
          "LOCK_CONTENTION",
          "workspace state changed during activation; retry",
        );
      }
      assertBindableManagedPath(ctx, current);
      // The write guard's last check, right before the pointer moves (see SetActiveWorkspaceRequest).
      request.admit?.({ kind: "pointer" });
      return ctx.deps.activePointerStore.set({
        workspaceId: current.workspaceId,
        setBy: request.requestedBy,
        atIso: isoFrom(ctx.deps.now()),
      });
    },
  );
  return { instance: result.instance, binding: result.binding, pointer };
}

// The active read's self-healing writes (a drift flag, clearing the pointer) deliberately do not
// pass the Workbench write guard: they are no action of another Workbench but the fail-closed answer
// to a fact the read proved (the worktree is gone, its identity changed, its root cannot be
// authorized). Exposing that root to a run instead would cross the trust boundary; the run's own
// root-access check refuses the same root (parallel Workbenches, 2026-12-12).
function getActiveImpl(
  ctx: LifecycleCtx,
  correlationId: string | undefined,
): ActiveWorkspaceView | undefined {
  const pointer = ctx.deps.activePointerStore.get();
  if (pointer === undefined) return undefined;
  const instance = ctx.deps.store.getById(pointer.workspaceId);
  if (instance === undefined) {
    // Defensive: a dangling pointer (instance deleted without the FK cascade firing) self-heals to
    // unbound mode rather than reporting a phantom active workspace.
    ctx.deps.activePointerStore.clear();
    return undefined;
  }
  if (instance.executionLocation === "local") return undefined;
  if (!exposableOrThrow(ctx, instance, correlationId)) {
    ctx.deps.activePointerStore.clear();
    return undefined;
  }
  // Persisted active pointers can outlive the server version that introduced managed-root
  // Project/Manifest identity. Repair that server-owned identity before any surface receives the
  // binding; this seam deliberately cannot initialize trust. Failure clears the pointer and leaves
  // the application unbound instead of exposing a root that verification cannot authorize.
  if (!activeIdentityAvailable(ctx, instance, correlationId)) {
    ctx.deps.activePointerStore.clear();
    return undefined;
  }
  return { instance, binding: buildBinding(instance), pointer };
}

function listImpl(ctx: LifecycleCtx, repositoryRoot: string): readonly WorkspaceInstance[] {
  if (!isBoundedNonEmpty(repositoryRoot)) {
    throw new TaskWorkspaceError("INVALID_REQUEST", "repository root is required");
  }
  return ctx.deps.store
    .listByRepository(deriveRepositoryId(repositoryRoot))
    .filter((instance) => instance.executionLocation !== "local");
}

async function resumeImpl(
  ctx: LifecycleCtx,
  request: WorkspaceLifecycleActionRequest,
): Promise<WorkspaceLifecycleActionResult> {
  const view = await setActiveImpl(ctx, {
    workspaceId: request.workspaceId,
    requestedBy: request.requestedBy,
    acquireLock: false,
    correlationId: request.correlationId,
    admit: request.admit,
  });
  return { instance: view.instance, binding: view.binding };
}

const PAUSE_SPEC: DirectTransitionSpec = {
  to: "paused",
  operation: "pause",
  outcome: "paused",
  eventType: "paused",
  clearPointerIfActive: true,
  requiresIdentityProof: false,
};

const HANDOFF_SPEC: DirectTransitionSpec = {
  to: "handoff-ready",
  operation: "handoff",
  outcome: "handoff-prepared",
  eventType: "handoff-prepared",
  clearPointerIfActive: false,
  requiresIdentityProof: true,
};

function runLoggedSetActive(
  ctx: LifecycleCtx,
  request: SetActiveWorkspaceRequest,
): Promise<ActiveWorkspaceView> {
  return runWithWorkspaceLifecycleFailureLogging(
    ctx.deps,
    {
      operation: "activate",
      workspaceIdentitySeed: request.workspaceId,
      correlationId: request.correlationId,
    },
    () => setActiveImpl(ctx, request),
  );
}

function runLoggedDirectTransition(
  ctx: LifecycleCtx,
  request: WorkspaceLifecycleActionRequest,
  spec: DirectTransitionSpec,
): Promise<WorkspaceLifecycleActionResult> {
  return runWithWorkspaceLifecycleFailureLogging(
    ctx.deps,
    {
      operation: spec.operation,
      workspaceIdentitySeed: request.workspaceId,
      correlationId: request.correlationId,
    },
    () =>
      ctx.deps.mutex.runExclusive([workspaceKey(request.workspaceId)], () =>
        runDirectTransition(ctx, request, spec),
      ),
  );
}

function runLoggedResume(
  ctx: LifecycleCtx,
  request: WorkspaceLifecycleActionRequest,
): Promise<WorkspaceLifecycleActionResult> {
  return runWithWorkspaceLifecycleFailureLogging(
    ctx.deps,
    {
      operation: "resume",
      workspaceIdentitySeed: request.workspaceId,
      correlationId: request.correlationId,
    },
    () => resumeImpl(ctx, request),
  );
}

export function createWorkspaceLifecycleService(
  deps: WorkspaceLifecycleServiceDeps,
): WorkspaceLifecycleService {
  const ctx: LifecycleCtx = { deps, lockTtlMs: resolveLockTtl(deps.lockTtlMs) };
  return {
    list: (repositoryRoot: string): readonly WorkspaceInstance[] => listImpl(ctx, repositoryRoot),
    listAll: (): readonly WorkspaceInstance[] =>
      deps.store.listAll().filter((instance) => instance.executionLocation !== "local"),
    getActive: (correlationId?: string): ActiveWorkspaceView | undefined =>
      getActiveImpl(ctx, correlationId),
    setActive: (request: SetActiveWorkspaceRequest): Promise<ActiveWorkspaceView> =>
      runLoggedSetActive(ctx, request),
    activeWorkspaceId: (): string | undefined => deps.activePointerStore.get()?.workspaceId,
    activeRepositoryRoot: (): string | undefined => {
      const pointer = deps.activePointerStore.get();
      return pointer === undefined
        ? undefined
        : deps.store.getById(pointer.workspaceId)?.repositoryRoot;
    },
    onBindingChange: deps.activePointerStore.onBindingChange,
    clearActive: (): void => {
      // The server's write guard runs in the guarded lifecycle right before this call.
      deps.activePointerStore.clear();
    },
    // pause / handoff are direct transitions on one instance — serialized under its `ws:` key (#449,
    // ADR-0093 D1) so they cannot race a concurrent activate/repair/cleanup of the same workspace.
    pause: (request: WorkspaceLifecycleActionRequest): Promise<WorkspaceLifecycleActionResult> =>
      runLoggedDirectTransition(ctx, request, PAUSE_SPEC),
    resume: (request: WorkspaceLifecycleActionRequest): Promise<WorkspaceLifecycleActionResult> =>
      runLoggedResume(ctx, request),
    prepareHandoff: (
      request: WorkspaceLifecycleActionRequest,
    ): Promise<WorkspaceLifecycleActionResult> =>
      runLoggedDirectTransition(ctx, request, HANDOFF_SPEC),
  };
}
