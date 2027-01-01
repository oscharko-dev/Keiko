"use client";

// Active task-workspace binding state machine (Issue #446, Epic #443, ADR-0090).
//
// Owns the reducer state behind ActiveWorkspaceContext and is the ONLY value-importer of
// lib/task-workspace-api. Every mutation (switch/pause/resume/handoff/clear/provision) follows the
// same shape: mark `switching`, perform the wire call, then re-fetch the active binding + inventory
// and commit them in ONE state update so the bound surfaces flip atomically (AC2) and never observe a
// half-applied mixed context (AC6). The active root stays on the previous workspace until the new
// binding lands; on error the previous binding is preserved and the error surfaced.
//
// Mutations are non-commutative and the client cannot un-apply one the server is already running,
// so the state is made to CONVERGE instead: the last applied request of a burst re-reads the server
// and commits that read, whether or not a newer click superseded it. The surface therefore ends on
// the server's pointer, never on the click order (#3381 review).

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import type {
  WorkspaceBinding,
  WorkspaceInstance,
  WorkspaceRecoveryStrategy,
} from "@oscharko-dev/keiko-contracts";
import {
  clearActiveTaskWorkspace,
  listTaskWorkspaces,
  pauseTaskWorkspace,
  prepareHandoffTaskWorkspace,
  repairTaskWorkspace,
  resumeTaskWorkspace,
  selectLocalCheckout,
  setActiveTaskWorkspace,
  type ActiveWorkspaceView,
} from "@/lib/task-workspace-api";
import {
  restoreVerifiedActiveTaskWorkspace,
  TaskWorkspaceRestoreVerificationError,
  type RestoredWorkspaceRunHold,
} from "@/lib/verified-task-workspace-restore";
import { PLACE_CHOICE_REQUIRED } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { ApiError } from "@/lib/api-shared-primitives";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { PRIMARY_WORKBENCH_SLOT } from "@/lib/workbench-slot";
import { notifyCodingHistoryTaskChanged } from "@/lib/coding-history-events";
import type { ActiveWorkspaceApi } from "../context/ActiveWorkspaceContext";

// The opaque actor identity for this single-operator Studio session. Held constant so lock ownership
// is stable across calls (a pause/handoff after a switch is recognised as the same actor). The server
// treats it as an opaque id only — never a credential.
const STUDIO_OPERATOR = "studio-operator";

interface State {
  readonly instances: readonly WorkspaceInstance[];
  readonly active: ActiveWorkspaceView | null;
  readonly runHold: RestoredWorkspaceRunHold | undefined;
  readonly loading: boolean;
  readonly switching: boolean;
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly readFailed: boolean;
  readonly inventoryUnavailable: boolean;
}

interface ReadCommit {
  readonly instances: readonly WorkspaceInstance[];
  readonly inventoryUnavailable: boolean;
  readonly active: ActiveWorkspaceView | null;
  readonly runHold: RestoredWorkspaceRunHold | undefined;
}

// `settle` commits the read of the operation the surface is waiting for and clears the error with
// it. `reconcile` commits the same read WITHOUT clearing it: it is the authoritative re-read that
// follows the last applied mutation to settle, which may be an older one whose newer sibling was
// refused — dropping that refusal would leave the operator with no sign it happened (AGENTS.md §7).
type ReloadMode = "settle" | "reconcile";

// `read-failed` says the binding could not be read, so the one shown is no longer confirmed;
// `refused` says only that a mutation was refused: the binding read last still stands (#4666).
type Action =
  | { readonly kind: "load-start" }
  | { readonly kind: "reconcile-start" }
  | { readonly kind: "mutate-start" }
  | ({ readonly kind: ReloadMode } & ReadCommit)
  | {
      readonly kind: "read-failed" | "refused";
      readonly error: string;
      readonly errorCode: string | null;
    };

const INITIAL: State = {
  instances: [],
  active: null,
  runHold: undefined,
  loading: true,
  switching: false,
  error: null,
  errorCode: null,
  readFailed: false,
  inventoryUnavailable: false,
};

const NO_ERROR: Pick<State, "error" | "errorCode"> = { error: null, errorCode: null };

