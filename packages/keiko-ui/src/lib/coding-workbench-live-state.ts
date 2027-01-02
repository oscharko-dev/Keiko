import {
  gatewayVerificationContradictsReadiness,
  UNVERIFIED_GATEWAY,
} from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import {
  DEFAULT_CODING_WORKBENCH_AGENT,
  type CodingWorkbenchSlotHold,
  type CodingWorkbenchUnprotectedReason,
  isCodingWorkbenchAgent,
  isCodingWorkbenchBuiltInAgent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type {
  CodingWorkbenchAgent,
  CodingWorkbenchBuiltInAgent,
  CodingWorkbenchCodexAuthSetupPlan,
  CodingWorkbenchCodexSubscriptionProfile,
  CodingWorkbenchMode,
  CodingWorkbenchModelRefusalReason,
  CodingWorkbenchRetryWidenedField,
  CodingWorkbenchRevertRefusalReason,
  CodingWorkbenchModelSource,
  CodingWorkbenchRuntimePreference,
  CodingWorkbenchRuntimePromptInputs,
  CodingWorkbenchRuntimeReadiness,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSource,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchRuntimeToolProfile,
  CodingWorkbenchSidecarGatewayResult,
  GatewayVerificationState,
  ModelReasoningEffort,
  TaskWorkspaceHealth,
} from "@oscharko-dev/keiko-contracts";
import type { ClientCodingWorkbenchStartBlocker } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { RestoredWorkspaceRunHold } from "./verified-task-workspace-restore";
import { retainCodingWorkbenchRuntimeEvents } from "./coding-workbench-event-retention";

export type CodingWorkbenchResourceStatus =
  "idle" | "loading" | "ready" | "empty" | "unavailable" | "error";

/**
 * Release-audit F-08/RG-12: whether this browser window holds a launcher-paired app session, as
 * reported by the honest workspaces read (`session: "paired" | "unpaired"`). Never guessed
 * client-side. Every runtime mutation needs this session authority, so both `unknown` (boot, or
 * the read failed) and `unpaired` block start fail-closed.
 */
export type CodingWorkbenchPairingState = "failed" | "unknown" | "paired" | "unpaired";

export interface CodingWorkbenchClientError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  /** Copyable support id tying a surfaced failure to one redacted server diagnostic (RB-6). */
  readonly correlationId?: string;
  /** Why a refused start refused the chosen model, when the server named it (#3603). */
  readonly modelRefusalReason?: CodingWorkbenchModelRefusalReason;
  readonly revertRefusalReason?: CodingWorkbenchRevertRefusalReason;
  /** The selection field a refused recovery Retry would have widened (#4698). */
  readonly widenedSelectionField?: CodingWorkbenchRetryWidenedField;
  readonly slotHold?: CodingWorkbenchSlotHold;
}

export interface CodingWorkbenchResourceState<T> {
  readonly status: CodingWorkbenchResourceStatus;
  readonly value: T | null;
  readonly error: CodingWorkbenchClientError | null;
}

export interface CodingWorkbenchWorkspaceProjection {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly taskBranch: string;
  readonly health: TaskWorkspaceHealth;
  readonly switching: boolean;
  readonly runHold?: RestoredWorkspaceRunHold;
}

export interface CodingWorkbenchSourceProjection {
  readonly runtimePreference: CodingWorkbenchRuntimePreference;
  readonly modelSource: CodingWorkbenchModelSource;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly toolCheckRetryAt?: number;
  /**
   * F-01: what a live probe last said about this source. `available` answers "is a source
   * configured"; this answers "did anyone confirm it answers". A never-probed source is
   * `unverified` — labelled as unconfirmed, never rendered as healthy — and a `failed` probe stops
   * the source counting as ready at all.
   */
  readonly verification: GatewayVerificationState;
}

export function codingWorkbenchSourceFromManaged(
  profile: CodingWorkbenchSidecarGatewayResult,
): CodingWorkbenchSourceProjection {
  return profile.status === "available"
    ? {
        runtimePreference: "managed-gateway",
        modelSource: "keiko-model-gateway",
        runtimeSource: "keiko-sidecar",
        available: true,
        verification: profile.verification,
      }
    : {
        runtimePreference: "managed-gateway",
        modelSource: "keiko-model-gateway",
        runtimeSource: "keiko-sidecar",
        available: false,
        unavailableReason: profile.reason,
        ...(profile.retryAfterMs === undefined
          ? {}
          : { toolCheckRetryAt: Date.now() + profile.retryAfterMs }),
        // An unavailable profile was never probed as a usable source; saying anything else would
        // attach a health claim to a source the config already rules out.
        verification: UNVERIFIED_GATEWAY,
      };
}

export interface CodingWorkbenchStreamProjection {
  readonly runId: string;
  readonly cursor: string | null;
  readonly connected: boolean;
}

export type CodingWorkbenchMutationKind =
  | "start"
  | "approval"
  | "stop"
  | "takeover"
  | "retry"
  | "pause"
  | "resume"
  | "follow-up"
  | "revert"
  | "inbox"
  | "research-revoke";

