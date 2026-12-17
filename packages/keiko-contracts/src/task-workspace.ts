// Public type contracts for the task-scoped isolated workspace domain (Issue #444, Epic #443).
// Ownership: the task-workspace domain — what a task-scoped isolated workspace IS, how a task binds
// to it, its lifecycle state machine, drift/recovery semantics, and the read-only vs mutating
// operation authority. Disjoint from the subsystems it DELEGATES to: it never re-implements Git
// mutation (owned by git-delivery.ts, #470), editor/runtime context (owned by editor-agent.ts /
// editor-session.ts, #1491), terminal mutation (keiko-tools terminal policy, ADR-0018), or workspace
// discovery + path containment (owned by @oscharko-dev/keiko-workspace). The delegation boundary is
// encoded as data in TASK_WORKSPACE_DELEGATED_SUBSYSTEMS so a second copy of any of those subsystems
// is structurally prevented (AC4).
//
// Leaf-package rules (ADR-0019): pure types, frozen `as const` tables, and pure functions only. No IO,
// no clock, no crypto, no randomness, and no imports of any @oscharko-dev/* package. Hashes, ids, and
// correlation ids are produced by callers (opaque strings); timestamps are caller-provided ISO strings.
// CONTENT-FREE invariant (SC3): every persisted/audit field is an opaque id/hash, a count, a boolean
// flag, an enum, an ISO timestamp string, or a branch/path name — NEVER source text, secrets, tokens,
// raw provider payloads, or unbounded command output. Enforced at runtime by rejecting any unknown
// key against a closed allowlist in EVERY persisted-object validator — the audit event
// (validateWorkspaceEvent / WORKSPACE_EVENT_ALLOWED_KEYS), the durable instance
// (validateWorkspaceInstance / WORKSPACE_INSTANCE_ALLOWED_KEYS), the binding
// (validateWorkspaceBinding / WORKSPACE_BINDING_ALLOWED_KEYS), and the activation intent
// (validateWorkspaceActivation / WORKSPACE_ACTIVATION_ALLOWED_KEYS) — so a downstream persistence
// layer that trusts `.ok` cannot store smuggled content through any shape.

import { compareStrings } from "./comparators.js";
import {
  hasOnlyWorkspaceKeys,
  isCanonicalWorkspaceRoot,
  isWorkspaceManifestDigest,
  isWorkspaceManifestRef,
  isWorkspaceRecord,
  isWorkspaceRootIdentityDigest,
  isWorkspaceRootRef,
  workspaceCanonicalRootsDoNotOverlap,
} from "./workspace-contract-primitives.js";
import type {
  WorkspaceManifestDigest,
  WorkspaceManifestRef,
  WorkspaceRootIdentityDigest,
  WorkspaceRootRef,
} from "./workspace-contract-primitives.js";
import { WORKSPACE_MANIFEST_MAX_ROOTS } from "./workspace-manifest.js";

export const TASK_WORKSPACE_SCHEMA_VERSION = "1" as const;

// ─── Local type guards (copied per leaf convention; see git-repository.ts) ──────

function isRecord(input: unknown): input is Readonly<Record<string, unknown>> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function isNonEmptyString(input: unknown): input is string {
  return typeof input === "string" && input.length > 0;
}

function isBoolean(input: unknown): input is boolean {
  return typeof input === "boolean";
}

// Collect "unknown key not allowed" reasons for a content-free object: any key outside the closed
// allowlist is treated as an attempt to smuggle source text / secrets / tokens / raw payloads, so
// the validator rejects it (SC3). Shared by the audit-event validator AND the persisted-object
// validators (instance/binding/activation) so the content-free invariant is enforced uniformly
// across the durable surface, not only the event stream.
function unknownKeyReasons(
  input: Readonly<Record<string, unknown>>,
  allowedKeys: readonly string[],
): string[] {
  const reasons: string[] = [];
  for (const key of Object.keys(input)) {
    if (!allowedKeys.includes(key)) {
      reasons.push(`unknown key not allowed (content-free): ${key}`);
    }
  }
  return reasons;
}

// ─── Validation result type (same shape as git-repository.ts validators) ────────

export interface TaskWorkspaceValidationOk {
  readonly ok: true;
}

export interface TaskWorkspaceValidationFail {
  readonly ok: false;
  readonly reasons: readonly string[];
}

export type TaskWorkspaceValidation = TaskWorkspaceValidationOk | TaskWorkspaceValidationFail;

// ─── Lifecycle states (10) ──────────────────────────────────────────────────────

export type TaskWorkspaceLifecycleState =
  | "provisioning"
  | "active"
  | "paused"
  | "handoff-ready"
  | "archived"
  | "merged"
  | "abandoned"
  | "recovery-required"
  | "failed"
  | "cleanup-pending";

export const TASK_WORKSPACE_LIFECYCLE_STATES: readonly TaskWorkspaceLifecycleState[] = [
  "provisioning",
  "active",
  "paused",
  "handoff-ready",
  "archived",
  "merged",
  "abandoned",
  "recovery-required",
  "failed",
  "cleanup-pending",
] as const;

export function isTaskWorkspaceLifecycleState(
  value: unknown,
): value is TaskWorkspaceLifecycleState {
  return (
    typeof value === "string" &&
    TASK_WORKSPACE_LIFECYCLE_STATES.includes(value as TaskWorkspaceLifecycleState)
  );
}

// ─── Legal transition matrix (AC2) ────────────────────────────────────────────────
// Self-transitions (from === to) are ILLEGAL: no state lists itself as a successor.

export const TASK_WORKSPACE_LEGAL_TRANSITIONS: Readonly<
  Record<TaskWorkspaceLifecycleState, readonly TaskWorkspaceLifecycleState[]>
> = {
  provisioning: ["active", "recovery-required", "failed", "cleanup-pending"],
  active: ["paused", "handoff-ready", "recovery-required", "failed", "cleanup-pending"],
  paused: [
    "active",
    "handoff-ready",
    "archived",
    "abandoned",
    "recovery-required",
    "cleanup-pending",
  ],
  "handoff-ready": [
    "active",
    "merged",
    "archived",
    "abandoned",
    "recovery-required",
    "cleanup-pending",
  ],
  merged: ["archived", "cleanup-pending"],
  archived: ["cleanup-pending"],
  abandoned: ["cleanup-pending"],
  "recovery-required": ["active", "paused", "failed", "abandoned", "cleanup-pending"],
  failed: ["recovery-required", "abandoned", "cleanup-pending"],
  "cleanup-pending": ["archived", "abandoned", "recovery-required"],
} as const;

// `from`/`to` are guarded with isTaskWorkspaceLifecycleState before the table lookup so a
// post-deserialization or wire-supplied non-state value (e.g. "", "__proto__", "constructor", a
// number, null) fails CLOSED — returns false / [] — instead of throwing or resolving to a
// prototype-chain value. This keeps every exported predicate throw-free on `unknown` input,
// matching the sibling validators (ADR-0088 D6).
export function isLegalTaskWorkspaceTransition(
  from: TaskWorkspaceLifecycleState,
  to: TaskWorkspaceLifecycleState,
): boolean {
  if (!isTaskWorkspaceLifecycleState(from) || !isTaskWorkspaceLifecycleState(to)) return false;
  return TASK_WORKSPACE_LEGAL_TRANSITIONS[from].includes(to);
}

export function nextLegalTaskWorkspaceStates(
  from: TaskWorkspaceLifecycleState,
): readonly TaskWorkspaceLifecycleState[] {
  if (!isTaskWorkspaceLifecycleState(from)) return [];
  return TASK_WORKSPACE_LEGAL_TRANSITIONS[from];
}

// ─── Transition preconditions (SC4) ─────────────────────────────────────────────

export type TaskWorkspaceTransitionPrecondition =
  | "lock-held-by-actor"
  | "path-contained"
  | "worktree-clean"
  | "branch-ready"
  | "provider-ready"
  | "operator-approval";

export const TASK_WORKSPACE_TRANSITION_PRECONDITIONS: readonly TaskWorkspaceTransitionPrecondition[] =
  [
    "lock-held-by-actor",
    "path-contained",
    "worktree-clean",
    "branch-ready",
    "provider-ready",
    "operator-approval",
  ] as const;

export function isTaskWorkspaceTransitionPrecondition(
  value: unknown,
): value is TaskWorkspaceTransitionPrecondition {
  return (
    typeof value === "string" &&
    TASK_WORKSPACE_TRANSITION_PRECONDITIONS.includes(value as TaskWorkspaceTransitionPrecondition)
  );
}

// Data table keyed `${from}->${to}`. Every LEGAL transition that carries a precondition is listed;
// any legal transition absent from this table defaults to no preconditions ([]). All
// `*->cleanup-pending` transitions require operator-approval. Illegal transitions never reach this
// table — they are rejected first by validateTaskWorkspaceTransition.
const TASK_WORKSPACE_TRANSITION_PRECONDITION_TABLE: Readonly<
  Record<string, readonly TaskWorkspaceTransitionPrecondition[]>
> = {
  "provisioning->active": ["lock-held-by-actor", "path-contained", "branch-ready"],
  "provisioning->recovery-required": ["lock-held-by-actor"],
  "provisioning->failed": [],
  "provisioning->cleanup-pending": ["operator-approval"],
  "active->paused": ["lock-held-by-actor"],
  "active->handoff-ready": ["lock-held-by-actor", "worktree-clean"],
  "active->recovery-required": [],
  "active->failed": [],
  "active->cleanup-pending": ["operator-approval"],
  "paused->active": ["lock-held-by-actor", "path-contained"],
  "paused->handoff-ready": ["lock-held-by-actor", "worktree-clean"],
  "paused->archived": ["operator-approval"],
  "paused->abandoned": ["operator-approval"],
  "paused->recovery-required": [],
  "paused->cleanup-pending": ["operator-approval"],
  "handoff-ready->active": ["lock-held-by-actor", "path-contained"],
  "handoff-ready->merged": ["provider-ready", "operator-approval"],
  "handoff-ready->archived": ["operator-approval"],
  "handoff-ready->abandoned": ["operator-approval"],
  "handoff-ready->recovery-required": [],
  "handoff-ready->cleanup-pending": ["operator-approval"],
  "merged->archived": ["operator-approval"],
  "merged->cleanup-pending": ["operator-approval"],
  "archived->cleanup-pending": ["operator-approval"],
  "abandoned->cleanup-pending": ["operator-approval"],
  "recovery-required->active": ["lock-held-by-actor", "path-contained"],
  "recovery-required->paused": ["lock-held-by-actor"],
  "recovery-required->failed": [],
  "recovery-required->abandoned": ["operator-approval"],
  "recovery-required->cleanup-pending": ["operator-approval"],
  "failed->recovery-required": [],
  "failed->abandoned": ["operator-approval"],
  "failed->cleanup-pending": ["operator-approval"],
  "cleanup-pending->archived": ["lock-held-by-actor", "worktree-clean"],
  "cleanup-pending->abandoned": ["operator-approval"],
  "cleanup-pending->recovery-required": [],
} as const;

export function requiredTaskWorkspaceTransitionPreconditions(
  from: TaskWorkspaceLifecycleState,
  to: TaskWorkspaceLifecycleState,
): readonly TaskWorkspaceTransitionPrecondition[] {
  return TASK_WORKSPACE_TRANSITION_PRECONDITION_TABLE[`${from}->${to}`] ?? [];
}

// Caller-resolved boolean facts about the current attempt. Each maps to one precondition.
export interface TaskWorkspaceTransitionContext {
  readonly lockHeldByActor: boolean;
  readonly pathContained: boolean;
  readonly worktreeClean: boolean;
  readonly branchReady: boolean;
  readonly providerReady: boolean;
  readonly operatorApproved: boolean;
}

const PRECONDITION_CONTEXT_KEY: Readonly<
  Record<TaskWorkspaceTransitionPrecondition, keyof TaskWorkspaceTransitionContext>
> = {
  "lock-held-by-actor": "lockHeldByActor",
  "path-contained": "pathContained",
  "worktree-clean": "worktreeClean",
  "branch-ready": "branchReady",
  "provider-ready": "providerReady",
  "operator-approval": "operatorApproved",
} as const;

export interface TaskWorkspaceTransitionInput {
  readonly from: TaskWorkspaceLifecycleState;
  readonly to: TaskWorkspaceLifecycleState;
  readonly context: TaskWorkspaceTransitionContext;
}

