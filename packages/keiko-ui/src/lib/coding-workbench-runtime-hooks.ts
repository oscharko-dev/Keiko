import type { CodingWorkbenchStartOptions } from "./coding-workbench-runtime-actions";
import { ApiError } from "./api";
import { newClientCorrelationId } from "./bff-correlation";
import { reportGatewayProfileRefresh, reportClientDiagnostic } from "./client-diagnostics";
import { reportCodingWorkbenchInteraction } from "./coding-workbench-interaction";
import { bffRequestErrorKind } from "./http";
import { requestCodingAppSessionReinspection } from "./coding-app-session-client";
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject } from "react";
import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import type {
  CodingWorkbenchCodexAuthMethod,
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeApprovalDecision,
  CodingWorkbenchRuntimeResearchGrant,
  CodingWorkbenchRuntimeSnapshot,
} from "@oscharko-dev/keiko-contracts";
import type {
  CodingWorkbenchRuntimeInboxAction,
  CodingWorkbenchRuntimeInterruptedRevertAction,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  fetchCodingWorkbenchCodexSubscriptionProfile,
  fetchCodingWorkbenchSidecarGatewayProfile,
  type CodingWorkbenchModelCheck,
  prepareCodingWorkbenchCodexSubscriptionSetup,
} from "./coding-workbench-provider-api";
import {
  CodingWorkbenchPreemptedError,
  RUNTIME_REQUEST_TIMEOUT_CODE,
  codingWorkbenchFailureStatus,
  codingWorkbenchRuntimeApiError,
  getCodingWorkbenchRuntimeReadiness,
  getCodingWorkbenchRuntimeStatus,
  isCodingWorkbenchPreempted,
} from "./coding-workbench-runtime-api";
import {
  createApprovalMutation,
  createFollowUpMutation,
  createLifecycleMutation,
  createResearchRevokeMutation,
  createRetryMutation,
  createInboxMutation,
  createRevertMutation,
  createRunBoundMutation,
  createStartMutation,
  mutationResultMatchesCurrentTruth,
  runBoundTarget,
  type CodingWorkbenchFollowUpInputs,
  type CodingWorkbenchMutationCommand,
  type CodingWorkbenchRevertTarget,
  type CodingWorkbenchRetryTarget,
} from "./coding-workbench-runtime-mutations";
import { requestGatewayModelCatalogRefresh } from "@/app/components/desktop/widgets/shared/gatewaySetupBus";
import {
  codingWorkbenchSourceFromManaged,
  pendingCodingWorkbenchAdmission,
  type CodingWorkbenchMutationKind,
  type CodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeStateAction,
} from "./coding-workbench-live-state";
import { waitForUnprotectedAnswer } from "./unprotected-choice";
import { useWorkbenchSlot } from "./workbench-slot";

type RuntimeDispatch = Dispatch<CodingWorkbenchRuntimeStateAction>;
type SourceRefresh = (
  catalogAlreadyCurrent?: boolean,
  parentCorrelationId?: string,
  checkModel?: CodingWorkbenchModelCheck,
) => Promise<void>;

interface RefreshSequences {
  readonly profile: RefObject<number>;
  readonly source: RefObject<number>;
  readonly runtime: RefObject<number>;
  readonly run: RefObject<number>;
  readonly runRefresh: RefObject<Promise<boolean> | null>;
}

export interface RuntimeResources {
  readonly refreshProfile: () => Promise<void>;
  readonly refreshSource: SourceRefresh;
  readonly prepareCodexSetup: (method: CodingWorkbenchCodexAuthMethod) => Promise<void>;
  readonly refreshRuntime: () => Promise<void>;
  readonly refreshRun: (quiet?: boolean, retiredAdmissionId?: string) => Promise<void>;
  /**
   * Reads the run in the background, as a quiet `refreshRun`, and resolves true only when the read
   * put the server's run state on screen: a failed or superseded read resolves false.
   */
  readonly readRunQuietly: () => Promise<boolean>;
  readonly profileSequence: RefObject<number>;
  readonly sourceSequence: RefObject<number>;
}

export interface RuntimeMutationActions {
  readonly start: (taskIntent: string, options: CodingWorkbenchStartOptions) => Promise<void>;
  /** Gives up a start that has no run yet; the server then creates none (#4271). */
  readonly cancelStart: () => void;
  /** The person left the task: a start that needs their answer leaves with it. */
  readonly leaveStart: () => void;
  readonly decideApproval: (decision: CodingWorkbenchRuntimeApprovalDecision) => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly takeover: () => Promise<void>;
  /** Retries the run the target names, bound to it at the click (#4698 review). */
  readonly retry: (taskIntent: string, target: CodingWorkbenchRetryTarget) => Promise<void>;
  readonly pause: () => Promise<void>;
  readonly resume: (requestedMode: CodingWorkbenchMode) => Promise<void>;
  readonly submitFollowUp: (
    taskIntent: string,
    inputs?: CodingWorkbenchFollowUpInputs,
  ) => Promise<void>;
  /** Undo the run's newest turn or restore an undo (B3, S04). */
  readonly revert: (
    action: CodingWorkbenchRuntimeInterruptedRevertAction,
    target: CodingWorkbenchRevertTarget,
  ) => Promise<void>;
  /** Withdraw a message waiting for the running turn, or change a queued one to Send now (S07). */
  readonly inboxAction: (
    action: CodingWorkbenchRuntimeInboxAction,
    itemId: string,
  ) => Promise<void>;
  readonly revokeResearchGrant: (grant: CodingWorkbenchRuntimeResearchGrant) => Promise<void>;
}