export interface CodingWorkbenchMutationState {
  readonly status: "idle" | "pending" | "error";
  readonly kind: CodingWorkbenchMutationKind | null;
  readonly requestId: string | null;
  readonly error: CodingWorkbenchClientError | null;
  /**
   * The run revision the failed action was attempted against. A later snapshot that moves past it
   * (a newer revision, or another run) supersedes the failure: the alert described a state that no
   * longer exists. A snapshot that merely repeats the revision proves nothing and keeps the alert.
   */
  readonly failedAgainst?: { readonly runId: string | null; readonly revision: number };
  /**
   * The person cancelled the pending Start: the mutation is idle again without having succeeded,
   * so nothing that reads "pending → idle" as success (clearing the composer draft) may act on it.
   */
  readonly cancelled?: true;
  /**
   * The person left the task while this Start was still in flight. Its late failure belongs to
   * the task that was left, so it must not alert on the task shown now; the server-side re-read
   * that follows a conflict still runs.
   */
  readonly leftTask?: true;
  /**
   * The run this window's own successful mutation was acknowledged with. It is the only proof that
   * a run belongs to this window: whichever run a re-read shows afterwards may be another window's.
   */
  readonly acknowledgedRunId?: string;
  /**
   * The server holds this pending start back until the person has said whether it may work without
   * the Windows sandbox, and why it would have to.
   */
  readonly unprotectedReason?: CodingWorkbenchUnprotectedReason;
  /**
   * A newer snapshot superseded this failed action: the mutation is idle again without having
   * succeeded. Like `cancelled`, it must never read as "pending → idle" success, and it keeps the
   * refused kind and code, so a window that never rendered the failure (the re-read came back
   * within the same render) still knows why its Start did not run (U-14).
   */
  readonly supersededFailure?: {
    readonly kind: CodingWorkbenchMutationKind | null;
    readonly code: string;
    readonly slotHold?: CodingWorkbenchSlotHold;
    readonly correlationId?: string;
  };
}

export function pendingCodingWorkbenchAdmission(
  mutation: CodingWorkbenchMutationState,
): string | undefined {
  return mutation.status === "pending" && (mutation.kind === "start" || mutation.kind === "retry")
    ? (mutation.requestId ?? undefined)
    : undefined;
}

export type CodingWorkbenchMcpSelectionPolicy =
  "pending" | NonNullable<CodingWorkbenchRuntimeReadiness["configuredMcpSelection"]>;

export interface CodingWorkbenchRuntimeState {
  readonly requestedMode: CodingWorkbenchMode;
  /**
   * The primary agent the next turn runs under (#3897). A built-in `offeredCodingWorkbenchAgents`
   * lists, or a custom primary agent where the server offers them (#3903 AC1): the reducer returns
   * it to the default whenever the offer narrows, and the server confirms a custom one against the
   * run's live listing.
   */
  readonly agent: CodingWorkbenchAgent;
  /**
   * The agents the server's last readiness read said its tool profile can honour. Kept across a
   * mode change (which empties `runtime` while the next read loads) so the agent switch does not
   * disappear and reappear; never widened by the browser.
   */
  readonly selectableAgents: readonly CodingWorkbenchBuiltInAgent[];
  /** The tool profile the server's last readiness read reported; null until one did (#4068 W12). */
  readonly toolProfile: CodingWorkbenchRuntimeToolProfile | null;
  /**
   * Whether the server's last readiness read said its runtime serves Pods (#4698 review); null until
   * one did. A mapped runtime can offer Knowledge alone.
   */
  readonly podTools: boolean | "knowledge" | null;
  /** The last readiness selection policy, kept while readiness is re-read. */
  readonly configuredMcpSelection: CodingWorkbenchMcpSelectionPolicy;
  /** The run whose identity this window already adopted, so later snapshots cannot undo a choice. */
  readonly identityAdoptedRunId: string | null;
  /**
   * What the server's last readiness read said the composed runtime can do with a prompt's inputs
   * (ADR-0137 D10): send a message while a turn runs, and attach referenced workspace files. Kept
   * across a mode change like `selectableAgents`, so the controls do not flicker while the next
   * read loads; never widened by the browser.
   */
  readonly promptInputs: CodingWorkbenchRuntimePromptInputs;
  readonly runtimePreference: CodingWorkbenchRuntimePreference;
  readonly selectedModelId: string | null;
  /** The selected model whose tool check the person requested in this window. */
  readonly checkingToolsFor: string | null;
  readonly reasoningEffort: ModelReasoningEffort | null;
  readonly profile: CodingWorkbenchResourceState<CodingWorkbenchCodexSubscriptionProfile>;
  readonly codexSetup: CodingWorkbenchResourceState<CodingWorkbenchCodexAuthSetupPlan>;
  readonly source: CodingWorkbenchResourceState<CodingWorkbenchSourceProjection>;
  readonly runtime: CodingWorkbenchResourceState<CodingWorkbenchRuntimeReadiness>;
  readonly workspace: CodingWorkbenchResourceState<CodingWorkbenchWorkspaceProjection>;
  readonly run: CodingWorkbenchResourceState<CodingWorkbenchRuntimeSnapshot>;
  /**
   * The run this window holds but does not show, because it belongs to no task on screen. Start is
   * still decided against it, so its reason must be too: without it a hidden run reads as one that
   * was never fetched (#4630).
   */
  readonly hiddenRun?: CodingWorkbenchRuntimeSnapshot | null;
  readonly stream: CodingWorkbenchResourceState<CodingWorkbenchStreamProjection>;
  /**
   * The run stream is still waiting for a free browser connection another Keiko tab holds. Set by
   * the capacity admission once the wait passes its threshold and cleared when the stream is
   * admitted; it only explains the wait and never changes what the run may do.
   */
  readonly streamCapacityWaiting: boolean;
  /** Another Keiko window holds connections while this stream waits (a hint, never required). */
  readonly streamCapacityHeldElsewhere: boolean;
  readonly mutation: CodingWorkbenchMutationState;
  /**
   * Whether the last completed source read admitted the model. A read that is merely in flight or
   * failed leaves it as it was, so a refused start is only ended by a confirmed change (U-46).
   */
  readonly confirmedSourceAdmitted: boolean;
  readonly events: readonly CodingWorkbenchRuntimeSseEvent[];
  readonly pairing: CodingWorkbenchPairingState;
  readonly canStart: boolean;
  readonly canRetry: boolean;
}

export type CodingWorkbenchResourceKey =
  "profile" | "codexSetup" | "source" | "runtime" | "workspace" | "run" | "stream";

