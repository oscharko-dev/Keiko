// Shared fail-closed task-workspace binding sequence.
//
// Provisioning creates the managed worktree but deliberately does not stamp a verified Git head.
// Runtime authority requires that stamp, so every UI path that creates and binds a workspace must
// reconcile it before activation. Keeping the sequence here prevents the global workspace switcher
// and the Coding Workbench setup from drifting into different trust postures.
//
// Only the Coding Workbench binds, so the desktop shell loads this module on demand; the restore
// a page load needs lives in `verified-task-workspace-restore.ts` (first-load budget, #4667).

import {
  listTaskWorkspaces,
  provisionTaskWorkspace,
  reconcileTaskWorkspaces,
  repairTaskWorkspace,
  setActiveTaskWorkspace,
  taskWorkspaceFetch,
  type ActiveWorkspaceView,
  type TaskWorkspaceProvisionInput,
  type TaskWorkspaceProvisionSource,
  type WorkbenchSlotScope,
} from "./task-workspace-api";
import type {
  TaskWorkspaceDriftMarker,
  CodingWorkbenchIssueBindingFailure,
  WorkspaceFailureClass,
  WorkspaceInstance,
  WorkspaceReconciliationStatus,
  WorkspaceRecoveryStrategy,
} from "@oscharko-dev/keiko-contracts";
import {
  FOLDER_SELECTION_ATTEMPT_UNAVAILABLE,
  PLACE_CHOICE_REQUIRED,
  isAutomaticWorkspaceRepairStrategy,
  isWorkspaceFailureClass,
  validateWorkspaceBinding,
  validateWorkspaceInstance,
  type FolderWorkspaceSelectionAttempt,
  type FolderWorkspaceSelectionIntent,
  type FolderWorkspaceSelectionRequest,
  type FolderWorkspaceSelectionSettlement,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { ApiError, isRecordValue } from "./api-shared-primitives";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";
import { clientErrorEvidence } from "./client-error-evidence";
import { bffRequestErrorKind } from "./http";
import { runtimeIssueFailure } from "./coding-workbench-issue-errors";
import { reportClientDiagnostic } from "./client-diagnostics";

export const VERIFIED_TASK_WORKSPACE_BIND_RETIRED = "WORKSPACE_BIND_RETIRED";

export type VerifiedTaskWorkspaceBindFailureReason = "branch-conflict";

export type VerifiedTaskWorkspaceBindStage = "provision" | "verify" | "activate" | "repair";

/**
 * What the server refused to bind and what it can do about it. Provisioning refuses an existing
 * managed workspace whose identity it cannot re-prove (POINTER_DRIFT, failure class `repairable`)
 * and persists the classified markers and recovery hints on that row; this carries them to the
 * surface so the operator sees the actual finding and the executable exit, instead of a sentence
 * about the repository path. `strategy` is the first hint the #447 repair service applies under
 * operator approval, or null when every hint needs a human first.
 */
export interface VerifiedTaskWorkspaceRepairOffer {
  readonly workspaceId: string;
  readonly driftMarkers: readonly TaskWorkspaceDriftMarker[];
  readonly strategy: WorkspaceRecoveryStrategy | null;
}

export interface VerifiedTaskWorkspaceBindFailure {
  readonly ok: false;
  readonly stage: VerifiedTaskWorkspaceBindStage;
  // The server's structured task-workspace error code, when the failure carried one.
  readonly code?: string;
  readonly issueBindingFailure?: CodingWorkbenchIssueBindingFailure;
  readonly reason?: VerifiedTaskWorkspaceBindFailureReason;
  readonly failureClass?: WorkspaceFailureClass;
  readonly repair?: VerifiedTaskWorkspaceRepairOffer;
}

export type VerifiedTaskWorkspaceBindResult =
  { readonly ok: true } | VerifiedTaskWorkspaceBindFailure;

interface BindingOwner {
  /** The caller's slot, session and selection still own the next workspace write. */
  readonly isCurrent?: (() => boolean) | undefined;
}

export type VerifiedTaskWorkspaceBindInput = TaskWorkspaceProvisionInput &
  BindingOwner & {
    readonly onProvisioned?: () => void;
    readonly onActivating?: ((workspaceId: string) => (() => void) | undefined) | undefined;
  };

function retiredBinding(
  input: BindingOwner & { readonly correlationId?: string | undefined },
  stage: VerifiedTaskWorkspaceBindStage,
): VerifiedTaskWorkspaceBindFailure | undefined {
  if (input.isCurrent?.() !== false) return undefined;
  reportClientDiagnostic(`[keiko] task workspace bind retired before ${stage}`, {
    correlationId: input.correlationId,
  });
  return { ok: false, stage, code: VERIFIED_TASK_WORKSPACE_BIND_RETIRED };
}

// Same bounded console idiom as GEN-STAB-WINDOW-002: the caller-visible result stays the
// sanitized stage label, but the underlying failure remains diagnosable in the local console.
function warnBindStage(stage: string, error: unknown): void {
  reportClientDiagnostic(
    `[keiko] task workspace bind ${stage} failed: ${clientErrorSummary(error)}`,
    {
      correlationId: correlationIdOf(error),
    },
  );
}

// The caller-visible shape of a failure: the stage, the server's code when it sent one, and the
// failure class + branch-conflict reason only when the class is one of the contract's own values
// (an unknown class carries no meaning the surface may act on).
function boundedBindFailure(
  stage: VerifiedTaskWorkspaceBindStage,
  error: unknown,
): VerifiedTaskWorkspaceBindFailure {
  if (typeof error !== "object" || error === null) return { ok: false, stage };
  const candidate = error as { readonly code?: unknown; readonly failureClass?: unknown };
  const code = typeof candidate.code === "string" ? candidate.code : undefined;
  const issueBindingFailure = runtimeIssueFailure(error);
  if (issueBindingFailure !== undefined)
    return { ok: false, stage, ...(code === undefined ? {} : { code }), issueBindingFailure };
  if (!isWorkspaceFailureClass(candidate.failureClass)) {
    return code === undefined ? { ok: false, stage } : { ok: false, stage, code };
  }
  return {
    ok: false,
    stage,
    ...(code === undefined ? {} : { code }),
    ...(code === "BRANCH_CONFLICT" ? { reason: "branch-conflict" as const } : {}),
    failureClass: candidate.failureClass,
  };
}

function automaticStrategyOf(instance: WorkspaceInstance): WorkspaceRecoveryStrategy | null {
  const hint = instance.recoveryHints.find(
    (candidate) =>
      !candidate.operatorActionRequired && isAutomaticWorkspaceRepairStrategy(candidate.strategy),
  );
  return hint?.strategy ?? null;
}

// A refused provision names no workspace, but the row it refused is the one persisted for this
// (repository, task) pair, so the inventory the switcher already lists resolves it. A lookup that
// fails leaves the failure without an offer — the surface then shows the finding without a button
// — and is diagnosable in the console like every other stage.
async function repairOfferFor(
  root: string,
  taskId: string,
): Promise<VerifiedTaskWorkspaceRepairOffer | undefined> {
  try {
    const instance = (await listTaskWorkspaces(root)).find((item) => item.taskId === taskId);
    if (instance === undefined) return undefined;
    return {
      workspaceId: instance.workspaceId,
      driftMarkers: instance.driftMarkers,
      strategy: automaticStrategyOf(instance),
    };
  } catch (error) {
    warnBindStage("repair-lookup", error);
    return undefined;
  }
}

// Reconcile, then activate only a workspace the pass reports healthy. Shared by the first bind and
// the post-repair bind so the two cannot drift into different trust postures.
interface ActivationTarget extends WorkbenchSlotScope, BindingOwner {
  readonly onActivating?: VerifiedTaskWorkspaceBindInput["onActivating"];
  readonly resumeOnly?: true | undefined;
  readonly root: string;
  readonly workspaceId: string;
  readonly requestedBy: string;
  readonly correlationId?: string | undefined;
}

function bindingRequestScope({
  correlationId,
  workbenchSlot,
}: WorkbenchSlotScope & { readonly correlationId?: string | undefined }): {
  readonly correlationId?: string;
  readonly workbenchSlot?: number;
} {
  return {
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(workbenchSlot === undefined ? {} : { workbenchSlot }),
  };
}

function workspaceVerificationFailure(
  status: WorkspaceReconciliationStatus | undefined,
  target: ActivationTarget,
): VerifiedTaskWorkspaceBindResult | undefined {
  if (status === "healthy") return undefined;
  reportClientDiagnostic(
    `[keiko] task workspace bind verify failed: status=${status ?? "missing-report-entry"}`,
    { correlationId: target.correlationId, errorKind: "validation-failed" },
  );
  if (target.resumeOnly === true && status === "missing")
    return { ok: false, stage: "verify", code: PLACE_CHOICE_REQUIRED };
  return { ok: false, stage: "verify" };
}

async function verifyAndActivate(
  target: ActivationTarget,
): Promise<VerifiedTaskWorkspaceBindResult> {
  const { root, workspaceId } = target;
  // Verification and activation share the trace and the Workbench the binding is for.
  const scope = bindingRequestScope(target);
  const retiredBeforeVerify = retiredBinding(target, "verify");
  if (retiredBeforeVerify !== undefined) return retiredBeforeVerify;
  try {
    const report = await reconcileTaskWorkspaces({ root, ...scope });
    const retiredBeforeActivate = retiredBinding(target, "activate");
    if (retiredBeforeActivate !== undefined) return retiredBeforeActivate;
    const entry = report.entries.find((item) => item.workspaceId === workspaceId);
    const failed = workspaceVerificationFailure(entry?.status, target);
    if (failed !== undefined) return failed;
  } catch (error) {
    const retiredDuringVerify = retiredBinding(target, "verify");
    if (retiredDuringVerify !== undefined) return retiredDuringVerify;
    warnBindStage("verify", error);
    return boundedBindFailure("verify", error);
  }
  return applyVerifiedActivation(target, scope);
}

async function applyVerifiedActivation(
  target: ActivationTarget,
  scope: ReturnType<typeof bindingRequestScope>,
): Promise<VerifiedTaskWorkspaceBindResult> {
  const { workspaceId, requestedBy } = target;
  let withdraw: (() => void) | undefined;
  try {
    withdraw = target.onActivating?.(workspaceId);
    await setActiveTaskWorkspace({ workspaceId, requestedBy, ...scope });
    return { ok: true };
  } catch (error) {
    if (confirmedWorkspaceSelectionRefusal(error)) withdraw?.();
    reportClientDiagnostic(
      `[keiko] task workspace bind activate failed: ${clientErrorSummary(error)}`,
      {
        kind: "other",
        errorKind: bffRequestErrorKind(error),
        errorEvidence: clientErrorEvidence(error),
        correlationId: correlationIdOf(error) ?? target.correlationId,
      },
    );
    return boundedBindFailure("activate", error);
  }
}

function provisionSourceOf(input: VerifiedTaskWorkspaceBindInput): TaskWorkspaceProvisionSource {
  if (input.source !== undefined) return { source: input.source };
  const { baseBranch, resumeOnly } = input;
  return resumeOnly === undefined ? { baseBranch } : { baseBranch, resumeOnly };
}

export async function bindVerifiedTaskWorkspace(
  input: VerifiedTaskWorkspaceBindInput,
): Promise<VerifiedTaskWorkspaceBindResult> {
  const retired = retiredBinding(input, "provision");
  if (retired !== undefined) return retired;
  let workspaceId: string;
  try {
    const provisioned = await provisionTaskWorkspace({
      root: input.root,
      taskId: input.taskId,
      ...provisionSourceOf(input),
      requestedBy: input.requestedBy,
      ...bindingRequestScope(input),
    });
    workspaceId = provisioned.instance.workspaceId;
  } catch (error) {
    warnBindStage("provision", error);
    const failure = boundedBindFailure("provision", error);
    if (failure.code !== "POINTER_DRIFT") return failure;
    const repair = await repairOfferFor(input.root, input.taskId);
    return repair === undefined ? failure : { ...failure, repair };
  }
  try {
    // The notification hook must not break the always-resolves contract of this sequence.
    input.onProvisioned?.();
  } catch (error) {
    warnBindStage("provision-callback", error);
  }
  return verifyAndActivate({
    resumeOnly: input.resumeOnly,
    root: input.root,
    workspaceId,
    requestedBy: input.requestedBy,
    correlationId: input.correlationId,
    workbenchSlot: input.workbenchSlot,
    isCurrent: input.isCurrent,
    onActivating: input.onActivating,
  });
}

export interface VerifiedTaskWorkspaceRepairInput extends WorkbenchSlotScope, BindingOwner {
  readonly root: string;
  readonly workspaceId: string;
  readonly strategy: WorkspaceRecoveryStrategy;
  readonly requestedBy: string;
  readonly onRepaired?: () => void;
}

/**
 * The operator-approved counterpart of {@link bindVerifiedTaskWorkspace} for a workspace the
 * provision refused: apply the offered recovery strategy through the #447 repair route (the call
 * carries the operator's explicit approval), then run the SAME verify-then-activate sequence a
 * fresh bind runs — a repaired workspace is never activated on the repair's word alone.
 */
export async function repairAndBindVerifiedTaskWorkspace(
  input: VerifiedTaskWorkspaceRepairInput,
): Promise<VerifiedTaskWorkspaceBindResult> {
  const retired = retiredBinding(input, "repair");
  if (retired !== undefined) return retired;
  try {
    const result = await repairTaskWorkspace({
      workspaceId: input.workspaceId,
      requestedBy: input.requestedBy,
      strategy: input.strategy,
      operatorApproved: true,
      ...bindingRequestScope(input),
    });
    if (!result.applied) {
      return {
        ok: false,
        stage: "repair",
        repair: {
          workspaceId: input.workspaceId,
          driftMarkers: result.driftMarkers,
          strategy: null,
        },
      };
    }
  } catch (error) {
    warnBindStage("repair", error);
    return boundedBindFailure("repair", error);
  }
  try {
    input.onRepaired?.();
  } catch (error) {
    warnBindStage("repair-callback", error);
  }
  return verifyAndActivate({
    root: input.root,
    workspaceId: input.workspaceId,
    requestedBy: input.requestedBy,
    workbenchSlot: input.workbenchSlot,
    isCurrent: input.isCurrent,
  });
}

type FolderSelectionInput = WorkbenchSlotScope &
  FolderWorkspaceSelectionIntent & {
    readonly correlationId?: string;
  };

interface FolderSelectionControl {
  readonly isCurrent: () => boolean;
  readonly onDispatch?: (() => void) | undefined;
  readonly onUnsettled: (settle: () => Promise<void>) => void;
}

const FOLDER_SELECTION_SETTLEMENT_INTERVAL_MS = 500;
const FOLDER_SELECTION_SETTLEMENT_CHECK_MS = 30_000;

export function confirmedWorkspaceSelectionRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 499 &&
    error.code !== "TIMEOUT" &&
    error.code !== "REQUEST_CANCELLED"
  );
}