interface RuntimeMutationQueueInput {
  readonly stateRef: RefObject<CodingWorkbenchRuntimeState>;
  readonly refreshRun: RuntimeResources["refreshRun"];
  readonly dispatch: RuntimeDispatch;
}

function useRefreshSequences(): RefreshSequences {
  return {
    profile: useRef(0),
    source: useRef(0),
    runtime: useRef(0),
    run: useRef(0),
    runRefresh: useRef<Promise<boolean> | null>(null),
  };
}

function useProfileRefresh(
  sequenceRef: RefObject<number>,
  stateRef: RefObject<CodingWorkbenchRuntimeState>,
  dispatch: RuntimeDispatch,
): () => Promise<void> {
  return useCallback(async (): Promise<void> => {
    const sequence = (sequenceRef.current += 1);
    if (stateRef.current.runtimePreference === "managed-gateway") {
      dispatch({ kind: "profile-empty" });
      return;
    }
    dispatch({ kind: "resource-loading", resource: "profile" });
    try {
      const profile = await fetchCodingWorkbenchCodexSubscriptionProfile();
      if (sequenceRef.current === sequence) dispatch({ kind: "profile-set", profile });
    } catch (error) {
      if (sequenceRef.current !== sequence) return;
      const mapped = codingWorkbenchRuntimeApiError(error);
      dispatch({
        kind: "resource-failed",
        resource: "profile",
        status: codingWorkbenchFailureStatus(mapped),
        error: mapped,
      });
    }
  }, [dispatch, sequenceRef, stateRef]);
}

// #3591 (1.1.7): while the server is still verifying the elected model against a slow gateway it
// answers `model-verification-pending`; the Workbench reads the profile again after this pause
// instead of leaving the operator with a refusal that a later read would have lifted.
export const CODING_WORKBENCH_VERIFYING_REFRESH_MS = 10_000;

function sourceVerificationPending(
  profile: Awaited<ReturnType<typeof fetchCodingWorkbenchSidecarGatewayProfile>>,
): boolean {
  return profile.status === "unavailable" && profile.reason === "model-verification-pending";
}

function settleGatewayProfileRefresh(
  correlationId: string,
  parentCorrelationId: string | undefined,
  startedAt: number,
  outcome: "adopted" | "unavailable" | "failed" | "superseded",
  catalogReread: "requested" | "skipped" | "none",
): void {
  reportGatewayProfileRefresh(correlationId, parentCorrelationId, {
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    evidence: { outcome, catalogReread },
  });
}

// A previous response may have put a pending proof in the picker. Polling alone reads
// only the source. Refresh the catalog exactly once as that model settles, without a probe.
function refreshProofCatalog(
  awaitingProof: RefObject<string | null | undefined>,
  modelId: string | null,
  pending: boolean,
  catalogAlreadyCurrent: boolean,
): "requested" | "skipped" {
  const settled = !pending && awaitingProof.current === modelId;
  awaitingProof.current = pending ? modelId : undefined;
  if (catalogAlreadyCurrent && !settled) return "skipped";
  requestGatewayModelCatalogRefresh({ afterProof: settled });
  return "requested";
}

interface GatewaySourceRead {
  readonly sequenceRef: RefObject<number>;
  readonly sequence: number;
  readonly dispatch: RuntimeDispatch;
  readonly scheduleReread: (sequence: number) => void;
  readonly catalogAlreadyCurrent: boolean;
  readonly awaitingProof: RefObject<string | null | undefined>;
  readonly model: { readonly id: string | null; readonly check: CodingWorkbenchModelCheck };
  readonly parentCorrelationId: string | undefined;
}

async function refreshManagedGatewaySource(read: GatewaySourceRead): Promise<void> {
  const { sequenceRef, sequence, dispatch, scheduleReread, model, parentCorrelationId } = read;
  const correlationId = newClientCorrelationId();
  const startedAt = performance.now();
  reportGatewayProfileRefresh(correlationId, parentCorrelationId);
  // A pending catalog can overtake the explicit request. Arm the passive refresh before
  // awaiting the gateway so that the first terminal answer can retire that pending entry.
  if (model.check !== false) read.awaitingProof.current = model.id;
  dispatch({ kind: "profile-empty" });
  try {
    const profile = await fetchCodingWorkbenchSidecarGatewayProfile(
      correlationId,
      model.id ?? undefined,
      model.check,
    );
    if (sequenceRef.current !== sequence) {
      const outcome = "superseded";
      settleGatewayProfileRefresh(correlationId, parentCorrelationId, startedAt, outcome, "none");
      return;
    }
    const pending = sourceVerificationPending(profile);
    const catalogReread = refreshProofCatalog(
      read.awaitingProof,
      model.id,
      pending,
      read.catalogAlreadyCurrent,
    );
    dispatch({ kind: "source-set", source: codingWorkbenchSourceFromManaged(profile) });
    if (pending) scheduleReread(sequence);
    settleGatewayProfileRefresh(
      correlationId,
      parentCorrelationId,
      startedAt,
      profile.status === "available" ? "adopted" : "unavailable",
      catalogReread,
    );
  } catch (error) {
    settleGatewayProfileRefresh(
      correlationId,
      parentCorrelationId,
      startedAt,
      sequenceRef.current === sequence ? "failed" : "superseded",
      "none",
    );
    throw error;
  }
}