export type CodingWorkbenchRuntimeStateAction =
  | { readonly kind: "select-mode"; readonly mode: CodingWorkbenchMode }
  | { readonly kind: "select-agent"; readonly agent: CodingWorkbenchAgent }
  | {
      readonly kind: "select-runtime-preference";
      readonly preference: CodingWorkbenchRuntimePreference;
    }
  | { readonly kind: "select-model"; readonly modelId: string | null }
  | { readonly kind: "tool-check-started"; readonly modelId: string }
  | { readonly kind: "select-reasoning-effort"; readonly effort: ModelReasoningEffort | null }
  | { readonly kind: "resource-loading"; readonly resource: CodingWorkbenchResourceKey }
  | { readonly kind: "profile-set"; readonly profile: CodingWorkbenchCodexSubscriptionProfile }
  | { readonly kind: "profile-empty" }
  | { readonly kind: "codex-setup-set"; readonly plan: CodingWorkbenchCodexAuthSetupPlan }
  | { readonly kind: "source-set"; readonly source: CodingWorkbenchSourceProjection }
  | { readonly kind: "runtime-set"; readonly readiness: CodingWorkbenchRuntimeReadiness }
  | {
      readonly kind: "workspace-set";
      readonly workspace: CodingWorkbenchWorkspaceProjection | null;
    }
  | {
      readonly kind: "run-set";
      readonly snapshot: CodingWorkbenchRuntimeSnapshot;
      readonly admissionRequestId?: string | undefined;
    }
  | { readonly kind: "stream-set"; readonly stream: CodingWorkbenchStreamProjection }
  | { readonly kind: "stream-reconnecting" }
  | {
      readonly kind: "stream-capacity-waiting";
      readonly waiting: boolean;
      readonly heldElsewhere?: boolean;
    }
  | {
      readonly kind: "resource-failed";
      readonly resource: CodingWorkbenchResourceKey;
      readonly status: "unavailable" | "error";
      readonly error: CodingWorkbenchClientError;
    }
  | {
      readonly kind: "mutation-start";
      readonly mutation: CodingWorkbenchMutationKind;
      readonly requestId: string;
    }
  | {
      /** The pending start asks the person; without a reason they have answered and it goes on. */
      readonly kind: "mutation-unprotected";
      readonly requestId: string;
      readonly reason?: CodingWorkbenchUnprotectedReason;
    }
  | { readonly kind: "mutation-complete"; readonly acknowledgedRunId?: string }
  | { readonly kind: "session-renewed" }
  | { readonly kind: "refusal-dismissed" }
  | { readonly kind: "pending-start-left" }
  | { readonly kind: "mutation-cancelled" }
  | {
      readonly kind: "mutation-failed";
      readonly error: CodingWorkbenchClientError;
      /** The attempt that failed; a failure of an attempt no longer shown is dropped. */
      readonly requestId?: string;
    }
  | { readonly kind: "events-received"; readonly events: readonly CodingWorkbenchRuntimeSseEvent[] }
  | { readonly kind: "events-reset" }
  | { readonly kind: "pairing-set"; readonly pairing: CodingWorkbenchPairingState };

const emptyResource = <T>(
  status: CodingWorkbenchResourceStatus = "idle",
): CodingWorkbenchResourceState<T> => ({ status, value: null, error: null });

/** What a runtime that reports nothing can do with a prompt's inputs: neither. */
export const NO_CODING_WORKBENCH_PROMPT_INPUTS: CodingWorkbenchRuntimePromptInputs = Object.freeze({
  delivery: false,
  references: false,
});

const IDLE_MUTATION: CodingWorkbenchMutationState = {
  status: "idle",
  kind: null,
  requestId: null,
  error: null,
};

function supersededMutation(failed: CodingWorkbenchMutationState): CodingWorkbenchMutationState {
  if (failed.error === null) return IDLE_MUTATION;
  const { code, slotHold, correlationId } = failed.error;
  return {
    ...IDLE_MUTATION,
    supersededFailure: {
      kind: failed.kind,
      code,
      ...(slotHold === undefined ? {} : { slotHold }),
      ...(correlationId === undefined ? {} : { correlationId }),
    },
  };
}

const CANCELLED_MUTATION: CodingWorkbenchMutationState = { ...IDLE_MUTATION, cancelled: true };

export function createInitialCodingWorkbenchRuntimeState(
  requestedMode: CodingWorkbenchMode = "supervised-coding",
  runtimePreference: CodingWorkbenchRuntimePreference = "managed-gateway",
): CodingWorkbenchRuntimeState {
  return {
    requestedMode,
    agent: DEFAULT_CODING_WORKBENCH_AGENT,
    selectableAgents: [DEFAULT_CODING_WORKBENCH_AGENT],
    toolProfile: null,
    podTools: null,
    configuredMcpSelection: "pending",
    identityAdoptedRunId: null,
    promptInputs: NO_CODING_WORKBENCH_PROMPT_INPUTS,
    runtimePreference,
    selectedModelId: null,
    checkingToolsFor: null,
    reasoningEffort: null,
    profile: emptyResource(),
    codexSetup: emptyResource(),
    source: emptyResource(),
    runtime: emptyResource(),
    workspace: emptyResource(),
    run: emptyResource(),
    stream: emptyResource(),
    streamCapacityWaiting: false,
    streamCapacityHeldElsewhere: false,
    mutation: IDLE_MUTATION,
    confirmedSourceAdmitted: false,
    events: [],
    pairing: "unknown",
    canStart: false,
    canRetry: false,
  };
}

function ready<T>(value: T): CodingWorkbenchResourceState<T> {
  return { status: "ready", value, error: null };
}

const STARTABLE_RUN_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "idle",
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
  // An interrupted run is over; its note informs and holds nothing back.
  "recovery-required",
]);

export const STREAMABLE_CODING_WORKBENCH_RUNTIME_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> =
  new Set(["starting", "ready", "running", "paused", "awaiting-approval", "stopping"]);

function isConcreteTerminalState(state: CodingWorkbenchRuntimeStateName): boolean {
  return state !== "idle" && STARTABLE_RUN_STATES.has(state);
}

