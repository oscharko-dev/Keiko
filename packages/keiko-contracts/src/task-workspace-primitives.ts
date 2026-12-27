// Task-workspace vocabulary without the workspace record validators.
//
// Desktop startup reads a route's failure class and recognises an in-place workspace id, so these
// stay in a leaf the first-load bundle can import without the lifecycle, binding and
// reconciliation validators of `task-workspace.ts`, which re-exports everything here unchanged.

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

// ─── In-place workspace identity ──────────────────────────────────────────────────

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

/** Namespace of a managed task worktree; the first 24 characters of its SHA-256 identity follow. */
export const TASK_WORKSPACE_ID_PREFIX = "ws_";
export const TASK_WORKSPACE_ID_DIGEST_LENGTH = 24;

const TASK_WORKSPACE_ID = new RegExp(
  `^${TASK_WORKSPACE_ID_PREFIX}[a-f0-9]{${String(TASK_WORKSPACE_ID_DIGEST_LENGTH)}}$`,
  "u",
);

/** True for every form a workspace id takes: task worktree, local checkout or folder. */
export function isWorkspaceId(value: string): boolean {
  return TASK_WORKSPACE_ID.test(value) || isInPlaceWorkspaceId(value);
}