export function validateTaskWorkspaceTransition(
  input: TaskWorkspaceTransitionInput,
): TaskWorkspaceValidation {
  const { from, to, context } = input;
  if (!isLegalTaskWorkspaceTransition(from, to)) {
    return { ok: false, reasons: [`illegal transition from ${from} to ${to}`] };
  }
  const reasons: string[] = [];
  for (const precondition of requiredTaskWorkspaceTransitionPreconditions(from, to)) {
    if (!context[PRECONDITION_CONTEXT_KEY[precondition]]) {
      reasons.push(`unmet precondition: ${precondition}`);
    }
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

// ─── Health states ────────────────────────────────────────────────────────────

export type TaskWorkspaceHealth =
  "healthy" | "degraded" | "drifted" | "locked-out" | "missing" | "unknown";

export const TASK_WORKSPACE_HEALTH_STATES: readonly TaskWorkspaceHealth[] = [
  "healthy",
  "degraded",
  "drifted",
  "locked-out",
  "missing",
  "unknown",
] as const;

export function isTaskWorkspaceHealth(value: unknown): value is TaskWorkspaceHealth {
  return (
    typeof value === "string" && TASK_WORKSPACE_HEALTH_STATES.includes(value as TaskWorkspaceHealth)
  );
}

// ─── Drift markers ──────────────────────────────────────────────────────────────

export type TaskWorkspaceDriftMarker =
  | "worktree-missing"
  | "gitdir-mismatch"
  | "head-moved"
  | "branch-deleted"
  | "uncommitted-changes"
  | "lock-stale"
  | "path-escape"
  | "pointer-stale"
  // The stored identity predates the current identity rule, under which the worktree's authenticity
  // is unproven — not disproven, and not proven intact either. A distinct marker because it is a
  // MIGRATION to resolve by inspection and re-registration, not evidence of a defect on the
  // customer's disk: an export that cannot separate it from a real pointer change sends an operator
  // to the wrong incident.
  | "identity-schema-retired"
  // This filesystem reports no durable creation time, so no identity can be derived at all
  // (ADR-0155's FILESYSTEM_IDENTITY_UNSUPPORTED at the managed boundary). Nothing about the
  // customer's disk changed; reporting it as a replaced worktree sends them to the wrong action.
  | "identity-unsupported";

export const TASK_WORKSPACE_DRIFT_MARKERS: readonly TaskWorkspaceDriftMarker[] = [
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
] as const;

export function isTaskWorkspaceDriftMarker(value: unknown): value is TaskWorkspaceDriftMarker {
  return (
    typeof value === "string" &&
    TASK_WORKSPACE_DRIFT_MARKERS.includes(value as TaskWorkspaceDriftMarker)
  );
}

// ─── Lock ───────────────────────────────────────────────────────────────────────

export type WorkspaceLockReason = "provisioning" | "activation" | "mutation" | "repair" | "cleanup";

export const WORKSPACE_LOCK_REASONS: readonly WorkspaceLockReason[] = [
  "provisioning",
  "activation",
  "mutation",
  "repair",
  "cleanup",
] as const;

export function isWorkspaceLockReason(value: unknown): value is WorkspaceLockReason {
  return typeof value === "string" && WORKSPACE_LOCK_REASONS.includes(value as WorkspaceLockReason);
}

export interface WorkspaceLock {
  readonly lockId: string;
  readonly owner: string;
  readonly reason: WorkspaceLockReason;
  readonly acquiredAt: string;
  readonly expiresAt?: string;
}

// ─── Failure classification ───────────────────────────────────────────────────────
// The caller-facing failure vocabulary (Issue #449, ADR-0093). It is a DISTINCT axis from the
// evidence-recording outcome (`blocked`/`failed`/`retry-required`): the outcome describes what the
// ledger saw, this class describes what the CALLER should do next. The keiko-server error taxonomy maps
// every `TaskWorkspaceErrorCode` onto exactly one of these classes (`classifyTaskWorkspaceError`), so a
// BFF/UI caller can branch on a stable, content-free signal instead of a raw code list.
//
//   retryable     — transient/contended; the SAME request may succeed if retried as-is (e.g. a live
//                   advisory lock held by another actor that will expire).
//   repairable    — a drift/partial state that #447 reconciliation + repair resolves; a bare retry would
//                   re-hit the same stale condition, so the caller routes to repair.
//   blocked       — a precondition/validation/conflict gate; the caller must change inputs or environment.
//   policy-denied — an authority/approval gate (operator approval, eligibility); needs governance, not retry.
//   terminal      — a non-recoverable server fault; do not retry without out-of-band intervention.
export type WorkspaceFailureClass =
  "retryable" | "repairable" | "blocked" | "policy-denied" | "terminal";

export const WORKSPACE_FAILURE_CLASSES: readonly WorkspaceFailureClass[] = [
  "retryable",
  "repairable",
  "blocked",
  "policy-denied",
  "terminal",
] as const;

export function isWorkspaceFailureClass(value: unknown): value is WorkspaceFailureClass {
  return (
    typeof value === "string" && WORKSPACE_FAILURE_CLASSES.includes(value as WorkspaceFailureClass)
  );
}

// ─── Recovery hint ────────────────────────────────────────────────────────────────
// WORKSPACE recovery only. GIT-MUTATION recovery stays owned by #470 (git-delivery recovery hints).

export type WorkspaceRecoveryStrategy =
  | "reconcile-pointer"
  | "recreate-worktree"
  | "reattach-branch"
  | "release-stale-lock"
  | "commit-or-stash-required"
  // Adopt the worktree's CURRENT commit as the verified head. It mutates neither Git nor the
  // filesystem: it only replaces the recorded baseline `head-moved` is measured against, so a
  // workspace whose HEAD moved outside Keiko can be returned to service instead of being stranded
  // forever behind a strategy nothing could execute (#3382).
  | "accept-moved-head"
  | "operator-repair"
  | "abandon-and-cleanup";

export const WORKSPACE_RECOVERY_STRATEGIES: readonly WorkspaceRecoveryStrategy[] = [
  "reconcile-pointer",
  "recreate-worktree",
  "reattach-branch",
  "release-stale-lock",
  "commit-or-stash-required",
  "accept-moved-head",
  "operator-repair",
  "abandon-and-cleanup",
] as const;

export function isWorkspaceRecoveryStrategy(value: unknown): value is WorkspaceRecoveryStrategy {
  return (
    typeof value === "string" &&
    WORKSPACE_RECOVERY_STRATEGIES.includes(value as WorkspaceRecoveryStrategy)
  );
}

export const WORKSPACE_CLEANUP_MODES = ["request", "complete"] as const;
export type WorkspaceCleanupMode = (typeof WORKSPACE_CLEANUP_MODES)[number];

export function isWorkspaceCleanupMode(value: unknown): value is WorkspaceCleanupMode {
  return (
    typeof value === "string" && WORKSPACE_CLEANUP_MODES.includes(value as WorkspaceCleanupMode)
  );
}

export interface WorkspaceRecoveryHint {
  readonly marker: TaskWorkspaceDriftMarker;
  readonly strategy: WorkspaceRecoveryStrategy;
  readonly operatorActionRequired: boolean;
}

// ─── Surfaces ─────────────────────────────────────────────────────────────────────

export type WorkspaceSurface =
  "chat" | "files" | "terminal" | "browser" | "editor" | "runtime" | "git-delivery" | "review";

export const TASK_WORKSPACE_SURFACES: readonly WorkspaceSurface[] = [
  "chat",
  "files",
  "terminal",
  "browser",
  "editor",
  "runtime",
  "git-delivery",
  "review",
] as const;

export function isWorkspaceSurface(value: unknown): value is WorkspaceSurface {
  return typeof value === "string" && TASK_WORKSPACE_SURFACES.includes(value as WorkspaceSurface);
}

// ─── Content-free audit event (SC3) ──────────────────────────────────────────────

export type WorkspaceEventType =
  | "provisioned"
  | "activated"
  | "paused"
  | "resumed"
  | "handoff-prepared"
  | "merged"
  | "archived"
  | "abandoned"
  | "recovery-flagged"
  | "repaired"
  | "cleanup-requested"
  | "cleanup-completed"
  | "lock-acquired"
  | "lock-released"
  | "drift-detected"
  | "health-changed"
  | "transition-rejected";

export const WORKSPACE_EVENT_TYPES: readonly WorkspaceEventType[] = [
  "provisioned",
  "activated",
  "paused",
  "resumed",
  "handoff-prepared",
  "merged",
  "archived",
  "abandoned",
  "recovery-flagged",
  "repaired",
  "cleanup-requested",
  "cleanup-completed",
  "lock-acquired",
  "lock-released",
  "drift-detected",
  "health-changed",
  "transition-rejected",
] as const;

export function isWorkspaceEventType(value: unknown): value is WorkspaceEventType {
  return typeof value === "string" && WORKSPACE_EVENT_TYPES.includes(value as WorkspaceEventType);
}

export interface WorkspaceEvent {
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly eventId: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly type: WorkspaceEventType;
  readonly at: string;
  readonly correlationId: string;
  readonly fromState?: TaskWorkspaceLifecycleState;
  readonly toState?: TaskWorkspaceLifecycleState;
  readonly health?: TaskWorkspaceHealth;
  readonly driftMarkers?: readonly TaskWorkspaceDriftMarker[];
  readonly lockId?: string;
}

// The closed set of keys a WorkspaceEvent may carry. Any other key means an attempt to smuggle
// source text / secrets / raw payloads through the audit stream, so the validator rejects it (SC3).
export const WORKSPACE_EVENT_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "eventId",
  "workspaceId",
  "taskId",
  "type",
  "at",
  "correlationId",
  "fromState",
  "toState",
  "health",
  "driftMarkers",
  "lockId",
] as const;

// Optional lifecycle-transition fields (fromState/toState/health): only checked when present, since
// not every event type carries a transition. Split out of validateWorkspaceEvent to keep it within
// the complexity budget while preserving the exact same checks in the same order.
function validateWorkspaceEventLifecycleFields(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (input.fromState !== undefined && !isTaskWorkspaceLifecycleState(input.fromState)) {
    reasons.push("fromState invalid");
  }
  if (input.toState !== undefined && !isTaskWorkspaceLifecycleState(input.toState)) {
    reasons.push("toState invalid");
  }
  if (input.health !== undefined && !isTaskWorkspaceHealth(input.health)) {
    reasons.push("health invalid");
  }
}

// Optional driftMarkers/lockId fields: only checked when present. Split out of validateWorkspaceEvent
// alongside validateWorkspaceEventLifecycleFields for the same reason.
function validateWorkspaceEventDriftAndLock(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (input.driftMarkers !== undefined) {
    if (!Array.isArray(input.driftMarkers)) reasons.push("driftMarkers must be an array");
    else if (!input.driftMarkers.every(isTaskWorkspaceDriftMarker)) {
      reasons.push("driftMarkers contains an invalid marker");
    }
  }
  if (input.lockId !== undefined && !isNonEmptyString(input.lockId)) {
    reasons.push("lockId must be a non-empty string when present");
  }
}

export function validateWorkspaceEvent(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["event must be an object"] };
  const reasons: string[] = unknownKeyReasons(input, WORKSPACE_EVENT_ALLOWED_KEYS);
  if (input.schemaVersion !== TASK_WORKSPACE_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  for (const key of ["eventId", "workspaceId", "taskId", "at", "correlationId"] as const) {
    if (!isNonEmptyString(input[key])) reasons.push(`${key} must be a non-empty string`);
  }
  if (!isWorkspaceEventType(input.type)) reasons.push("type invalid");
  validateWorkspaceEventLifecycleFields(input, reasons);
  validateWorkspaceEventDriftAndLock(input, reasons);
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

// ─── WorkspaceInstance (durable persisted object) ──────────────────────────────────

export interface WorkspaceInstance {
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly repositoryId: string;
  readonly repositoryRoot: string;
  readonly baseBranch: string;
  readonly taskBranch: string;
  /** Omitted on existing managed task workspaces. A local checkout is the repository root itself. */
  readonly executionLocation?: "local" | "worktree";
  /**
   * Omitted on every repository workspace. `"folder"` is an ordinary directory that is not a Git
   * repository, bound in place (`executionLocation: "local"`): it carries no branch, no worktree and
   * no HEAD, and repository delivery is unavailable in it (owner decision 2026-10-30, ADR-0124 D2).
   */
  readonly workspaceKind?: WorkspaceKind;
  readonly managedWorktreePath: string;
  readonly gitdirIdentity: string;
  readonly lifecycleState: TaskWorkspaceLifecycleState;
  readonly health: TaskWorkspaceHealth;
  readonly lock: WorkspaceLock | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastVerifiedAt?: string;
  readonly lastVerifiedHead?: string;
  readonly driftMarkers: readonly TaskWorkspaceDriftMarker[];
  readonly recoveryHints: readonly WorkspaceRecoveryHint[];
  readonly auditCorrelationId: string;
}

/** The folder selection authorized by a paired Workbench. */
export interface FolderWorkspaceSelectionIntent {
  readonly root: string;
  readonly requestedBy: string;
}

/** The opaque, single-use server receipt must stay private to the selection client. */
export interface FolderWorkspaceSelectionAttempt {
  readonly attemptToken: string;
}

export interface FolderWorkspaceSelectionRequest
  extends FolderWorkspaceSelectionIntent, FolderWorkspaceSelectionAttempt {}

/** A 202 response is pending. A 200 response permits a fresh read of the active slot. */
export type FolderWorkspaceSelectionSettlement =
  { readonly settled: false } | { readonly settled: true };

export const FOLDER_SELECTION_ATTEMPT_UNAVAILABLE = "FOLDER_SELECTION_ATTEMPT_UNAVAILABLE";

export type WorkspaceKind = "git" | "folder";

/** Namespace of a workspace bound in place to a local checkout; its SHA-256 identity follows. */
export const LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX = "local:";
/** Namespace of an ordinary folder bound without a repository; its SHA-256 identity follows. */
export const FOLDER_WORKSPACE_ID_PREFIX = "folder:";

const IN_PLACE_WORKSPACE_ID = new RegExp(
  `^(?:${LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX}|${FOLDER_WORKSPACE_ID_PREFIX})[a-f0-9]{64}$`,
  "u",
);

/** True for the id of a workspace bound in place: a local checkout or an ordinary folder. */
export function isInPlaceWorkspaceId(value: string): boolean {
  return IN_PLACE_WORKSPACE_ID.test(value);
}

/**
 * The branch both `baseBranch` and `taskBranch` carry in a folder workspace. It contains a space,
 * which is never a valid ref name, so it can neither name a real branch nor reach a Git command.
 */
export const FOLDER_WORKSPACE_BRANCH = "(folder - no branch)" as const;

/** True for an ordinary directory bound without a repository (owner decision 2026-10-30). */
export function isFolderWorkspace(
  instance: Pick<WorkspaceInstance, "workspaceKind"> | null | undefined,
): boolean {
  return instance?.workspaceKind === "folder";
}

/**
 * The stand-in for HEAD of a folder workspace: a folder has no commit, so its verified head is the
 * folder's own identity. It never names a Git object and no Git command may receive it.
 */
export function folderWorkspaceHead(gitdirIdentity: string): string {
  return `folder:${gitdirIdentity}`;
}

// A workspace still being created, failed or being removed never hosted a settled run.
const UNSETTLED_SOURCE_STATES: ReadonlySet<TaskWorkspaceLifecycleState> = new Set([
  "provisioning",
  "failed",
  "cleanup-pending",
]);

/**
 * The managed workspace another one was provisioned from (#3903 AC4, #3902 AC3): the one other
 * settled workspace of the same repository whose task branch is the workspace's base branch.
 * `undefined` when the workspace is unknown, or there is no such source or more than one.
 */
export function taskWorkspaceProvisioningSource(
  instances: readonly WorkspaceInstance[],
  workspaceId: string,
): WorkspaceInstance | undefined {
  const target = instances.find((instance) => instance.workspaceId === workspaceId);
  if (target === undefined) return undefined;
  const sources = instances.filter(
    (instance) =>
      instance.workspaceId !== target.workspaceId &&
      instance.repositoryId === target.repositoryId &&
      instance.taskBranch === target.baseBranch &&
      !UNSETTLED_SOURCE_STATES.has(instance.lifecycleState),
  );
  return sources.length === 1 ? sources[0] : undefined;
}

function validateWorkspaceLock(input: unknown, reasons: string[]): void {
  if (!isRecord(input)) {
    reasons.push("lock must be an object or null");
    return;
  }
  for (const key of ["lockId", "owner", "acquiredAt"] as const) {
    if (!isNonEmptyString(input[key])) reasons.push(`lock.${key} must be a non-empty string`);
  }
  if (!isWorkspaceLockReason(input.reason)) reasons.push("lock.reason invalid");
  if (input.expiresAt !== undefined && !isNonEmptyString(input.expiresAt)) {
    reasons.push("lock.expiresAt must be a non-empty string when present");
  }
}

function validateRecoveryHints(input: unknown, reasons: string[]): void {
  if (!Array.isArray(input)) {
    reasons.push("recoveryHints must be an array");
    return;
  }
  input.forEach((hint, index) => {
    if (!isRecord(hint)) {
      reasons.push(`recoveryHints[${String(index)}] must be an object`);
      return;
    }
    if (!isTaskWorkspaceDriftMarker(hint.marker)) {
      reasons.push(`recoveryHints[${String(index)}].marker invalid`);
    }
    if (!isWorkspaceRecoveryStrategy(hint.strategy)) {
      reasons.push(`recoveryHints[${String(index)}].strategy invalid`);
    }
    if (!isBoolean(hint.operatorActionRequired)) {
      reasons.push(`recoveryHints[${String(index)}].operatorActionRequired must be a boolean`);
    }
  });
}

// The closed set of top-level keys a persisted WorkspaceInstance may carry. Enforced by
// validateWorkspaceInstance so the durable record stays content-free (SC3): a #447 persistence layer
// that trusts `validateWorkspaceInstance(input).ok` cannot store a record carrying a smuggled
// `sourceDiff` / `commandOutput` / `tokenValue` field. Nested `lock` and `recoveryHints` shapes are
// validated by their own helpers.
export const WORKSPACE_INSTANCE_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "workspaceId",
  "taskId",
  "repositoryId",
  "repositoryRoot",
  "baseBranch",
  "taskBranch",
  "executionLocation",
  "workspaceKind",
  "managedWorktreePath",
  "gitdirIdentity",
  "lifecycleState",
  "health",
  "lock",
  "createdAt",
  "updatedAt",
  "lastVerifiedAt",
  "lastVerifiedHead",
  "driftMarkers",
  "recoveryHints",
  "auditCorrelationId",
] as const;

// eslint-disable-next-line complexity
export function validateWorkspaceInstance(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["instance must be an object"] };
  const reasons: string[] = unknownKeyReasons(input, WORKSPACE_INSTANCE_ALLOWED_KEYS);
  if (input.schemaVersion !== TASK_WORKSPACE_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  for (const key of [
    "workspaceId",
    "taskId",
    "repositoryId",
    "repositoryRoot",
    "baseBranch",
    "taskBranch",
    "managedWorktreePath",
    "gitdirIdentity",
    "createdAt",
    "updatedAt",
    "auditCorrelationId",
  ] as const) {
    if (!isNonEmptyString(input[key])) reasons.push(`${key} must be a non-empty string`);
  }
  if (!isTaskWorkspaceLifecycleState(input.lifecycleState)) reasons.push("lifecycleState invalid");
  validateExecutionLocation(input.executionLocation, reasons);
  validateWorkspaceKind(input, reasons);
  if (!isTaskWorkspaceHealth(input.health)) reasons.push("health invalid");
  if (input.lock !== null) validateWorkspaceLock(input.lock, reasons);
  if (input.lastVerifiedAt !== undefined && !isNonEmptyString(input.lastVerifiedAt)) {
    reasons.push("lastVerifiedAt must be a non-empty string when present");
  }
  if (input.lastVerifiedHead !== undefined && !isNonEmptyString(input.lastVerifiedHead)) {
    reasons.push("lastVerifiedHead must be a non-empty string when present");
  }
  if (!Array.isArray(input.driftMarkers)) reasons.push("driftMarkers must be an array");
  else if (!input.driftMarkers.every(isTaskWorkspaceDriftMarker)) {
    reasons.push("driftMarkers contains an invalid marker");
  }
  validateRecoveryHints(input.recoveryHints, reasons);
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

function validateExecutionLocation(value: unknown, reasons: string[]): void {
  if (value !== undefined && value !== "local" && value !== "worktree") {
    reasons.push("executionLocation invalid");
  }
}

// The reserved spelling identifies a folder workspace in storage; no repository workspace may use it.
function validateReservedBranches(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  for (const key of ["baseBranch", "taskBranch"] as const) {
    if (input[key] === FOLDER_WORKSPACE_BRANCH) reasons.push(`${key} uses a reserved name`);
  }
}

// A folder workspace is bound in place and carries only the branch and head stand-ins; anything
// else would let a repository-shaped value reach a repository command (fail closed).
function validateFolderShape(input: Readonly<Record<string, unknown>>, reasons: string[]): void {
  if (input.executionLocation !== "local") reasons.push("folder workspace must be local");
  for (const key of ["baseBranch", "taskBranch"] as const) {
    if (input[key] !== FOLDER_WORKSPACE_BRANCH) reasons.push(`folder workspace ${key} invalid`);
  }
  if (
    typeof input.gitdirIdentity !== "string" ||
    input.lastVerifiedHead !== folderWorkspaceHead(input.gitdirIdentity)
  ) {
    reasons.push("folder workspace lastVerifiedHead invalid");
  }
}

function validateWorkspaceKind(input: Readonly<Record<string, unknown>>, reasons: string[]): void {
  if (input.workspaceKind === "folder") {
    validateFolderShape(input, reasons);
    return;
  }
  if (input.workspaceKind !== undefined && input.workspaceKind !== "git") {
    reasons.push("workspaceKind invalid");
  }
  validateReservedBranches(input, reasons);
}

// ─── WorkspaceBinding (the authoritative active project root) ────────────────────────
// gitDeliveryRoot === activeRoot is consumed by #470 WITHOUT new authority; editorProjectRoot ===
// activeRoot is bound by #1491 WITHOUT duplicating project-context logic. Path-containment
// ENFORCEMENT remains delegated to @oscharko-dev/keiko-workspace (AC4).

export interface WorkspaceBinding {
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly activeRoot: string;
  readonly boundSurfaces: readonly WorkspaceSurface[];
  readonly gitDeliveryRoot: string;
  readonly editorProjectRoot: string;
}

/** Explicit compatibility name. `WorkspaceBinding` remains the byte-identical V1 public type. */
export type WorkspaceBindingV1 = WorkspaceBinding;

export const WORKSPACE_BINDING_V2_SCHEMA_VERSION = "2" as const;

export interface WorkspaceBoundRootV2 {
  readonly rootRef: WorkspaceRootRef;
  readonly rootIdentityDigest: WorkspaceRootIdentityDigest;
  readonly rootPath: string;
  readonly boundSurfaces: readonly WorkspaceSurface[];
  readonly gitDeliveryRoot: string;
  readonly editorProjectRoot: string;
}

export interface WorkspaceBindingV2 {
  readonly schemaVersion: typeof WORKSPACE_BINDING_V2_SCHEMA_VERSION;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly manifestRef: WorkspaceManifestRef;
  readonly manifestRevision: number;
  readonly manifestDigest: WorkspaceManifestDigest;
  readonly roots: readonly WorkspaceBoundRootV2[];
  readonly focusedRootRef: WorkspaceRootRef;
}

export type VersionedWorkspaceBinding = WorkspaceBindingV1 | WorkspaceBindingV2;

// The closed set of keys a WorkspaceBinding may carry (content-free, SC3).
export const WORKSPACE_BINDING_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "workspaceId",
  "taskId",
  "activeRoot",
  "boundSurfaces",
  "gitDeliveryRoot",
  "editorProjectRoot",
] as const;

export const WORKSPACE_BOUND_ROOT_V2_ALLOWED_KEYS: readonly string[] = [
  "rootRef",
  "rootIdentityDigest",
  "rootPath",
  "boundSurfaces",
  "gitDeliveryRoot",
  "editorProjectRoot",
] as const;

export const WORKSPACE_BINDING_V2_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "workspaceId",
  "taskId",
  "manifestRef",
  "manifestRevision",
  "manifestDigest",
  "roots",
  "focusedRootRef",
] as const;