function isConcreteTerminalRun(snapshot: CodingWorkbenchRuntimeSnapshot): boolean {
  return snapshot.runId !== undefined && isConcreteTerminalState(snapshot.state);
}

function isStreamableSnapshot(snapshot: CodingWorkbenchRuntimeSnapshot | null): boolean {
  return (
    snapshot?.runId !== undefined && STREAMABLE_CODING_WORKBENCH_RUNTIME_STATES.has(snapshot.state)
  );
}

function isUnboundIdle(snapshot: CodingWorkbenchRuntimeSnapshot): boolean {
  return snapshot.runId === undefined && snapshot.state === "idle";
}

function withoutStartupMemoryWait(
  snapshot: CodingWorkbenchRuntimeSnapshot,
): CodingWorkbenchRuntimeSnapshot {
  if (snapshot.startupMemoryWait === undefined) return snapshot;
  const { startupMemoryWait, ...run } = snapshot;
  return run;
}

function acceptStatusRead(
  state: CodingWorkbenchRuntimeState,
  { snapshot, admissionRequestId }: Extract<CodingWorkbenchRuntimeStateAction, { kind: "run-set" }>,
): CodingWorkbenchRuntimeState {
  if (admissionRequestId === undefined)
    return acceptSnapshot(state, withoutStartupMemoryWait(snapshot));
  if (admissionRequestId !== pendingCodingWorkbenchAdmission(state.mutation)) return state;
  if (state.mutation.kind !== "retry") return acceptSnapshot(state, snapshot);

  // Retry is run-addressed and can use another admission lane. Its status poll only updates the
  // wait on the local predecessor. The mutation response acknowledges the durable successor. The
  // read is over either way, so it must not leave the run "loading" behind a Retry that then fails.
  return settledRunRead(withRetryMemoryWait(state, snapshot));
}

function settledRunRead(state: CodingWorkbenchRuntimeState): CodingWorkbenchRuntimeState {
  return state.run.status === "loading" && state.run.value !== null
    ? { ...state, run: ready(state.run.value) }
    : state;
}

function withRetryMemoryWait(
  state: CodingWorkbenchRuntimeState,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): CodingWorkbenchRuntimeState {
  const predecessor = state.run.value;
  if (predecessor?.state !== "recovery-required") return state;
  const memoryWait = snapshot.startupMemoryWait;
  if (memoryWait === predecessor.startupMemoryWait) return state;
  const value =
    memoryWait === undefined
      ? withoutStartupMemoryWait(predecessor)
      : { ...predecessor, startupMemoryWait: memoryWait };
  return { ...state, run: { ...state.run, value } };
}

function shouldRetainTerminalRun(
  current: CodingWorkbenchRuntimeSnapshot,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): boolean {
  return isConcreteTerminalRun(current) && isUnboundIdle(snapshot);
}

function shouldIgnoreOlderSnapshot(
  current: CodingWorkbenchRuntimeSnapshot | null,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): boolean {
  return (
    current !== null && current.runId === snapshot.runId && current.revision > snapshot.revision
  );
}

function streamForSnapshot(
  state: CodingWorkbenchRuntimeState,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): CodingWorkbenchResourceState<CodingWorkbenchStreamProjection> {
  return !isStreamableSnapshot(snapshot) ? emptyResource() : state.stream;
}

function acceptStreamProjection(
  state: CodingWorkbenchRuntimeState,
  stream: CodingWorkbenchStreamProjection,
): CodingWorkbenchRuntimeState {
  const snapshot = state.run.value;
  if (snapshot === null || !isStreamableSnapshot(snapshot) || snapshot.runId !== stream.runId) {
    return { ...state, stream: emptyResource() };
  }
  return { ...state, stream: ready(stream) };
}

// The browser is reconnecting an interrupted source by itself: a polite status, not a failure. The
// last cursor stays so the next open resumes from it; `stream-set` on the open turns it ready again.
function markStreamReconnecting(state: CodingWorkbenchRuntimeState): CodingWorkbenchRuntimeState {
  const snapshot = state.run.value;
  if (snapshot === null || !isStreamableSnapshot(snapshot)) return state;
  const previous = state.stream.value;
  return {
    ...state,
    stream: {
      status: "loading",
      value:
        previous === null || previous.runId !== snapshot.runId
          ? null
          : { ...previous, connected: false },
      error: null,
    },
  };
}

function withoutMutationError(state: CodingWorkbenchRuntimeState): CodingWorkbenchRuntimeState {
  return state.mutation.status === "error"
    ? projectReadiness({ ...state, mutation: IDLE_MUTATION })
    : state;
}

// The error was raised against the run that is still live (not a finished one, not no run at all).
function failedAgainstLiveRun(state: CodingWorkbenchRuntimeState): boolean {
  const runId = state.mutation.failedAgainst?.runId;
  const run = state.run.value;
  return (
    runId !== undefined &&
    runId !== null &&
    run?.runId === runId &&
    !STARTABLE_RUN_STATES.has(run.state)
  );
}

const MODEL_UNAVAILABLE_ERROR_CODE = "CODING_RUNTIME_MODEL_UNAVAILABLE";

// A start refused because the selected model was not admitted belongs to that model: choosing
// another one ends it (U-46). Every other failure stays until its own cause is gone.
function withoutModelRefusal(state: CodingWorkbenchRuntimeState): CodingWorkbenchRuntimeState {
  return state.mutation.status === "error" &&
    state.mutation.error?.code === MODEL_UNAVAILABLE_ERROR_CODE
    ? { ...state, mutation: IDLE_MUTATION }
    : state;
}

function sourceAdmitsModel(source: CodingWorkbenchRuntimeState["source"]): boolean {
  return (
    source.status === "ready" &&
    source.value?.available === true &&
    source.value.verification === "verified"
  );
}