// The re-read timer belongs to the mounted Workbench: a newer refresh replaces it, and unmounting
// clears it, so a closed Workbench never keeps reading the profile (#3591 review). Unmounting also
// retires the refresh sequence, so a read still in flight neither dispatches into the unmounted
// hook nor schedules a re-read when it lands.
function useVerificationReread(
  sequenceRef: RefObject<number>,
  refreshRef: RefObject<SourceRefresh>,
): (sequence: number) => void {
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => (): void => {
      clearTimeout(timerRef.current);
      sequenceRef.current += 1;
    },
    [sequenceRef],
  );
  return useCallback(
    (sequence: number): void => {
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined;
        if (sequenceRef.current === sequence) void refreshRef.current(true);
      }, CODING_WORKBENCH_VERIFYING_REFRESH_MS);
    },
    [refreshRef, sequenceRef],
  );
}

function failSourceRefresh(
  preference: CodingWorkbenchRuntimeState["runtimePreference"],
  error: unknown,
  dispatch: RuntimeDispatch,
): void {
  const mapped = codingWorkbenchRuntimeApiError(error);
  const status = codingWorkbenchFailureStatus(mapped);
  dispatch({ kind: "resource-failed", resource: "source", status, error: mapped });
  if (preference === "codex-subscription")
    dispatch({ kind: "resource-failed", resource: "profile", status, error: mapped });
}

function useSourceRefresh(
  sequenceRef: RefObject<number>,
  stateRef: RefObject<CodingWorkbenchRuntimeState>,
  dispatch: RuntimeDispatch,
): SourceRefresh {
  const awaitingProof = useRef<string | null | undefined>(undefined);
  const refreshRef = useRef<SourceRefresh>(() => Promise.resolve());
  const scheduleReread = useVerificationReread(sequenceRef, refreshRef);
  refreshRef.current = useCallback(
    async (
      catalogAlreadyCurrent = false,
      parentCorrelationId?: string,
      checkModel: CodingWorkbenchModelCheck = false,
    ): Promise<void> => {
      const sequence = (sequenceRef.current += 1);
      const preference = stateRef.current.runtimePreference;
      dispatch({ kind: "resource-loading", resource: "source" });
      try {
        if (preference === "managed-gateway") {
          await refreshManagedGatewaySource({
            sequenceRef,
            sequence,
            dispatch,
            scheduleReread,
            catalogAlreadyCurrent,
            awaitingProof,
            model: { id: stateRef.current.selectedModelId, check: checkModel },
            parentCorrelationId,
          });
          return;
        }
        dispatch({ kind: "resource-loading", resource: "profile" });
        const profile = await fetchCodingWorkbenchCodexSubscriptionProfile();
        if (sequenceRef.current !== sequence) return;
        setCodexSubscriptionSource(profile, dispatch);
      } catch (error) {
        if (sequenceRef.current !== sequence) return;
        failSourceRefresh(preference, error, dispatch);
      }
    },
    [dispatch, scheduleReread, sequenceRef, stateRef],
  );
  return refreshRef.current;
}

function setCodexSubscriptionSource(
  profile: Awaited<ReturnType<typeof fetchCodingWorkbenchCodexSubscriptionProfile>>,
  dispatch: RuntimeDispatch,
): void {
  dispatch({ kind: "profile-set", profile });
  dispatch({
    kind: "source-set",
    source: {
      runtimePreference: "codex-subscription",
      modelSource: profile.modelSource,
      runtimeSource: profile.runtimeSource,
      available: profile.status === "connected",
      ...(profile.status === "connected" ? {} : { unavailableReason: profile.status }),
      // F-01: the subscription profile reports whether an authenticated CLI session exists, which is
      // not a live model round-trip. The gateway readiness probe says nothing about this source, so
      // it stays unverified rather than borrowing a confirmation from a connected auth state.
      verification: UNVERIFIED_GATEWAY,
    },
  });
}

function useCodexSetup(
  dispatch: RuntimeDispatch,
  refreshProfile: () => Promise<void>,
): (method: CodingWorkbenchCodexAuthMethod) => Promise<void> {
  return useCallback(
    async (method: CodingWorkbenchCodexAuthMethod): Promise<void> => {
      dispatch({ kind: "resource-loading", resource: "codexSetup" });
      try {
        const plan = await prepareCodingWorkbenchCodexSubscriptionSetup(method);
        dispatch({ kind: "codex-setup-set", plan });
        await refreshProfile();
      } catch (error) {
        const mapped = codingWorkbenchRuntimeApiError(error);
        dispatch({
          kind: "resource-failed",
          resource: "codexSetup",
          status: codingWorkbenchFailureStatus(mapped),
          error: mapped,
        });
      }
    },
    [dispatch, refreshProfile],
  );
}

