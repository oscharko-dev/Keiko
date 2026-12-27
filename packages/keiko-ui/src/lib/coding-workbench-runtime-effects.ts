import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import {
  GATEWAY_CONFIG_UPDATED_EVENT,
  GATEWAY_MODEL_READINESS_UPDATED_EVENT,
  GATEWAY_MODEL_CATALOG_UPDATED_EVENT,
  requestGatewayModelCatalogRefresh,
  gatewayModelCatalogCorrelationId,
} from "@/app/components/desktop/widgets/shared/gatewaySetupBus";
import type {
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";
import type { ActiveWorkspaceApi } from "@/app/components/desktop/context/ActiveWorkspaceContext";
import { logRuntimeActivityEvents } from "@/app/components/desktop/widgets/shared/activityBus";
import { codingWorkbenchRuntimeApiError } from "./coding-workbench-runtime-api";
import type { CodingWorkbenchModelCheck } from "./coding-workbench-provider-api";
import { useCodingWorkbenchRuntimeEventStream } from "./coding-workbench-event-retention";
import {
  useCodingAppSessionEstablishments,
  useCodingAppSessionRedemptions,
  settleCodingAppSessionUnpairedReport,
  useCodingAppSessionUnpairedObservations,
} from "./coding-app-session-client";
import { fetchWorkspaceManifestAccess } from "./workspace-manifest-api";
import {
  pendingCodingWorkbenchAdmission,
  type CodingWorkbenchResourceStatus,
  type CodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeStateAction,
} from "./coding-workbench-live-state";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";
import { reportClientDiagnostic } from "./client-diagnostics";
import { reportCodingWorkbenchInteraction } from "./coding-workbench-interaction";
import { newClientCorrelationId } from "./bff-correlation";
import { activeRunState } from "@/app/components/desktop/widgets/coding-workbench/codingWorkbenchLabels";
import type { ClientCodingWorkbenchReadinessRetryOutcome } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

type RuntimeDispatch = Dispatch<CodingWorkbenchRuntimeStateAction>;

interface WorkspaceEffectInput {
  readonly activeBinding: ActiveWorkspaceApi["activeBinding"];
  readonly activeInstance: ActiveWorkspaceApi["activeInstance"];
  readonly runHold?: ActiveWorkspaceApi["runHold"];
  readonly error: string | null;
  readonly loading: boolean;
  readonly switching: boolean;
  readonly dispatch: RuntimeDispatch;
}

interface RuntimeEventStreamInput {
  readonly runId: string | undefined;
  readonly streamEpoch: number;
  readonly stateRef: RefObject<CodingWorkbenchRuntimeState>;
  readonly refreshRun: () => Promise<void>;
  readonly dispatch: RuntimeDispatch;
  readonly setStreamEpoch: Dispatch<SetStateAction<number>>;
}

function usePickedModelRefreshEffect({
  state,
  refreshSource,
  intent,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly intent: RefObject<{ pickedModelId: string | null }>;
  readonly refreshSource: (
    catalogAlreadyCurrent?: boolean,
    parentCorrelationId?: string,
    checkModel?: CodingWorkbenchModelCheck,
  ) => Promise<void>;
}): void {
  // A model chosen in the picker is the model the source describes: choosing one reads its profile
  // and asks the server to check exactly that model when it holds no fresh answer for it. No other
  // re-read asks for a check, so an open Workbench probes nothing in the background (customer 1.3.4).
  // Only the person's own pick asks for the explicit check (`check=1`, set by the pick action);
  // every other read this effect makes (the first read of a mounted window, a changed runtime
  // preference, a model adopted from a run, a StrictMode double run) is `check=use`, which asks
  // only for the model the server itself has in use (#4351). Pressing Start on a model that was
  // never checked is the first use that checks it.
  useEffect(() => {
    const picked = intent.current.pickedModelId;
    intent.current.pickedModelId = null;
    void refreshSource(
      false,
      undefined,
      picked !== null && picked === state.selectedModelId ? true : "use",
    );
  }, [state.runtimePreference, state.selectedModelId, refreshSource, intent]);
}

/**
 * U-45: a Start the server refused because the model is not admitted is the one moment the window
 * may still not know that the model is inactive (a catalog or source read that never landed). The
 * refusal therefore re-reads the source once, which also asks for the unfiltered model catalog, so
 * the "Activate {model}" notice appears right after it. A model that is only still being checked
 * is not an inactive one and re-reads nothing. One read per refusal, never a loop.
 */
function useModelRefusalReread(
  mutation: CodingWorkbenchRuntimeState["mutation"],
  refreshSource: (
    catalogAlreadyCurrent?: boolean,
    parentCorrelationId?: string,
    checkModel?: CodingWorkbenchModelCheck,
  ) => Promise<void>,
): void {
  const refused =
    mutation.status === "error" &&
    mutation.error?.code === "CODING_RUNTIME_MODEL_UNAVAILABLE" &&
    mutation.error.modelRefusalReason !== "model-verification-pending"
      ? mutation.requestId
      : null;
  useEffect(() => {
    if (refused !== null) void refreshSource(false, undefined, "use");
  }, [refused, refreshSource]);
}

/**
 * U-45: a page that stays open across a Keiko restart and is paired again in place (a fragment
 * navigation, no reload) still holds a source that said "admitted" for a server whose models are all
 * inactive again (ADR-0171 D2), which hid the activation notice. A NEW app session therefore re-reads
 * the source and the runtime posture and asks for the model catalog once. It is not a mount read:
 * the first value of the count is the mount's own, and only a later change acts.
 */
function useNewSessionReread(
  refreshRuntime: () => Promise<void>,
  refreshSource: (
    catalogAlreadyCurrent?: boolean,
    parentCorrelationId?: string,
    checkModel?: CodingWorkbenchModelCheck,
  ) => Promise<void>,
): void {
  const established = useCodingAppSessionEstablishments();
  const seen = useRef(established);
  useEffect(() => {
    if (seen.current === established) return;
    seen.current = established;
    void refreshRuntime();
    void refreshSource(false, undefined, "use");
    requestGatewayModelCatalogRefresh({ check: true });
  }, [established, refreshRuntime, refreshSource]);
}

function useModelRereads(
  mutation: CodingWorkbenchRuntimeState["mutation"],
  refreshRuntime: () => Promise<void>,
  refreshSource: (
    catalogAlreadyCurrent?: boolean,
    parentCorrelationId?: string,
    checkModel?: CodingWorkbenchModelCheck,
  ) => Promise<void>,
): void {
  useModelRefusalReread(mutation, refreshSource);
  useNewSessionReread(refreshRuntime, refreshSource);
}

export function useCodingWorkbenchRuntimeRefreshEffects({
  state,
  refreshRuntime,
  refreshSource,
  refreshRun,
  intent,
}: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly intent: RefObject<{ pickedModelId: string | null }>;
  readonly refreshRuntime: () => Promise<void>;
  readonly refreshSource: (
    catalogAlreadyCurrent?: boolean,
    parentCorrelationId?: string,
    checkModel?: CodingWorkbenchModelCheck,
  ) => Promise<void>;
  readonly refreshRun: (quiet?: boolean) => Promise<void>;
}): void {
  useEffect(() => {
    void refreshRuntime();
  }, [state.requestedMode, refreshRuntime]);
  usePickedModelRefreshEffect({ state, refreshSource, intent });
  useModelRereads(state.mutation, refreshRuntime, refreshSource);
  // Settings replaces the gateway configuration (a saved setup, an applied verified capability)
  // and records readiness verdicts without this window knowing: the source stayed "unavailable"
  // after the operator had just verified tool calling, until a reload (workbench end-to-end run,
  // 2026-09-03). Both announcements re-read the source and the runtime posture.
  useEffect(() => {
    const refresh = (): void => {
      void refreshSource();
      void refreshRuntime();
    };
    const adoptCatalog = (event: Event): void => {
      const parent = gatewayModelCatalogCorrelationId(event);
      if (parent === undefined) void refreshSource(true);
      else void refreshSource(true, parent);
      void refreshRuntime();
    };
    window.addEventListener(GATEWAY_CONFIG_UPDATED_EVENT, refresh);
    window.addEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, refresh);
    window.addEventListener(GATEWAY_MODEL_CATALOG_UPDATED_EVENT, adoptCatalog);
    return (): void => {
      window.removeEventListener(GATEWAY_CONFIG_UPDATED_EVENT, refresh);
      window.removeEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, refresh);
      window.removeEventListener(GATEWAY_MODEL_CATALOG_UPDATED_EVENT, adoptCatalog);
    };
  }, [refreshRuntime, refreshSource]);
  useRunStatusRefresh(state, refreshRun);
  useRuntimeReadinessRetry(state.runtime.status, refreshRuntime);
  useAnchoredReadinessReread(state, refreshRuntime);
}