async function folderSelectionSettled(
  attemptToken: string,
  workbenchSlot: number | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const response = await taskWorkspaceFetch<FolderWorkspaceSelectionSettlement>(
      "/api/task-workspaces/folder/reconcile",
      { method: "POST", body: JSON.stringify({ attemptToken }), signal },
      undefined,
      workbenchSlot,
    );
    if (typeof response?.settled !== "boolean")
      throw new Error("Folder selection settlement was not confirmed.");
    return response.settled;
  } catch (error) {
    // The slot and token are those of a real issued attempt. The BFF keeps every executing
    // attempt until its effects have settled, so this exact absence closes the fence too.
    if (
      error instanceof ApiError &&
      error.status === 404 &&
      error.code === FOLDER_SELECTION_ATTEMPT_UNAVAILABLE
    )
      return true;
    reportClientDiagnostic("Folder selection settlement could not be confirmed.", {
      correlationId: correlationIdOf(error),
    });
    throw error;
  }
}

function reconcileFolderSelection(
  attemptToken: string,
  workbenchSlot: number | undefined,
): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = setTimeout(() => controller.abort(), FOLDER_SELECTION_SETTLEMENT_CHECK_MS);
  let nextPoll: ReturnType<typeof setTimeout> | undefined;
  return new Promise<void>((resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => reject(new Error("Folder selection is still settling.")),
      { once: true },
    );
    const poll = (): void => {
      void folderSelectionSettled(attemptToken, workbenchSlot, signal).then((settled) => {
        if (signal.aborted) return;
        if (settled) resolve();
        else nextPoll = setTimeout(poll, FOLDER_SELECTION_SETTLEMENT_INTERVAL_MS);
      }, reject);
    };
    poll();
  }).finally(() => {
    clearTimeout(deadline);
    clearTimeout(nextPoll);
  });
}