// U-46: the refusal ends when the read that follows reports the model as admitted where the one
// before did not, e.g. after the person activated it in Settings > Models. A read that merely
// repeats an admitted source proves nothing about the refusal and keeps it.
function withoutResolvedModelRefusal(
  state: CodingWorkbenchRuntimeState,
  admittedBefore: boolean,
): CodingWorkbenchRuntimeState {
  const admitted = sourceAdmitsModel(state.source);
  const settled = admitted && !admittedBefore ? withoutModelRefusal(state) : state;
  return { ...settled, confirmedSourceAdmitted: admitted };
}

function failedMutation(
  state: CodingWorkbenchRuntimeState,
  error: CodingWorkbenchClientError,
): CodingWorkbenchRuntimeState {
  return projectReadiness({
    ...state,
    mutation: {
      ...state.mutation,
      status: "error",
      error,
      failedAgainst: {
        runId: state.run.value?.runId ?? null,
        revision: state.run.value?.revision ?? 0,
      },
    },
  });
}

/** A condition of the runtime state that withholds Start; the window adds the ones it owns. */
export type CodingWorkbenchStartBlocker = Exclude<
  ClientCodingWorkbenchStartBlocker,
  // `run-recovery` is what earlier versions logged; an interrupted run holds nothing back any more.
  "location-unavailable" | "task-branch-moved" | "run-recovery" | "unclassified"
>;

/** Whether the selected model waits for its explicit tool-calling check. */
export function toolCheckOffered(state: CodingWorkbenchRuntimeState): boolean {
  return (
    state.runtimePreference === "managed-gateway" &&
    state.selectedModelId !== null &&
    state.source.value?.unavailableReason === "tool-calling-unverified"
  );
}

function pairingBlocker(state: CodingWorkbenchRuntimeState): CodingWorkbenchStartBlocker | null {
  // A confirmed unpaired browser cannot mutate the runtime: the server correctly refuses every
  // such request. Keep the draft editable, but do not present a Start or Retry action that is
  // guaranteed to fail authority resolution.
  if (state.pairing === "paired") return null;
  if (state.pairing === "failed") return "pairing-failed";
  return state.pairing === "unpaired" ? "unpaired" : "pairing-checking";
}

function unavailableSourceBlocker(reason: string | undefined): CodingWorkbenchStartBlocker {
  if (reason === "model-verification-pending") return "source-checking";
  return reason === "tool-calling-unverified" ? "source-unverified" : "source-unavailable";
}

// A read that settled as a failure checks nothing any more, whichever failure status it carries.
function readFailed(resource: CodingWorkbenchResourceState<unknown>): boolean {
  return resource.status === "error" || resource.status === "unavailable";
}

function sourceBlocker(state: CodingWorkbenchRuntimeState): CodingWorkbenchStartBlocker | null {
  if (readFailed(state.source)) return "source-read-failed";
  const source = state.source.value;
  if (state.source.status !== "ready" || source?.runtimePreference !== state.runtimePreference)
    return "source-checking";
  if (!source.available) return unavailableSourceBlocker(source.unavailableReason);
  // F-01: `available` is stored-config truth. A probe that ran and could not reach the gateway
  // contradicts it, so the source stops counting as ready — starting a run against a source the
  // product just failed to reach is the "green claim not backed by a probe" this closes. A source
  // nobody has probed stays startable and is labelled unverified instead: withholding the start
  // button on an absence of evidence would gate the whole product behind an optional check.
  return gatewayVerificationContradictsReadiness(source.verification) ? "source-unreachable" : null;
}

function workspaceBlocker(state: CodingWorkbenchRuntimeState): CodingWorkbenchStartBlocker | null {
  if (state.workspace.status === "empty") return "workspace-unbound";
  if (readFailed(state.workspace)) return "workspace-read-failed";
  const workspace = state.workspace.value;
  if (state.workspace.status !== "ready" || workspace === null || workspace.switching)
    return "workspace-checking";
  if (workspace.runHold !== undefined) return "workspace-held";
  return workspace.health === "healthy" ? null : "workspace-unhealthy";
}

function runtimeBlocker(state: CodingWorkbenchRuntimeState): CodingWorkbenchStartBlocker | null {
  if (readFailed(state.runtime)) return "runtime-read-failed";
  const runtime = state.runtime.value;
  if (state.runtime.status !== "ready" || runtime?.requestedMode !== state.requestedMode)
    return "runtime-checking";
  return runtime.runtimeAvailable ? null : "runtime-unavailable";
}

function runBlocker(state: CodingWorkbenchRuntimeState): CodingWorkbenchStartBlocker | null {
  if (readFailed(state.run)) return "run-read-failed";
  const run = state.run.value ?? state.hiddenRun ?? null;
  if (state.run.status !== "ready" || run === null) return "run-checking";
  if (STARTABLE_RUN_STATES.has(run.state)) return null;
  return run.state === "awaiting-approval" ? "run-decision" : "run-active";
}

// What a Start and a Retry need alike.
function sharedBlocker(state: CodingWorkbenchRuntimeState): CodingWorkbenchStartBlocker | null {
  if (state.mutation.status === "pending") return "action-pending";
  return (
    pairingBlocker(state) ??
    sourceBlocker(state) ??
    workspaceBlocker(state) ??
    runtimeBlocker(state)
  );
}

/**
 * The first condition that withholds Start, or null when a run can start (#4630). `canStart` is this
 * answer and the composer's sentence is chosen from it, so Start is never withheld for a condition
 * nobody names: a condition added here has no sentence until the composer's closed table gives it one.
 */
export function codingWorkbenchStartBlocker(
  state: CodingWorkbenchRuntimeState,
): CodingWorkbenchStartBlocker | null {
  const blocker = sharedBlocker(state) ?? runBlocker(state);
  if (blocker !== null) return blocker;
  return state.runtimePreference === "managed-gateway" && state.selectedModelId === null
    ? "model-selection"
    : null;
}