function validateWorkspaceBindingV1(
  input: Readonly<Record<string, unknown>>,
): TaskWorkspaceValidation {
  const reasons: string[] = unknownKeyReasons(input, WORKSPACE_BINDING_ALLOWED_KEYS);
  if (input.schemaVersion !== TASK_WORKSPACE_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  for (const key of [
    "workspaceId",
    "taskId",
    "activeRoot",
    "gitDeliveryRoot",
    "editorProjectRoot",
  ] as const) {
    if (!isNonEmptyString(input[key])) reasons.push(`${key} must be a non-empty string`);
  }
  if (!Array.isArray(input.boundSurfaces)) reasons.push("boundSurfaces must be an array");
  else if (!input.boundSurfaces.every(isWorkspaceSurface)) {
    reasons.push("boundSurfaces contains an invalid surface");
  }
  if (isNonEmptyString(input.activeRoot)) {
    if (input.gitDeliveryRoot !== input.activeRoot) {
      reasons.push("gitDeliveryRoot must equal activeRoot");
    }
    if (input.editorProjectRoot !== input.activeRoot) {
      reasons.push("editorProjectRoot must equal activeRoot");
    }
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

function hasUniqueBoundSurfaces(surfaces: readonly WorkspaceSurface[]): boolean {
  return new Set(surfaces).size === surfaces.length;
}

function isWorkspaceBoundRootV2(input: unknown): input is WorkspaceBoundRootV2 {
  return (
    isWorkspaceRecord(input) &&
    hasOnlyWorkspaceKeys(input, WORKSPACE_BOUND_ROOT_V2_ALLOWED_KEYS) &&
    isWorkspaceRootRef(input.rootRef) &&
    isWorkspaceRootIdentityDigest(input.rootIdentityDigest) &&
    isCanonicalWorkspaceRoot(input.rootPath) &&
    Array.isArray(input.boundSurfaces) &&
    input.boundSurfaces.every(isWorkspaceSurface) &&
    hasUniqueBoundSurfaces(input.boundSurfaces) &&
    input.gitDeliveryRoot === input.rootPath &&
    input.editorProjectRoot === input.rootPath
  );
}

function boundRootsAreValid(input: unknown): input is readonly WorkspaceBoundRootV2[] {
  if (
    !Array.isArray(input) ||
    input.length === 0 ||
    input.length > WORKSPACE_MANIFEST_MAX_ROOTS ||
    !input.every(isWorkspaceBoundRootV2)
  ) {
    return false;
  }
  const refs = new Set(input.map((root): WorkspaceRootRef => root.rootRef));
  const digests = new Set(
    input.map((root): WorkspaceRootIdentityDigest => root.rootIdentityDigest),
  );
  const paths = new Set(input.map((root): string => root.rootPath));
  return (
    refs.size === input.length &&
    digests.size === input.length &&
    paths.size === input.length &&
    workspaceCanonicalRootsDoNotOverlap(input.map((root): string => root.rootPath))
  );
}

export function validateWorkspaceBoundRootV2(input: unknown): TaskWorkspaceValidation {
  try {
    return isWorkspaceBoundRootV2(input)
      ? { ok: true }
      : { ok: false, reasons: ["bound root invalid"] };
  } catch {
    return { ok: false, reasons: ["bound root invalid"] };
  }
}

// KEIKO-0952: the previous shape called boundRootsAreValid(input.roots) and
// isWorkspaceRootRef(input.focusedRootRef) TWICE — once inside the array-literal check and again
// inside the second guard. That doubled the deep guards' cost, and the `every(Boolean)` array
// literal also erased TypeScript's control-flow narrowing. Sequential early returns run each
// deep guard once and carry the narrowed input.roots/focusedRootRef into the final `some(...)`.
function bindingV2ScalarFieldsAreValid(input: Readonly<Record<string, unknown>>): boolean {
  if (input.schemaVersion !== WORKSPACE_BINDING_V2_SCHEMA_VERSION) return false;
  if (typeof input.workspaceId !== "string" || input.workspaceId.length === 0) return false;
  if (typeof input.taskId !== "string" || input.taskId.length === 0) return false;
  if (!isWorkspaceManifestRef(input.manifestRef)) return false;
  if (!Number.isSafeInteger(input.manifestRevision) || (input.manifestRevision as number) < 0) {
    return false;
  }
  return isWorkspaceManifestDigest(input.manifestDigest);
}

function isWorkspaceBindingV2(input: unknown): input is WorkspaceBindingV2 {
  if (
    !isWorkspaceRecord(input) ||
    !hasOnlyWorkspaceKeys(input, WORKSPACE_BINDING_V2_ALLOWED_KEYS)
  ) {
    return false;
  }
  if (!bindingV2ScalarFieldsAreValid(input)) return false;
  if (!boundRootsAreValid(input.roots)) return false;
  if (!isWorkspaceRootRef(input.focusedRootRef)) return false;
  return input.roots.some((root): boolean => root.rootRef === input.focusedRootRef);
}

export function validateWorkspaceBindingV2(input: unknown): TaskWorkspaceValidation {
  try {
    return isWorkspaceBindingV2(input)
      ? { ok: true }
      : { ok: false, reasons: ["multi-root binding invalid"] };
  } catch {
    return { ok: false, reasons: ["multi-root binding invalid"] };
  }
}

export function validateWorkspaceBinding(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["binding must be an object"] };
  try {
    return input.schemaVersion === WORKSPACE_BINDING_V2_SCHEMA_VERSION
      ? validateWorkspaceBindingV2(input)
      : validateWorkspaceBindingV1(input);
  } catch {
    // Fail closed on a hostile `schemaVersion` accessor (Proxy or defineProperty
    // getter): mirror the try/catch in `validateWorkspaceBindingV2` and match
    // the throw-free guarantee proved in workspace-manifest.test.ts:138-145.
    return { ok: false, reasons: ["binding must be an object"] };
  }
}

// ─── WorkspaceActivation (mutating server-action intent) ────────────────────────────

export interface WorkspaceActivation {
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly requestedBy: string;
  readonly acquireLock: boolean;
  readonly expectedLifecycleState?: TaskWorkspaceLifecycleState;
}

// The closed set of keys a WorkspaceActivation intent may carry (content-free, SC3).
export const WORKSPACE_ACTIVATION_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "workspaceId",
  "taskId",
  "requestedBy",
  "acquireLock",
  "expectedLifecycleState",
] as const;

export function validateWorkspaceActivation(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["activation must be an object"] };
  const reasons: string[] = unknownKeyReasons(input, WORKSPACE_ACTIVATION_ALLOWED_KEYS);
  if (input.schemaVersion !== TASK_WORKSPACE_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  for (const key of ["workspaceId", "taskId", "requestedBy"] as const) {
    if (!isNonEmptyString(input[key])) reasons.push(`${key} must be a non-empty string`);
  }
  if (!isBoolean(input.acquireLock)) reasons.push("acquireLock must be a boolean");
  if (
    input.expectedLifecycleState !== undefined &&
    !isTaskWorkspaceLifecycleState(input.expectedLifecycleState)
  ) {
    reasons.push("expectedLifecycleState invalid");
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

// ─── Operation authority (AC3) ──────────────────────────────────────────────────────

export type WorkspaceOperationAuthority = "read-only" | "mutating-server-action";

export type WorkspaceOperationName =
  | "discover"
  | "get-instance"
  | "get-health"
  | "resolve-binding"
  | "provision"
  | "activate"
  | "pause"
  | "resume"
  | "prepare-handoff"
  | "mark-merged"
  | "archive"
  | "abandon"
  | "flag-recovery"
  | "repair"
  | "request-cleanup"
  | "complete-cleanup"
  | "acquire-lock"
  | "release-lock"
  | "append-event";

export interface WorkspaceOperation {
  readonly name: WorkspaceOperationName;
  readonly authority: WorkspaceOperationAuthority;
  readonly requiresLock: boolean;
  readonly requiresOperatorApproval: boolean;
}

export const TASK_WORKSPACE_OPERATIONS: readonly WorkspaceOperation[] = [
  {
    name: "discover",
    authority: "read-only",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "get-instance",
    authority: "read-only",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "get-health",
    authority: "read-only",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "resolve-binding",
    authority: "read-only",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "provision",
    authority: "mutating-server-action",
    requiresLock: true,
    requiresOperatorApproval: false,
  },
  {
    name: "activate",
    authority: "mutating-server-action",
    requiresLock: true,
    requiresOperatorApproval: false,
  },
  {
    name: "pause",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "resume",
    authority: "mutating-server-action",
    requiresLock: true,
    requiresOperatorApproval: false,
  },
  {
    name: "prepare-handoff",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "mark-merged",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "archive",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "abandon",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "flag-recovery",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "repair",
    authority: "mutating-server-action",
    requiresLock: true,
    requiresOperatorApproval: true,
  },
  {
    name: "request-cleanup",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: true,
  },
  {
    name: "complete-cleanup",
    authority: "mutating-server-action",
    requiresLock: true,
    requiresOperatorApproval: true,
  },
  {
    name: "acquire-lock",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "release-lock",
    authority: "mutating-server-action",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
  {
    name: "append-event",
    authority: "read-only",
    requiresLock: false,
    requiresOperatorApproval: false,
  },
] as const;

export function taskWorkspaceOperation(
  name: WorkspaceOperationName,
): WorkspaceOperation | undefined {
  return TASK_WORKSPACE_OPERATIONS.find((operation) => operation.name === name);
}

export function isReadOnlyTaskWorkspaceOperation(name: WorkspaceOperationName): boolean {
  return taskWorkspaceOperation(name)?.authority === "read-only";
}

export function isMutatingTaskWorkspaceOperation(name: WorkspaceOperationName): boolean {
  return taskWorkspaceOperation(name)?.authority === "mutating-server-action";
}

// ─── No-duplicate-subsystem boundary (AC4) ────────────────────────────────────────
// This contract defines NO git mutation, NO editor runtime, NO terminal mutation, and NO new
// path-containment engine. Those four concerns are DELEGATED to their owning subsystems. The
// leaf-package rule (ADR-0019) enforces this at compile time — keiko-contracts cannot import any of
// those packages — and this table makes the delegation explicit for downstream readers and tests.

export type TaskWorkspaceDelegatedConcern =
  | "git-mutation"
  | "editor-runtime-context"
  | "terminal-mutation"
  | "workspace-discovery-and-containment";

export interface TaskWorkspaceDelegatedSubsystem {
  readonly concern: TaskWorkspaceDelegatedConcern;
  readonly owner: string;
}

export const TASK_WORKSPACE_DELEGATED_SUBSYSTEMS: readonly TaskWorkspaceDelegatedSubsystem[] = [
  { concern: "git-mutation", owner: "git-delivery (#470)" },
  { concern: "editor-runtime-context", owner: "editor-agent / editor-session (#1491)" },
  { concern: "terminal-mutation", owner: "keiko-tools terminal policy (ADR-0018) — unchanged" },
  {
    concern: "workspace-discovery-and-containment",
    owner: "@oscharko-dev/keiko-workspace",
  },
] as const;

export function isDelegatedTaskWorkspaceConcern(
  concern: unknown,
): concern is TaskWorkspaceDelegatedConcern {
  return (
    typeof concern === "string" &&
    TASK_WORKSPACE_DELEGATED_SUBSYSTEMS.some((entry) => entry.concern === concern)
  );
}

export function taskWorkspaceDelegatedOwner(
  concern: TaskWorkspaceDelegatedConcern,
): string | undefined {
  return TASK_WORKSPACE_DELEGATED_SUBSYSTEMS.find((entry) => entry.concern === concern)?.owner;
}

// ─── Startup reconciliation + repair (Issue #447) ───────────────────────────────────
// #445 made a workspace's durable record; #446 made the active binding. #447 turns those into
// trustworthy OPERATIONAL state across restarts/partial failures/external filesystem changes/git
// worktree drift. ALL reconciliation decision logic lives here as pure functions over content-free
// FACTS the server gathers by IO (path existence, realpath containment, git pointer/HEAD/branch
// identity, lock liveness) — the keiko-server service is a thin IO+persistence+evidence shell. This
// keeps classification deterministic and 100%-testable, and (AC5) lets #446 UI and #448 health/audit/
// cleanup/verification consume the SAME semantics without inventing their own.

// The eight Issue-mandated reconciliation classifications plus `run-owned`. `partially-created` = a
// workspace that never completed initial provisioning (lifecycle still provisioning/failed). `stale-pointer` = the worktree
// directory exists but its `.git` linked-worktree pointer is missing/malformed or points elsewhere.
// `unmanaged-path` = the persisted managed-worktree path no longer realpath-resolves inside the
// Keiko-owned managed root (a containment escape — never auto-repairable). `locked` = a live lock held
// by another actor, so reconciliation defers rather than racing it. `run-owned` = a live Coding run
// holds the workspace, so the pass left its row as the run admitted it: being busy is a state, not a
// failure, and the run's own live state is what a surface shows (2026-12-14 lab).
export type WorkspaceReconciliationStatus =
  | "healthy"
  | "run-owned"
  | "missing"
  | "drifted"
  | "locked"
  | "partially-created"
  | "stale-pointer"
  | "unmanaged-path"
  | "recovery-required";

export const WORKSPACE_RECONCILIATION_STATUSES: readonly WorkspaceReconciliationStatus[] = [
  "healthy",
  "run-owned",
  "missing",
  "drifted",
  "locked",
  "partially-created",
  "stale-pointer",
  "unmanaged-path",
  "recovery-required",
] as const;

export function isWorkspaceReconciliationStatus(
  value: unknown,
): value is WorkspaceReconciliationStatus {
  return (
    typeof value === "string" &&
    WORKSPACE_RECONCILIATION_STATUSES.includes(value as WorkspaceReconciliationStatus)
  );
}

// The content-free facts the server resolves by IO for one persisted instance, fed to the pure
// classifier. Every field is a boolean or the persisted lifecycle enum — no path, no command output.
export interface WorkspaceReconciliationFacts {
  readonly lifecycleState: TaskWorkspaceLifecycleState;
  // realpath containment of the persisted managed-worktree path inside the managed root (SC: a
  // persisted path is NEVER trusted without realpath verification).
  readonly pathContained: boolean;
  readonly worktreeDirExists: boolean;
  // the worktree's `.git` linked-worktree pointer file is present and well-formed.
  readonly gitPointerPresent: boolean;
  // the pointer's content-free gitdir identity equals the persisted `gitdirIdentity`.
  readonly gitdirIdentityMatches: boolean;
  /**
   * The stored identity is this worktree's own, composed under the retired rule. Optional so every
   * existing fact construction stays valid; absent means "not a migration".
   *
   * Without it a v2 registration reconciles as `gitdir-mismatch`, and the next reconcile overwrites
   * the marker provisioning persisted — recovery would then recommend an automatic pointer
   * reconcile instead of the operator re-registration the retired proof requires.
   */
  readonly gitdirIdentitySchemaRetired?: boolean;
  /** This filesystem cannot report a creation time, so no identity exists to compare. */
  readonly gitdirIdentityUnsupported?: boolean;
  // the dedicated task branch still exists / the worktree is still bound to it.
  readonly taskBranchPresent: boolean;
  // the worktree HEAD equals the persisted `lastVerifiedHead` (true when no baseline was recorded).
  readonly headMatches: boolean;
  readonly uncommittedChanges: boolean;
  readonly lockPresent: boolean;
  readonly lockLive: boolean;
  readonly lockedByOtherActor: boolean;
}

export interface WorkspaceReconciliationOutcome {
  readonly status: WorkspaceReconciliationStatus;
  readonly driftMarkers: readonly TaskWorkspaceDriftMarker[];
  readonly recoveryHints: readonly WorkspaceRecoveryHint[];
}

// Lifecycle states past the operational window: a missing worktree for one of these is EXPECTED
// (cleanup), so reconciliation treats them as settled rather than drifted.
const TERMINAL_LIFECYCLE_STATES: readonly TaskWorkspaceLifecycleState[] = [
  "merged",
  "archived",
  "abandoned",
  "cleanup-pending",
] as const;

const PARTIAL_LIFECYCLE_STATES: readonly TaskWorkspaceLifecycleState[] = [
  "provisioning",
  "failed",
] as const;

// The single authoritative map from a drift marker to its recovery strategy + whether an operator
// must act (e.g. a moved HEAD or uncommitted work may carry intentional changes, and a containment
// escape is never auto-repaired). Consumed by both reconciliation and the repair service (AC5).
const DRIFT_MARKER_RECOVERY: Readonly<
  Record<
    TaskWorkspaceDriftMarker,
    { readonly strategy: WorkspaceRecoveryStrategy; readonly operatorActionRequired: boolean }
  >
> = {
  "worktree-missing": { strategy: "recreate-worktree", operatorActionRequired: false },
  // A moved-but-readable gitdir can be re-linked automatically (the pointer identity is re-derived);
  // a missing/corrupt `.git` pointer cannot be repaired by the narrow worktree adapter without risking
  // loss of the worktree's uncommitted work, so it is operator-guided.
  "gitdir-mismatch": { strategy: "reconcile-pointer", operatorActionRequired: false },
  "pointer-stale": { strategy: "operator-repair", operatorActionRequired: true },
  // Re-registration reissues the proof under the current rule, and it has to be REACHABLE: the
  // ordinary provision path refuses to reissue an identity for an existing worktree, so without an
  // executable strategy a refused row is stranded. `reconcile-pointer` is that strategy; it only
  // re-materialises the existing worktree (no recreate, no data loss) and it runs only under the
  // repair service's `operatorApproved` gate. The retired proof is still never accepted
  // automatically — accepting a forgeable identity unattended would reissue an already-replaced
  // worktree as a trusted one — approval is what stands in for that judgement.
  "identity-schema-retired": { strategy: "reconcile-pointer", operatorActionRequired: false },
  // Relocating the workspace root is the documented resolution; no automatic repair can create a
  // creation time the filesystem does not keep.
  "identity-unsupported": { strategy: "operator-repair", operatorActionRequired: true },
  // A moved HEAD used to map to `operator-repair`, which the repair service EXECUTES for no marker:
  // once `head-moved` was persisted, nothing could clear it, the runtime authority refuses any row
  // with a drift marker, and the workspace was bricked for every further run (#3382). The move
  // itself is still not something Keiko may assume it caused — accepting it is a decision — so the
  // strategy is executable but the repair route keeps its `operatorApproved` gate exactly like
  // `reconcile-pointer`. `operatorActionRequired: false` states only that Keiko HAS an executable
  // strategy; it never bypasses that approval.
  "head-moved": { strategy: "accept-moved-head", operatorActionRequired: false },
  // A deleted local branch cannot be safely re-created by the narrow worktree adapter without risking
  // loss of the worktree's commits, so reattachment is operator-guided, never automatic.
  "branch-deleted": { strategy: "reattach-branch", operatorActionRequired: true },
  "uncommitted-changes": { strategy: "commit-or-stash-required", operatorActionRequired: true },
  "lock-stale": { strategy: "release-stale-lock", operatorActionRequired: false },
  "path-escape": { strategy: "operator-repair", operatorActionRequired: true },
} as const;

// Pure: map a set of drift markers to ordered, de-duplicated recovery hints. The order follows the
// input marker order so the most salient drift drives the first suggested repair.
export function planWorkspaceRecoveryHints(
  driftMarkers: readonly TaskWorkspaceDriftMarker[],
): readonly WorkspaceRecoveryHint[] {
  const hints: WorkspaceRecoveryHint[] = [];
  const seen = new Set<TaskWorkspaceDriftMarker>();
  for (const marker of driftMarkers) {
    if (!isTaskWorkspaceDriftMarker(marker) || seen.has(marker)) continue;
    seen.add(marker);
    const mapping = DRIFT_MARKER_RECOVERY[marker];
    hints.push({
      marker,
      strategy: mapping.strategy,
      operatorActionRequired: mapping.operatorActionRequired,
    });
  }
  return hints;
}

function withStaleLock(
  markers: readonly TaskWorkspaceDriftMarker[],
  facts: WorkspaceReconciliationFacts,
): readonly TaskWorkspaceDriftMarker[] {
  return facts.lockPresent && !facts.lockLive ? [...markers, "lock-stale"] : markers;
}

function outcome(
  status: WorkspaceReconciliationStatus,
  markers: readonly TaskWorkspaceDriftMarker[],
): WorkspaceReconciliationOutcome {
  return { status, driftMarkers: markers, recoveryHints: planWorkspaceRecoveryHints(markers) };
}

// The drift marker (if any) for a partially-created (provisioning/failed) workspace: still creating
// its worktree, or the worktree exists but the git pointer hasn't landed yet. Split out of
// classifyWorkspaceReconciliation — same nested-ternary precedence, expressed as early returns.
function partialCreationMarkers(
  facts: WorkspaceReconciliationFacts,
): readonly TaskWorkspaceDriftMarker[] {
  if (!facts.worktreeDirExists) return ["worktree-missing"];
  if (!facts.gitPointerPresent) return ["pointer-stale"];
  return [];
}

// The on-disk drift chain for an operationally-active workspace (missing → stale pointer → gitdir
// mismatch → branch/HEAD/dirty), in the same fixed precedence as classifyWorkspaceReconciliation.
// Returns null when the worktree is fully in sync, so the caller falls through to the remaining
// (non-disk) checks.
// Each identity outcome keeps its own marker: a migration, a platform limitation and a replaced
// worktree need three different operator actions, and recovery reads the marker, not a message.
function identityDriftMarker(facts: WorkspaceReconciliationFacts): TaskWorkspaceDriftMarker {
  if (facts.gitdirIdentityUnsupported === true) return "identity-unsupported";
  if (facts.gitdirIdentitySchemaRetired === true) return "identity-schema-retired";
  return "gitdir-mismatch";
}

function classifyOnDiskDrift(
  facts: WorkspaceReconciliationFacts,
): WorkspaceReconciliationOutcome | null {
  if (!facts.worktreeDirExists)
    return outcome("missing", withStaleLock(["worktree-missing"], facts));
  if (!facts.gitPointerPresent)
    return outcome("stale-pointer", withStaleLock(["pointer-stale"], facts));
  if (!facts.gitdirIdentityMatches) {
    return outcome("stale-pointer", withStaleLock([identityDriftMarker(facts)], facts));
  }
  if (!facts.taskBranchPresent) return outcome("drifted", withStaleLock(["branch-deleted"], facts));
  if (!facts.headMatches) return outcome("drifted", withStaleLock(["head-moved"], facts));
  if (facts.uncommittedChanges) {
    return outcome("drifted", withStaleLock(["uncommitted-changes"], facts));
  }
  return null;
}

// Whether an identity outcome is UNPROVEN BUT NOT DISPROVEN: a registration made under a retired
// rule, or a volume that reports no creation time. Neither says the tree is somebody else's, which
// is why the governed removal admits exactly these two on an ownership probe that skips the identity
// gate. The predicate is stated once, here, because the removal path keys on the same pair.
function unprovenNotDisprovenIdentity(facts: WorkspaceReconciliationFacts): boolean {
  return facts.gitdirIdentitySchemaRetired === true || facts.gitdirIdentityUnsupported === true;
}

// A `cleanup-pending` row is settled while its worktree is gone (the expected end state), still the
// registered one, or unproven-but-not-disproven — and NOT settled when its pointer is absent or
// proves a different worktree.
//
// The exit an operator needs is the governed removal, and which side of it a row lands on is decided
// by the ownership probe, not by this classifier. A retired-schema or unsupported-volume tree is
// admitted by that probe (it runs `unprovenNotDisproven` and proves ownership without the identity
// gate), so `complete-cleanup` still removes the tree the operator asked to remove — and moving such
// a row to `recovery-required` would CLOSE that exit for good: `request-cleanup` refuses a
// `recovery-required` row as not cleanup-eligible and `complete-cleanup` requires `cleanup-pending`,
// while an `identity-unsupported` volume has no repair that can ever change the verdict (PR #3381
// review P2). An absent or disproven pointer is refused by that same probe as `ownership-unproven`,
// so reporting it "healthy" is what leaves it with no exit at all — no repair applies to a healthy
// status, not even the universal `abandon-and-cleanup`. Classifying it as the stale-pointer fact it
// is lets the pass flag it (`cleanup-pending -> recovery-required` is a legal, precondition-free
// transition) so the operator-approved re-registration can reach it (audit finding, 2026-09-03).
//
// Operational drift on a present, proven tree (a moved HEAD, a deleted branch, uncommitted work) is
// deliberately NOT reclassified here: the row keeps both cleanup verbs, the removal succeeds for a
// clean tree and refuses a dirty one with the actionable `worktree-dirty`, and the health classifier
// already resolves such a row by disposition (`cleanup-ready` / `dirty`, see healthClassificationFor)
// rather than reporting it as ready when it is not.
function cleanupPendingDrift(
  facts: WorkspaceReconciliationFacts,
): WorkspaceReconciliationOutcome | null {
  if (facts.lifecycleState !== "cleanup-pending" || !facts.worktreeDirExists) return null;
  if (unprovenNotDisprovenIdentity(facts)) return null;
  if (!facts.gitPointerPresent) {
    return outcome("stale-pointer", withStaleLock(["pointer-stale"], facts));
  }
  if (!facts.gitdirIdentityMatches) {
    return outcome("stale-pointer", withStaleLock([identityDriftMarker(facts)], facts));
  }
  return null;
}

// Pure deterministic classifier with a fixed precedence (most severe first): a containment escape and
// a live foreign lock short-circuit before any disk classification; terminal lifecycles are settled
// (except a cleanup-pending tree whose pointer is absent or disproven, see cleanupPendingDrift);
// then partial-creation, then on-disk drift (missing → stale pointer → branch/HEAD/dirty), then a
// lingering recovery-required flag, then a stale lock on an otherwise-healthy workspace.
export function classifyWorkspaceReconciliation(
  facts: WorkspaceReconciliationFacts,
): WorkspaceReconciliationOutcome {
  if (!facts.pathContained) return outcome("unmanaged-path", ["path-escape"]);
  if (facts.lockedByOtherActor) return outcome("locked", []);
  const pendingDrift = cleanupPendingDrift(facts);
  if (pendingDrift) return pendingDrift;
  if (TERMINAL_LIFECYCLE_STATES.includes(facts.lifecycleState)) return outcome("healthy", []);
  if (PARTIAL_LIFECYCLE_STATES.includes(facts.lifecycleState)) {
    return outcome("partially-created", withStaleLock(partialCreationMarkers(facts), facts));
  }
  const diskDrift = classifyOnDiskDrift(facts);
  if (diskDrift) return diskDrift;
  if (facts.lifecycleState === "recovery-required") {
    return outcome("recovery-required", withStaleLock([], facts));
  }
  if (facts.lockPresent && !facts.lockLive) return outcome("drifted", ["lock-stale"]);
  return outcome("healthy", []);
}

// Pure: the health enum value reconciliation persists for a given status, so the stored health stays
// consistent with the classification (and #448 can read either).
export function reconciliationHealth(status: WorkspaceReconciliationStatus): TaskWorkspaceHealth {
  switch (status) {
    case "healthy":
      return "healthy";
    case "missing":
      return "missing";
    case "drifted":
    case "stale-pointer":
      return "drifted";
    case "locked":
      return "locked-out";
    case "partially-created":
    case "unmanaged-path":
    case "recovery-required":
      return "degraded";
    default:
      return "unknown";
  }
}

// Pure: whether reconciliation should flag a once-operational workspace (active/paused/handoff-ready)
// as recovery-required because its worktree is GONE or structurally unusable (missing, a broken/moved
// git pointer, or an escaped path). A merely `drifted` workspace (moved HEAD, uncommitted work, branch
// mismatch, stale lock) keeps a usable worktree, so it is surfaced via health + drift markers + hints
// WITHOUT being forced out of its lifecycle — crisp classification over aggressive auto-healing. A
// partially-created (provisioning/failed) workspace is left to the provisioning retry path, and a live
// foreign lock is deferred, never flagged.
export function reconciliationRequiresRecoveryFlag(
  status: WorkspaceReconciliationStatus,
  lifecycleState: TaskWorkspaceLifecycleState,
): boolean {
  // A cleanup-pending tree whose pointer is absent or DISPROVEN is flagged so re-registration can
  // reach it; a MISSING one is the expected end state of a cleanup, and a retired/unsupported
  // identity is still removable through the governed cleanup, so neither is unsettled here (see
  // cleanupPendingDrift — only it can produce `stale-pointer` for this lifecycle).
  if (lifecycleState === "cleanup-pending") return status === "stale-pointer";
  if (
    lifecycleState !== "active" &&
    lifecycleState !== "paused" &&
    lifecycleState !== "handoff-ready"
  ) {
    return false;
  }
  return status === "missing" || status === "stale-pointer" || status === "unmanaged-path";
}

const POINTER_OR_IDENTITY_MARKERS: ReadonlySet<TaskWorkspaceDriftMarker> = new Set([
  "pointer-stale",
  "gitdir-mismatch",
  "identity-schema-retired",
  "identity-unsupported",
]);

function hasPointerOrIdentityMarker(markers: readonly TaskWorkspaceDriftMarker[]): boolean {
  return markers.some((marker) => POINTER_OR_IDENTITY_MARKERS.has(marker));
}

// The two markers that state the pointer is absent or proves ANOTHER identity — the only two the
// governed removal refuses on a cleanup-pending row; a retired or unsupported identity is unproven,
// not disproven, and stays removable (`unprovenNotDisprovenIdentity` in the live classifier).
const POINTER_DISPROOF_MARKERS: ReadonlySet<TaskWorkspaceDriftMarker> = new Set([
  "pointer-stale",
  "gitdir-mismatch",
]);

// The persisted-marker mirror of cleanupPendingDrift, for the same reasons stated there: a retired
// or unsupported identity keeps a cleanup-pending row SETTLED (the governed removal still admits
// it), an absent or disproven pointer does not (the removal refuses it as `ownership-unproven`), and
// operational drift is reported without unsettling the row. Kept in lockstep with the live
// classifier so the read-only report and a live pass cannot disagree about the same row.
function cleanupPendingStatusFromMarkers(
  markers: readonly TaskWorkspaceDriftMarker[],
): WorkspaceReconciliationStatus {
  // A persisted list may carry BOTH an unproven identity and a pointer disproof. The disproof wins:
  // the governed removal refuses an absent or disproven pointer as `ownership-unproven` whatever
  // else the row retains, so reporting such a row settled would hide the cleanup recovery flag it
  // needs (CodeRabbit, PR #3381). Only an unproven-but-not-disproven identity keeps the row settled.
  if (markers.some((marker) => POINTER_DISPROOF_MARKERS.has(marker))) return "stale-pointer";
  return "healthy";
}

// Pure: reconstruct the reconciliation status from the CONTENT-FREE persisted instance fields, so a
// read-only report can be derived without re-running IO (the GET surface) and matches what a live
// reconcile last persisted. Mirrors the precedence of classifyWorkspaceReconciliation.
// eslint-disable-next-line complexity
export function reconciliationStatusFromInstance(input: {
  readonly lifecycleState: TaskWorkspaceLifecycleState;
  readonly health: TaskWorkspaceHealth;
  readonly driftMarkers: readonly TaskWorkspaceDriftMarker[];
}): WorkspaceReconciliationStatus {
  const markers = input.driftMarkers;
  if (markers.includes("path-escape")) return "unmanaged-path";
  if (input.health === "locked-out") return "locked";
  if (input.lifecycleState === "cleanup-pending") return cleanupPendingStatusFromMarkers(markers);
  if (TERMINAL_LIFECYCLE_STATES.includes(input.lifecycleState)) return "healthy";
  if (PARTIAL_LIFECYCLE_STATES.includes(input.lifecycleState)) return "partially-created";
  // A row a pass could not VERIFY carries health `unknown` and its LAST classification's markers.
  // It is never `healthy`: the pointer restoration reads this status (resolveActiveRestoration), so
  // reporting an unverifiable row settled is what let the workbench claim a binding as verified
  // against a worktree whose repository had become unreachable (PR #3381 review P2). The status is
  // the one the documented carry-forward contract already names — `recovery-required`, health
  // `unknown`, not cleanup-eligible — and it matches the health report's carriedForwardEntry.
  if (input.health === "unknown") return "recovery-required";
  if (markers.includes("worktree-missing")) return "missing";
  if (hasPointerOrIdentityMarker(markers)) return "stale-pointer";
  if (
    markers.includes("branch-deleted") ||
    markers.includes("head-moved") ||
    markers.includes("uncommitted-changes")
  ) {
    return "drifted";
  }
  if (input.lifecycleState === "recovery-required") return "recovery-required";
  if (markers.includes("lock-stale")) return "drifted";
  return "healthy";
}

// ─── Repair applicability (Issue #447) ──────────────────────────────────────────────
// A repair may only apply a strategy the reconciliation actually recommended for the workspace, so a
// caller cannot drive an arbitrary git mutation: the repair service validates the requested strategy
// against the instance's current recovery hints. `abandon-and-cleanup` is the one universal escape
// (always available for a non-healthy workspace) and `operator-repair`/`commit-or-stash-required`
// signal that no automatic mutation is safe — the operator must act first.

// The strategies the repair service can apply WITHOUT operator action, because each is reversible /
// non-destructive: recreate a missing worktree from the still-present branch, refresh a stale/moved
// worktree pointer, release an expired lock, or record the worktree's current commit as the
// verified head. `reattach-branch`, `operator-repair`, and `commit-or-stash-required` are
// deliberately excluded — they require a human decision.
//
// "Automatic" here means EXECUTABLE, never unapproved: every one of these still runs behind the
// repair service's `operatorApproved` gate (`assertRepairAuthorized`). `accept-moved-head` is the
// least invasive of the four — it writes one recorded baseline and touches neither Git nor the
// filesystem.
const AUTOMATIC_WORKSPACE_REPAIR_STRATEGIES: ReadonlySet<WorkspaceRecoveryStrategy> = new Set([
  "reconcile-pointer",
  "recreate-worktree",
  "release-stale-lock",
  "accept-moved-head",
]);

export function isAutomaticWorkspaceRepairStrategy(strategy: WorkspaceRecoveryStrategy): boolean {
  return AUTOMATIC_WORKSPACE_REPAIR_STRATEGIES.has(strategy);
}

// Pure: whether `strategy` is applicable given the recovery hints reconciliation produced. An
// automatic strategy is applicable iff a hint recommends it; `abandon-and-cleanup` is applicable for
// any non-healthy status; operator strategies are never "applicable" as an automatic repair.
export function isWorkspaceRepairStrategyApplicable(input: {
  readonly status: WorkspaceReconciliationStatus;
  readonly recoveryHints: readonly WorkspaceRecoveryHint[];
  readonly strategy: WorkspaceRecoveryStrategy;
}): boolean {
  if (input.strategy === "abandon-and-cleanup") return input.status !== "healthy";
  if (!isAutomaticWorkspaceRepairStrategy(input.strategy)) return false;
  return input.recoveryHints.some(
    (hint) => hint.strategy === input.strategy && !hint.operatorActionRequired,
  );
}

// ─── Reconciliation report (Issue #447, content-free; consumed by #446 UI + #448) ────

const WORKSPACE_RUN_HOLD_REASONS = [
  "run-starting",
  "run-executing",
  "recovery-unacknowledged",
  "retained-undo",
  "runtime-slot-held",
] as const;

export type WorkspaceRunHoldReason = (typeof WORKSPACE_RUN_HOLD_REASONS)[number];

export interface WorkspaceRunHoldObservation {
  readonly reason: WorkspaceRunHoldReason;
  readonly outcome: WorkspaceReconciliationOutcome;
}

// The per-workspace reconciliation record. Content-free: ids, enums, the existing drift-marker /
// recovery-hint shapes, two derived booleans, and an optional ISO timestamp.
export interface WorkspaceReconciliationEntry {
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly status: WorkspaceReconciliationStatus;
  readonly lifecycleState: TaskWorkspaceLifecycleState;
  readonly health: TaskWorkspaceHealth;
  readonly driftMarkers: readonly TaskWorkspaceDriftMarker[];
  readonly recoveryHints: readonly WorkspaceRecoveryHint[];
  // an automatic (non-operator) repair is available.
  readonly repairable: boolean;
  // A workspace recovery hint needs an operator, or Coding recovery awaits acknowledgement.
  readonly operatorActionRequired: boolean;
  readonly lastVerifiedAt?: string;
  // Present only when the live pass observed a Coding hold at the write boundary.
  readonly runHold?: WorkspaceRunHoldReason;
}

export const WORKSPACE_RECONCILIATION_ENTRY_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "workspaceId",
  "taskId",
  "status",
  "lifecycleState",
  "health",
  "driftMarkers",
  "recoveryHints",
  "repairable",
  "operatorActionRequired",
  "lastVerifiedAt",
  "runHold",
] as const;

// Pure: the two derived booleans on a reconciliation entry. `repairable` is true when an automatic
// strategy is available OR the workspace is partially-created (the canonical retry case, AC3).
export function workspaceEntryRepairable(input: {
  readonly status: WorkspaceReconciliationStatus;
  readonly recoveryHints: readonly WorkspaceRecoveryHint[];
}): boolean {
  if (input.status === "partially-created") return true;
  return input.recoveryHints.some((hint) => !hint.operatorActionRequired);
}

export function workspaceEntryOperatorActionRequired(
  recoveryHints: readonly WorkspaceRecoveryHint[],
): boolean {
  return recoveryHints.some((hint) => hint.operatorActionRequired);
}

function statusWhileHeld(
  reason: WorkspaceRunHoldReason,
  outcome: Pick<WorkspaceReconciliationOutcome, "status" | "driftMarkers">,
): WorkspaceReconciliationStatus {
  const { status, driftMarkers } = outcome;
  const usable =
    status === "healthy" || (status === "drifted" && !driftMarkers.includes("branch-deleted"));
  if (!usable) return status;
  if (reason === "run-executing") return "run-owned";
  return reason === "recovery-unacknowledged" ? "recovery-required" : "locked";
}

interface ReconciliationEntryInput {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly lifecycleState: TaskWorkspaceLifecycleState;
  readonly health: TaskWorkspaceHealth;
  readonly driftMarkers: readonly TaskWorkspaceDriftMarker[];
  readonly recoveryHints: readonly WorkspaceRecoveryHint[];
  readonly lastVerifiedAt?: string;
  // Compatibility for callers that already supply a confirmed live run without fresh observations.
  readonly runOwned?: boolean;
  readonly heldObservation?: WorkspaceRunHoldObservation;
}

function projectReconciliationFacts(
  input: ReconciliationEntryInput,
): Pick<WorkspaceReconciliationEntry, "status" | "health" | "driftMarkers" | "recoveryHints"> {
  const { heldObservation, health, driftMarkers, recoveryHints } = input;
  if (heldObservation === undefined) {
    const persisted = reconciliationStatusFromInstance(input);
    const status =
      input.runOwned === true
        ? statusWhileHeld("run-executing", { status: persisted, driftMarkers })
        : persisted;
    return { status, health, driftMarkers, recoveryHints };
  }
  const { reason, outcome } = heldObservation;
  const status = statusWhileHeld(reason, outcome);
  if (status === "run-owned") return { status, health, driftMarkers, recoveryHints };
  return {
    status,
    health: reconciliationHealth(status),
    driftMarkers: outcome.driftMarkers,
    recoveryHints: outcome.recoveryHints,
  };
}

// Pure: build a content-free entry. A stored report reconstructs the last persisted status (AC5),
// while a live write refusal can add the current hold and report fresh facts without persisting them.
export function deriveReconciliationEntry(
  input: ReconciliationEntryInput,
): WorkspaceReconciliationEntry {
  const { heldObservation } = input;
  const facts = projectReconciliationFacts(input);
  const { status, recoveryHints } = facts;
  const settledByRun = status === "run-owned";
  return {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    lifecycleState: input.lifecycleState,
    ...facts,
    repairable:
      heldObservation === undefined &&
      !settledByRun &&
      workspaceEntryRepairable({ status, recoveryHints }),
    operatorActionRequired:
      heldObservation?.reason === "recovery-unacknowledged" ||
      (!settledByRun && workspaceEntryOperatorActionRequired(recoveryHints)),
    ...(input.lastVerifiedAt !== undefined ? { lastVerifiedAt: input.lastVerifiedAt } : {}),
    ...(heldObservation === undefined ? {} : { runHold: heldObservation.reason }),
  };
}

// eslint-disable-next-line complexity
export function validateWorkspaceReconciliationEntry(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["entry must be an object"] };
  const reasons: string[] = unknownKeyReasons(input, WORKSPACE_RECONCILIATION_ENTRY_ALLOWED_KEYS);
  if (input.schemaVersion !== TASK_WORKSPACE_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  for (const key of ["workspaceId", "taskId"] as const) {
    if (!isNonEmptyString(input[key])) reasons.push(`${key} must be a non-empty string`);
  }
  if (!isWorkspaceReconciliationStatus(input.status)) reasons.push("status invalid");
  if (!isTaskWorkspaceLifecycleState(input.lifecycleState)) reasons.push("lifecycleState invalid");
  if (!isTaskWorkspaceHealth(input.health)) reasons.push("health invalid");
  if (!Array.isArray(input.driftMarkers) || !input.driftMarkers.every(isTaskWorkspaceDriftMarker)) {
    reasons.push("driftMarkers must be an array of valid markers");
  }
  validateRecoveryHints(input.recoveryHints, reasons);
  if (!isBoolean(input.repairable)) reasons.push("repairable must be a boolean");
  if (!isBoolean(input.operatorActionRequired)) {
    reasons.push("operatorActionRequired must be a boolean");
  }
  validateReconciliationEntryMetadata(input, reasons);
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

function validateReconciliationEntryMetadata(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (input.lastVerifiedAt !== undefined && !isNonEmptyString(input.lastVerifiedAt)) {
    reasons.push("lastVerifiedAt must be a non-empty string when present");
  }
  const { runHold } = input;
  if (
    runHold !== undefined &&
    (typeof runHold !== "string" ||
      !WORKSPACE_RUN_HOLD_REASONS.includes(runHold as WorkspaceRunHoldReason))
  ) {
    reasons.push("runHold invalid");
  }
}

// The active-workspace restoration decision after a startup reconciliation. `none` = nothing to
// restore (no pointer; safe unbound mode). `restored` = the pointer target is healthy (or held by a live run) and
// stays active. `recovery-required` = the pointer target drifted/missing and is kept visible but flagged
// (never silently disappears, AC2). `cleared-dangling` = the pointer referenced a deleted instance
// and was cleared. `ambiguous` = no pointer but ≥2 instances claim `active` lifecycle, so restoration
// refuses to choose (SC: restart recovery never silently picks among ambiguous active workspaces).
export type WorkspaceActiveRestorationKind =
  "none" | "restored" | "recovery-required" | "cleared-dangling" | "ambiguous";

export const WORKSPACE_ACTIVE_RESTORATION_KINDS: readonly WorkspaceActiveRestorationKind[] = [
  "none",
  "restored",
  "recovery-required",
  "cleared-dangling",
  "ambiguous",
] as const;

export function isWorkspaceActiveRestorationKind(
  value: unknown,
): value is WorkspaceActiveRestorationKind {
  return (
    typeof value === "string" &&
    WORKSPACE_ACTIVE_RESTORATION_KINDS.includes(value as WorkspaceActiveRestorationKind)
  );
}

export interface WorkspaceActiveRestoration {
  readonly kind: WorkspaceActiveRestorationKind;
  readonly workspaceId?: string;
  readonly ambiguousWorkspaceIds?: readonly string[];
}

// Pure: decide how (and whether) to restore the active workspace after restart, given the persisted
// pointer target (or undefined for unbound mode) and the reconciliation entries. Deterministic and
// conservative — it never auto-selects among ambiguous active workspaces.
export function resolveActiveRestoration(
  pointerWorkspaceId: string | undefined,
  entries: readonly WorkspaceReconciliationEntry[],
): WorkspaceActiveRestoration {
  if (pointerWorkspaceId === undefined || pointerWorkspaceId.length === 0) {
    const activeIds = entries
      .filter((entry) => entry.lifecycleState === "active")
      .map((entry) => entry.workspaceId)
      .sort(compareStrings);
    if (activeIds.length >= 2) return { kind: "ambiguous", ambiguousWorkspaceIds: activeIds };
    return { kind: "none" };
  }
  const target = entries.find((entry) => entry.workspaceId === pointerWorkspaceId);
  if (target === undefined) return { kind: "cleared-dangling", workspaceId: pointerWorkspaceId };
  // A run-owned target was admitted by the live run that holds it; the write guard keeps every
  // transition off it until that run ends, so the binding stands as restored.
  if (target.status === "healthy" || target.status === "run-owned") {
    return { kind: "restored", workspaceId: pointerWorkspaceId };
  }
  return { kind: "recovery-required", workspaceId: pointerWorkspaceId };
}

export function validateWorkspaceActiveRestoration(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["restoration must be an object"] };
  const reasons: string[] = unknownKeyReasons(input, [
    "kind",
    "workspaceId",
    "ambiguousWorkspaceIds",
  ]);
  if (!isWorkspaceActiveRestorationKind(input.kind)) reasons.push("kind invalid");
  if (input.workspaceId !== undefined && !isNonEmptyString(input.workspaceId)) {
    reasons.push("workspaceId must be a non-empty string when present");
  }
  if (input.ambiguousWorkspaceIds !== undefined) {
    if (
      !Array.isArray(input.ambiguousWorkspaceIds) ||
      !input.ambiguousWorkspaceIds.every(isNonEmptyString)
    ) {
      reasons.push("ambiguousWorkspaceIds must be an array of non-empty strings when present");
    }
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export interface WorkspaceReconciliationReport {
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly entries: readonly WorkspaceReconciliationEntry[];
  readonly activeRestoration: WorkspaceActiveRestoration;
}

export const WORKSPACE_RECONCILIATION_REPORT_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "generatedAt",
  "entries",
  "activeRestoration",
] as const;

export function validateWorkspaceReconciliationReport(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["report must be an object"] };
  const reasons: string[] = unknownKeyReasons(input, WORKSPACE_RECONCILIATION_REPORT_ALLOWED_KEYS);
  if (input.schemaVersion !== TASK_WORKSPACE_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  if (!isNonEmptyString(input.generatedAt)) reasons.push("generatedAt must be a non-empty string");
  if (!Array.isArray(input.entries)) reasons.push("entries must be an array");
  else {
    input.entries.forEach((entry, index) => {
      const entryValidation = validateWorkspaceReconciliationEntry(entry);
      if (!entryValidation.ok) {
        reasons.push(`entries[${String(index)}]: ${entryValidation.reasons.join("; ")}`);
      }
    });
  }
  const restorationValidation = validateWorkspaceActiveRestoration(input.activeRestoration);
  if (!restorationValidation.ok) {
    reasons.push(`activeRestoration: ${restorationValidation.reasons.join("; ")}`);
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

// ─── Operational health + governed cleanup (Issue #448, content-free; consumed by #449/#450) ────────
// #447 made persisted state trustworthy after restarts. #448 turns that into the OPERATIONAL support
// surface: a richer health classification (adds dirty / orphaned / archived / cleanup-ready on top of
// the reconciliation status), a single pure cleanup-safety gate, and the content-free health report.
// All decision logic is pure (no IO): the keiko-server health/cleanup services gather content-free
// facts (live realpath containment, the `.git` pointer/HEAD/branch state, a live `git status` dirty
// probe, lock liveness, managed-root ownership) and defer every classification + safety decision here,
// so health and cleanup semantics stay deterministic and 100%-testable without a filesystem (AC5).

// The ten Issue-mandated operational-health classifications (AC1). A SUPERSET of the reconciliation
// vocabulary: `dirty` = a structurally healthy worktree with live uncommitted/untracked changes;
// `orphaned` = a managed worktree directory on disk with no persisted record; `archived` = a settled
// (archived/merged) instance retained on disk; `cleanup-ready` = an abandoned/failed/cleanup-pending
// instance whose live cleanup-safety gate passes (safe to physically remove now).
export type WorkspaceHealthClassification =
  | "healthy"
  | "dirty"
  | "drifted"
  | "missing"
  | "stale-pointer"
  | "locked"
  | "orphaned"
  | "archived"
  | "cleanup-ready"
  | "recovery-required";

export const WORKSPACE_HEALTH_CLASSIFICATIONS: readonly WorkspaceHealthClassification[] = [
  "healthy",
  "dirty",
  "drifted",
  "missing",
  "stale-pointer",
  "locked",
  "orphaned",
  "archived",
  "cleanup-ready",
  "recovery-required",
] as const;

export function isWorkspaceHealthClassification(
  value: unknown,
): value is WorkspaceHealthClassification {
  return (
    typeof value === "string" &&
    WORKSPACE_HEALTH_CLASSIFICATIONS.includes(value as WorkspaceHealthClassification)
  );
}

// The lifecycle states from which a workspace may be physically cleaned up. STRICTER than the contract
// transition table (which permits `active->cleanup-pending` with operator approval): #448 policy
// requires a workspace be SETTLED (archived/merged/abandoned/failed) or already cleanup-pending before
// its worktree can be removed, so an active/paused/handoff-ready/recovery-required workspace can never
// be cleaned without first transitioning it to a settled state (defense in depth, SC4).
export const WORKSPACE_CLEANUP_ELIGIBLE_LIFECYCLE_STATES: readonly TaskWorkspaceLifecycleState[] = [
  "archived",
  "merged",
  "abandoned",
  "failed",
  "cleanup-pending",
] as const;

export function isCleanupEligibleLifecycleState(value: TaskWorkspaceLifecycleState): boolean {
  return (
    isTaskWorkspaceLifecycleState(value) &&
    WORKSPACE_CLEANUP_ELIGIBLE_LIFECYCLE_STATES.includes(value)
  );
}

// Why a cleanup was refused. Every reason is a content-free safety outcome, not an error: a refusal is
// a successful first-class result the caller surfaces, never a thrown failure (SC4).
export type WorkspaceCleanupRefusalReason =
  "ownership-unproven" | "path-escape" | "lock-live" | "worktree-dirty" | "not-eligible-state";

export const WORKSPACE_CLEANUP_REFUSAL_REASONS: readonly WorkspaceCleanupRefusalReason[] = [
  "ownership-unproven",
  "path-escape",
  "lock-live",
  "worktree-dirty",
  "not-eligible-state",
] as const;

export function isWorkspaceCleanupRefusalReason(
  value: unknown,
): value is WorkspaceCleanupRefusalReason {
  return (
    typeof value === "string" &&
    WORKSPACE_CLEANUP_REFUSAL_REASONS.includes(value as WorkspaceCleanupRefusalReason)
  );
}

// The content-free facts a cleanup-safety decision needs. `hasRecord` is false for an orphaned managed
// worktree (a directory with no persisted instance); the other four are LIVE-gathered booleans the
// keiko-server cleanup service re-verifies at the moment of removal — never read from the persisted
// path (SC2). `lockLive` blocks on ANY live lock (even the actor's own), because cleanup is destructive.
export interface WorkspaceCleanupSafetyFacts {
  readonly lifecycleState: TaskWorkspaceLifecycleState;
  readonly hasRecord: boolean;
  readonly pathContained: boolean;
  readonly ownershipProven: boolean;
  readonly worktreeDirty: boolean;
  readonly lockLive: boolean;
}

export interface WorkspaceCleanupDecision {
  readonly allowed: boolean;
  readonly refusalReason?: WorkspaceCleanupRefusalReason;
}

// Pure: the SINGLE cleanup-safety gate, shared by the health classifier (`cleanup-ready`) and the
// keiko-server cleanup service (refusal), so they can never diverge. Refusal precedence (most
// fundamental first): ownership must be proven (SC1), the path must be realpath-contained inside the
// managed root (SC1/SC2), no live lock may be held (SC4), the worktree must be clean (SC4), and a
// persisted instance must be in a cleanup-eligible lifecycle state. An orphaned worktree (no record)
// skips the lifecycle check — once owned, contained, clean, and unlocked it is always removable.
export function evaluateWorkspaceCleanupSafety(
  facts: WorkspaceCleanupSafetyFacts,
): WorkspaceCleanupDecision {
  if (!facts.ownershipProven) return { allowed: false, refusalReason: "ownership-unproven" };
  if (!facts.pathContained) return { allowed: false, refusalReason: "path-escape" };
  if (facts.lockLive) return { allowed: false, refusalReason: "lock-live" };
  if (facts.worktreeDirty) return { allowed: false, refusalReason: "worktree-dirty" };
  if (facts.hasRecord && !isCleanupEligibleLifecycleState(facts.lifecycleState)) {
    return { allowed: false, refusalReason: "not-eligible-state" };
  }
  return { allowed: true };
}

// The content-free input to the health classifier for ONE persisted instance: the #447 reconciliation
// facts (reused, not duplicated) plus the two #448-specific live signals — `worktreeDirty` (a live
// `git status --porcelain` probe; the #445 adapter has no status verb, so #447 could not gather it) and
// `ownershipProven` (the managed-root ownership marker, re-verified live).
export interface WorkspaceHealthSignals {
  readonly reconciliation: WorkspaceReconciliationFacts;
  readonly worktreeDirty: boolean;
  readonly ownershipProven: boolean;
}

export interface WorkspaceHealthEvaluation {
  readonly classification: WorkspaceHealthClassification;
  readonly driftMarkers: readonly TaskWorkspaceDriftMarker[];
  readonly recoveryHints: readonly WorkspaceRecoveryHint[];
  // whether `evaluateWorkspaceCleanupSafety` would allow cleanup of this instance right now.
  readonly cleanupEligible: boolean;
}

// Pure: maps a reconciliation status + lifecycle + live dirty/cleanup signals to the operational health
// classification. Severe structural conditions win first (they precede any cleanup consideration); a
// structurally healthy worktree then resolves by lifecycle — settled (archived/merged) → `archived`,
// settled-for-disposal (abandoned/failed/cleanup-pending) + cleanup-eligible → `cleanup-ready`,
// otherwise `dirty` when the working tree is dirty, else `healthy`.
// eslint-disable-next-line complexity
function healthClassificationFor(
  status: WorkspaceReconciliationStatus,
  lifecycleState: TaskWorkspaceLifecycleState,
  worktreeDirty: boolean,
  cleanupEligible: boolean,
): WorkspaceHealthClassification {
  if (status === "unmanaged-path") return "recovery-required";
  if (status === "locked") return "locked";
  if (status === "missing") return "missing";
  if (status === "stale-pointer") return "stale-pointer";
  if (status === "drifted") return "drifted";
  if (status === "partially-created" || status === "recovery-required") return "recovery-required";
  // status === "healthy": structurally sound (contained, pointer + branch + HEAD verified, no foreign
  // lock). A `failed`/`provisioning` lifecycle is a partial-creation reconciliation state, so it never
  // reaches here (it returns "partially-created" above). Resolve the remaining lifecycles by disposition.
  if (lifecycleState === "archived" || lifecycleState === "merged") return "archived";
  if ((lifecycleState === "abandoned" || lifecycleState === "cleanup-pending") && cleanupEligible) {
    return "cleanup-ready";
  }
  return worktreeDirty ? "dirty" : "healthy";
}

// Pure: classify ONE persisted instance. Delegates the structural classification to the #447
// reconciliation classifier (no second precedence chain) and the cleanup decision to the single safety
// gate, then composes them into the operational health evaluation.
export function classifyWorkspaceHealth(
  signals: WorkspaceHealthSignals,
): WorkspaceHealthEvaluation {
  const facts = signals.reconciliation;
  const recon = classifyWorkspaceReconciliation(facts);
  const decision = evaluateWorkspaceCleanupSafety({
    lifecycleState: facts.lifecycleState,
    hasRecord: true,
    pathContained: facts.pathContained,
    ownershipProven: signals.ownershipProven,
    worktreeDirty: signals.worktreeDirty,
    lockLive: facts.lockLive,
  });
  return {
    classification: withOwnershipVerdict(
      healthClassificationFor(
        recon.status,
        facts.lifecycleState,
        signals.worktreeDirty,
        decision.allowed,
      ),
      signals.ownershipProven,
    ),
    driftMarkers: recon.driftMarkers,
    recoveryHints: recon.recoveryHints,
    cleanupEligible: decision.allowed,
  };
}

// A workspace on a managed root Keiko cannot prove it owns cannot be called healthy, and it must be
// said so on the ownership signal itself: the health service used to say it by rewriting the
// reconciliation facts to a containment escape, which reported an incident that had not happened
// (#3376 review). Structural findings (missing, stale pointer, drift, a foreign lock) stay in front
// because they are the more specific truth; a settled `archived` disposition is still true of the
// record. Only the two verdicts that vouch for the tree — `healthy` and `dirty` — are withdrawn.
function withOwnershipVerdict(
  classification: WorkspaceHealthClassification,
  ownershipProven: boolean,
): WorkspaceHealthClassification {
  if (ownershipProven) return classification;
  return classification === "healthy" || classification === "dirty"
    ? "recovery-required"
    : classification;
}

// A health report entry is either a persisted `instance` (carries workspace/task ids, lifecycle, and
// health) or an `orphan-worktree` (a managed directory on disk with no record — carries only a
// content-free `orphanId` hash and always classifies `orphaned`).
export type WorkspaceHealthEntryKind = "instance" | "orphan-worktree";

export const WORKSPACE_HEALTH_ENTRY_KINDS: readonly WorkspaceHealthEntryKind[] = [
  "instance",
  "orphan-worktree",
] as const;

export function isWorkspaceHealthEntryKind(value: unknown): value is WorkspaceHealthEntryKind {
  return (
    typeof value === "string" &&
    WORKSPACE_HEALTH_ENTRY_KINDS.includes(value as WorkspaceHealthEntryKind)
  );
}

// The per-entry content-free health record surfaced to UI/support/verification (AC5). Content-free:
// opaque ids, enums, the existing drift-marker / recovery-hint shapes, two booleans, and an optional
// ISO timestamp. No path, no command output.
export interface WorkspaceHealthEntry {
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly kind: WorkspaceHealthEntryKind;
  readonly classification: WorkspaceHealthClassification;
  readonly driftMarkers: readonly TaskWorkspaceDriftMarker[];
  readonly recoveryHints: readonly WorkspaceRecoveryHint[];
  readonly cleanupEligible: boolean;
  // present for kind `instance`:
  readonly workspaceId?: string;
  readonly taskId?: string;
  readonly lifecycleState?: TaskWorkspaceLifecycleState;
  readonly health?: TaskWorkspaceHealth;
  readonly lastVerifiedAt?: string;
  // present for kind `orphan-worktree`: a content-free hash identifying the orphaned managed directory.
  readonly orphanId?: string;
}

export const WORKSPACE_HEALTH_ENTRY_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "kind",
  "classification",
  "driftMarkers",
  "recoveryHints",
  "cleanupEligible",
  "workspaceId",
  "taskId",
  "lifecycleState",
  "health",
  "lastVerifiedAt",
  "orphanId",
] as const;

// Pure: build a content-free health entry for a persisted instance from its (content-free) fields plus
// the pure evaluation. Used by the server health service so the report shape cannot diverge from the
// classifier output.
export function deriveWorkspaceHealthEntry(input: {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly lifecycleState: TaskWorkspaceLifecycleState;
  readonly health: TaskWorkspaceHealth;
  readonly evaluation: WorkspaceHealthEvaluation;
  readonly lastVerifiedAt?: string;
}): WorkspaceHealthEntry {
  return {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    kind: "instance",
    classification: input.evaluation.classification,
    driftMarkers: input.evaluation.driftMarkers,
    recoveryHints: input.evaluation.recoveryHints,
    cleanupEligible: input.evaluation.cleanupEligible,
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    lifecycleState: input.lifecycleState,
    health: input.health,
    ...(input.lastVerifiedAt !== undefined ? { lastVerifiedAt: input.lastVerifiedAt } : {}),
  };
}

// Pure: build a content-free health entry for an orphaned managed worktree (no persisted record). It
// always classifies `orphaned`; `cleanupEligible` reflects whether the live safety gate cleared it.
export function deriveOrphanWorktreeHealthEntry(input: {
  readonly orphanId: string;
  readonly cleanupEligible: boolean;
}): WorkspaceHealthEntry {
  return {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    kind: "orphan-worktree",
    classification: "orphaned",
    driftMarkers: [],
    recoveryHints: [],
    cleanupEligible: input.cleanupEligible,
    orphanId: input.orphanId,
  };
}

// The kind-independent field checks (schemaVersion, kind, classification, driftMarkers,
// recoveryHints, cleanupEligible). Split out of validateWorkspaceHealthEntry to keep it within the
// complexity budget while preserving the exact same checks in the same order.
function validateWorkspaceHealthEntryCoreFields(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (input.schemaVersion !== TASK_WORKSPACE_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  if (!isWorkspaceHealthEntryKind(input.kind)) reasons.push("kind invalid");
  if (!isWorkspaceHealthClassification(input.classification))
    reasons.push("classification invalid");
  if (!Array.isArray(input.driftMarkers) || !input.driftMarkers.every(isTaskWorkspaceDriftMarker)) {
    reasons.push("driftMarkers must be an array of valid markers");
  }
  validateRecoveryHints(input.recoveryHints, reasons);
  if (!isBoolean(input.cleanupEligible)) reasons.push("cleanupEligible must be a boolean");
}

// Kind-specific field checks for an `instance` entry: only checked when input.kind === "instance".
// Split out of validateWorkspaceHealthEntry to keep it within the complexity budget while preserving
// the exact same checks in the same order.
function validateWorkspaceHealthEntryInstanceFields(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  for (const key of ["workspaceId", "taskId"] as const) {
    if (!isNonEmptyString(input[key])) reasons.push(`${key} must be a non-empty string`);
  }
  if (!isTaskWorkspaceLifecycleState(input.lifecycleState)) reasons.push("lifecycleState invalid");
  if (!isTaskWorkspaceHealth(input.health)) reasons.push("health invalid");
  if (input.orphanId !== undefined) reasons.push("orphanId not allowed for an instance entry");
}

// Kind-specific field checks for an `orphan-worktree` entry: only checked when
// input.kind === "orphan-worktree". Split out of validateWorkspaceHealthEntry alongside
// validateWorkspaceHealthEntryInstanceFields for the same reason.
function validateWorkspaceHealthEntryOrphanFields(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (!isNonEmptyString(input.orphanId)) reasons.push("orphanId must be a non-empty string");
  if (input.classification !== "orphaned") reasons.push("orphan entry must classify as orphaned");
  for (const key of ["workspaceId", "taskId", "lifecycleState", "health"] as const) {
    if (input[key] !== undefined) reasons.push(`${key} not allowed for an orphan entry`);
  }
}

export function validateWorkspaceHealthEntry(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["entry must be an object"] };
  const reasons: string[] = unknownKeyReasons(input, WORKSPACE_HEALTH_ENTRY_ALLOWED_KEYS);
  validateWorkspaceHealthEntryCoreFields(input, reasons);
  if (input.kind === "instance") {
    validateWorkspaceHealthEntryInstanceFields(input, reasons);
  } else if (input.kind === "orphan-worktree") {
    validateWorkspaceHealthEntryOrphanFields(input, reasons);
  }
  if (input.lastVerifiedAt !== undefined && !isNonEmptyString(input.lastVerifiedAt)) {
    reasons.push("lastVerifiedAt must be a non-empty string when present");
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export interface WorkspaceHealthReport {
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly entries: readonly WorkspaceHealthEntry[];
}

export const WORKSPACE_HEALTH_REPORT_ALLOWED_KEYS: readonly string[] = [
  "schemaVersion",
  "generatedAt",
  "entries",
] as const;

export function validateWorkspaceHealthReport(input: unknown): TaskWorkspaceValidation {
  if (!isRecord(input)) return { ok: false, reasons: ["report must be an object"] };
  const reasons: string[] = unknownKeyReasons(input, WORKSPACE_HEALTH_REPORT_ALLOWED_KEYS);
  if (input.schemaVersion !== TASK_WORKSPACE_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  if (!isNonEmptyString(input.generatedAt)) reasons.push("generatedAt must be a non-empty string");
  if (!Array.isArray(input.entries)) reasons.push("entries must be an array");
  else {
    input.entries.forEach((entry, index) => {
      const entryValidation = validateWorkspaceHealthEntry(entry);
      if (!entryValidation.ok) {
        reasons.push(`entries[${String(index)}]: ${entryValidation.reasons.join("; ")}`);
      }
    });
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}