function useRuntimeRefresh(
  sequenceRef: RefObject<number>,
  stateRef: RefObject<CodingWorkbenchRuntimeState>,
  dispatch: RuntimeDispatch,
): () => Promise<void> {
  const workbenchSlot = useWorkbenchSlot();
  // The server has to hear once that the Workbench was opened: a read that failed did not tell it.
  const openedRef = useRef(false);
  return useCallback(async (): Promise<void> => {
    const sequence = (sequenceRef.current += 1);
    const mode = stateRef.current.requestedMode;
    dispatch({ kind: "resource-loading", resource: "runtime" });
    try {
      const readiness = await getCodingWorkbenchRuntimeReadiness(
        mode,
        workbenchSlot,
        !openedRef.current,
      );
      openedRef.current = true;
      if (sequenceRef.current === sequence) dispatch({ kind: "runtime-set", readiness });
    } catch (error) {
      if (sequenceRef.current !== sequence) return;
      const mapped = codingWorkbenchRuntimeApiError(error);
      dispatch({
        kind: "resource-failed",
        resource: "runtime",
        status: codingWorkbenchFailureStatus(mapped),
        error: mapped,
      });
    }
  }, [dispatch, sequenceRef, stateRef, workbenchSlot]);
}

function rememberRunRefresh(
  slot: RefObject<Promise<boolean> | null>,
  pending: Promise<boolean>,
): Promise<boolean> {
  slot.current = pending;
  void pending.then(() => {
    if (slot.current === pending) slot.current = null;
  });
  return pending;
}

// #3632: a call while a read is in flight may carry an event newer than that read saw, so it queues
// one more read after it; further calls in the meantime join that one. Reads never overlap.
function useRunRefresh(
  runSequence: RefObject<number>,
  runRefresh: RefObject<Promise<boolean> | null>,
  stateRef: RefObject<CodingWorkbenchRuntimeState>,
  dispatch: RuntimeDispatch,
): (quiet?: boolean, retiredAdmissionId?: string) => Promise<boolean> {
  const workbenchSlot = useWorkbenchSlot();
  const followUp = useRef(false);
  // A mutation can finish and synchronously read the run before React commits its final action.
  // Never send that admission again, even if the request joined another in-flight read.
  const retired = useRef<string | undefined>(undefined);
  // A read is quiet only while every caller that joined it asked for one.
  const quietRead = useRef(false);
  return useCallback(
    (quiet = false, retiredAdmissionId?: string): Promise<boolean> => {
      if (retiredAdmissionId !== undefined) retired.current = retiredAdmissionId;
      if (runRefresh.current !== null) {
        followUp.current = true;
        quietRead.current &&= quiet;
        return runRefresh.current;
      }
      quietRead.current = quiet;
      if (!quiet) dispatch({ kind: "resource-loading", resource: "run" });
      // Resolves with the last read's outcome, the one every joined caller waited for.
      const pending = (async (): Promise<boolean> => {
        let admitted = false;
        do {
          followUp.current = false;
          runSequence.current += 1;
          const pendingId = pendingCodingWorkbenchAdmission(stateRef.current.mutation);
          const admissionRequestId = pendingId === retired.current ? undefined : pendingId;
          admitted =
            await /* NOSONAR typescript:S9382 -- coalesced re-reads run one after another by design. */ readRun(
              {
                sequence: runSequence.current,
                quiet: quietRead.current,
                workbenchSlot,
                admissionRequestId,
              },
              runSequence,
              dispatch,
            );
          if (admitted && admissionEndedDuringRead(admissionRequestId, stateRef.current))
            followUp.current = true;
        } while (followUp.current);
        return admitted;
      })();
      return rememberRunRefresh(runRefresh, pending);
    },
    [dispatch, runRefresh, runSequence, stateRef, workbenchSlot],
  );
}

/**
 * Whether the admission a status read was bound to ended before its answer came. The reducer drops
 * such an answer, so nothing would end the "loading" the read began, and Start would stay withheld
 * after every refused or cancelled Start (#4630): the caller reads the run once more, unbound.
 */
function admissionEndedDuringRead(
  admissionRequestId: string | undefined,
  state: CodingWorkbenchRuntimeState,
): boolean {
  if (admissionRequestId === undefined) return false;
  if (pendingCodingWorkbenchAdmission(state.mutation) === admissionRequestId) return false;
  reportCodingWorkbenchInteraction({ interaction: "run-read-superseded" }, admissionRequestId);
  return true;
}