function projectReadiness(state: CodingWorkbenchRuntimeState): CodingWorkbenchRuntimeState {
  // The gateway can answer "pending" before the proof settles. Passive reads may follow that
  // check, but cannot start one or carry it over to another selection.
  const checking =
    state.checkingToolsFor === state.selectedModelId &&
    (state.source.status === "loading" ||
      state.source.value?.unavailableReason === "model-verification-pending");
  return {
    ...state,
    checkingToolsFor: checking ? state.checkingToolsFor : null,
    canStart: codingWorkbenchStartBlocker(state) === null,
    canRetry:
      sharedBlocker(state) === null &&
      state.run.status === "ready" &&
      state.run.value?.state === "recovery-required" &&
      // A run whose start selection cannot be read has nothing to inherit (#4698 review).
      state.run.value.retryUnavailable === undefined,
  };
}

function selectMode(
  state: CodingWorkbenchRuntimeState,
  mode: CodingWorkbenchMode,
): CodingWorkbenchRuntimeState {
  if (state.requestedMode === mode) return state;
  return projectReadiness({ ...state, requestedMode: mode, runtime: emptyResource() });
}

/**
 * The primary agents the browser may offer right now. Only the managed gateway runs OpenCode, whose
 * `plan` agent exists on the native tool profile; a Codex subscription run has no agent concept
 * and the server refuses `plan` for it, so it offers the default agent alone.
 */
export function offeredCodingWorkbenchAgents(
  state: Pick<CodingWorkbenchRuntimeState, "runtimePreference" | "selectableAgents">,
): readonly CodingWorkbenchBuiltInAgent[] {
  return state.runtimePreference === "managed-gateway"
    ? state.selectableAgents
    : [DEFAULT_CODING_WORKBENCH_AGENT];
}

/**
 * The prompt inputs the browser may offer right now. Only the managed gateway runs OpenCode, whose
 * native profile reads referenced files and takes a message while a turn runs; a Codex
 * subscription run has neither, and the server refuses both for it.
 */
export function offeredCodingWorkbenchPromptInputs(
  state: Pick<CodingWorkbenchRuntimeState, "runtimePreference" | "promptInputs">,
): CodingWorkbenchRuntimePromptInputs {
  return state.runtimePreference === "managed-gateway"
    ? state.promptInputs
    : NO_CODING_WORKBENCH_PROMPT_INPUTS;
}

/**
 * Whether the browser may offer Pods right now (#4698 review). Only the managed gateway runs
 * OpenCode, and its readiness says whether that runtime serves Pods; a Codex subscription run has
 * no Pod tools, and the server refuses a Pod for it. Null until readiness said.
 */
export function offeredCodingWorkbenchPodTools(
  state: Pick<CodingWorkbenchRuntimeState, "runtimePreference" | "podTools">,
): CodingWorkbenchRuntimeState["podTools"] {
  return state.runtimePreference === "managed-gateway" ? state.podTools : false;
}

function reportedPodTools(
  readiness: CodingWorkbenchRuntimeReadiness,
): CodingWorkbenchRuntimeState["podTools"] {
  if (readiness.podTools === true) return true;
  return readiness.runtimeAvailable && readiness.knowledgePodTools === true ? "knowledge" : false;
}

/** Configured MCP selection follows the managed runtime's advertised policy. */
export function offeredCodingWorkbenchMcpSelection(
  state: Pick<CodingWorkbenchRuntimeState, "runtimePreference" | "configuredMcpSelection">,
): CodingWorkbenchMcpSelectionPolicy {
  return state.runtimePreference === "managed-gateway" ? state.configuredMcpSelection : "implicit";
}

/**
 * Whether the browser may offer `agent` right now: a built-in the server lists, or a custom primary
 * agent (#3903 AC1) from a native run's listing. The Windows Plan offer grants only the built-in.
 */
export function isOfferedCodingWorkbenchAgent(
  state: Pick<
    CodingWorkbenchRuntimeState,
    "runtimePreference" | "selectableAgents" | "toolProfile"
  >,
  agent: CodingWorkbenchAgent,
): boolean {
  const offered = offeredCodingWorkbenchAgents(state);
  if (isCodingWorkbenchBuiltInAgent(agent)) return offered.includes(agent);
  return (
    state.toolProfile === "native" && isCodingWorkbenchAgent(agent) && offered.includes("plan")
  );
}

// The selection never outlives its offer: whatever narrows the offer returns it to the default.
function withOfferedAgent(state: CodingWorkbenchRuntimeState): CodingWorkbenchRuntimeState {
  return isOfferedCodingWorkbenchAgent(state, state.agent)
    ? state
    : { ...state, agent: DEFAULT_CODING_WORKBENCH_AGENT };
}

function liveRunOf(state: CodingWorkbenchRuntimeState): CodingWorkbenchRuntimeSnapshot | null {
  const run = state.run.value;
  return run?.runId !== undefined && !isConcreteTerminalState(run.state) ? run : null;
}

// A reloaded window adopts its live run's model and agent once (#4068 W12): a follow-up otherwise
// states the default agent and silently switches a `plan` run to the editing `build` agent. It waits
// for readiness when the snapshot arrives first, because an agent is adopted only while offered.
function withLiveRunIdentity(state: CodingWorkbenchRuntimeState): CodingWorkbenchRuntimeState {
  const run = liveRunOf(state);
  if (run?.agent === undefined || state.identityAdoptedRunId === run.runId) {
    return state;
  }
  if (!isOfferedCodingWorkbenchAgent(state, run.agent)) return state;
  return {
    ...state,
    agent: run.agent,
    identityAdoptedRunId: run.runId ?? null,
    ...(run.modelId !== undefined && state.runtimePreference === "managed-gateway"
      ? { selectedModelId: run.modelId }
      : {}),
  };
}

/**
 * What the Workbench may state as the model and agent right now (#4068 W12). A live run states its
 * own, `null` where the server did not report one, never the picker's: that selection describes the
 * next run. Without a live run the selection is all there is, and it says so.
 */