function committed(read: ReadCommit, kept: Pick<State, "error" | "errorCode">): State {
  return {
    instances: read.instances,
    active: read.active,
    runHold: read.runHold,
    loading: false,
    switching: false,
    ...kept,
    readFailed: false,
    inventoryUnavailable: read.inventoryUnavailable,
  };
}

function reducer(state: State, action: Action): State {
  switch (action.kind) {
    case "load-start":
      return { ...state, loading: true, error: null, errorCode: null };
    case "reconcile-start":
      return { ...state, loading: true };
    case "mutate-start":
      return { ...state, switching: true, error: null, errorCode: null };
    case "settle":
      return committed(action, NO_ERROR);
    case "reconcile":
      return committed(action, { error: state.error, errorCode: state.errorCode });
    case "read-failed":
    case "refused":
      return {
        ...state,
        loading: false,
        switching: false,
        error: action.error,
        errorCode: action.errorCode,
        readFailed: action.kind === "read-failed" || state.readFailed,
      };
    default:
      return state;
  }
}

// UI-authored outcomes of the bind and repair sequences. Like the restore-verification sentinel,
// each is a typed error whose message is only a non-localized safety net: `messageFor` maps the
// class to the operator's locale, so no surface renders the fallback text verbatim.
class TaskWorkspaceProvisionError extends Error {
  public constructor(readonly neverDispatched = false) {
    super("The task workspace could not be verified and activated.");
    this.name = "TaskWorkspaceProvisionError";
  }
}

class TaskWorkspaceFolderSettlementError extends Error {
  public constructor(cause: unknown) {
    super("The folder selection outcome could not be checked.", { cause });
    this.name = "TaskWorkspaceFolderSettlementError";
  }
}

class TaskWorkspaceModuleLoadError extends Error {
  public constructor() {
    super("The task workspace setup could not be loaded.");
    this.name = "TaskWorkspaceModuleLoadError";
  }
}

// The bind sequence is fetched at the first provision, so a tab that outlived a Keiko update can
// fail to load it. That failure is reported and said in the person's language; the loader's own
// text ("Failed to load chunk …") never reaches the surface (#4667).
async function loadTaskWorkspaceBinding(): Promise<
  typeof import("@/lib/verified-task-workspace-binding")
> {
  try {
    return await import("@/lib/verified-task-workspace-binding");
  } catch (cause) {
    reportClientDiagnostic("task-workspace:module-load-failed", {
      kind: "other",
      errorKind: "unavailable",
      correlationId: newClientCorrelationId(),
      moduleLoadFailure: "task-workspace-binding",
      errorEvidence: clientErrorEvidence(cause),
    });
    throw new TaskWorkspaceModuleLoadError();
  }
}

class TaskWorkspaceRepairOperatorRequiredError extends Error {
  public constructor() {
    super("The recovery needs an operator before this workspace can be repaired automatically.");
    this.name = "TaskWorkspaceRepairOperatorRequiredError";
  }
}

interface InventoryRead {
  readonly instances: readonly WorkspaceInstance[];
  readonly unavailable: boolean;
}

// The inventory degrades to empty so a listing failure never hides the active binding, but the
// failure itself is not silent: an empty list from a 503 must be distinguishable in the console
// from a repository that genuinely has no managed workspaces (AGENTS.md §7/§8) — and on the
// surface too, which is what `unavailable` carries. The console diagnostic alone left the panel
// rendering "No managed task workspaces yet." under a bound workspace (#3381 review).
function inventoryUnavailable(error: unknown): InventoryRead {
  reportClientDiagnostic(
    `[keiko] task workspace inventory refresh failed: ${clientErrorSummary(error)}`,
    { correlationId: correlationIdOf(error) },
  );
  return { instances: [], unavailable: true };
}

function readInventory(): Promise<InventoryRead> {
  return listTaskWorkspaces()
    .then((instances): InventoryRead => ({ instances, unavailable: false }))
    .catch(inventoryUnavailable);
}

type MutationOutcome = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