// A quiet read is the background re-read when the person returns to the window: its failure is
// recorded but never replaces what the window already shows with an error banner (U-14).
async function readRun(
  read: {
    readonly sequence: number;
    readonly quiet: boolean;
    readonly workbenchSlot: number;
    readonly admissionRequestId: string | undefined;
  },
  runSequence: RefObject<number>,
  dispatch: RuntimeDispatch,
): Promise<boolean> {
  const { sequence, quiet, admissionRequestId } = read;
  try {
    const snapshot = await (admissionRequestId === undefined
      ? getCodingWorkbenchRuntimeStatus(read.workbenchSlot)
      : getCodingWorkbenchRuntimeStatus(read.workbenchSlot, admissionRequestId));
    if (runSequence.current !== sequence) return false;
    dispatch({
      kind: "run-set",
      snapshot,
      ...(admissionRequestId === undefined ? {} : { admissionRequestId }),
    });
    return true;
  } catch (error) {
    if (runSequence.current !== sequence) return false;
    const mapped = codingWorkbenchRuntimeApiError(error);
    // A read that hit its own deadline is already recorded by the API layer with its call kind and
    // deadline (`client.coding-workbench.request-timed-out`); a generic note would only repeat it.
    if (mapped.code !== RUNTIME_REQUEST_TIMEOUT_CODE) {
      // i18n-exempt: body-free diagnostic message for the activity log, never rendered
      reportClientDiagnostic("[keiko] coding workbench run status read failed", {
        kind: "other",
        errorKind: bffRequestErrorKind(error),
        ...(mapped.correlationId === undefined ? {} : { correlationId: mapped.correlationId }),
      });
    }
    if (quiet) return false;
    dispatch({
      kind: "resource-failed",
      resource: "run",
      status: codingWorkbenchFailureStatus(mapped),
      error: mapped,
    });
    return false;
  }
}

export function useCodingWorkbenchRuntimeResources(
  stateRef: RefObject<CodingWorkbenchRuntimeState>,
  dispatch: RuntimeDispatch,
): RuntimeResources {
  const sequences = useRefreshSequences();
  const refreshProfile = useProfileRefresh(sequences.profile, stateRef, dispatch);
  const refreshSource = useSourceRefresh(sequences.source, stateRef, dispatch);
  const prepareCodexSetup = useCodexSetup(dispatch, refreshProfile);
  const refreshRuntime = useRuntimeRefresh(sequences.runtime, stateRef, dispatch);
  const readRunState = useRunRefresh(sequences.run, sequences.runRefresh, stateRef, dispatch);
  const refreshRun = useCallback(
    async (quiet = false, retiredAdmissionId?: string): Promise<void> => {
      await readRunState(quiet, retiredAdmissionId);
    },
    [readRunState],
  );
  const readRunQuietly = useCallback((): Promise<boolean> => readRunState(true), [readRunState]);
  return {
    refreshProfile,
    refreshSource,
    prepareCodexSetup,
    refreshRuntime,
    refreshRun,
    readRunQuietly,
    profileSequence: sequences.profile,
    sourceSequence: sequences.source,
  };
}

// ADR-0141 D6: a per-run control from a browser without app-session authority is answered with the
// same not-found result as an unknown run, so the refusal cannot say whether the session was revoked.
const RUN_NOT_FOUND_CODE = "CODING_RUNTIME_RUN_NOT_FOUND";

// The window's own readiness gate refuses with a conflict-coded error before any request is sent,
// so there is no newer server state to read after it.
const LOCAL_GATE_REFUSAL_CODE = "CODING_RUNTIME_ACTION_UNAVAILABLE";

// A 409 from the server means it holds a state this window has not seen yet (a stale revision, a
// run another paired client already settled): re-read so the newer snapshot can supersede the alert.
function isServerConflict(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.code !== LOCAL_GATE_REFUSAL_CODE
  );
}

/** One enqueued mutation. Its controller is aborted with the preemption reason by Stop or by a cancelled start. */
interface PendingMutation {
  readonly kind: CodingWorkbenchMutationKind;
  readonly controller: AbortController;
  requestId?: string;
  predecessorId?: string;
  /** The person left the task this start belongs to. */
  left?: true;
  /** The start waits for the person's answer about the Windows sandbox. */
  asking?: true;
}

function wasPreempted(signal: AbortSignal): boolean {
  return signal.aborted && isCodingWorkbenchPreempted(signal.reason);
}

// Stop is never queued behind another mutation (#4109): it ends the client wait of the one in
// flight and drops the ones still waiting for their turn. The server may still apply a preempted
// request; the run state reconciles through the Stop answer or a re-read. Another Stop is not
// preempted, so Stops keep their order.
function preemptForStop(pending: ReadonlySet<PendingMutation>): void {
  for (const entry of pending) {
    if (entry.kind !== "stop") entry.controller.abort(new CodingWorkbenchPreemptedError());
  }
}

// Resolves when `work` settles or the mutation is preempted, whichever comes first, so a re-read
// that never returns cannot hold Stop. A rejection of `work` before a preemption still rejects.
function untilPreempted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  const preempted = new Promise<void>((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
  });
  return Promise.race([work, preempted]);
}