export function codingWorkbenchVisibleIdentity(state: CodingWorkbenchRuntimeState): {
  readonly source: "run" | "selection";
  readonly modelId: string | null;
  readonly agent: CodingWorkbenchAgent | null;
} {
  const run = liveRunOf(state);
  return run === null
    ? { source: "selection", modelId: state.selectedModelId, agent: state.agent }
    : { source: "run", modelId: run.modelId ?? null, agent: run.agent ?? null };
}

function selectAgent(
  state: CodingWorkbenchRuntimeState,
  agent: CodingWorkbenchAgent,
): CodingWorkbenchRuntimeState {
  if (state.agent === agent || !isOfferedCodingWorkbenchAgent(state, agent)) return state;
  return { ...state, agent };
}

function selectPreference(
  state: CodingWorkbenchRuntimeState,
  runtimePreference: CodingWorkbenchRuntimePreference,
): CodingWorkbenchRuntimeState {
  if (state.runtimePreference === runtimePreference) return state;
  return projectReadiness(
    withOfferedAgent({
      ...state,
      runtimePreference,
      selectedModelId: null,
      reasoningEffort: null,
      profile: emptyResource(),
      codexSetup: emptyResource(),
      source: emptyResource(),
      confirmedSourceAdmitted: false,
    }),
  );
}

function resourceLoading(
  state: CodingWorkbenchRuntimeState,
  resource: CodingWorkbenchResourceKey,
): CodingWorkbenchRuntimeState {
  if (resource === "run") {
    return projectReadiness({
      ...state,
      run: { status: "loading", value: state.run.value, error: null },
    });
  }
  return projectReadiness({ ...state, [resource]: emptyResource("loading") });
}

function resourceFailed(
  state: CodingWorkbenchRuntimeState,
  action: Extract<CodingWorkbenchRuntimeStateAction, { kind: "resource-failed" }>,
): CodingWorkbenchRuntimeState {
  if (action.resource === "stream" && !isStreamableSnapshot(state.run.value)) return state;
  if (action.resource === "run") {
    return projectReadiness({
      ...state,
      run: { status: action.status, value: state.run.value, error: action.error },
    });
  }
  return projectReadiness({
    ...state,
    [action.resource]: { status: action.status, value: null, error: action.error },
  });
}

function snapshotSupersedesFailure(
  mutation: CodingWorkbenchMutationState,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): boolean {
  const against = mutation.failedAgainst;
  if (mutation.status !== "error" || against === undefined || snapshot.runId === undefined) {
    return false;
  }
  return snapshot.runId !== against.runId || snapshot.revision > against.revision;
}

function acceptSnapshot(
  state: CodingWorkbenchRuntimeState,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): CodingWorkbenchRuntimeState {
  const current = state.run.value;
  if (current !== null && shouldRetainTerminalRun(current, snapshot)) {
    return projectReadiness({ ...state, run: ready(current), stream: emptyResource() });
  }
  if (shouldIgnoreOlderSnapshot(current, snapshot)) return state;
  const changedRun = current?.runId !== snapshot.runId;
  return projectReadiness(
    withLiveRunIdentity({
      ...state,
      run: ready(snapshot),
      stream: changedRun ? emptyResource() : streamForSnapshot(state, snapshot),
      ...(changedRun ? { events: [] } : {}),
      ...(snapshotSupersedesFailure(state.mutation, snapshot)
        ? { mutation: supersededMutation(state.mutation) }
        : {}),
    }),
  );
}

function terminalSnapshotFromEvents(
  current: CodingWorkbenchRuntimeSnapshot | null,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
): CodingWorkbenchRuntimeSnapshot | null {
  if (current?.runId === undefined) return null;
  let latest: Extract<CodingWorkbenchRuntimeSseEvent, { readonly kind: "status" }> | undefined;
  for (const event of events) {
    if (event.kind !== "status" || event.runId !== current.runId) continue;
    if (!isConcreteTerminalState(event.state) || event.revision < current.revision) continue;
    if (latest === undefined || event.revision >= latest.revision) latest = event;
  }
  if (latest === undefined) return null;
  return {
    ...current,
    state: latest.state,
    revision: latest.revision,
    updatedAt: latest.occurredAt,
    runId: latest.runId,
    failureCode: latest.failureCode,
    pendingPermission: undefined,
  };
}

function acceptEvents(
  state: CodingWorkbenchRuntimeState,
  incoming: readonly CodingWorkbenchRuntimeSseEvent[],
): CodingWorkbenchRuntimeState {
  const events = retainCodingWorkbenchRuntimeEvents(state.events, incoming);
  const terminal = terminalSnapshotFromEvents(state.run.value, incoming);
  return terminal === null
    ? { ...state, events }
    : projectReadiness({ ...state, run: ready(terminal), stream: emptyResource(), events });
}

type RuntimeActionHandlers = {
  readonly [Kind in CodingWorkbenchRuntimeStateAction["kind"]]: (
    state: CodingWorkbenchRuntimeState,
    action: Extract<CodingWorkbenchRuntimeStateAction, { readonly kind: Kind }>,
  ) => CodingWorkbenchRuntimeState;
};