function useRunStatusRefresh(
  state: CodingWorkbenchRuntimeState,
  refreshRun: (quiet?: boolean) => Promise<void>,
): void {
  // An in-place pairing after sleep does not need to cause a focus event. The previous
  // session's failed or stale status must not decide whether this slot can start.
  const established = useCodingAppSessionEstablishments();
  useEffect(() => {
    void refreshRun();
  }, [refreshRun, established]);
  useRunRereadOnReturn(refreshRun);
  const run = state.run.value;
  // A start that waits for the person's answer has no run to find yet.
  usePendingRunRefresh(
    state.mutation.unprotectedReason === undefined
      ? pendingCodingWorkbenchAdmission(state.mutation)
      : undefined,
    refreshRun,
  );
  useProcessEndRefresh(run?.processEnd === undefined ? undefined : run.runId, refreshRun);
  usePostRunDescriptionRefresh(run, refreshRun);
}

/** Waits before each re-read of an ended run whose programs were not proven to be gone. */
export const PROCESS_END_REREAD_DELAYS_MS: readonly number[] = [2_000, 10_000, 60_000];

// The proof can follow the end of the run, and no event stream is open by then. A few reads remove
// the note while the window stays open; later ones happen when the person returns to the page.
function useProcessEndRefresh(
  runId: string | undefined,
  refreshRun: (quiet?: boolean) => Promise<void>,
): void {
  useEffect(() => {
    if (runId === undefined) return;
    const timers = PROCESS_END_REREAD_DELAYS_MS.map((delay) =>
      window.setTimeout(() => void refreshRun(true), delay),
    );
    return (): void => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [refreshRun, runId]);
}

// An admission can settle without an event. Read one status at a time through the existing
// coalescer while that request is pending.
function usePendingRunRefresh(
  requestId: string | undefined,
  refreshRun: (quiet?: boolean) => Promise<void>,
): void {
  useEffect(() => {
    if (requestId === undefined) return;
    let active = true;
    let timer: number | undefined;
    const schedule = (): void => {
      if (!active) return;
      timer = window.setTimeout(() => {
        void refreshRun(true).then(schedule, schedule);
      }, 1_000);
    };
    schedule();
    return (): void => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [refreshRun, requestId]);
}

/** Waits before each re-read of a failed runtime readiness; after the last one the failure stays. */
export const RUNTIME_READINESS_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 30_000];

/**
 * A failed readiness read heals itself (U-37). Nothing else re-reads readiness on its own, so one
 * transient failure (a refused or reset request while the page was still reloading) left "Runtime
 * could not be refreshed" on screen, and the composer without its agent switch, although every
 * later read of the same server succeeded. A bounded, backed-off retry runs only while the
 * resource is in error and ends at the first success; it is not a polling loop. Each attempt, the
 * recovery and the exhaustion are reported as body-free closed evidence under one correlation id.
 */
function useRuntimeReadinessRetry(
  status: CodingWorkbenchResourceStatus,
  refreshRuntime: () => Promise<void>,
): void {
  const episode = useRef<ReadinessRetryEpisode>({
    attempts: 0,
    exhausted: false,
    retryInFlight: false,
    correlationId: undefined,
  });
  useEffect(() => {
    const current = episode.current;
    settleReadinessRetryEpisode(current, status);
    if (status !== "error") return;
    const delay = RUNTIME_READINESS_RETRY_DELAYS_MS[current.attempts];
    if (delay === undefined) {
      if (!current.exhausted) {
        current.exhausted = true;
        reportReadinessRetry("exhausted", current.attempts, current.correlationId);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      current.attempts += 1;
      current.retryInFlight = true;
      current.correlationId ??= newClientCorrelationId();
      reportReadinessRetry("started", current.attempts, current.correlationId);
      void refreshRuntime();
    }, delay);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [status, refreshRuntime]);
}

// Keeps the episode in step with the resource: a refresh the retry did not start (a mode change, a
// manual read) opens a new episode, since the earlier attempts were spent on an earlier failure.
function settleReadinessRetryEpisode(
  episode: ReadinessRetryEpisode,
  status: CodingWorkbenchResourceStatus,
): void {
  if (status === "loading" && !episode.retryInFlight) resetReadinessRetryEpisode(episode);
  if (status === "ready") {
    if (episode.attempts > 0) {
      reportReadinessRetry("recovered", episode.attempts, episode.correlationId);
    }
    resetReadinessRetryEpisode(episode);
  }
  if (status === "ready" || status === "error") episode.retryInFlight = false;
}

interface ReadinessRetryEpisode {
  attempts: number;
  /** `exhausted` is reported once per episode, not on every effect re-run. */
  exhausted: boolean;
  /** The refresh now loading was started by the retry itself. */
  retryInFlight: boolean;
  correlationId: string | undefined;
}

function resetReadinessRetryEpisode(episode: ReadinessRetryEpisode): void {
  episode.attempts = 0;
  episode.exhausted = false;
  episode.correlationId = undefined;
}

function reportReadinessRetry(
  readinessRetryOutcome: ClientCodingWorkbenchReadinessRetryOutcome,
  attempt: number,
  correlationId: string | undefined,
): void {
  reportCodingWorkbenchInteraction(
    { interaction: "runtime-readiness-retry", readinessRetryOutcome, attempt },
    correlationId,
  );
}

/**
 * Waits before each further re-read of a readiness that stays anchored although this window's run
 * has ended; the last wait repeats.
 */
const ANCHORED_READINESS_REREAD_DELAYS_MS: readonly number[] = [0, 2_000, 8_000, 30_000];

/**
 * A readiness answer anchored to a live run states that run's posture. When this window's run has
 * ended the answer is stale (the next run holds what is selected now), so it is read again at once.
 *
 * That answer can be anchored again, because another run of the installation is live. Every read
 * clears the value first, so an unbounded re-read here repeats as fast as the server answers: five
 * windows sent 2,863 reads in 12 s (Activity Log, 2026-12-12). Further reads are therefore spaced
 * out. The first answer that is not anchored, or a live run in this window, ends them. The window
 * keeps its own finished run on screen meanwhile: the other run is read when the person returns to
 * the window (`useRunRereadOnReturn`), never swapped in while they may be reading the result.
 */
function useAnchoredReadinessReread(
  state: CodingWorkbenchRuntimeState,
  refreshRuntime: () => Promise<void>,
): void {
  const attempts = useRef(0);
  const answer = state.runtime.value;
  const runSettled = state.run.status === "ready" && !activeRunState(state.run.value?.state);
  // Runs for every answer, not only when the anchor appears: each new answer plans its own next read.
  useEffect(() => {
    const anchored = answer?.liveRunAnchored === true;
    // No answer yet (a read is under way) keeps the count; a current answer or a live run ends it.
    if ((answer !== null && !anchored) || !runSettled) attempts.current = 0;
    if (!anchored || !runSettled) return;
    const attempt = attempts.current;
    const reread = (): void => {
      attempts.current = attempt + 1;
      void refreshRuntime();
    };
    const delay =
      ANCHORED_READINESS_REREAD_DELAYS_MS[attempt] ?? ANCHORED_READINESS_REREAD_DELAYS_MS.at(-1);
    if (delay === 0) {
      reread();
      return;
    }
    const timer = window.setTimeout(reread, delay);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [answer, runSettled, refreshRuntime]);
}

/**
 * U-14: another paired window of the same installation can start a run while this one sits idle,
 * and nothing pushes that to a window that follows no run. The run is therefore read again each
 * time the person returns to this window (the window gains focus, or its tab becomes visible), so
 * the active run is on screen, and Start is not offered, before the person types a task for it.
 * Not a polling loop: one coalesced status read per return.
 */
function useRunRereadOnReturn(refreshRun: (quiet?: boolean) => Promise<void>): void {
  useEffect(() => {
    const reread = (): void => {
      if (document.visibilityState === "visible") void refreshRun(true);
    };
    window.addEventListener("focus", reread);
    document.addEventListener("visibilitychange", reread);
    return (): void => {
      window.removeEventListener("focus", reread);
      document.removeEventListener("visibilitychange", reread);
    };
  }, [refreshRun]);
}

/** How often, and for how long at most, the settled run's snapshot is re-read while its
 * automatically generated description is still on its way. */
export const POST_RUN_DESCRIPTION_POLL_MS = 3_000;
export const POST_RUN_DESCRIPTION_POLL_MAX_MS = 5 * 60_000;

/**
 * #3390: whether the run has settled with a draft pull request whose automatically generated
 * description has not arrived yet.
 *
 * The description job is dispatched AT the terminal transition and generates a few seconds later --
 * after the run's event stream, which is kept only for live states, has delivered its last
 * re-snapshot. Nothing re-read the run after that, so the card an operator was watching kept
 * showing the pre-generation state for good, while a freshly opened window showed "Review exact
 * draft" at once (rehearsal run-04). The snapshot carries no "generation pending" phase of its own;
 * this condition is exactly the window in which one is pending.
 */
export function awaitingPostRunDescription(
  snapshot: CodingWorkbenchRuntimeSnapshot | null | undefined,
): boolean {
  return (
    snapshot?.state === "succeeded" &&
    snapshot.draftDelivery?.phase === "draft-created" &&
    snapshot.descriptionStatus === undefined
  );
}

// A bounded, purpose-specific re-read -- not a general polling loop: it runs only while the
// condition above holds, and gives up after `POST_RUN_DESCRIPTION_POLL_MAX_MS` so a job that never
// settles cannot keep a window polling forever.
function usePostRunDescriptionRefresh(
  snapshot: CodingWorkbenchRuntimeSnapshot | null | undefined,
  refreshRun: () => Promise<void>,
): void {
  const awaiting = awaitingPostRunDescription(snapshot);
  useEffect(() => {
    if (!awaiting) return;
    const timer = window.setInterval(() => {
      void refreshRun();
    }, POST_RUN_DESCRIPTION_POLL_MS);
    const stop = window.setTimeout(() => {
      window.clearInterval(timer);
    }, POST_RUN_DESCRIPTION_POLL_MAX_MS);
    return (): void => {
      window.clearInterval(timer);
      window.clearTimeout(stop);
    };
  }, [awaiting, refreshRun]);
}

/**
 * Release-audit F-08/RG-12: resolve the window's pairing dimension on mount, and again after every
 * re-pair without a page load (F65), from the honest workspaces read (which itself orders behind
 * the boot pairing redemption, #2478). The state stays
 * fail-closed during retries and after the last failed read — readiness must never claim a paired
 * session it has not confirmed, because an unpaired start is guaranteed to 403 (ADR-0141).
 */
export function useCodingWorkbenchPairingEffect(dispatch: RuntimeDispatch): void {
  const redemptions = useCodingAppSessionRedemptions();
  // U-22: a channel read that came back unpaired (a restarted Keiko) re-confirms the pairing here.
  const unpairedReads = useCodingAppSessionUnpairedObservations();
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const fail = (error: unknown, attempt: number): void => {
      // Fail closed, but never silently: a BFF or validation outage must stay distinguishable
      // from an initial boot in the local console (#2843 review). Same bounded idiom as
      // verified-task-workspace-binding. A failed last attempt offers a manual recheck.
      reportClientDiagnostic(
        `[keiko] coding workbench pairing discovery failed: ${clientErrorSummary(error)}`,
        { correlationId: correlationIdOf(error) },
      );
      if (cancelled) return;
      // #4630: one failed read, as after the machine slept, held Start off for good. It is read
      // again on the readiness schedule; each failure keeps its own line above.
      const delay = RUNTIME_READINESS_RETRY_DELAYS_MS[attempt];
      dispatch({ kind: "pairing-set", pairing: delay === undefined ? "failed" : "unknown" });
      if (delay !== undefined) timer = window.setTimeout(() => read(attempt + 1), delay);
    };
    const read = (attempt: number): void => {
      void fetchWorkspaceManifestAccess().then(
        (access) => {
          if (access.session === "paired") settleCodingAppSessionUnpairedReport();
          if (!cancelled) dispatch({ kind: "pairing-set", pairing: access.session });
        },
        (error: unknown) => fail(error, attempt),
      );
    };
    read(0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [dispatch, redemptions, unpairedReads]);
}

/**
 * A refused start stays on screen until the next action, but only within the session it was refused
 * under: after a new pairing (typically a restarted Keiko) its support id names a request of the
 * previous session, so the window drops it rather than presenting it as current.
 */
export function useCodingWorkbenchSessionRenewalEffect(dispatch: RuntimeDispatch): void {
  const established = useCodingAppSessionEstablishments();
  const seen = useRef(established);
  useEffect(() => {
    if (seen.current === established) return;
    seen.current = established;
    dispatch({ kind: "session-renewed" });
  }, [dispatch, established]);
}

export function useCodingWorkbenchWorkspaceEffect({
  activeBinding,
  activeInstance,
  runHold,
  error,
  loading,
  switching,
  dispatch,
}: WorkspaceEffectInput): void {
  useEffect(() => {
    if (loading || switching) dispatch({ kind: "resource-loading", resource: "workspace" });
    else if (error) {
      dispatch({
        kind: "resource-failed",
        resource: "workspace",
        status: "error",
        error: { code: "TASK_WORKSPACE_UNAVAILABLE", message: error, retryable: true },
      });
    } else if (activeBinding && activeInstance) {
      dispatch({
        kind: "workspace-set",
        workspace: {
          workspaceId: activeBinding.workspaceId,
          taskId: activeBinding.taskId,
          taskBranch: activeInstance.taskBranch,
          health: activeInstance.health,
          switching: false,
          ...(runHold === undefined ? {} : { runHold }),
        },
      });
    } else {
      dispatch({ kind: "workspace-set", workspace: null });
    }
  }, [activeBinding, activeInstance, dispatch, error, loading, runHold, switching]);
}

export function useCodingWorkbenchRuntimeStream({
  runId,
  streamEpoch,
  stateRef,
  refreshRun,
  dispatch,
  setStreamEpoch,
}: RuntimeEventStreamInput): void {
  useCodingWorkbenchRuntimeEventStream(runId, streamEpoch, {
    onOpen: () => {
      if (!runId) return;
      dispatch({
        kind: "stream-set",
        stream: {
          runId,
          cursor: stateRef.current.stream.value?.cursor ?? null,
          connected: true,
        },
      });
    },
    onEvents: (events, cursor, resnapshot) => {
      if (!runId) return;
      logRuntimeActivityEvents(events);
      dispatch({ kind: "events-received", events });
      dispatch({ kind: "stream-set", stream: { runId, cursor, connected: true } });
      if (resnapshot) void refreshRun();
    },
    onReconnecting: () => {
      dispatch({ kind: "stream-reconnecting" });
    },
    onCapacityWaiting: (waiting, heldElsewhere = false) => {
      dispatch({ kind: "stream-capacity-waiting", waiting, heldElsewhere });
    },
    onError: (error) => {
      const mapped = codingWorkbenchRuntimeApiError(error);
      dispatch({ kind: "resource-failed", resource: "stream", status: "error", error: mapped });
    },
    onReset: async () => {
      dispatch({ kind: "events-reset" });
      await refreshRun();
      setStreamEpoch((value) => value + 1);
    },
  });
}

export function codingWorkbenchStreamRunId(
  state: CodingWorkbenchRuntimeState,
  streamableStates: ReadonlySet<CodingWorkbenchRuntimeStateName>,
): string | undefined {
  return streamableStates.has(state.run.value?.state ?? "idle")
    ? state.run.value?.runId
    : undefined;
}