/** Whether the answer itself was installed; otherwise the run was read again instead. */
async function applyMutationResult(
  { stateRef, refreshRun, dispatch }: RuntimeMutationQueueInput,
  command: CodingWorkbenchMutationCommand,
  snapshot: CodingWorkbenchRuntimeSnapshot,
  signal: AbortSignal,
): Promise<boolean> {
  if (mutationResultMatchesCurrentTruth(command, stateRef.current.run.value, snapshot)) {
    dispatch({ kind: "run-set", snapshot });
    return true;
  }
  await untilPreempted(refreshRun(), signal);
  return false;
}

async function failMutation(
  { refreshRun, dispatch }: RuntimeMutationQueueInput,
  error: unknown,
  signal: AbortSignal,
  requestId: string | undefined,
): Promise<void> {
  // A request Stop took the place of is neither a failure nor a timeout: no alert, no report.
  if (wasPreempted(signal)) return;
  const failure = codingWorkbenchRuntimeApiError(error);
  dispatch({
    kind: "mutation-failed",
    error: failure,
    ...(requestId === undefined ? {} : { requestId }),
  });
  if (failure.code === RUN_NOT_FOUND_CODE) requestCodingAppSessionReinspection();
  // A request that hit its deadline has an unknown outcome, and a start whose run already exists
  // keeps going on the server: only a re-read shows it (#4271).
  if (isServerConflict(error) || failure.code === RUNTIME_REQUEST_TIMEOUT_CODE)
    await untilPreempted(refreshRun(false, requestId), signal);
}

// A control that hit its own deadline is already recorded by the API layer with its call kind and
// deadline (`client.coding-workbench.request-timed-out`), and one Stop took the place of failed
// nothing: neither gets a second note.
function reportMutationFailure(error: unknown, signal: AbortSignal): void {
  if (wasPreempted(signal)) return;
  const failure = codingWorkbenchRuntimeApiError(error);
  if (failure.code === RUNTIME_REQUEST_TIMEOUT_CODE) return;
  // i18n-exempt: body-free diagnostic message for the activity log, never rendered
  reportClientDiagnostic("[keiko] coding workbench run control failed", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    ...(failure.correlationId === undefined ? {} : { correlationId: failure.correlationId }),
  });
}

/** A started run that failed before its task history existed (#4491): there is no task to open. */
const START_WITHOUT_TASK_CODE = "CODING_RUNTIME_TASK_HISTORY_FAILED";

/** Both mutations ask the server to admit a fresh run. */
export function isCodingWorkbenchRunAdmission(kind: CodingWorkbenchMutationKind | null): boolean {
  return kind === "start" || kind === "retry";
}

// The server answers such a start with the failed run, not a refusal, and the window only shows a
// run of the task it opens, so the person would see nothing happen and lose the draft. It is a
// failed start: the draft stays and the alert names the run's id, which keys the server's own
// `runtime-history-failed` diagnostic. A served Workbench always records history; only a
// composition without a history store answers every run without a task.
function refuseStartWithoutTask(
  kind: CodingWorkbenchMutationKind,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): void {
  if (!isCodingWorkbenchRunAdmission(kind)) return;
  if (snapshot.state !== "failed" || snapshot.conversationId !== undefined) return;
  const refusal = new ApiError(
    START_WITHOUT_TASK_CODE,
    "The run failed before its task history existed.",
    500,
  );
  if (snapshot.runId !== undefined) refusal.correlationId = snapshot.runId;
  throw refusal;
}

/**
 * Sends the request. A start the server holds back for the person's word on working without the
 * Windows sandbox stays pending while the Workbench asks, and is sent again after a yes. A no
 * resolves without a run, and so does a start whose task the person has left: a yes given in
 * another task must not send its prompt. Every further round needs another answer, so this never
 * spins.
 */
async function runOncePersonAllows(
  { dispatch }: RuntimeMutationQueueInput,
  entry: PendingMutation,
  { requestId, run }: CodingWorkbenchMutationCommand,
): Promise<CodingWorkbenchRuntimeSnapshot | undefined> {
  const { signal } = entry.controller;
  for (;;) {
    try {
      return await run(signal);
    } catch (error) {
      const { unprotectedReason } = codingWorkbenchRuntimeApiError(error);
      if (unprotectedReason === undefined || wasPreempted(signal)) throw error;
      if (entry.left === true) return undefined;
      entry.asking = true;
      dispatch({ kind: "mutation-unprotected", requestId, reason: unprotectedReason });
      const decision = await waitForUnprotectedAnswer(requestId, signal);
      delete entry.asking;
      if (decision === "decline") return undefined;
      dispatch({ kind: "mutation-unprotected", requestId });
    }
  }
}

// The person chose not to start. That is a start given up, not a failure: the draft stays. The
// server asks before it creates a run; only where the launch itself met the blocked helper does an
// ended run exist, so the window reads what is there.
function endDeclinedStart(
  { dispatch, refreshRun }: RuntimeMutationQueueInput,
  entry: PendingMutation,
): void {
  reportCodingWorkbenchInteraction(
    { interaction: "start-cancelled", startCancelReason: "by-person" },
    entry.requestId,
    entry.predecessorId,
  );
  dispatch({ kind: "mutation-cancelled" });
  void refreshRun(true);
}