function pointsToSelectedFolder({ instance, binding, pointer }: ActiveWorkspaceView): boolean {
  return (
    isRecordValue(pointer) &&
    instance.workspaceId === pointer.workspaceId &&
    instance.workspaceId === binding.workspaceId &&
    instance.repositoryRoot === binding.activeRoot &&
    typeof pointer.setBy === "string" &&
    typeof pointer.setAt === "string" &&
    typeof pointer.updatedAt === "string"
  );
}

function confirmedFolderSelection(
  body: { readonly active?: ActiveWorkspaceView } | null | undefined,
): ActiveWorkspaceView {
  const active = body?.active;
  if (
    !isRecordValue(active) ||
    !validateWorkspaceInstance(active.instance).ok ||
    !validateWorkspaceBinding(active.binding).ok ||
    active.instance.workspaceKind !== "folder" ||
    !pointsToSelectedFolder(active)
  )
    throw new Error("Folder selection response is incomplete.");
  return active;
}

// Binds an ordinary folder in place. The issued attempt is single-use, and reconciliation after
// an uncertain response can close it or wait for all its effects before the current owner reads.
export async function selectFolderWorkspace(
  input: FolderSelectionInput,
  { isCurrent, onDispatch, onUnsettled }: FolderSelectionControl,
): Promise<ActiveWorkspaceView | null> {
  const { correlationId, workbenchSlot, ...intent } = input;
  const { attemptToken } = await taskWorkspaceFetch<FolderWorkspaceSelectionAttempt>(
    "/api/task-workspaces/folder/attempt",
    { method: "POST", body: JSON.stringify(intent) },
    correlationId,
    workbenchSlot,
  );
  if (!isCurrent()) return null;

  const request: FolderWorkspaceSelectionRequest = { ...intent, attemptToken };
  let dispatched = false;
  try {
    const body = await taskWorkspaceFetch<{ active?: ActiveWorkspaceView }>(
      "/api/task-workspaces/folder",
      { method: "POST", body: JSON.stringify(request) },
      correlationId,
      workbenchSlot,
      () => {
        dispatched = true;
        onDispatch?.();
      },
    );
    return confirmedFolderSelection(body);
  } catch (error) {
    if (!dispatched || confirmedWorkspaceSelectionRefusal(error)) throw error;
    reportClientDiagnostic(
      `Folder selection response was inconclusive: ${clientErrorSummary(error)}`,
      { correlationId: correlationIdOf(error) ?? correlationId },
    );
    onUnsettled(() => reconcileFolderSelection(attemptToken, workbenchSlot));
    return null;
  }
}
