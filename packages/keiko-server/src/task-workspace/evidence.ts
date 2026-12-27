// Content-free lifecycle evidence for managed task workspaces (Issue #445, Epic #443).
//
// Each provision / activate / block / fail / retry-required outcome writes ONE evidence document
// through the shared EvidenceStore.put port, redacted via the same deepRedactStrings defense-in-depth
// as the command-runner and memory-audit ledgers. The payload is a #444 `WorkspaceEvent` — validated
// here against the contract's closed allowlist so a smuggled source/secret field is rejected before
// persistence (SC3) — plus counts/enums only (operation, outcome, duration, attempt, worktree count).
// It carries NO repository root, NO worktree path, NO branch name, NO command output.
//
// `EvidenceTaskType` is a closed union, so this is NOT an EvidenceManifest: it is a self-describing
// content-free document keyed by the event id, exactly like the memory-audit ledger entries.

import { deepRedactStrings } from "@oscharko-dev/keiko-evidence";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import type {
  TaskWorkspaceDriftMarker,
  TaskWorkspaceHealth,
  TaskWorkspaceLifecycleState,
  WorkspaceEvent,
  WorkspaceEventType,
} from "@oscharko-dev/keiko-contracts";
import {
  TASK_WORKSPACE_SCHEMA_VERSION,
  validateWorkspaceEvent,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";

export const WORKSPACE_LIFECYCLE_EVIDENCE_KIND = "task-workspace-lifecycle" as const;

// `provision`/`activate` are the #445 mutating operations; `pause`/`resume`/`handoff` are the #446
// active-binding lifecycle actions; `reconcile`/`repair` are the #447 startup-reconciliation and
// controlled-repair operations; `cleanup` is the #448 governed cleanup operation (request + complete +
// orphan removal). The union is additive — the evidence document stays content-free regardless of which
// operation produced it.
/**
 * Which re-proof of the active-pointer read refused an in-place (Local checkout or folder) binding,
 * so a pointer that vanished is located from the log alone (AGENTS.md section 8). Closed and
 * content-free: the checks the read actually makes, in order. A membership-digest drift is NOT a
 * cause here: the read never consults it; it surfaces as the project's `workspaceAvailable`.
 */
export type WorkspaceDriftCause =
  | "instance-record-missing"
  | "root-unregistered"
  | "root-not-canonical"
  | "git-state-unreadable"
  | "branch-changed"
  | "git-dir-identity-changed"
  | "folder-identity-changed"
  | "inspection-failed";

export type WorkspaceLifecycleOperation =
  | "provision"
  | "activate"
  | "pause"
  | "resume"
  | "handoff"
  | "reconcile"
  | "repair"
  | "cleanup"
  // The read-only health report: its failures must not read as a reconciliation write (#3376).
  | "health"
  // The narrow restamp a governed commit Keiko itself executed inside a managed worktree performs on
  // that row's `lastVerifiedHead` (#3382). Distinct from `reconcile`: it classifies nothing and
  // writes exactly one field, so an operator filtering `server.log` can tell "Keiko recorded the head
  // it just wrote" apart from "a pass re-classified this workspace".
  | "verify-head";

export type WorkspaceLifecycleOutcome =
  | "provisioned"
  | "activated"
  | "resumed"
  | "paused"
  | "handoff-prepared"
  | "blocked"
  | "failed"
  | "retry-required"
  // A selection of the workspace that already is the active one changed nothing (U-3); logged
  // only, never an evidence record.
  | "unchanged"
  // #447: `reconciled` = a startup/explicit reconciliation classified the workspace;
  // `repaired` = a controlled repair completed; `operator-required` = the recommended recovery needs
  // an operator to act first, so no automatic mutation was attempted.
  | "reconciled"
  | "repaired"
  | "operator-required"
  // #448: `cleanup-requested` = a settled workspace was marked cleanup-pending; `cleanup-completed` =
  // a governed physical removal succeeded; `cleanup-refused` = the live safety gate refused removal (a
  // first-class successful safety outcome, never an error).
  | "cleanup-requested"
  | "cleanup-completed"
  | "cleanup-refused";

export interface WorkspaceLifecycleEvidenceRecord {
  readonly kind: typeof WORKSPACE_LIFECYCLE_EVIDENCE_KIND;
  readonly schemaVersion: typeof TASK_WORKSPACE_SCHEMA_VERSION;
  readonly recordedAt: number;
  readonly operation: WorkspaceLifecycleOperation;
  readonly outcome: WorkspaceLifecycleOutcome;
  readonly attempt: number;
  readonly durationMs: number;
  // Operation-dependent: the managed worktrees the operation touched (0 or 1 for provision,
  // activate, repair and cleanup) or, for a reconcile, the worktrees the repository listed.
  readonly worktreeCount: number;
  readonly event: WorkspaceEvent;
}

export interface BuildWorkspaceEventInput {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly type: WorkspaceEventType;
  readonly at: string;
  readonly correlationId: string;
  readonly fromState?: TaskWorkspaceLifecycleState | undefined;
  readonly toState?: TaskWorkspaceLifecycleState | undefined;
  readonly health?: TaskWorkspaceHealth | undefined;
  readonly driftMarkers?: readonly TaskWorkspaceDriftMarker[] | undefined;
  readonly lockId?: string | undefined;
}

// Assembles and VALIDATES a content-free WorkspaceEvent. The validation is defense in depth: with the
// typed inputs above the event is always well-formed, but routing it through the contract validator
// guarantees no caller can ever persist a non-content-free shape through this path (SC3). Throws on a
// validation failure rather than persisting a malformed audit record.
export function buildWorkspaceEvent(input: BuildWorkspaceEventInput): WorkspaceEvent {
  const event: WorkspaceEvent = {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    eventId: input.eventId,
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    type: input.type,
    at: input.at,
    correlationId: input.correlationId,
    ...(input.fromState !== undefined ? { fromState: input.fromState } : {}),
    ...(input.toState !== undefined ? { toState: input.toState } : {}),
    ...(input.health !== undefined ? { health: input.health } : {}),
    ...(input.driftMarkers !== undefined ? { driftMarkers: input.driftMarkers } : {}),
    ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
  };
  const validation = validateWorkspaceEvent(event);
  if (!validation.ok) {
    throw new Error(
      `content-free workspace event invariant violated: ${validation.reasons.join("; ")}`,
    );
  }
  return event;
}

// Persists ONE lifecycle evidence document, redacting every string leaf first. Best-effort by
// construction: an evidence-store error must never corrupt the real provisioning result, so it is
// reported through the required body-free observer and returned as `undefined` (mirrors the
// command-runner evidence write). Returns the stored location on success.
export function appendWorkspaceLifecycleEvidence(
  store: EvidenceStore,
  record: WorkspaceLifecycleEvidenceRecord,
  redact: (input: string) => string,
  onPersistFailure: (error: unknown) => void,
): string | undefined {
  try {
    const safe = deepRedactStrings(record, redact, {
      keepFixedValues: true,
    }) as WorkspaceLifecycleEvidenceRecord;
    return store.put(safe.event.eventId, JSON.stringify(safe, null, 2));
  } catch (error) {
    onPersistFailure(error);
    return undefined;
  }
}