async function acknowledgeMutation(
  context: RuntimeMutationQueueInput,
  { kind, controller: { signal } }: PendingMutation,
  command: CodingWorkbenchMutationCommand,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): Promise<void> {
  const installed = await applyMutationResult(context, command, snapshot, signal);
  if (wasPreempted(signal)) return;
  refuseStartWithoutTask(kind, snapshot);
  // The run the response acknowledged, whichever run the re-read above went on to show.
  context.dispatch({
    kind: "mutation-complete",
    ...(snapshot.runId === undefined ? {} : { acknowledgedRunId: snapshot.runId }),
  });
  // A read during a Retry carries only its wait, never the successor, so the run the Retry
  // started is read once the Retry is over (#4630). Until then the old run offers no Start.
  if (kind === "retry" && !installed)
    await untilPreempted(context.refreshRun(false, command.requestId), signal);
}

function bindAttempt(entry: PendingMutation, command: CodingWorkbenchMutationCommand): void {
  entry.requestId = command.requestId;
  if (entry.kind === "retry" && command.expected !== undefined)
    entry.predecessorId = command.expected.runId;
}

async function runMutation(
  context: RuntimeMutationQueueInput,
  entry: PendingMutation,
  prepare: (current: CodingWorkbenchRuntimeState) => CodingWorkbenchMutationCommand,
): Promise<void> {
  const {
    kind,
    controller: { signal },
  } = entry;
  // Stop took this mutation's place while it still waited for its turn: it is never sent.
  if (wasPreempted(signal)) return;
  // The attempt a late failure is bound to, so it never lands on whatever the window shows later.
  try {
    const command = prepare(context.stateRef.current);
    bindAttempt(entry, command);
    context.dispatch({ kind: "mutation-start", mutation: kind, requestId: command.requestId });
    const snapshot = await runOncePersonAllows(context, entry, command);
    if (snapshot === undefined) {
      endDeclinedStart(context, entry);
      return;
    }
    if (!wasPreempted(signal)) await acknowledgeMutation(context, entry, command, snapshot);
  } catch (error) {
    reportMutationFailure(error, signal);
    await failMutation(context, error, signal, entry.requestId);
  }
}

type EnqueueMutation = (
  kind: CodingWorkbenchMutationKind,
  prepare: (current: CodingWorkbenchRuntimeState) => CodingWorkbenchMutationCommand,
  preempting?: boolean,
) => Promise<void>;

interface RuntimeMutationQueue {
  readonly enqueueMutation: EnqueueMutation;
  readonly cancelStart: () => void;
  readonly leaveStart: () => void;
}

/**
 * The immediate read can reach the server before the cancelled admission's disconnect (#4271).
 * Two bounded reads can find a successor that was already being admitted. The prior recovery may
 * still be visible while the successor becomes available.
 */
export const CANCELLED_START_REREAD_DELAYS_MS: readonly number[] = [1_000, 4_000];

type ScheduleReread = (reread: () => void, delayMs: number) => void;

function abortPendingAdmissions(
  pending: ReadonlySet<PendingMutation>,
  startCancelReason: "by-person" | "window-closed",
): boolean {
  let cancelled = false;
  for (const entry of pending) {
    if (!isCodingWorkbenchRunAdmission(entry.kind) || entry.controller.signal.aborted) continue;
    entry.controller.abort(new CodingWorkbenchPreemptedError());
    reportCodingWorkbenchInteraction(
      { interaction: "start-cancelled", startCancelReason },
      entry.requestId,
      entry.predecessorId,
    );
    cancelled = true;
  }
  return cancelled;
}

// Ending the start's request is what tells the server to create no run. The request may have lost
// that race, so the window re-reads: a run that already exists appears with its own Stop.
function cancelPendingStart(
  { stateRef, refreshRun, dispatch }: RuntimeMutationQueueInput,
  pending: ReadonlySet<PendingMutation>,
  schedule: ScheduleReread,
): void {
  const predecessorId = runBoundTarget(stateRef.current)?.runId;
  if (!abortPendingAdmissions(pending, "by-person")) return;
  dispatch({ kind: "mutation-cancelled" });
  void refreshRun(false, pendingCodingWorkbenchAdmission(stateRef.current.mutation));
  const reread = (): void => {
    const current = runBoundTarget(stateRef.current);
    if (current === null || current.runId === predecessorId) void refreshRun();
  };
  for (const delayMs of CANCELLED_START_REREAD_DELAYS_MS) schedule(reread, delayMs);
}

function useScheduledRereads(): ScheduleReread {
  const [timers] = useState(() => new Set<ReturnType<typeof setTimeout>>());
  useEffect(
    () => (): void => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
    [timers],
  );
  return useCallback(
    (reread, delayMs): void => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        reread();
      }, delayMs);
      timers.add(timer);
    },
    [timers],
  );
}