// The wire call as an outcome rather than a throw, so the envelope can decrement the in-flight
// count once, on the one path both results share, instead of in two branches that can drift.
async function runMutation(action: () => Promise<unknown>): Promise<MutationOutcome> {
  try {
    await action();
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

// A setup failure before dispatch or an explicit refusal proves that the write changed nothing.
// An uncertain transport failure or failure after dispatch can still have moved the pointer.
function provenRefusal(error: unknown): boolean {
  return (
    error instanceof TaskWorkspaceModuleLoadError ||
    error instanceof TaskWorkspaceRepairOperatorRequiredError ||
    (error instanceof TaskWorkspaceProvisionError && error.neverDispatched) ||
    (error instanceof ApiError && error.status >= 400 && error.status < 500)
  );
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

// The server's closed code travels beside the message, so the surface that shows a refusal can say
// it in the person's language from its own catalog (#4667).
function failure(
  kind: "read-failed" | "refused",
  error: unknown,
  t: I18nTranslate,
): Extract<Action, { readonly kind: "read-failed" | "refused" }> {
  return { kind, error: messageFor(error, t), errorCode: errorCodeOf(error) ?? null };
}

function messageFor(error: unknown, t: I18nTranslate): string {
  // The restore-verification sentinel is UI-authored text and must speak the operator's locale;
  // its Error message is only a non-localized safety net (review finding on #2841).
  if (error instanceof TaskWorkspaceRestoreVerificationError) {
    return t("workspace.binding.restoreVerificationFailed");
  }
  if (error instanceof TaskWorkspaceProvisionError) {
    return t("workspace.binding.provisionFailed");
  }
  if (error instanceof TaskWorkspaceFolderSettlementError) {
    return t("workspace.binding.folderSettlementFailed");
  }
  if (error instanceof TaskWorkspaceModuleLoadError) {
    return t("workspace.binding.moduleLoadFailed");
  }
  if (error instanceof TaskWorkspaceRepairOperatorRequiredError) {
    return t("workspace.binding.repairOperatorRequired");
  }
  // ApiError extends Error and already carries the redacted server message, so a single Error check
  // covers it. Avoids importing ApiError here so AppShell's import graph does not require the @/lib/api
  // `ApiError` export to exist on every test mock of that module.
  if (error instanceof Error) return error.message;
  return "Task workspace action failed.";
}

interface WorkspaceOperationScope {
  readonly workbenchSlot: number;
  readonly redemptions: number;
  operationSeq: number;
  mutationSeq: number;
  provisionCorrelationId: string | undefined;
  inFlightMutations: number;
  pendingReconciliation: symbol | null;
  switchTail: Promise<boolean> | null;
  verifiedWorkspaceId: string | null;
}

// Slot pointers survive both browser re-pairing and Workbench close/reopen. The mounted owner
// registers the only callback that can reconcile its slot; the retired caller passes no data.
const slotReconciliations = new Map<number, () => void>();

interface PendingFolderSelection {
  readonly settle: () => Promise<void>;
  inFlight: Promise<void> | undefined;
}

const slotFolderSelections = new Map<number, Set<PendingFolderSelection>>();

/** The browser lost a write response. Its exact attempt survives slot remount and re-pair. */
export function reconcileSlotFolderSelection(
  slot: number | undefined,
  settle: () => Promise<void>,
): void {
  const workbenchSlot = slot ?? PRIMARY_WORKBENCH_SLOT;
  const pending = slotFolderSelections.get(workbenchSlot) ?? new Set<PendingFolderSelection>();
  pending.add({ settle, inFlight: undefined });
  slotFolderSelections.set(workbenchSlot, pending);
  slotReconciliations.get(workbenchSlot)?.();
}

function settleSlotFolderSelections(slot: number): Promise<void[]> | undefined {
  const pending = slotFolderSelections.get(slot);
  if (pending === undefined) return undefined;
  return Promise.all(
    Array.from(pending, (selection) => {
      selection.inFlight ??= selection.settle().then(
        () => {
          pending.delete(selection);
          if (pending.size === 0) slotFolderSelections.delete(slot);
        },
        (error: unknown) => {
          selection.inFlight = undefined;
          throw new TaskWorkspaceFolderSettlementError(error);
        },
      );
      return selection.inFlight;
    }),
  );
}

/** Re-read the current owner if a retired write applied or its outcome is uncertain. */
export function reconcileSlotAfterRetiredWorkspaceWrite(
  slot: number,
  outcome: MutationOutcome,
): void {
  if (!outcome.ok && provenRefusal(outcome.error)) return;
  slotReconciliations.get(slot)?.();
}

/**
 * The active workspace of one Coding Workbench slot. The shell holds slot 0, the workspace every
 * other surface follows; each further Coding Workbench window holds its own (owner decision
 * 2026-12-12), so binding a repository there never moves the shell's or another Workbench's.
 */
export function useActiveWorkspaceState(
  workbenchSlot: number = PRIMARY_WORKBENCH_SLOT,
): ActiveWorkspaceApi {
  const [state, dispatch] = useReducer(reducer, INITIAL);
  const t = useTranslate();
  const redemptions = useCodingAppSessionRedemptions();
  // One committed slot and pairing own their counters, switch queue and restore verification.
  const scope = useMemo<WorkspaceOperationScope>(
    () => ({
      workbenchSlot,
      redemptions,
      operationSeq: 0,
      mutationSeq: 0,
      provisionCorrelationId: undefined,
      inFlightMutations: 0,
      pendingReconciliation: null,
      switchTail: null,
      verifiedWorkspaceId: null,
    }),
    [redemptions, workbenchSlot],
  );
  const currentScope = useRef<WorkspaceOperationScope | null>(scope);
  useLayoutEffect(() => {
    currentScope.current = scope;
    return (): void => {
      currentScope.current = null;
      scope.verifiedWorkspaceId = null;
      scope.operationSeq += 1;
    };
  }, [scope]);
  const ownsScope = useCallback((): boolean => currentScope.current === scope, [scope]);
  const ownsOperation = useCallback(
    (operationSeq: number): boolean => ownsScope() && scope.operationSeq === operationSeq,
    [ownsScope, scope],
  );

  // Re-reads the active binding plus the inventory, committing both in one settle. An inventory
  // failure never hides the active binding — the list degrades to empty (and leaves a diagnostic).
  // Every active view whose workspace identity this session has not already verified is RE-VERIFIED
  // through the shared reconciliation sequence before it is claimed (release-audit F-09b): neither a
  // persisted nor a freshly activated pointer is runtime start authority by itself, so a binding that
  // fails re-verification surfaces as an error instead of a ready-looking workspace. Reloads of an
  // already-verified identity read state without re-running the pass.
  const reload = useCallback(
    async (operationSeq: number, mode: ReloadMode): Promise<void> => {
      // The held identity is consumed and cleared around every attempt, so only a view the pass has
      // actually granted is cached: a rejected or failed verification leaves nothing held and the next
      // load re-verifies whatever is active (fail closed). Switching away and back therefore verifies
      // again — the earlier workspace may have drifted while another one was bound.
      const verifiedWorkspaceId = scope.verifiedWorkspaceId;
      scope.verifiedWorkspaceId = null;
      const restored = await restoreVerifiedActiveTaskWorkspace({
        verifiedWorkspaceId,
        workbenchSlot: scope.workbenchSlot,
      });
      const ownsRestore = (): boolean => {
        if (ownsOperation(operationSeq)) return true;
        if (restored.verified) {
          reportClientDiagnostic("Superseded active workspace verification discarded.", {
            correlationId: newClientCorrelationId(),
          });
        }
        return false;
      };
      if (!ownsRestore()) return;
      // The inventory is EVERY managed workspace, not the selected folder's: the active pointer is
      // global, so a switch may target any repository, and a workspace paused in one repository
      // must stay resumable from this panel whatever folder is selected. Scoping the list to the
      // folder left the panel saying "no managed task workspaces yet" right under a bound or
      // just-paused workspace whenever the two differed (observed live, 2026-09-03).
      const inventory = await readInventory();
      if (!ownsRestore()) return;
      scope.verifiedWorkspaceId = restored.verified
        ? (restored.view?.instance.workspaceId ?? null)
        : null;
      dispatch({
        kind: mode,
        instances: inventory.instances,
        inventoryUnavailable: inventory.unavailable,
        active: restored.view,
        runHold: restored.runHold,
      });
    },
    [ownsOperation, scope],
  );

  // Reads settle under their own sequence, so a newer operation always owns the commit. A
  // superseded read leaves the same-slot reconciliation pending for its owner's next read.
  const commitServerTruth = useCallback(
    async (mode: ReloadMode): Promise<boolean> => {
      if (!ownsScope()) return false;
      const operationSeq = (scope.operationSeq += 1);
      const pending = scope.pendingReconciliation;
      try {
        if (pending !== null) {
          scope.verifiedWorkspaceId = null;
          reportClientDiagnostic("Active workspace refresh follows a retired scope's mutation.");
        }
        const folderSettlements = settleSlotFolderSelections(scope.workbenchSlot);
        if (folderSettlements !== undefined) {
          scope.verifiedWorkspaceId = null;
          dispatch({ kind: "reconcile-start" });
          await folderSettlements;
          if (!ownsOperation(operationSeq)) return false;
        }
        await reload(operationSeq, mode);
        return ownsOperation(operationSeq);
      } catch (error) {
        if (ownsOperation(operationSeq)) dispatch(failure("read-failed", error, t));
        return false;
      } finally {
        if (scope.pendingReconciliation === pending && ownsOperation(operationSeq))
          scope.pendingReconciliation = null;
      }
    },
    [ownsOperation, ownsScope, reload, scope, t],
  );

  const refresh = useCallback((): Promise<boolean> => {
    if (!ownsScope()) return Promise.resolve(false);
    scope.provisionCorrelationId = undefined;
    dispatch({ kind: "load-start" });
    return commitServerTruth("settle");
  }, [commitServerTruth, ownsScope, scope]);

  const reconcileWhenIdle = useCallback(async (): Promise<void> => {
    if (scope.inFlightMutations === 0 && scope.pendingReconciliation !== null)
      await commitServerTruth("reconcile");
  }, [commitServerTruth, scope]);

  useLayoutEffect(() => {
    const reconcile = (): void => {
      scope.pendingReconciliation = Symbol();
      void reconcileWhenIdle();
    };
    slotReconciliations.set(scope.workbenchSlot, reconcile);
    return (): void => {
      if (slotReconciliations.get(scope.workbenchSlot) === reconcile)
        slotReconciliations.delete(scope.workbenchSlot);
    };
  }, [reconcileWhenIdle, scope]);

  // Shared mutation envelope: guard with `switching`, run the wire call, then reload + commit
  // atomically. Surfaces keep the previous active root until reload lands (no mixed transient state).
  // A failure is dispatched as the redacted `error` and reported as `false`, never thrown — a caller
  // that must not proceed on a refused mutation reads the outcome (audit finding, 2026-09-03: the
  // folder switcher awaited `clearActive()` and could not observe that the clear had been refused).
  //
  // `false` means REFUSED — and only that. It used to also mean "a newer mutation or refresh
  // superseded this one's reload", two outcomes with opposite consequences collapsed into one
  // boolean: the server HAS applied a superseded mutation, so the folder switcher reported an
  // override clear as unreleasable and aborted the folder change on a quick double-click or a
  // concurrent workbench bind refresh (#3381 review). A superseded mutation resolves `true`; the
  // newer operation owns the state commit while any request is still executing, and the last one to
  // answer owns the final one. A reload that itself fails after an applied mutation surfaces as
  // `error` without denying that the mutation happened.
  // A failed mutation is `false` either way. A proven refusal leaves the binding read last standing;
  // an uncertain outcome marks it unconfirmed and reads it again, so the surface ends on what the
  // server holds instead of a binding the failed request may already have replaced.
  const settleFailedMutation = useCallback(
    async (error: unknown, latest: boolean): Promise<false> => {
      if (provenRefusal(error)) {
        if (latest) dispatch(failure("refused", error, t));
        // A retired scope's write can still have moved this slot while our own call was pending.
        await reconcileWhenIdle();
        return false;
      }
      if (latest) dispatch(failure("read-failed", error, t));
      if (latest || scope.inFlightMutations === 0) await commitServerTruth("reconcile");
      return false;
    },
    [commitServerTruth, reconcileWhenIdle, scope, t],
  );

  const mutate = useCallback(
    async (
      action: (isCurrent: () => boolean) => Promise<unknown>,
      provisionCorrelationId?: string,
    ): Promise<boolean> => {
      if (!ownsScope()) return false;
      const mutationSeq = (scope.mutationSeq += 1);
      const operationSeq = (scope.operationSeq += 1);
      scope.provisionCorrelationId = provisionCorrelationId;
      scope.inFlightMutations += 1;
      dispatch({ kind: "mutate-start" });
      const isCurrent = (): boolean => ownsScope() && scope.mutationSeq === mutationSeq;
      try {
        const outcome = await runMutation(() => action(isCurrent));
        scope.inFlightMutations -= 1;
        if (!ownsScope()) {
          reconcileSlotAfterRetiredWorkspaceWrite(scope.workbenchSlot, outcome);
          return outcome.ok;
        }
        if (!outcome.ok) {
          const latest = scope.mutationSeq === mutationSeq && ownsOperation(operationSeq);
          return await settleFailedMutation(outcome.error, latest);
        }
        // The mutation sequence orders the CLIENT's commits; it cannot un-apply a request the server is
        // already executing. Two switches in flight settle in whatever order the server answers, so
        // the newest CLICK is not necessarily the newest server pointer: if ws-2 answers first and
        // reloads, and ws-1's POST lands last, the server is on ws-1 while the surface advertises
        // ws-2 — every bound surface then claims a root the runtime does not have (#3381 review).
        // The LAST applied request to settle therefore always re-reads, superseded or not, and that
        // read is what the surface ends on: the state converges on the server, never on click order.
        const superseded = scope.mutationSeq !== mutationSeq;
        if (superseded && scope.inFlightMutations > 0) return true;
        await commitServerTruth(superseded ? "reconcile" : "settle");
        return true;
      } finally {
        if (scope.mutationSeq === mutationSeq) scope.provisionCorrelationId = undefined;
      }
    },
    [commitServerTruth, ownsOperation, ownsScope, scope, settleFailedMutation],
  );

  const canReplaceProvision = useCallback(
    (correlationId: string): boolean =>
      ownsScope() &&
      scope.provisionCorrelationId === correlationId &&
      state.active !== null &&
      !state.loading &&
      !state.readFailed,
    [ownsScope, scope, state.active, state.loading, state.readFailed],
  );

  const switchTo = useCallback(
    (workspaceId: string, onPlaceOpen?: () => void): Promise<boolean> => {
      if (!ownsScope()) return Promise.resolve(false);
      scope.provisionCorrelationId = undefined;
      // Serialize server mutations, not merely UI responses: the latest selection must be
      // the final applied pointer. Other mutation outcomes still reconcile with server truth.
      const run = async (): Promise<boolean> => {
        let placeOpen = false;
        const applied = await mutate(async () => {
          try {
            await setActiveTaskWorkspace({
              workspaceId,
              requestedBy: STUDIO_OPERATOR,
              ...(onPlaceOpen === undefined ? {} : { preserveCheckout: true }),
              workbenchSlot,
            });
          } catch (error) {
            if (onPlaceOpen === undefined || errorCodeOf(error) !== PLACE_CHOICE_REQUIRED)
              throw error;
            // The person left the old workspace for this one, and has not said yet where to work.
            await clearActiveTaskWorkspace(workbenchSlot);
            placeOpen = true;
            onPlaceOpen();
          }
        });
        return applied && !placeOpen;
      };
      const pending = scope.switchTail?.then(run, run) ?? run();
      scope.switchTail = pending;
      return pending;
    },
    [mutate, ownsScope, scope, workbenchSlot],
  );

  const clearActive = useCallback(
    (): Promise<boolean> => mutate(() => clearActiveTaskWorkspace(workbenchSlot)),
    [mutate, workbenchSlot],
  );

  const confirmLocalTaskBranch = useCallback<
    NonNullable<ActiveWorkspaceApi["confirmLocalTaskBranch"]>
  >(
    async ({ root, taskId, previousBranch, branch }) => {
      const applied = await mutate(() =>
        selectLocalCheckout({
          root,
          branch,
          requestedBy: STUDIO_OPERATOR,
          placeChosen: true,
          continueTaskId: taskId,
          previousTaskBranch: previousBranch,
          workbenchSlot,
        }),
      );
      if (applied) notifyCodingHistoryTaskChanged(taskId);
      return applied;
    },
    [mutate, workbenchSlot],
  );

  const pause = useCallback(
    (workspaceId: string): Promise<boolean> =>
      mutate(() =>
        pauseTaskWorkspace({ workspaceId, requestedBy: STUDIO_OPERATOR, workbenchSlot }),
      ),
    [mutate, workbenchSlot],
  );

  const resume = useCallback(
    (workspaceId: string): Promise<boolean> =>
      mutate(() =>
        resumeTaskWorkspace({ workspaceId, requestedBy: STUDIO_OPERATOR, workbenchSlot }),
      ),
    [mutate, workbenchSlot],
  );

  const prepareHandoff = useCallback(
    (workspaceId: string): Promise<boolean> =>
      mutate(() =>
        prepareHandoffTaskWorkspace({ workspaceId, requestedBy: STUDIO_OPERATOR, workbenchSlot }),
      ),
    [mutate, workbenchSlot],
  );

  // A repair that the server answers with `applied: false` is a successful, audited no-mutation
  // outcome on the wire ("operator-required"), but for the surface it is the same as any other
  // refusal: the row is unchanged and the operator has to act, so it is surfaced as an error.
  const repair = useCallback(
    (workspaceId: string, strategy: WorkspaceRecoveryStrategy): Promise<boolean> =>
      mutate(async () => {
        const result = await repairTaskWorkspace({
          workspaceId,
          requestedBy: STUDIO_OPERATOR,
          strategy,
          operatorApproved: true,
          workbenchSlot,
        });
        if (!result.applied) throw new TaskWorkspaceRepairOperatorRequiredError();
      }),
    [mutate, workbenchSlot],
  );

  const provision = useCallback(
    (input: {
      root: string;
      taskId: string;
      baseBranch: string;
      correlationId?: string;
    }): Promise<boolean> =>
      mutate(async (isCurrent) => {
        // Only the Coding Workbench provisions, so the shell keeps the bind sequence out of its
        // first-load bundle and fetches it at the first provision (#4667).
        const { bindVerifiedTaskWorkspace, VERIFIED_TASK_WORKSPACE_BIND_RETIRED } =
          await loadTaskWorkspaceBinding();
        const result = await bindVerifiedTaskWorkspace({
          ...input,
          requestedBy: STUDIO_OPERATOR,
          workbenchSlot,
          isCurrent,
        });
        if (!result.ok)
          throw new TaskWorkspaceProvisionError(
            result.code === VERIFIED_TASK_WORKSPACE_BIND_RETIRED && result.stage === "provision",
          );
      }, input.correlationId),
    [mutate, workbenchSlot],
  );

  // The active pointer is server state a restart can move or drop. After a server restart the
  // browser pairs again in the same tab without a page load, and the binding cached from before
  // would still pass for the displayed repository while the server starts a run elsewhere. Every
  // later pairing or local restore therefore re-reads the pointer, like each session-bound read
  // (F65); the boot-time load stays with the shell.
  const seenRedemptions = useRef(scope.redemptions);
  useEffect(() => {
    if (seenRedemptions.current === scope.redemptions) return;
    seenRedemptions.current = scope.redemptions;
    void refresh();
  }, [refresh, scope.redemptions]);

  const activeBinding: WorkspaceBinding | null = state.active?.binding ?? null;
  const activeInstance: WorkspaceInstance | null = state.active?.instance ?? null;

  return useMemo<ActiveWorkspaceApi>(
    () => ({
      instances: state.instances,
      activeBinding,
      activeInstance,
      activeRoot: activeBinding?.activeRoot ?? null,
      runHold: state.readFailed ? undefined : state.runHold,
      loading: state.loading,
      switching: state.switching,
      canReplaceProvision,
      error: state.error,
      errorCode: state.errorCode,
      readFailed: state.readFailed,
      inventoryUnavailable: state.inventoryUnavailable,
      refresh,
      switchTo,
      confirmLocalTaskBranch,
      clearActive,
      pause,
      resume,
      prepareHandoff,
      repair,
      provision,
    }),
    [
      state.instances,
      state.loading,
      state.switching,
      canReplaceProvision,
      state.error,
      state.errorCode,
      state.readFailed,
      state.runHold,
      state.inventoryUnavailable,
      activeBinding,
      activeInstance,
      refresh,
      switchTo,
      confirmLocalTaskBranch,
      clearActive,
      pause,
      resume,
      prepareHandoff,
      repair,
      provision,
    ],
  );
}