const runtimeActionHandlers = {
  "select-mode": (state, action): CodingWorkbenchRuntimeState => selectMode(state, action.mode),
  "select-agent": (state, action): CodingWorkbenchRuntimeState => selectAgent(state, action.agent),
  "select-runtime-preference": (state, action): CodingWorkbenchRuntimeState =>
    selectPreference(state, action.preference),
  "select-model": (state, action): CodingWorkbenchRuntimeState =>
    projectReadiness(
      withoutModelRefusal({
        ...state,
        selectedModelId: action.modelId,
        reasoningEffort: null,
        confirmedSourceAdmitted: false,
      }),
    ),
  "tool-check-started": (state, action): CodingWorkbenchRuntimeState => ({
    ...state,
    checkingToolsFor: action.modelId,
  }),
  "select-reasoning-effort": (state, action): CodingWorkbenchRuntimeState => ({
    ...state,
    reasoningEffort: action.effort,
  }),
  "resource-loading": (state, action): CodingWorkbenchRuntimeState =>
    resourceLoading(state, action.resource),
  "resource-failed": (state, action): CodingWorkbenchRuntimeState => resourceFailed(state, action),
  "profile-set": (state, action): CodingWorkbenchRuntimeState => ({
    ...state,
    profile: ready(action.profile),
  }),
  "profile-empty": (state): CodingWorkbenchRuntimeState => ({
    ...state,
    profile: emptyResource("empty"),
  }),
  "codex-setup-set": (state, action): CodingWorkbenchRuntimeState => ({
    ...state,
    codexSetup: ready(action.plan),
  }),
  "source-set": (state, action): CodingWorkbenchRuntimeState =>
    action.source.runtimePreference !== state.runtimePreference
      ? state
      : projectReadiness(
          withoutResolvedModelRefusal(
            { ...state, source: ready(action.source) },
            state.confirmedSourceAdmitted,
          ),
        ),
  "runtime-set": (state, action): CodingWorkbenchRuntimeState =>
    projectReadiness(
      withLiveRunIdentity(
        withOfferedAgent({
          ...state,
          runtime: ready(action.readiness),
          selectableAgents: action.readiness.selectableAgents,
          toolProfile: action.readiness.toolProfile ?? null,
          podTools: reportedPodTools(action.readiness),
          configuredMcpSelection: action.readiness.runtimeAvailable
            ? (action.readiness.configuredMcpSelection ?? "implicit")
            : "pending",
          promptInputs: action.readiness.promptInputs ?? NO_CODING_WORKBENCH_PROMPT_INPUTS,
        }),
      ),
    ),
  "workspace-set": (state, action): CodingWorkbenchRuntimeState =>
    projectReadiness({
      ...state,
      workspace: action.workspace ? ready(action.workspace) : emptyResource("empty"),
    }),
  "run-set": acceptStatusRead,
  "stream-set": (state, action): CodingWorkbenchRuntimeState =>
    acceptStreamProjection(state, action.stream),
  "stream-reconnecting": (state): CodingWorkbenchRuntimeState => markStreamReconnecting(state),
  "stream-capacity-waiting": (state, action): CodingWorkbenchRuntimeState => {
    const heldElsewhere = action.waiting && action.heldElsewhere === true;
    return state.streamCapacityWaiting === action.waiting &&
      state.streamCapacityHeldElsewhere === heldElsewhere
      ? state
      : {
          ...state,
          streamCapacityWaiting: action.waiting,
          streamCapacityHeldElsewhere: heldElsewhere,
        };
  },
  "mutation-start": (state, action): CodingWorkbenchRuntimeState =>
    projectReadiness({
      ...state,
      run:
        state.run.value?.startupMemoryWait === undefined
          ? state.run
          : { ...state.run, value: withoutStartupMemoryWait(state.run.value) },
      mutation: {
        status: "pending",
        kind: action.mutation,
        requestId: action.requestId,
        error: null,
      },
    }),
  "mutation-unprotected": (state, action): CodingWorkbenchRuntimeState => {
    if (state.mutation.status !== "pending" || state.mutation.requestId !== action.requestId)
      return state;
    const { unprotectedReason: _answered, ...mutation } = state.mutation;
    return {
      ...state,
      mutation:
        action.reason === undefined ? mutation : { ...mutation, unprotectedReason: action.reason },
    };
  },
  "mutation-complete": (state, action): CodingWorkbenchRuntimeState =>
    projectReadiness({
      ...state,
      mutation:
        action.acknowledgedRunId === undefined
          ? IDLE_MUTATION
          : { ...IDLE_MUTATION, acknowledgedRunId: action.acknowledgedRunId },
    }),
  // A refusal belongs to the session it was given under; a new session shows the present instead.
  "session-renewed": (state): CodingWorkbenchRuntimeState => withoutMutationError(state),
  // Leaving a task ends the alert of its refused start, never the failure of a run that is still
  // live (a failed stop or approval): that failure still applies (U-42).
  "refusal-dismissed": (state): CodingWorkbenchRuntimeState =>
    failedAgainstLiveRun(state) ? state : withoutMutationError(state),
  // The person left the task whose Start is still in flight: the Start stays pending (a second one
  // is not allowed), but its late failure no longer alerts on the task shown now.
  "pending-start-left": (state): CodingWorkbenchRuntimeState =>
    state.mutation.status === "pending" && state.mutation.kind === "start"
      ? { ...state, mutation: { ...state.mutation, leftTask: true } }
      : state,
  "mutation-cancelled": (state): CodingWorkbenchRuntimeState =>
    projectReadiness({ ...state, mutation: CANCELLED_MUTATION }),
  "mutation-failed": (state, action): CodingWorkbenchRuntimeState => {
    if (action.requestId !== undefined && state.mutation.requestId !== action.requestId) {
      return state;
    }
    if (state.mutation.leftTask === true) {
      return projectReadiness({ ...state, mutation: CANCELLED_MUTATION });
    }
    return failedMutation(state, action.error);
  },
  "events-received": (state, action): CodingWorkbenchRuntimeState =>
    acceptEvents(state, action.events),
  "events-reset": (state): CodingWorkbenchRuntimeState => ({
    ...state,
    events: [],
    stream: emptyResource(),
  }),
  "pairing-set": (state, action): CodingWorkbenchRuntimeState =>
    state.pairing === action.pairing
      ? state
      : projectReadiness({ ...state, pairing: action.pairing }),
} satisfies RuntimeActionHandlers;

export function codingWorkbenchRuntimeReducer(
  state: CodingWorkbenchRuntimeState,
  action: CodingWorkbenchRuntimeStateAction,
): CodingWorkbenchRuntimeState {
  return runtimeActionHandlers[action.kind](state, action as never);
}