function useRuntimeMutationQueue(input: RuntimeMutationQueueInput): RuntimeMutationQueue {
  const { stateRef, refreshRun, dispatch } = input;
  const mutationTail = useRef<Promise<void>>(Promise.resolve());
  const [pending] = useState(() => new Set<PendingMutation>());
  const schedule = useScheduledRereads();
  useEffect(
    () => (): void => {
      abortPendingAdmissions(pending, "window-closed");
    },
    [pending],
  );
  const cancelStart = useCallback((): void => {
    cancelPendingStart({ stateRef, refreshRun, dispatch }, pending, schedule);
  }, [dispatch, pending, refreshRun, schedule, stateRef]);
  // The person leaves the task: a start the server holds for their answer was never admitted and is
  // given up; one still on its way is given up when the server asks, and goes on when it does not.
  const leaveStart = useCallback((): void => {
    const entries = [...pending];
    for (const entry of entries) entry.left = true;
    if (entries.some((entry) => entry.asking === true)) cancelStart();
  }, [cancelStart, pending]);
  const enqueueMutation = useCallback<EnqueueMutation>(
    (kind, prepare, preempting = false): Promise<void> => {
      const entry: PendingMutation = { kind, controller: new AbortController() };
      if (preempting) preemptForStop(pending);
      pending.add(entry);
      const execute = async (): Promise<void> => {
        try {
          await runMutation({ stateRef, refreshRun, dispatch }, entry, prepare);
        } finally {
          pending.delete(entry);
        }
      };
      const result = mutationTail.current.then(execute, execute);
      mutationTail.current = result;
      return result;
    },
    [dispatch, pending, refreshRun, stateRef],
  );
  return { enqueueMutation, cancelStart, leaveStart };
}

export function useCodingWorkbenchRuntimeMutations(
  input: RuntimeMutationQueueInput,
): RuntimeMutationActions {
  const { enqueueMutation, cancelStart, leaveStart } = useRuntimeMutationQueue(input);
  const workbenchSlot = useWorkbenchSlot();
  const start = useCallback(
    (taskIntent: string, options: CodingWorkbenchStartOptions): Promise<void> =>
      enqueueMutation("start", (current) =>
        createStartMutation(taskIntent, current, options, workbenchSlot),
      ),
    [enqueueMutation, workbenchSlot],
  );
  const decideApproval = useCallback(
    (decision: CodingWorkbenchRuntimeApprovalDecision): Promise<void> =>
      enqueueMutation("approval", (current) => createApprovalMutation(decision, current)),
    [enqueueMutation],
  );
  // Stop preempts a pending mutation, but only when it has a run to stop: a Stop the window would
  // refuse locally must not end a mutation (a Start) it cannot replace.
  const runBoundMutation = useCallback(
    (kind: "stop" | "takeover"): Promise<void> =>
      enqueueMutation(
        kind,
        (current) => createRunBoundMutation(kind, current),
        kind === "stop" && runBoundTarget(input.stateRef.current) !== null,
      ),
    [enqueueMutation, input.stateRef],
  );
  const retry = useCallback(
    (taskIntent: string, target: CodingWorkbenchRetryTarget): Promise<void> =>
      enqueueMutation("retry", (current) => createRetryMutation(taskIntent, current, target)),
    [enqueueMutation],
  );
  const stop = useCallback((): Promise<void> => runBoundMutation("stop"), [runBoundMutation]);
  const takeover = useCallback(
    (): Promise<void> => runBoundMutation("takeover"),
    [runBoundMutation],
  );
  const pause = useCallback(
    (): Promise<void> =>
      enqueueMutation("pause", (current) => createLifecycleMutation("pause", current)),
    [enqueueMutation],
  );
  const resume = useCallback(
    (requestedMode: CodingWorkbenchMode): Promise<void> =>
      enqueueMutation("resume", (current) =>
        createLifecycleMutation("resume", current, requestedMode),
      ),
    [enqueueMutation],
  );
  const submitFollowUp = useCallback(
    (taskIntent: string, inputs?: CodingWorkbenchFollowUpInputs): Promise<void> =>
      enqueueMutation("follow-up", (current) =>
        createFollowUpMutation(taskIntent, current, inputs),
      ),
    [enqueueMutation],
  );
  const revert = useCallback(
    (
      action: CodingWorkbenchRuntimeInterruptedRevertAction,
      target: CodingWorkbenchRevertTarget,
    ): Promise<void> =>
      enqueueMutation("revert", (current) => createRevertMutation(action, current, target)),
    [enqueueMutation],
  );
  const inboxAction = useCallback(
    (action: CodingWorkbenchRuntimeInboxAction, itemId: string): Promise<void> =>
      enqueueMutation("inbox", (current) => createInboxMutation(action, itemId, current)),
    [enqueueMutation],
  );
  const revokeResearchGrant = useCallback(
    (grant: CodingWorkbenchRuntimeResearchGrant): Promise<void> =>
      enqueueMutation("research-revoke", (current) => createResearchRevokeMutation(current, grant)),
    [enqueueMutation],
  );
  return {
    start,
    cancelStart,
    leaveStart,
    decideApproval,
    stop,
    takeover,
    retry,
    pause,
    resume,
    submitFollowUp,
    revert,
    inboxAction,
    revokeResearchGrant,
  };
}
