import { searchesWithKeiko, type OpenCodeToolIsolation } from "./opencodeToolIsolation.js";
import { facadeFetchSource } from "./opencodePluginFacadeFetch.js";
import { opencodeRegistrationSet } from "@oscharko-dev/keiko-tool-catalog";
import type { ToolDescriptor } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  DEFAULT_SANDBOX_POLICY,
  GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS,
  GOVERNED_TOOL_SETTLEMENT_GRACE_MS,
} from "@oscharko-dev/keiko-contracts/runtime/tools";
import { isAbsolute } from "node:path";
import { correlationIdOrUnknown } from "../correlation.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import {
  describeError,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import type { CodingSafeActivitySignal } from "./codingSafeActivityProjection.js";
import { CODING_TOOL_MAX_BODY_BYTES } from "./codingToolIpc.js";
import { GOVERNED_TOOL_MODEL_CONTENT_SOURCE } from "./governedToolModelContent.js";
import {
  createGeneratedOpenCodeNativeContextPlugin,
  openCodeNativeContextFacts,
  nativeContextProfileFor,
  type OpenCodeNativeContextProfile,
} from "./opencodeNativeContext.js";
import {
  createGeneratedOpenCodeLaunchSecretsPlugin,
  OPENCODE_NATIVE_LAUNCH_SECRETS_PLUGIN_FILE,
} from "./opencodeNativeLaunchSecrets.js";
import { createGeneratedOpenCodeNativePolicyPlugin } from "./opencodeNativePolicyPlugin.js";
import {
  OPENCODE_PINNED_VERSION,
  isApprovedOpenCodeRuntimeVersion,
  openCodeRuntimeVersionPin,
} from "./opencodeRuntimeVersions.js";
import { OpenCodeV2HistoryError } from "./opencodeV2History.js";
import {
  OPEN_CODE_READINESS_TRANSPORT_CODES,
  readinessFailureFacts,
} from "./opencodeReadinessFailure.js";
import {
  DEFAULT_RUNTIME_MAX_DURATION_MINUTES,
  runtimeMaxDurationMs,
} from "./productionRuntimeWorkspaceAuthority.js";

import {
  createFixedOpenCodeConfig,
  type OpenCodeContextGeometry,
} from "./opencodeLaunchProfile.js";
import {
  createOpenCodeReconciler,
  isOpenCodeCompactionActivity,
  OPEN_CODE_EVENT_KINDS,
  type OpenCodeReconciliationEvent,
  type OpenCodeReconciliationPreparation,
  type OpenCodeReconciler,
} from "./opencodeReconciler.js";
import {
  OPENCODE_NATIVE_DELIVERY_PLUGIN_FILE,
  OPENCODE_NATIVE_DELIVERY_PLUGIN_ID,
} from "./opencodeNativeDeliveryTools.js";
import { outlastingPauseHold } from "./codingRunPauseHold.js";
import type { OpenCodeLiveControl } from "./opencodeProtocol.js";
import {
  OPENCODE_GOVERNED_ACTION_PERMISSION,
  OPENCODE_NATIVE_DELIVERY_TOOL_SOURCE_DEFINITIONS,
  OPENCODE_NATIVE_SEARCH_TOOL_SOURCE_DEFINITIONS,
  OPENCODE_TOOL_SOURCE_DEFINITIONS,
  openCodeVisibleToolNames,
  type OpenCodeToolProfile,
} from "./opencodeToolSchemas.js";

const DIGEST = /^[a-f0-9]{64}$/u;
const EVENT_ID = /^[A-Za-z0-9_-]{1,256}$/u;
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,251}$/u;
const MAX_HISTORY_EVENTS = 256;
const MAX_HISTORY_BYTES = 1024 * 1024;
const MAX_AGGREGATE_CHECKPOINTS = 256;
const MAX_RECENT_IDENTITIES = 2_048;
const MAX_HISTORY_CATCH_UP_ATTEMPTS = 4;
// A live stream that keeps failing is retried with exponential backoff and jitter inside a time
// budget, not three times back to back: a refused connection or a deterministic history error used
// to burn the whole budget in milliseconds (audit 2026-10, finding 15). The count is a hard backstop.
const MAX_STREAM_RECONNECTS = 16;
const RECONNECT_BASE_DELAY_MS = 250;
const RECONNECT_MAX_DELAY_MS = 8_000;
const RECONNECT_BUDGET_MS = 30_000;
// A stream that delivered a hint but dropped again within this window is "flapping": the hint
// proves nothing about a half-dead runtime, so it must not reset the reconnect pressure.
const TURN_POLL_BASE_MS = 250;
const TURN_POLL_MAX_MS = 2_000;

interface QuietTurnPolls {
  readonly generation: number;
  count: number;
}
const MIN_HEALTHY_STREAM_MS = 10_000;
const MAX_STREAM_FLAPS = 32;
const EVENTS_ENDED_MESSAGE = "opencode-events-ended";
const EVENTS_INVALID_MESSAGE = "opencode-events-invalid";
const HISTORY_INCOMPLETE_MESSAGE = "opencode-history-incomplete";
// The server-owned governed tool-bridge round-trip deadline (owner decision 2026-11-24: two minutes
// on a self-hosted setup); the generated client must outlive it by a margin, and a pause may hold the
// call before that deadline starts (#4698 R10), so the client also outlasts the longest hold.
export const OPEN_CODE_TOOL_BRIDGE_DEADLINE_MS = 120_000;
const OPEN_CODE_TOOL_CLIENT_TIMEOUT_MS = outlastingPauseHold(
  OPEN_CODE_TOOL_BRIDGE_DEADLINE_MS + 5_000,
);

const OPEN_CODE_READINESS_PHASES = [
  "target-attestation",
  "config-materialization",
  "endpoint",
  "authenticated-health",
  "authenticated-health-version",
  "unauthenticated-health",
  "openapi-digest",
  "policy-plugin",
  "mcp-readiness",
  "gateway-challenge",
  "tool-facade-challenge",
  "sse-history-reconciliation",
  "session-echo",
] as const;

const CODING_RUNTIME_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "process",
  owner: "keiko-server",
  causal: "correlation",
  releaseImpact: "patch",
} as const;

const OPEN_CODE_READINESS_PHASE_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: OPEN_CODE_READINESS_PHASES,
} as const;

// `required: false`, not `true`: `keikoStackFrames`/`causeChain` always return an array, empty
// when there is nothing to report (no stack, no cause) — the shared redaction pipeline
// (`log-redaction.ts`'s guarded-array hatch, matching `diagnostics-log.ts`'s documented
// `nonEmpty` contract for these exact field names) degrades that empty array to absent on every
// persisted line, same as every other operation that carries `frames`/`causeChain`. Declaring
// either field required here made the real file sink silently persist a line missing a
// registration-required field whenever the causing error had no capturable stack or `.cause`
// chain — the common case for a plain thrown error — without the write path ever catching it.
const OPEN_CODE_READINESS_FRAMES_FIELD = {
  type: "string-array",
  dataClass: "opaque-id",
  required: false,
  maxLength: 512,
  maxItems: 8,
} as const;

const OPEN_CODE_READINESS_CAUSE_CHAIN_FIELD = {
  type: "string-array",
  dataClass: "error-kind",
  required: false,
  maxLength: 128,
  maxItems: 5,
} as const;

const CODING_RUNTIME_READINESS_FAILED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_OPERATION_BASE,
  op: "coding-runtime.readiness.failed",
  emitter: "coding-runtime.opencodeRuntimeAdapter.startRuntime",
  fields: {
    phase: OPEN_CODE_READINESS_PHASE_FIELD,
    frames: OPEN_CODE_READINESS_FRAMES_FIELD,
    causeChain: OPEN_CODE_READINESS_CAUSE_CHAIN_FIELD,
    errorClass: { type: "string", dataClass: "error-kind", required: false, maxLength: 128 },
    transportCode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: OPEN_CODE_READINESS_TRANSPORT_CODES,
    },
    httpStatus: { type: "integer", dataClass: "count", required: false },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-readiness"],
  proofIds: ["coding-runtime.readiness.failed.emitted-line"],
});

const CODING_RUNTIME_READINESS_PHASE_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_OPERATION_BASE,
  op: "coding-runtime.readiness.phase",
  emitter: "coding-runtime.opencodeRuntimeAdapter.recordReadinessPhase",
  fields: {
    phase: OPEN_CODE_READINESS_PHASE_FIELD,
    planningMode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["conversation-text"],
    },
    configDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    // Configured V2 guidance, never a claim about provider receipt or model execution.
    nativeContextSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    nativeContextUtf8Bytes: { type: "integer", dataClass: "count", required: false },
    dependencyInstallPolicy: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["offline"],
    },
    contextWindowTokens: { type: "integer", dataClass: "count", required: false },
    maxInputTokens: { type: "integer", dataClass: "count", required: false },
    maxOutputTokens: { type: "integer", dataClass: "count", required: false },
    compactionAuto: { type: "boolean", dataClass: "closed-enum", required: false },
    compactionPrune: { type: "boolean", dataClass: "closed-enum", required: false },
    // Whether the native profile's configured provider model declares image input (#3897 S14); a
    // declaration, never a claim that an image was sent. Absent for the mapped profiles.
    imageInputDeclared: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["coding-runtime-readiness"],
  proofIds: ["coding-runtime.readiness.phase.emitted-line"],
});

const CODING_RUNTIME_COMPACTION_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_OPERATION_BASE,
  op: "coding-runtime.compaction",
  emitter: "coding-runtime.opencodeRuntimeAdapter.recordCompactionActivity",
  fields: {
    event: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["started", "tail-retained", "completed", "failed"],
    },
    compactionIdSha256: {
      type: "string",
      dataClass: "digest",
      required: true,
      maxLength: 64,
    },
    tailStartIdSha256: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    auto: { type: "boolean", dataClass: "closed-enum", required: false },
    overflow: { type: "boolean", dataClass: "closed-enum", required: false },
    retainedTail: { type: "boolean", dataClass: "closed-enum", required: false },
    compactionErrorKind: {
      type: "string",
      dataClass: "error-kind",
      required: false,
      maxLength: 64,
    },
    finishReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["content-filter", "error", "length", "unknown"],
    },
  },
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["coding-runtime-compaction"],
  proofIds: ["coding-runtime.compaction.emitted-line"],
});

// A turn the runtime ended itself, at a human's refusal of a question: it reports the interruption
// and leaves its session inactive, with or without an interrupted idle record. Written once when
// the adapter settles it, with how long the settlement took after the interruption was observed.
const CODING_RUNTIME_TURN_INTERRUPTED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_OPERATION_BASE,
  op: "coding-runtime.native-turn.interrupted",
  emitter: "coding-runtime.opencodeRuntimeAdapter.recordTurnInterrupted",
  fields: {
    settledAfterMs: { type: "integer", dataClass: "duration", required: true },
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-session-continuity"],
  proofIds: ["coding-runtime.native-turn.interrupted.emitted-line"],
});

/**
 * The generated plugin client's timeout for a tool the catalog settles at `settlementBudgetMs`. A
 * tool settled beyond the sandbox default (the verification tool, the four proposal tools that wait
 * for the operator's approval, the governed command, Git reads and the workspace scans) is admitted by the tool bridge one grace past its budget, and its
 * client outlives that deadline by another grace and a margin, so the sidecar always receives the
 * server's answer (the result, or the catalog's timeout) rather than producing one of its own. Every
 * other tool keeps the default above. The proposal tools' clients were sized to the approval wait
 * alone, behind a server that cut them off at 30 s (PR #3452, F44).
 */
export function openCodeToolClientTimeoutMs(settlementBudgetMs: number): number {
  return settlementBudgetMs > DEFAULT_SANDBOX_POLICY.defaultTimeoutMs
    ? outlastingPauseHold(settlementBudgetMs + 2 * GOVERNED_TOOL_SETTLEMENT_GRACE_MS + 5_000)
    : OPEN_CODE_TOOL_CLIENT_TIMEOUT_MS;
}
/**
 * Backstop for one submitted task's WHOLE agent loop (every model turn until the session is idle)
 * when the run supplies no ceiling: the default Authority Envelope duration. A minted run supplies
 * its own `budget.maxRuntimeMs` through `OpenCodeRuntimeAdapterPorts.maxTurnWaitMs`, so a
 * configured longer envelope (`KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES`) is never cut short by a
 * stale fixed turn wall (#3873). The envelope's own expiry stays the primary bound: it fails the
 * run's next delegation closed, and this deadline only settles a session that hangs without one.
 */
export const OPEN_CODE_MAX_TURN_WAIT_MS = runtimeMaxDurationMs(
  DEFAULT_RUNTIME_MAX_DURATION_MINUTES,
);

/** Ends a turn's wait after `waitMs` of active time; the returned function disarms it. */
function armTurnDeadline(
  waitMs: number,
  pausedMs: (() => number) | undefined,
  expire: () => void,
): () => void {
  const startedMs = performance.now();
  const pausedAtStartMs = pausedMs?.() ?? 0;
  let timer: ReturnType<typeof setTimeout>;
  const arm = (delayMs: number): void => {
    timer = setTimeout(() => {
      const creditMs = (pausedMs?.() ?? 0) - pausedAtStartMs;
      const remainingMs = waitMs + creditMs - (performance.now() - startedMs);
      // A pause since the timer was armed leaves a rest to wait for.
      if (creditMs > 0 && remainingMs > 0) arm(remainingMs);
      else expire();
    }, delayMs);
    timer.unref();
  };
  arm(waitMs);
  return () => {
    clearTimeout(timer);
  };
}

function boundedTurnWaitMs(value: number | undefined): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? value
    : OPEN_CODE_MAX_TURN_WAIT_MS;
}

export type OpenCodeGovernedSinkReceipt = "applied" | "duplicate";

/**
 * How a waited turn ended: `true` its session went idle with a successful verdict, `false` it
 * failed, was abandoned or ran out of time, and `"interrupted"` the runtime ended it at a human's
 * refusal (a dismissed question), which is neither a success nor a failure of the run's work.
 */
export type OpenCodeTurnOutcome = boolean | "interrupted";

export type OpenCodeSyncHint =
  | { readonly id: string; readonly requiresHistoryIdentity?: true }
  | { readonly requiresHistoryIdentity: false; readonly control?: OpenCodeLiveControl };

export type OpenCodeReadinessPhase = (typeof OPEN_CODE_READINESS_PHASES)[number];

/** The live state of a session, or "held" while its run still has work. */
type OpenCodeSessionHold = OpenCodeLiveControl["state"] | "held";

export interface OpenCodeAdapterFailure {
  readonly ok: false;
  readonly phase: OpenCodeReadinessPhase;
  readonly reason: "readiness-failed";
}

export interface OpenCodeAdapterReady {
  readonly ok: true;
  readonly endpoint: string;
  readonly sessionId: string;
  readonly configDigest: string;
}

export interface GeneratedOpenCodeBundle {
  readonly config: {
    readonly snapshot: false;
    readonly model: string;
    readonly agent: Readonly<Record<string, { readonly prompt: string }>>;
    readonly provider: Readonly<Record<string, unknown>>;
    readonly compaction: Readonly<Record<string, boolean | number>>;
    readonly tool_output: Readonly<{ readonly max_bytes: number; readonly max_lines: number }>;
    readonly tools: Readonly<Record<string, boolean>>;
    readonly permission: Readonly<Record<string, string>>;
  };
  readonly toolSources: Readonly<Record<string, string>>;
}

export interface OpenCodeReconnectPorts {
  readonly delay?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  readonly random?: (() => number) | undefined;
  readonly now?: (() => number) | undefined;
  readonly budgetMs?: number | undefined;
}

export interface OpenCodeRuntimeAdapterPorts {
  readonly activityLog?: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
  /** The run's envelope duration (`budget.maxRuntimeMs`); absent keeps the default backstop. */
  readonly maxTurnWaitMs?: number | undefined;
  /** The time the run has been paused so far; that time is not part of a turn's wait. */
  readonly turnPausedMs?: (() => number) | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /** Test seams for the monitor's reconnect backoff; production uses real timers and `Math.random`. */
  readonly reconnect?: OpenCodeReconnectPorts | undefined;
  readonly contextGeometry?: OpenCodeContextGeometry | undefined;
  readonly readiness: {
    readonly verifiedTarget: {
      readonly executable: string;
      readonly attestationDigest: string;
      /** The discovered runtime's approved upstream version; readiness must meet exactly it. */
      readonly version: string;
    };
    readonly configDigest: string;
    /** The guidance profile the composition materialized; its facts enter readiness evidence. */
    readonly nativeContextProfile?: OpenCodeNativeContextProfile | undefined;
    readonly verifyTargetAttestation: () => Promise<boolean>;
    readonly materialize: () => Promise<boolean>;
    readonly startupLine: () => Promise<string>;
    readonly health: (
      authorization: "basic" | "none",
    ) => Promise<{ readonly status: number; readonly version?: string }>;
    readonly openApiDigest: () => Promise<string>;
    /**
     * The native profile's governing plugins are active in the producer (#3897). Absent for a
     * profile whose configured rules govern on their own; a native run without it never readies.
     */
    readonly policyPluginActive?: (() => Promise<boolean>) | undefined;
    readonly mappedMcpReady?: (() => Promise<boolean>) | undefined;
    readonly gatewayChallenge: () => Promise<boolean>;
    readonly toolFacadeChallenge: () => Promise<boolean>;
    readonly subscribe: (signal: AbortSignal) => AsyncIterable<OpenCodeSyncHint>;
    readonly history: (
      checkpoints: Readonly<Record<string, number>>,
      signal: AbortSignal,
    ) => Promise<readonly OpenCodeReconciliationEvent[]>;
    readonly sessionEcho: () => Promise<string>;
    readonly takeSafeActivity?:
      ((identityKey: string) => CodingSafeActivitySignal | undefined) | undefined;
    /** Apply only after the reconciler commits, in producer order alongside tool settlements. */
    readonly commitShell?: ((identityKey: string) => void) | undefined;
    readonly clearSafeActivity?: (() => void) | undefined;
  };
  readonly governedSink: {
    readonly execute: (
      identityKey: string,
      event: OpenCodeReconciliationEvent,
    ) => Promise<OpenCodeGovernedSinkReceipt>;
  };
  readonly safeActivitySink?:
    | {
        readonly ingest: (signal: CodingSafeActivitySignal) => boolean;
        readonly recordDrops: (count: number) => void;
      }
    | undefined;
  readonly control: {
    /**
     * The liveness of the run's session tree as last read: `activity` the primary session is running,
     * `held` it is idle but a session it owns (a background subagent) is still running, `terminal`
     * nothing of the run is running. `held` keeps a success or an interruption open: the primary's
     * idleness is then not the end of the run's work. Absent information is no objection.
     */
    readonly status: (
      sessionId: string,
      signal: AbortSignal,
    ) => Promise<OpenCodeSessionHold | undefined>;
  };
  readonly safety: {
    readonly revokeAudiences: () => void;
    readonly abortGovernedActions: () => void;
    readonly wipeEphemeralState: () => void;
    readonly requireManagerReap: () => void;
  };
}

export interface OpenCodeRuntimeAdapter {
  readonly start: () => Promise<OpenCodeAdapterReady | OpenCodeAdapterFailure>;
  readonly reconcile: () => Promise<OpenCodeAdapterReady | OpenCodeAdapterFailure>;
  readonly monitor: (onFailure: () => void) => () => void;
  readonly close: () => Promise<void>;
  readonly armTurn: () => boolean;
  /**
   * Whether a submitted turn is still in flight: armed and not yet settled, failed or cancelled. A
   * message that joins the running turn (`steer` / `queue`) is only meaningful while this holds;
   * once the turn settled the run is being stopped, so a message sent then would reach a session
   * nothing tracks.
   */
  readonly turnInFlight: () => boolean;
  readonly cancelTurn: () => void;
  readonly waitForTerminal: (signal: AbortSignal) => Promise<OpenCodeTurnOutcome>;
  /**
   * Whether the armed turn's wait ended because its own deadline (the run's envelope duration) ran
   * out, rather than because the turn failed or its caller abandoned it. Reset when a turn is armed.
   */
  readonly turnWaitExpired?: () => boolean;
}

interface ReconciliationState {
  readonly checkpoints: Map<string, number>;
  readonly evidenceCheckpoints: Map<string, number>;
  readonly terminalCheckpoints: Map<string, number>;
  readonly terminalFailureCheckpoints: Map<string, number>;
  readonly terminalInterruptCheckpoints: Map<string, number>;
  readonly recent: Map<string, string>;
  readonly observedIds: Map<string, true>;
  readonly reconciler: OpenCodeReconciler;
  reconciliationTail: Promise<void>;
}

// eslint-disable-next-line max-lines-per-function -- owns one auditable stream/reconciliation controller.
export function createOpenCodeRuntimeAdapter(
  ports: OpenCodeRuntimeAdapterPorts,
): OpenCodeRuntimeAdapter {
  const state: ReconciliationState = {
    checkpoints: new Map(),
    evidenceCheckpoints: new Map(),
    terminalCheckpoints: new Map(),
    terminalFailureCheckpoints: new Map(),
    terminalInterruptCheckpoints: new Map(),
    recent: new Map(),
    observedIds: new Map(),
    reconciler: createOpenCodeReconciler(),
    reconciliationTail: Promise.resolve(),
  };
  const maxTurnWaitMs = boundedTurnWaitMs(ports.maxTurnWaitMs);
  let ready: OpenCodeAdapterReady | undefined;
  let cleanupRequested = false;
  let activeIterator: AsyncIterator<OpenCodeSyncHint> | undefined;
  let activeAbort: AbortController | undefined;
  let monitorTask: Promise<void> | undefined;
  let monitoring = false;
  let turnPollFailures = 0;
  // Status polls of the current turn generation that no live notification interrupted.
  let turnQuietPolls: QuietTurnPolls = { generation: -1, count: 0 };
  // Aborted when the monitor is disposed, so a reconnect backoff never outlives its monitor.
  let monitorStop = new AbortController();
  let closed = false;
  let turnGeneration = 0;
  let turnArmed = false;
  let turnActive = false;
  let turnStatusTerminal = false;
  let turnBaselineSequence: number | undefined;
  let turnSettledGeneration: number | undefined;
  let turnSettledOutcome: OpenCodeTurnOutcome | undefined;
  // The armed turn's wait ran out of its own deadline (not its caller's signal).
  let turnWaitExpired = false;
  // The runtime ended the armed turn's execution at a human's refusal: the history length it was
  // observed at (a verdict must come after it to count) and when.
  let turnInterrupt: { readonly atSequence: number; readonly atMs: number } | undefined;
  // The status port last reported the primary idle while an owned child session still runs.
  let treeHeld = false;
  const turnNotifications = new Set<() => void>();

  const fail = (phase: OpenCodeReadinessPhase): OpenCodeAdapterFailure => {
    if (!cleanupRequested) {
      cleanupRequested = true;
      runCleanup(ports.safety);
    }
    return { ok: false, phase, reason: "readiness-failed" };
  };

  const reconcile = async (): Promise<OpenCodeAdapterReady | OpenCodeAdapterFailure> => {
    if (ready === undefined) return fail("sse-history-reconciliation");
    try {
      const reconciled = await reconcileHistory(ports, state, new AbortController().signal);
      return reconciled ? ready : fail("sse-history-reconciliation");
    } catch (error) {
      recordReconcileFailure(ports, error);
      return fail("sse-history-reconciliation");
    }
  };

  return {
    start: async (): Promise<OpenCodeAdapterReady | OpenCodeAdapterFailure> => {
      const result = await startAdapter(ports, state, fail, openSubscription);
      if (result.ok) ready = result;
      return result;
    },
    reconcile,
    // eslint-disable-next-line max-lines-per-function -- monitor lifecycle stays in one auditable closure.
    monitor: (onFailure): (() => void) => {
      if (ready === undefined || closed) {
        onFailure();
        return (): void => undefined;
      }
      if (monitorTask === undefined) {
        monitoring = true;
        monitorStop = new AbortController();
        monitorTask = monitorLoop().finally(() => {
          monitorTask = undefined;
        });
      }
      return (): void => {
        monitoring = false;
        monitorStop.abort();
        cancelTurn();
        activeAbort?.abort();
      };

      async function monitorLoop(): Promise<void> {
        const health = new StreamHealth(ports.reconnect?.now ?? Date.now);
        while (isMonitoring()) {
          try {
            await observeNextHint();
            health.recordHint();
          } catch (error) {
            if (!isMonitoring()) return;
            await cancelSubscription();
            // A permanent refusal repeats on every read of the same history, so a reconnect can only
            // fail again: the run ends now with its true cause instead of after the reconnect budget.
            if (error instanceof OpenCodeV2HistoryError && error.permanent) {
              recordMonitorReconnect(ports, {
                attempt: 0,
                outcome: "non-retryable",
                delayMs: 0,
                failingForMs: 0,
                cause: error,
              });
              onFailure();
              return;
            }
            if (!(await backOff(ports, monitorStop.signal, health.recordDrop(), error))) {
              onFailure();
              return;
            }
          }
        }
      }

      async function observeNextHint(): Promise<void> {
        const { hint, signal } = await nextHint();
        if (!(await reconcileHint(ports, state, hint, signal))) {
          throw new Error(HISTORY_INCOMPLETE_MESSAGE);
        }
        observeControl("control" in hint ? hint.control : undefined);
      }

      async function nextHint(): Promise<{
        readonly hint: OpenCodeSyncHint;
        readonly signal: AbortSignal | undefined;
      }> {
        if (activeIterator === undefined) return openSubscription();
        const next = await activeIterator.next();
        if (next.done || !validHint(next.value)) throw new Error(EVENTS_ENDED_MESSAGE);
        return { hint: next.value, signal: activeAbort?.signal };
      }

      function isMonitoring(): boolean {
        return monitoring && !closed;
      }
    },
    close: async (): Promise<void> => {
      closed = true;
      monitoring = false;
      monitorStop.abort();
      cancelTurn();
      await cancelSubscription();
      await monitorTask;
    },
    armTurn: (): boolean => {
      if (closed || ready === undefined || turnArmed) return false;
      const baselineSequence = state.checkpoints.get(ready.sessionId);
      if (baselineSequence === undefined) return false;
      turnGeneration += 1;
      turnArmed = true;
      turnActive = false;
      turnStatusTerminal = false;
      turnInterrupt = undefined;
      treeHeld = false;
      turnBaselineSequence = baselineSequence;
      turnSettledGeneration = undefined;
      turnSettledOutcome = undefined;
      turnWaitExpired = false;
      return true;
    },
    turnInFlight: (): boolean => turnArmed && !closed,
    cancelTurn,
    waitForTerminal,
    turnWaitExpired: (): boolean => turnWaitExpired,
  };

  function cancelTurn(): void {
    turnGeneration += 1;
    turnArmed = false;
    turnActive = false;
    turnStatusTerminal = false;
    turnInterrupt = undefined;
    treeHeld = false;
    turnBaselineSequence = undefined;
    turnSettledGeneration = undefined;
    turnSettledOutcome = undefined;
    notifyTurn();
  }

  function settleTurn(generation: number, outcome: OpenCodeTurnOutcome): void {
    if (outcome === "interrupted")
      recordTurnInterrupted(
        ports,
        turnInterrupt === undefined ? 0 : Date.now() - turnInterrupt.atMs,
      );
    turnArmed = false;
    turnActive = false;
    turnStatusTerminal = false;
    turnInterrupt = undefined;
    treeHeld = false;
    turnBaselineSequence = undefined;
    turnSettledGeneration = generation;
    turnSettledOutcome = outcome;
    notifyTurn();
  }

  function observeControl(control: OpenCodeLiveControl | undefined): void {
    if (control === undefined) return;
    if (ready !== undefined && control.sessionId !== ready.sessionId) return;
    if (!turnArmed) return;
    if (control.state === "interrupted") {
      observeInterruption(control.sessionId);
      return;
    }
    const changed =
      control.state === "activity" ? !turnActive || turnStatusTerminal : !turnStatusTerminal;
    if (control.state === "activity") {
      turnActive = true;
      turnStatusTerminal = false;
      treeHeld = false;
      // The execution runs again: an interruption it suffered earlier no longer ends the turn.
      turnInterrupt = undefined;
    } else {
      turnStatusTerminal = true;
    }
    if (changed) notifyTurn();
  }

  // Only an execution this turn was seen running can be interrupted: an interruption that reaches
  // the adapter after the turn it replaced ended says nothing about this one. The history is
  // reconciled before a hint is observed, so a verdict recorded after this point is a later one.
  function observeInterruption(sessionId: string): void {
    if (!turnActive || turnInterrupt !== undefined) return;
    turnInterrupt = { atSequence: state.checkpoints.get(sessionId) ?? -1, atMs: Date.now() };
    turnStatusTerminal = true;
    notifyTurn();
  }

  // What the status port read: `held` is an idle primary with an owned child still running, which
  // keeps a success or an interruption open without saying anything about the primary's execution.
  function observeStatus(
    sessionId: string,
    status: OpenCodeLiveControl["state"] | "held" | undefined,
  ): void {
    if (status === undefined) return;
    if (!turnArmed) return;
    treeHeld = status === "held";
    observeControl({ sessionId, state: status === "held" ? "terminal" : status });
  }

  function notifyTurn(): void {
    for (const notify of turnNotifications) notify();
    turnNotifications.clear();
  }

  async function awaitTerminalBounded(
    generation: number,
    callerSignal: AbortSignal,
    sessionId: string,
  ): Promise<OpenCodeTurnOutcome> {
    const deadline = new AbortController();
    const stopTimer = armTurnDeadline(maxTurnWaitMs, ports.turnPausedMs, () => {
      deadline.abort();
    });
    const signal = AbortSignal.any([callerSignal, deadline.signal]);
    try {
      const outcome = await awaitTurnTerminal(generation, signal, sessionId);
      if (outcome === false && deadline.signal.aborted && !callerSignal.aborted) {
        turnWaitExpired = true;
      }
      return outcome;
    } finally {
      stopTimer();
    }
  }

  function waitForTerminalPreflightBlocked(callerSignal: AbortSignal): boolean {
    return !turnArmed || ready === undefined || closed || callerSignal.aborted;
  }

  /** Active/terminal, caller, deadline, stop, and polling gates fail independently. */
  async function waitForTerminal(callerSignal: AbortSignal): Promise<OpenCodeTurnOutcome> {
    const generation = turnGeneration;
    if (turnSettled(generation) && !callerSignal.aborted) return turnSettledOutcome ?? false;
    // KEIKO-0240 + #3099 P2: settle the turn (as failed) on EVERY unsettled exit — including
    // the outer early-return path when the caller signal is already aborted, when the adapter
    // is closed, or when armTurn was never called. `awaitTurnTerminal`'s finally cannot cover
    // those cases because they return before we enter the poll loop. This outer try/finally
    // covers both.
    try {
      if (waitForTerminalPreflightBlocked(callerSignal) || ready === undefined) return false;
      return await awaitTerminalBounded(generation, callerSignal, ready.sessionId);
    } finally {
      if (generation === turnGeneration && turnArmed && turnSettledGeneration !== generation) {
        settleTurn(generation, false);
      }
    }
  }

  async function awaitTurnTerminal(
    generation: number,
    signal: AbortSignal,
    sessionId: string,
  ): Promise<OpenCodeTurnOutcome> {
    try {
      while (turnCurrent(generation, signal)) {
        const outcome = await pollTurnOnce(generation, signal, sessionId);
        if (outcome !== undefined) return outcome;
        await waitForTurnChange(signal, generation); // NOSONAR typescript:S9382 -- one poll per turn change, in order
      }
      return turnSettled(generation) ? (turnSettledOutcome ?? false) : false;
    } finally {
      // KEIKO-0240: every exit from this function that has not settled the current generation
      // leaves `turnArmed = true`, which locks armTurn() closed forever on this adapter instance
      // — every subsequent turn silently no-ops. Settle the turn as failed on any unsettled exit
      // (deadline, caller abort, or a pollTurnOnce catch that returned false), so armTurn() can
      // succeed again on the next turn.
      if (generation === turnGeneration && turnArmed && turnSettledGeneration !== generation) {
        settleTurn(generation, false);
      }
    }
  }

  /**
   * Returns the settled wait outcome, or undefined when polling must continue. A live hint can say
   * the turn is over while the run's tree is not (a background subagent keeps working after its
   * parent went idle), so a success or an interruption settles only after a fresh read of the
   * tree's status; a failure ends the run whatever else is running, because settling it reaps the
   * tree.
   */
  async function pollTurnOnce(
    generation: number,
    signal: AbortSignal,
    sessionId: string,
  ): Promise<OpenCodeTurnOutcome | undefined> {
    try {
      if (turnOutcome(generation, signal) === false) return settleIfCompleted(generation, signal);
      const status = await ports.control.status(sessionId, signal);
      if (!turnCurrent(generation, signal)) return undefined;
      observeStatus(sessionId, status);
      // A failure can become durable after the live interruption's first history read.
      // Settle an interruption only against a complete read, in either report order.
      const verdict = turnOutcome(generation, signal);
      if (requiresFinalHistory(verdict, status)) {
        if (!(await reconcileHistory(ports, state, signal)))
          throw new Error(HISTORY_INCOMPLETE_MESSAGE);
      }
      turnPollFailures = 0;
      return observedTurnOutcome(generation, signal);
    } catch (error) {
      if (!turnCurrent(generation, signal)) return false;
      turnPollFailures += 1;
      // Bounded: one line per doubling of the failure streak, never one per poll.
      if ((turnPollFailures & (turnPollFailures - 1)) === 0) {
        recordTurnPollFailure(ports, turnPollFailures, error);
      }
      return undefined;
    }
  }

  function requiresFinalHistory(
    verdict: OpenCodeTurnOutcome | undefined,
    status: OpenCodeLiveControl["state"] | "held" | undefined,
  ): boolean {
    if (verdict !== undefined) return verdict === "interrupted";
    return status === "terminal" || status === "held";
  }

  // While the live stream is healthy its hints wake the wait, so the status poll is only a
  // safety net and backs off; without a healthy stream the poll is the only signal.
  function turnPollDelayMs(quietPolls: number): number {
    if (!monitoring || closed || activeIterator === undefined) return TURN_POLL_BASE_MS;
    return Math.min(TURN_POLL_MAX_MS, TURN_POLL_BASE_MS * 2 ** Math.min(quietPolls, 3));
  }

  function settleIfCompleted(
    generation: number,
    signal: AbortSignal,
  ): OpenCodeTurnOutcome | undefined {
    const outcome = turnOutcome(generation, signal);
    if (outcome === undefined) return undefined;
    settleTurn(generation, outcome);
    return outcome;
  }

  function observedTurnOutcome(
    generation: number,
    signal: AbortSignal,
  ): OpenCodeTurnOutcome | undefined {
    const settled = settleIfCompleted(generation, signal);
    if (settled !== undefined) return settled;
    return turnSettled(generation) ? (turnSettledOutcome ?? false) : undefined;
  }

  function turnCurrent(generation: number, signal: AbortSignal): boolean {
    return turnArmed && !closed && !signal.aborted && generation === turnGeneration;
  }

  function turnSettled(generation: number): boolean {
    return !closed && generation === turnGeneration && generation === turnSettledGeneration;
  }

  function turnOutcome(generation: number, signal: AbortSignal): OpenCodeTurnOutcome | undefined {
    if (!turnCurrent(generation, signal)) return undefined;
    if (!turnStatusTerminal) return undefined;
    if (ready === undefined || turnBaselineSequence === undefined) return undefined;
    const verdict = causalHistoryOutcome(ready.sessionId, turnBaselineSequence);
    const outcome = verdict ?? (turnInterrupt === undefined ? undefined : "interrupted");
    // A failure ends the run whatever else runs, because settling it reaps the tree; a success or an
    // interruption waits until nothing the run owns is running.
    return treeHeld && outcome !== false ? undefined : outcome;
  }

  function causalHistoryOutcome(
    sessionId: string,
    baselineSequence: number,
  ): OpenCodeTurnOutcome | undefined {
    const evidenceSequence = state.evidenceCheckpoints.get(sessionId);
    if (evidenceSequence === undefined || evidenceSequence <= baselineSequence) return undefined;
    // A live interruption can race either side of the idle record. It cannot erase a genuine
    // failure of this turn. Only a later success can supersede an interruption.
    function checkpoint(sequences: ReadonlyMap<string, number>): number {
      return sequences.get(sessionId) ?? -1;
    }
    const failureSequence = checkpoint(state.terminalFailureCheckpoints);
    if (failureSequence > baselineSequence) return false;
    const interrupted = checkpoint(state.terminalInterruptCheckpoints);
    const terminal = checkpoint(state.terminalCheckpoints);
    if (terminal > Math.max(baselineSequence, interrupted, turnInterrupt?.atSequence ?? -1))
      return true;
    return interrupted > baselineSequence ? "interrupted" : undefined;
  }

  // The backoff counts the generation's quiet polls: a notification (or abort) that ends a wait
  // resets it, a wait the poll delay ended extends it. A new turn generation starts at zero.
  function quietTurnPolls(generation: number): QuietTurnPolls {
    if (turnQuietPolls.generation !== generation) turnQuietPolls = { generation, count: 0 };
    return turnQuietPolls;
  }

  function waitForTurnChange(signal: AbortSignal, generation: number): Promise<void> {
    const quiet = quietTurnPolls(generation);
    return new Promise((resolve) => {
      let timedOut = false;
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        turnNotifications.delete(done);
        quiet.count = timedOut ? quiet.count + 1 : 0;
        resolve();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        done();
      }, turnPollDelayMs(quiet.count));
      timer.unref();
      signal.addEventListener("abort", done, { once: true });
      if (generation !== turnGeneration || closed) done();
      else turnNotifications.add(done);
    });
  }

  async function openSubscription(): Promise<{
    readonly hint: OpenCodeSyncHint;
    readonly signal: AbortSignal;
  }> {
    if (closed) throw new Error("opencode-adapter-closed");
    if (activeIterator !== undefined) await cancelSubscription();
    activeAbort = new AbortController();
    activeIterator = ports.readiness.subscribe(activeAbort.signal)[Symbol.asyncIterator]();
    const first = await activeIterator.next();
    if (first.done || !validHint(first.value)) {
      await cancelSubscription();
      throw new Error(EVENTS_INVALID_MESSAGE);
    }
    return { hint: first.value, signal: activeAbort.signal };
  }

  async function cancelSubscription(): Promise<void> {
    const iterator = activeIterator;
    activeIterator = undefined;
    activeAbort?.abort();
    activeAbort = undefined;
    try {
      await iterator?.return?.();
    } catch {
      // Cancellation is a terminal control operation; transport errors do not reopen the stream.
    }
  }
}

// eslint-disable-next-line complexity, max-lines-per-function -- ordered readiness gates remain explicit for audit.
async function startAdapter(
  ports: OpenCodeRuntimeAdapterPorts,
  state: ReconciliationState,
  fail: (phase: OpenCodeReadinessPhase) => OpenCodeAdapterFailure,
  openSubscription: () => Promise<{
    readonly hint: OpenCodeSyncHint;
    readonly signal: AbortSignal;
  }>,
): Promise<OpenCodeAdapterReady | OpenCodeAdapterFailure> {
  const { readiness } = ports;
  const tracker = { phase: recordReadinessPhase(ports, "target-attestation") };
  try {
    if (!validTarget(readiness) || !(await readiness.verifyTargetAttestation())) {
      return fail("target-attestation");
    }
    tracker.phase = recordReadinessPhase(ports, "config-materialization");
    if (!(await readiness.materialize())) {
      return fail("config-materialization");
    }
    tracker.phase = recordReadinessPhase(ports, "endpoint");
    const endpoint = parseStartupEndpoint(await readiness.startupLine());
    if (endpoint === undefined) return fail("endpoint");
    const protocolFailure = await verifyServiceProtocol(ports, tracker);
    if (protocolFailure !== undefined) return fail(protocolFailure);
    tracker.phase = recordReadinessPhase(ports, "sse-history-reconciliation");
    const firstHint = await openSubscription();
    tracker.phase = recordReadinessPhase(ports, "session-echo");
    const sessionId = await readiness.sessionEcho();
    if (!SESSION_ID.test(sessionId)) return fail("session-echo");
    tracker.phase = recordReadinessPhase(ports, "sse-history-reconciliation");
    if (!(await reconcileHint(ports, state, firstHint.hint, firstHint.signal))) {
      return fail("sse-history-reconciliation");
    }
    if (!state.checkpoints.has(sessionId)) return fail("session-echo");
    if (readiness.mappedMcpReady !== undefined) {
      tracker.phase = recordReadinessPhase(ports, "mcp-readiness");
      if (!(await readiness.mappedMcpReady())) return fail("mcp-readiness");
    }
    tracker.phase = recordReadinessPhase(ports, "gateway-challenge");
    if (!(await readiness.gatewayChallenge())) return fail("gateway-challenge");
    tracker.phase = recordReadinessPhase(ports, "tool-facade-challenge");
    if (!(await readiness.toolFacadeChallenge())) return fail("tool-facade-challenge");
    tracker.phase = recordReadinessPhase(ports, "sse-history-reconciliation");
    if (!(await reconcileHistory(ports, state, firstHint.signal))) {
      return fail("sse-history-reconciliation");
    }
    return { ok: true, endpoint, sessionId, configDigest: readiness.configDigest };
  } catch (error) {
    (ports.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        CODING_RUNTIME_READINESS_FAILED_OPERATION,
        {
          level: "error",
          correlationId: correlationIdOrUnknown(ports.correlationId),
          errorKind: "internal",
        },
        {
          phase: tracker.phase,
          frames: keikoStackFrames(error),
          causeChain: causeChain(error),
          ...readinessFailureFacts(error),
        },
      ),
    );
    return fail(tracker.phase);
  }
}

/**
 * The attested service's protocol identity, in order: authenticated health at the verified
 * version, the unauthenticated refusal, the projected protocol digest and, where the profile depends
 * on them, the governing plugins. Returns the failing phase, or undefined when all hold.
 */
async function verifyServiceProtocol(
  ports: OpenCodeRuntimeAdapterPorts,
  tracker: { phase: OpenCodeReadinessPhase },
): Promise<OpenCodeReadinessPhase | undefined> {
  const { readiness } = ports;
  tracker.phase = recordReadinessPhase(ports, "authenticated-health");
  const authenticated = await readiness.health("basic");
  if (authenticated.status !== 200) return "authenticated-health";
  if (authenticated.version !== readiness.verifiedTarget.version)
    return "authenticated-health-version";
  tracker.phase = recordReadinessPhase(ports, "unauthenticated-health");
  if ((await readiness.health("none")).status !== 401) return "unauthenticated-health";
  tracker.phase = recordReadinessPhase(ports, "openapi-digest");
  if ((await readiness.openApiDigest()) !== readiness.verifiedTarget.attestationDigest)
    return "openapi-digest";
  if (readiness.policyPluginActive === undefined) return undefined;
  tracker.phase = recordReadinessPhase(ports, "policy-plugin");
  return (await readiness.policyPluginActive()) ? undefined : "policy-plugin";
}

function recordReadinessPhase(
  ports: OpenCodeRuntimeAdapterPorts,
  phase: OpenCodeReadinessPhase,
): OpenCodeReadinessPhase {
  (ports.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_READINESS_PHASE_OPERATION,
      { level: "info", correlationId: correlationIdOrUnknown(ports.correlationId) },
      {
        phase,
        ...(phase === "config-materialization"
          ? {
              dependencyInstallPolicy: "offline",
              planningMode: "conversation-text",
              configDigest: ports.readiness.configDigest,
              ...(ports.readiness.nativeContextProfile === undefined
                ? {}
                : openCodeNativeContextFacts(ports.readiness.nativeContextProfile)),
              ...(ports.contextGeometry === undefined
                ? {}
                : {
                    contextWindowTokens: ports.contextGeometry.contextWindowTokens,
                    maxInputTokens: ports.contextGeometry.maxInputTokens,
                    maxOutputTokens: ports.contextGeometry.maxOutputTokens,
                    compactionAuto: true,
                    compactionPrune: true,
                    ...(ports.readiness.nativeContextProfile?.startsWith("native") === true
                      ? { imageInputDeclared: ports.contextGeometry.imageInput === true }
                      : {}),
                  }),
            }
          : {}),
      },
    ),
  );
  return phase;
}

function validTarget(readiness: OpenCodeRuntimeAdapterPorts["readiness"]): boolean {
  return (
    isAbsolute(readiness.verifiedTarget.executable) &&
    DIGEST.test(readiness.verifiedTarget.attestationDigest) &&
    isApprovedOpenCodeRuntimeVersion(readiness.verifiedTarget.version) &&
    DIGEST.test(readiness.configDigest)
  );
}

function parseStartupEndpoint(line: string): string | undefined {
  const match = /^server listening on http:\/\/127\.0\.0\.1:([1-9]\d{0,4})(?:\r?\n)?$/u.exec(line);
  const port = Number(match?.[1]);
  return Number.isSafeInteger(port) && port <= 65_535
    ? `http://127.0.0.1:${String(port)}`
    : undefined;
}

async function reconcileHistory(
  ports: OpenCodeRuntimeAdapterPorts,
  state: ReconciliationState,
  signal: AbortSignal,
): Promise<boolean> {
  let release: (() => void) | undefined;
  const predecessor = state.reconciliationTail;
  state.reconciliationTail = new Promise((resolve) => {
    release = resolve;
  });
  await predecessor;
  try {
    if (signal.aborted) return false;
    const planned = await historyPlan(ports, state, signal);
    if (planned === undefined) return false;
    const prepared = state.reconciler.prepare(planned.events);
    if (!prepared.ok) return false;
    await applyHistoryPlan(ports, state, planned, prepared);
    return true;
  } finally {
    ports.readiness.clearSafeActivity?.();
    release?.();
  }
}

async function historyPlan(
  ports: OpenCodeRuntimeAdapterPorts,
  state: ReconciliationState,
  signal: AbortSignal,
): Promise<ReturnType<typeof planHistory>> {
  const events = await ports.readiness.history(checkpointSnapshot(state), signal);
  return planHistory(events, state);
}

async function reconcileThroughHint(
  ports: OpenCodeRuntimeAdapterPorts,
  state: ReconciliationState,
  hintId: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const activeSignal = signal ?? new AbortController().signal;
  for (let attempt = 0; attempt < MAX_HISTORY_CATCH_UP_ATTEMPTS; attempt += 1) {
    if (!(await reconcileHistory(ports, state, activeSignal))) return false;
    if (state.observedIds.has(hintId)) return true;
  }
  return false;
}

async function reconcileHint(
  ports: OpenCodeRuntimeAdapterPorts,
  state: ReconciliationState,
  hint: OpenCodeSyncHint,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const activeSignal = signal ?? new AbortController().signal;
  return hint.requiresHistoryIdentity === false
    ? reconcileHistory(ports, state, activeSignal)
    : reconcileThroughHint(ports, state, hint.id, activeSignal);
}

async function applyHistoryPlan(
  ports: OpenCodeRuntimeAdapterPorts,
  state: ReconciliationState,
  planned: NonNullable<ReturnType<typeof planHistory>>,
  prepared: Extract<OpenCodeReconciliationPreparation, { readonly ok: true }>,
): Promise<void> {
  for (const event of prepared.projections) {
    const identity = eventIdentity(event);
    const receipt: unknown = await ports.governedSink.execute(identity, event); // NOSONAR typescript:S9382 -- receipts settle in projection order
    if (receipt !== "applied" && receipt !== "duplicate") throw new Error("sink-receipt-invalid");
  }
  if (!prepared.commit()) throw new Error("reconciler-commit-conflict");
  // Successful sink receipts make these projections safe to evict; undelivered critical events
  // still retain the bounded staging protection. Checkpoints and recent replay identities remain.
  state.reconciler.acknowledge(prepared.projections);
  recordCompactionActivity(ports, prepared.projections);
  replaceMap(state.checkpoints, planned.checkpoints);
  replaceMap(state.evidenceCheckpoints, planned.evidenceCheckpoints);
  replaceMap(state.terminalCheckpoints, planned.terminalCheckpoints);
  replaceMap(state.terminalFailureCheckpoints, planned.terminalFailureCheckpoints);
  replaceMap(state.terminalInterruptCheckpoints, planned.terminalInterruptCheckpoints);
  replaceMap(state.recent, planned.recent);
  replaceMap(state.observedIds, planned.observedIds);
  ingestHistoryActivity(ports, planned.events);
}

interface ReconnectPressure {
  readonly reconnects: number;
  readonly flaps: number;
  readonly failingForMs: number;
}

// What the monitor knows about the live stream's health. A hint resets the consecutive-failure
// budget, but a stream that dropped again within MIN_HEALTHY_STREAM_MS of its first hint is
// "flapping" and keeps escalating the backoff until it is declared failed.
class StreamHealth {
  private reconnects = 0;
  private flaps = 0;
  private healthySince: number | undefined;
  private failingSince: number | undefined;

  constructor(private readonly now: () => number) {}

  recordHint(): void {
    this.reconnects = 0;
    this.failingSince = undefined;
    this.healthySince ??= this.now();
  }

  recordDrop(): ReconnectPressure {
    const nowMs = this.now();
    if (this.healthySince !== undefined) {
      this.flaps = nowMs - this.healthySince >= MIN_HEALTHY_STREAM_MS ? 0 : this.flaps + 1;
      this.healthySince = undefined;
    }
    this.reconnects += 1;
    this.failingSince ??= nowMs;
    return {
      reconnects: this.reconnects,
      flaps: this.flaps,
      failingForMs: nowMs - this.failingSince,
    };
  }
}

function reconnectBudgetSpent(
  pressure: ReconnectPressure,
  delayMs: number,
  budgetMs: number,
): boolean {
  if (pressure.reconnects > MAX_STREAM_RECONNECTS || pressure.flaps > MAX_STREAM_FLAPS) {
    return true;
  }
  return pressure.failingForMs + delayMs > budgetMs;
}

// Waits before the next reconnect; false when the failure budget is spent (count, time or flaps).
// A flapping stream (hint, then drop) keeps escalating the delay instead of restarting at 250 ms.
async function backOff(
  ports: OpenCodeRuntimeAdapterPorts,
  stop: AbortSignal,
  pressure: ReconnectPressure,
  cause: unknown,
): Promise<boolean> {
  const attempt = pressure.reconnects + pressure.flaps;
  const delayMs = reconnectDelayMs(attempt, ports.reconnect?.random ?? Math.random);
  const budgetMs = ports.reconnect?.budgetMs ?? RECONNECT_BUDGET_MS;
  const exhausted = reconnectBudgetSpent(pressure, delayMs, budgetMs);
  const { failingForMs } = pressure;
  const outcome = exhausted ? "budget-exhausted" : "backoff";
  recordMonitorReconnect(ports, { attempt, outcome, delayMs, failingForMs, cause });
  if (exhausted) return false;
  await (ports.reconnect?.delay ?? abortableDelay)(delayMs, stop);
  return true;
}

function recordMonitorReconnect(
  ports: Pick<OpenCodeRuntimeAdapterPorts, "diagnostics" | "correlationId">,
  facts: {
    readonly attempt: number;
    readonly outcome: "backoff" | "budget-exhausted" | "non-retryable";
    readonly delayMs: number;
    readonly failingForMs: number;
    readonly cause: unknown;
  },
): void {
  const { frames, causeChain } = describeError(facts.cause);
  emitServerDiagnostic(ports.diagnostics, {
    correlationId: correlationIdOrUnknown(ports.correlationId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.monitor",
    source: "opencode.monitor.reconnect",
    errorClass: "OpenCodeMonitorReconnect",
    message: "runtime-lifecycle-failed",
    code: `stage=monitor:reason=${facts.outcome}:attempt=${String(facts.attempt)}:delayMs=${String(facts.delayMs)}:failingForMs=${String(facts.failingForMs)}:cause=${monitorCauseToken(facts.cause)}`,
    frames,
    causeChain,
  });
}

function recordTurnPollFailure(
  ports: Pick<OpenCodeRuntimeAdapterPorts, "diagnostics" | "correlationId">,
  streak: number,
  cause: unknown,
): void {
  const { errorClass, frames, causeChain } = describeError(cause);
  emitServerDiagnostic(ports.diagnostics, {
    correlationId: correlationIdOrUnknown(ports.correlationId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.monitor",
    source: "opencode.turn.poll",
    errorClass,
    message: "runtime-lifecycle-failed",
    code: `stage=turn-poll:reason=status-failed:streak=${String(streak)}`,
    frames,
    causeChain,
  });
}

function recordReconcileFailure(
  ports: Pick<OpenCodeRuntimeAdapterPorts, "diagnostics" | "correlationId">,
  cause: unknown,
): void {
  const { errorClass, frames, causeChain } = describeError(cause);
  emitServerDiagnostic(ports.diagnostics, {
    correlationId: correlationIdOrUnknown(ports.correlationId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.monitor",
    source: "opencode.reconcile",
    errorClass,
    message: "runtime-lifecycle-failed",
    code: "stage=reconcile:reason=history-reconcile-failed",
    frames,
    causeChain,
  });
}

function monitorCauseToken(
  error: unknown,
): "events-ended" | "events-invalid" | "history-incomplete" | "history-invalid" | "stream-error" {
  if (error instanceof OpenCodeV2HistoryError) return "history-invalid";
  const message = error instanceof Error ? error.message : undefined;
  if (message === EVENTS_ENDED_MESSAGE) return "events-ended";
  if (message === EVENTS_INVALID_MESSAGE) return "events-invalid";
  if (message === HISTORY_INCOMPLETE_MESSAGE) return "history-incomplete";
  return "stream-error";
}

/** Equal jitter: half the exponential ceiling, plus a random share of the other half. */
export function reconnectDelayMs(attempt: number, random: () => number): number {
  const ceiling = Math.min(
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1),
  );
  const jitter = Math.min(1, Math.max(0, random()));
  return Math.round(ceiling / 2 + (ceiling / 2) * jitter);
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function recordTurnInterrupted(ports: CompactionActivityLogPorts, settledAfterMs: number): void {
  (ports.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_TURN_INTERRUPTED_OPERATION,
      { level: "info", correlationId: correlationIdOrUnknown(ports.correlationId) },
      { settledAfterMs },
    ),
  );
}

interface CompactionActivityLogPorts {
  readonly activityLog?: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
}

export function recordCompactionActivity(
  ports: CompactionActivityLogPorts,
  projections: readonly Pick<import("./opencodeReconciler.js").OpenCodeProjection, "compaction">[],
): void {
  const activityLog = ports.activityLog ?? processServerLogSink();
  for (const projection of projections) {
    const activity = projection.compaction;
    if (activity === undefined) continue;
    const failure = activity.event === "failed";
    activityLog.write(
      activityLogEvent(
        CODING_RUNTIME_COMPACTION_OPERATION,
        {
          level: failure ? "error" : "info",
          correlationId: correlationIdOrUnknown(ports.correlationId),
          ...(failure ? { errorKind: "internal" } : {}),
        },
        failure
          ? {
              event: activity.event,
              compactionIdSha256: activity.compactionIdSha256,
              compactionErrorKind: activity.errorKind,
              finishReason: registeredCompactionFinishReason(activity.finishReason),
            }
          : activity,
      ),
    );
  }
}

type RegisteredCompactionFinishReason = "content-filter" | "error" | "length" | "unknown";

function registeredCompactionFinishReason(value: string): RegisteredCompactionFinishReason {
  switch (value) {
    case "content-filter":
    case "error":
    case "length":
      return value;
    default:
      return "unknown";
  }
}

function ingestHistoryActivity(
  ports: OpenCodeRuntimeAdapterPorts,
  events: readonly OpenCodeReconciliationEvent[],
): void {
  for (const event of events) {
    const key = eventIdentity(event);
    ports.readiness.commitShell?.(key);
    const signal = ports.readiness.takeSafeActivity?.(key);
    if (signal !== undefined) ports.safeActivitySink?.ingest(signal);
  }
}

interface HistoryPlanDraft {
  readonly checkpoints: Map<string, number>;
  readonly evidenceCheckpoints: Map<string, number>;
  readonly terminalCheckpoints: Map<string, number>;
  readonly terminalFailureCheckpoints: Map<string, number>;
  readonly terminalInterruptCheckpoints: Map<string, number>;
  readonly recent: Map<string, string>;
  readonly observedIds: Map<string, true>;
  readonly fresh: OpenCodeReconciliationEvent[];
}

/** Ordering, dedupe, and conflict gates fail closed independently. */
function planHistory(
  events: readonly OpenCodeReconciliationEvent[],
  state: ReconciliationState,
):
  | {
      readonly events: readonly OpenCodeReconciliationEvent[];
      readonly checkpoints: ReadonlyMap<string, number>;
      readonly evidenceCheckpoints: ReadonlyMap<string, number>;
      readonly terminalCheckpoints: ReadonlyMap<string, number>;
      readonly terminalFailureCheckpoints: ReadonlyMap<string, number>;
      readonly terminalInterruptCheckpoints: ReadonlyMap<string, number>;
      readonly recent: ReadonlyMap<string, string>;
      readonly observedIds: ReadonlyMap<string, true>;
    }
  | undefined {
  if (!validHistoryWindow(events, state)) return undefined;
  const draft: HistoryPlanDraft = {
    checkpoints: new Map(state.checkpoints),
    evidenceCheckpoints: new Map(state.evidenceCheckpoints),
    terminalCheckpoints: new Map(state.terminalCheckpoints),
    terminalFailureCheckpoints: new Map(state.terminalFailureCheckpoints),
    terminalInterruptCheckpoints: new Map(state.terminalInterruptCheckpoints),
    recent: new Map(state.recent),
    observedIds: new Map(state.observedIds),
    fresh: [],
  };
  for (const event of events) {
    if (!planHistoryEvent(draft, event)) return undefined;
  }
  return {
    events: draft.fresh,
    checkpoints: draft.checkpoints,
    evidenceCheckpoints: draft.evidenceCheckpoints,
    terminalCheckpoints: draft.terminalCheckpoints,
    terminalFailureCheckpoints: draft.terminalFailureCheckpoints,
    terminalInterruptCheckpoints: draft.terminalInterruptCheckpoints,
    recent: draft.recent,
    observedIds: draft.observedIds,
  };
}

function planHistoryEvent(draft: HistoryPlanDraft, event: OpenCodeReconciliationEvent): boolean {
  if (!validEvent(event)) return false;
  const key = eventIdentity(event);
  const knownDigest = draft.recent.get(key);
  if (knownDigest !== undefined) {
    if (knownDigest !== event.digest) return false;
    touch(draft.recent, key, knownDigest);
    touchObserved(draft.observedIds, event.id);
    return true;
  }
  return planFreshHistoryEvent(draft, event, key);
}

function planFreshHistoryEvent(
  draft: HistoryPlanDraft,
  event: OpenCodeReconciliationEvent,
  key: string,
): boolean {
  const checkpoint = draft.checkpoints.get(event.aggregateId);
  if (checkpoint !== undefined && event.sequence <= checkpoint) return true;
  const expected = checkpoint === undefined ? 0 : checkpoint + 1;
  if (event.sequence !== expected) return false;
  if (!setCheckpoint(draft.checkpoints, event.aggregateId, event.sequence)) return false;
  if (!setKindCheckpoint(draft, event)) return false;
  touch(draft.recent, key, event.digest);
  touchObserved(draft.observedIds, event.id);
  draft.fresh.push(event);
  return true;
}

function setKindCheckpoint(draft: HistoryPlanDraft, event: OpenCodeReconciliationEvent): boolean {
  if (event.kind === "terminal") {
    return setCheckpoint(draft.terminalCheckpoints, event.aggregateId, event.sequence);
  }
  if (event.kind === "terminal-failure") {
    return setCheckpoint(draft.terminalFailureCheckpoints, event.aggregateId, event.sequence);
  }
  if (event.kind === "terminal-interrupted") {
    return setCheckpoint(draft.terminalInterruptCheckpoints, event.aggregateId, event.sequence);
  }
  if (event.kind === "terminal-control") return true;
  return setCheckpoint(draft.evidenceCheckpoints, event.aggregateId, event.sequence);
}

function validHistoryWindow(
  events: readonly OpenCodeReconciliationEvent[],
  state: ReconciliationState,
): boolean {
  return (
    events.length <= MAX_HISTORY_EVENTS &&
    Buffer.byteLength(JSON.stringify(events), "utf8") <= MAX_HISTORY_BYTES &&
    state.checkpoints.size <= MAX_AGGREGATE_CHECKPOINTS &&
    state.evidenceCheckpoints.size <= MAX_AGGREGATE_CHECKPOINTS &&
    state.terminalCheckpoints.size <= MAX_AGGREGATE_CHECKPOINTS &&
    state.terminalFailureCheckpoints.size <= MAX_AGGREGATE_CHECKPOINTS &&
    state.terminalInterruptCheckpoints.size <= MAX_AGGREGATE_CHECKPOINTS
  );
}

function setCheckpoint(
  checkpoints: Map<string, number>,
  aggregateId: string,
  sequence: number,
): boolean {
  if (!checkpoints.has(aggregateId) && checkpoints.size >= MAX_AGGREGATE_CHECKPOINTS) return false;
  checkpoints.set(aggregateId, sequence);
  return true;
}

function validHint(event: unknown): event is OpenCodeSyncHint {
  if (exactRecord(event, ["requiresHistoryIdentity"])) {
    return event.requiresHistoryIdentity === false;
  }
  if (exactRecord(event, ["id"])) return typeof event.id === "string" && EVENT_ID.test(event.id);
  if (exactRecord(event, ["requiresHistoryIdentity", "control"])) {
    return event.requiresHistoryIdentity === false && validControl(event.control);
  }
  return (
    exactRecord(event, ["id", "requiresHistoryIdentity"]) &&
    typeof event.id === "string" &&
    EVENT_ID.test(event.id) &&
    event.requiresHistoryIdentity === true
  );
}

function validControl(value: unknown): value is OpenCodeLiveControl {
  return (
    exactRecord(value, ["sessionId", "state"]) &&
    typeof value.sessionId === "string" &&
    SESSION_ID.test(value.sessionId) &&
    (value.state === "activity" || value.state === "interrupted" || value.state === "terminal")
  );
}

const RECONCILIATION_EVENT_KEYS = ["id", "aggregateId", "sequence", "digest", "kind"];
const RECONCILIATION_EVENT_COMPACTION_KEYS = [...RECONCILIATION_EVENT_KEYS, "compaction"];

function reconciliationEventKeys(event: OpenCodeReconciliationEvent): readonly string[] {
  return event.compaction === undefined
    ? RECONCILIATION_EVENT_KEYS
    : RECONCILIATION_EVENT_COMPACTION_KEYS;
}

function validEvent(event: OpenCodeReconciliationEvent): boolean {
  return (
    exactRecord(event, reconciliationEventKeys(event)) &&
    EVENT_ID.test(event.id) &&
    SESSION_ID.test(event.aggregateId) &&
    Number.isSafeInteger(event.sequence) &&
    event.sequence >= 0 &&
    DIGEST.test(event.digest) &&
    OPEN_CODE_EVENT_KINDS.includes(event.kind) &&
    isOpenCodeCompactionActivity(event.compaction)
  );
}

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function eventIdentity(event: OpenCodeReconciliationEvent): string {
  return `${event.aggregateId}\u0000${String(event.sequence)}`;
}

function touch(recent: Map<string, string>, key: string, digest: string): void {
  recent.delete(key);
  recent.set(key, digest);
  while (recent.size > MAX_RECENT_IDENTITIES) {
    const oldest = recent.keys().next().value;
    if (oldest === undefined) return;
    recent.delete(oldest);
  }
}

function touchObserved(observed: Map<string, true>, id: string): void {
  observed.delete(id);
  observed.set(id, true);
  while (observed.size > MAX_RECENT_IDENTITIES) {
    const oldest = observed.keys().next().value;
    if (oldest === undefined) return;
    observed.delete(oldest);
  }
}

function checkpointSnapshot(state: ReconciliationState): Readonly<Record<string, number>> {
  return Object.freeze(Object.fromEntries(state.checkpoints));
}

function replaceMap<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>): void {
  target.clear();
  for (const [key, value] of source) target.set(key, value);
}

function runCleanup(safety: OpenCodeRuntimeAdapterPorts["safety"]): void {
  for (const operation of [
    safety.revokeAudiences,
    safety.abortGovernedActions,
    safety.wipeEphemeralState,
    safety.requireManagerReap,
  ]) {
    try {
      operation();
    } catch {
      // Cleanup remains best-effort per port while every remaining fail-closed barrier still runs.
    }
  }
}

export function createGeneratedOpenCodeBundle(): GeneratedOpenCodeBundle {
  return {
    // Legacy and hermetic tool-source consumers request this bundle explicitly. Production
    // materialization passes the per-run config built from admitted gateway
    // geometry in opencodeRuntimeComposition.ts.
    config: createFixedOpenCodeConfig({
      contextWindowTokens: 32_768,
      maxInputTokens: 28_672,
      maxOutputTokens: 4_096,
    }),
    toolSources: Object.fromEntries(
      OPENCODE_TOOL_SOURCE_DEFINITIONS.map(({ name, action, arguments: schemas }) => [
        name,
        toolSource(action, schemas),
      ]),
    ),
  };
}

const cachedV2PluginSources = new Map<OpenCodeToolProfile, Readonly<Record<string, string>>>();

/** Immutable source shared across runs; each supported setup creates fresh invocation state. */
export function createGeneratedOpenCodeV2Plugins(
  profile: OpenCodeToolProfile = "direct",
  mappedMcp = false,
  windowsShell = false,
  toolIsolation?: OpenCodeToolIsolation,
): Readonly<Record<string, string>> {
  openCodeVisibleToolNames(profile);
  const variant = variantPluginSources(profile, mappedMcp, windowsShell, toolIsolation);
  if (variant !== undefined) return variant;
  const cached = cachedV2PluginSources.get(profile);
  if (cached !== undefined) return cached;
  const plugins: Record<string, string> =
    profile === "native"
      ? {
          keiko_native_policy: createGeneratedOpenCodeNativePolicyPlugin({
            // #4359: a runtime whose pin decides every nested effect sends no program for review.
            programReviewed:
              openCodeRuntimeVersionPin(OPENCODE_PINNED_VERSION)?.decidesNestedEffects !== true,
          }),
          [OPENCODE_NATIVE_LAUNCH_SECRETS_PLUGIN_FILE]:
            createGeneratedOpenCodeLaunchSecretsPlugin(),
          keiko_native_context: createGeneratedOpenCodeNativeContextPlugin("native"),
          [OPENCODE_NATIVE_DELIVERY_PLUGIN_FILE]: sharedV2ToolPluginSource("native"),
        }
      : {
          keiko_governed_tools: sharedV2ToolPluginSource(profile),
          keiko_native_context: createGeneratedOpenCodeNativeContextPlugin(),
        };
  const sources = Object.freeze(plugins);
  cachedV2PluginSources.set(profile, sources);
  return sources;
}

/** The sources of a run that differs from its profile's default ones; `undefined` otherwise. */
function variantPluginSources(
  profile: OpenCodeToolProfile,
  mappedMcp: boolean,
  windowsShell: boolean,
  toolIsolation: OpenCodeToolIsolation | undefined,
): Readonly<Record<string, string>> | undefined {
  if (profile === "native" && searchesWithKeiko(toolIsolation))
    return windowsNativePluginSources(toolIsolation);
  return profile === "direct" && (mappedMcp || windowsShell)
    ? mappedV2PluginSources(mappedMcp, windowsShell)
    : undefined;
}

/**
 * The native sources of a Windows run: Keiko's search tools beside the delivery tools, and the
 * guidance that names them and says whether there is a shell.
 */
function windowsNativePluginSources(
  isolation: OpenCodeToolIsolation | undefined,
): Readonly<Record<string, string>> {
  return Object.freeze({
    ...createGeneratedOpenCodeV2Plugins("native"),
    keiko_native_context: createGeneratedOpenCodeNativeContextPlugin(
      nativeContextProfileFor(isolation),
    ),
    [OPENCODE_NATIVE_DELIVERY_PLUGIN_FILE]: sharedV2ToolPluginSource("native", true),
  });
}

const mappedPlugins = new Map<string, Readonly<Record<string, string>>>();

// LEGACY-WINDOWS-TOOLS: the direct profile's extra Windows MCP and shell plugins.
function mappedV2PluginSources(
  mappedMcp: boolean,
  windowsShell: boolean,
): Readonly<Record<string, string>> {
  const shellKey = mappedMcp ? "both" : "shell";
  const key = windowsShell ? shellKey : "mcp";
  const cached = mappedPlugins.get(key);
  if (cached) return cached;
  const plugins = Object.freeze({
    ...createGeneratedOpenCodeV2Plugins("direct"),
    keiko_native_policy: createGeneratedOpenCodeNativePolicyPlugin({
      mcpOnly: mappedMcp,
      windowsShell,
    }),
    [OPENCODE_NATIVE_LAUNCH_SECRETS_PLUGIN_FILE]: createGeneratedOpenCodeLaunchSecretsPlugin(),
  });
  mappedPlugins.set(key, plugins);
  return plugins;
}

type OpenCodeToolSourceDefinition = (typeof OPENCODE_TOOL_SOURCE_DEFINITIONS)[number];

/**
 * The tools a profile's generated plugin registers: the full governed set for the mapped profiles,
 * Keiko's Git delivery subset alone for the native one (the native agent keeps OpenCode's own
 * tools for everything else).
 */
function v2ToolDefinitions(
  profile: OpenCodeToolProfile,
  keikoSearch: boolean,
): readonly OpenCodeToolSourceDefinition[] {
  if (profile !== "native") return OPENCODE_TOOL_SOURCE_DEFINITIONS;
  return keikoSearch
    ? [
        ...OPENCODE_NATIVE_DELIVERY_TOOL_SOURCE_DEFINITIONS,
        ...OPENCODE_NATIVE_SEARCH_TOOL_SOURCE_DEFINITIONS,
      ]
    : OPENCODE_NATIVE_DELIVERY_TOOL_SOURCE_DEFINITIONS;
}

function sharedV2ToolPluginSource(profile: OpenCodeToolProfile, keikoSearch = false): string {
  const native = profile === "native";
  const definitions = v2ToolDefinitions(profile, keikoSearch);
  return [
    "export default {",
    `  id: ${JSON.stringify(native ? OPENCODE_NATIVE_DELIVERY_PLUGIN_ID : "keiko.governed-tools")},`,
    "  async setup(ctx) {",
    ...v2InvocationIdentitySource(),
    // Only the Code Mode profile nests tool calls inside an `execute` program. A native run's
    // delivery tools are top-level calls (the policy plugin governs `execute` itself), so there
    // is no parent invocation to track.
    ...(native ? [] : v2ExecuteHooksSource()),
    "    await ctx.tool.transform((editor) => {",
    ...definitions.map(({ name, action, arguments: schemas }) =>
      toolSource(action, schemas, name, "v2", profile === "code-mode"),
    ),
    ...definitions.map(({ name }) => `      register_${name}(editor);`),
    "    });",
    ...(native ? [...facadeFetchSource(), ...nativeWebSearchProviderSource()] : []),
    "    return () => { disposed = true; parents.clear(); closedParents.clear(); };",
    "  },",
    "};",
  ].join("\n");
}

// #3903 AC3 (PR #4064 review 4372361272): the original `websearch` keeps its tool, permission ask
// and result formatting; its provider is Keiko's, the default of the runtime's websearch service, so
// the search runs in the server through the integration the operator admitted (nativeWebSearch.ts).
// A producer without the service keeps its own providers, and the policy decides as before.
function nativeWebSearchProviderSource(): readonly string[] {
  return [
    "    if (ctx.websearch) await ctx.websearch.transform((editor) => {",
    "      editor.add({",
    '        id: "keiko",',
    '        name: "Keiko",',
    "        async execute(input, options) {",
    "          const endpoint = process.env.KEIKO_TOOL_FACADE_URL;",
    "          const capability = process.env.KEIKO_TOOL_FACADE_CAPABILITY;",
    "          const runId = process.env.KEIKO_CODING_RUN_ID;",
    '          if (disposed || !endpoint || !capability || !runId) throw new Error("keiko-websearch-unavailable");',
    `          const timeout = AbortSignal.timeout(${String(OPEN_CODE_TOOL_CLIENT_TIMEOUT_MS)});`,
    "          const signal = options && options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;",
    '          const body = JSON.stringify({ action: "web-search", runId, query: String(input.query) });',
    '          const response = await facadeFetch(endpoint, { method: "POST", redirect: "manual", timeout: false, signal, headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" }, body });',
    "          const text = await response.text();",
    `          if (text.length > ${String(CODING_TOOL_MAX_BODY_BYTES)}) throw new Error("keiko-websearch-oversized");`,
    "          const answer = JSON.parse(text);",
    '          if (!response.ok) throw new Error("Keiko web search " + (answer && typeof answer.reason === "string" ? answer.reason : "failed"));',
    '          if (!answer || !Array.isArray(answer.results)) throw new Error("keiko-websearch-invalid");',
    "          return answer.results.map((result) => ({",
    "            url: String(result.url),",
    '            ...(typeof result.title === "string" ? { title: result.title } : {}),',
    '            ...(typeof result.content === "string" ? { content: result.content } : {}),',
    '            time: typeof result.published === "number" ? { published: result.published } : {},',
    "          }));",
    "        },",
    "      });",
    '      editor.default.set("keiko");',
    "    });",
  ];
}

function v2ExecuteHooksSource(): readonly string[] {
  return [
    '    await ctx.tool.hook("execute.before", (event) => {',
    '      if (event.tool !== "execute") return;',
    "      const key = directIdentity(event);",
    '      if (disposed || parents.has(key) || closedParents.has(key) || parents.size >= MAX_IDENTITIES) throw new Error("keiko-tool-invalid");',
    "      parents.set(key, { sessionID: event.sessionID, messageID: event.messageID, agent: event.agent, ordinal: 0 });",
    "    });",
    '    await ctx.tool.hook("execute.after", (event) => {',
    '      if (event.tool !== "execute") return;',
    "      closeParent(event);",
    "    });",
  ];
}

function v2InvocationIdentitySource(): readonly string[] {
  return [
    `    const MAX_IDENTITIES = ${String(MAX_RECENT_IDENTITIES)};`,
    "    const parents = new Map();",
    "    const closedParents = new Set();",
    "    let disposed = false;",
    "    const directIdentity = (context) => `${context.sessionID}:${context.id}`;",
    "    function closeParent(context) {",
    "      const key = directIdentity(context);",
    "      if (!parents.has(key)) return false;",
    "      parents.delete(key);",
    "      closedParents.add(key);",
    "      if (closedParents.size > MAX_IDENTITIES) closedParents.delete(closedParents.values().next().value);",
    "      return true;",
    "    }",
    "    function assertInvocationOpen(context, requireParent = false) {",
    "      const key = directIdentity(context);",
    '      if (disposed || closedParents.has(key) || (requireParent && !parents.has(key))) throw new Error("keiko-tool-unavailable");',
    "    }",
    "    async function captureInvocationIdentity(context, requireParent = false) {",
    '      if (disposed) throw new Error("keiko-tool-unavailable");',
    "      const key = directIdentity(context);",
    "      const parent = parents.get(key);",
    "      if (!parent) {",
    '        if (requireParent || closedParents.has(key)) throw new Error("keiko-tool-invalid");',
    "        return key;",
    "      }",
    '      if (parent.agent !== context.agent || parent.messageID !== context.messageID) throw new Error("keiko-tool-invalid");',
    "      const ordinal = ++parent.ordinal;",
    '      if (ordinal > MAX_IDENTITIES) throw new Error("keiko-tool-invalid");',
    '      const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));',
    '      const hash = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");',
    "      const identity = `${parent.sessionID}:cm_${hash}_${ordinal}`;",
    '      if (identity.length > 256) throw new Error("keiko-tool-invalid");',
    "      assertInvocationOpen(context, true);",
    "      return identity;",
    "    }",
  ];
}

function v2ResultEnvelopeSource(action: GeneratedToolAction): readonly string[] {
  const schema = toolCatalogDescriptor(action).resultSchema;
  return [
    `const resultSchema = ${JSON.stringify(schema)};`,
    "function validCanonicalEnvelope(value) {",
    "  if (resultSchema.required.some((key) => !Object.hasOwn(value, key))) return false;",
    "  if (!resultSchema.properties.status.enum.includes(value.status)) return false;",
    "  const evidence = resultSchema.properties.evidence;",
    "  if (!Array.isArray(value.evidence) || value.evidence.length > evidence.maxItems) return false;",
    "  return value.evidence.every((entry) => {",
    '    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;',
    "    const item = evidence.items;",
    "    return item.required.every((key) => Object.hasOwn(entry, key)) &&",
    "      Object.keys(entry).every((key) => Object.hasOwn(item.properties, key)) &&",
    '      Object.entries(item.properties).every(([key, property]) => typeof entry[key] === "string" && entry[key].length <= property.maxLength);',
    "  });",
    "}",
  ];
}

// #3386/#3387/#3388: git-status/git-diff/git-stage/git-commit/git-push/git-pull-request/git-ci are
// each a fixed wire shape onto codingToolIpc.ts's existing "git"/"delivery" actions (see
// `wireRequestFor` below); git-execute is the one shared redemption tool that turns any pending
// stage/commit/push/pull-request proposalId into the matching execute-phase request once a human
// has approved it through the existing Workbench approval channel -- the model never commits,
// pushes or opens a pull request directly.
type GeneratedToolAction =
  | "read"
  | "discover"
  | "repository-search"
  | "edit"
  | "verification"
  | "egress"
  | "skill"
  | "skill-discover"
  | "child-agent"
  | "git-status"
  | "git-diff"
  | "git-stage"
  | "git-commit"
  | "git-push"
  | "git-pull-request"
  | "git-ci"
  | "git-sync"
  | "git-branch"
  | "git-execute";

/**
 * The fixed wire `action` and literal (non-model-supplied) fields for every git/delivery action.
 * `git-execute` builds its request entirely at runtime from the model-supplied `kind` instead (see
 * `toolSource`), so it is deliberately absent here.
 */
interface WireRequestShape {
  readonly action: string;
  readonly literal: Readonly<Record<string, unknown>>;
}

const WIRE_REQUESTS: Readonly<Partial<Record<GeneratedToolAction, WireRequestShape>>> = {
  // #3406/#3414: projects #3386's H1 search handler through the same "search" wire action
  // codingToolIpc.ts's `searchRequest` parser already accepts; `toolSource` below nests the
  // model-supplied arguments under `repositoryRequest` instead of the flat top-level fields
  // every other action uses (see the `repository-search` special case there).
  "repository-search": { action: "search", literal: {} },
  "git-status": { action: "git", literal: { operation: "status" } },
  "git-diff": { action: "git", literal: { operation: "diff" } },
  "git-stage": { action: "git", literal: { operation: "stage", phase: "propose" } },
  "git-ci": { action: "git", literal: { operation: "ci" } },
  // #3902 AC2: `toolSource` sets the operation from the model-supplied `pull` flag.
  "git-sync": { action: "git", literal: {} },
  // #3907: one governed task branch; the model supplies only the name.
  "git-branch": { action: "git", literal: { operation: "branch" } },
  "git-commit": { action: "delivery", literal: { intent: "commit", phase: "propose" } },
  "git-push": { action: "delivery", literal: { intent: "push", phase: "propose" } },
  "git-pull-request": { action: "delivery", literal: { intent: "pull-request", phase: "propose" } },
};

function wireRequestFor(action: GeneratedToolAction): WireRequestShape | undefined {
  return WIRE_REQUESTS[action];
}

// The catalog descriptor of every generated tool, by alias, compiled once when this module loads.
// The registration set is deterministic, and compiling it for every lookup rebuilt all of its
// descriptors twice per tool for every bundle: the scripted transcripts generate a bundle per tool
// call, and doing so turned their CI runs into timeouts (PR #3452).
const CATALOG_DESCRIPTORS_BY_ALIAS: ReadonlyMap<string, ToolDescriptor> = new Map(
  opencodeRegistrationSet().entries.map((entry) => [entry.alias, entry.descriptor]),
);

// The native plugin and actual provider use one description owner. Otherwise richer native
// read/edit guidance is replaced by a generic catalog description at the gateway boundary.
function toolCatalogDescriptor(action: GeneratedToolAction): ToolDescriptor {
  const definition = OPENCODE_TOOL_SOURCE_DEFINITIONS.find((tool) => tool.action === action);
  const descriptor =
    definition === undefined ? undefined : CATALOG_DESCRIPTORS_BY_ALIAS.get(definition.name);
  if (descriptor === undefined) throw new TypeError("OpenCode tool is missing from the catalog");
  return descriptor;
}

function toolDescription(action: GeneratedToolAction): string {
  return toolCatalogDescriptor(action).description;
}

// Read from the tool's own catalog descriptor, never from a list of actions restated here.
function toolClientTimeoutMs(action: GeneratedToolAction): number {
  return openCodeToolClientTimeoutMs(toolCatalogDescriptor(action).bounds.maxDurationMs);
}

// The asks of the governed Git actions that name their own target: a fetch or pull as its operation
// (#3902 AC2) and a task branch as the digest of its name (#3907).
function gitAskPermissionSource(): readonly string[] {
  return [
    // #3902 AC2: a governed fetch or pull asks on the same lane, as what it is.
    "function syncPermission(operation, approvalProof) {",
    '  if (!approvalProof) throw new Error("keiko-tool-invalid");',
    "  return {",
    '    patterns: [operation], metadata: { kind: "command-execution", actionClass: "command-execution", reasonCode: "approval-required", actionKind: operation === "pull" ? "git-pull" : "git-fetch", scopeLabel: "workspace-scope", risk: operation === "pull" ? "high" : "medium", policyReason: "approval-required", commandLabel: operation, ...approvalProof },',
    "  };",
    "}",
    "function isGitSync(request) {",
    '  return request.action === "git" && (request.operation === "fetch" || request.operation === "pull");',
    "}",
    // #3907: a governed task branch asks on the same lane, naming itself by the digest of its name.
    "function branchPermission(approvalProof) {",
    '  if (!approvalProof || typeof approvalProof.targetPathHash !== "string") throw new Error("keiko-tool-invalid");',
    "  return {",
    '    patterns: ["branch"], metadata: { kind: "command-execution", actionClass: "command-execution", reasonCode: "approval-required", actionKind: "git-branch", scopeLabel: "workspace-scope", risk: "medium", policyReason: "approval-required", commandLabel: "branch", ...approvalProof },',
    "  };",
    "}",
    "function isGitBranch(request) {",
    '  return request.action === "git" && request.operation === "branch";',
    "}",
  ];
}

function toolApprovalProofSource(): readonly string[] {
  return [
    "function ciObservationPermission(approvalProof) {",
    '  if (!approvalProof) throw new Error("keiko-tool-invalid");',
    "  return {",
    '    patterns: ["ci"], metadata: { kind: "command-execution", actionClass: "command-execution", reasonCode: "approval-required", actionKind: "ci-observe", scopeLabel: "workspace-scope", risk: "low", policyReason: "approval-required", commandLabel: "ci", ...approvalProof },',
    "  };",
    "}",
    ...gitAskPermissionSource(),
    "function toolApprovalRequired(request) {",
    "  const mode = process.env.KEIKO_CODING_MODE;",
    '  if ((request.action === "git" && request.operation === "ci") || isGitSync(request) || isGitBranch(request)) return mode === "governed-assist" || mode === "supervised-coding";',
    '  return mode === "governed-assist" && ["verification", "command"].includes(request.action);',
    "}",
    "async function sha256Hex(text) {",
    '  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));',
    '  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");',
    "}",
    "async function toolApprovalTarget(request) {",
    '  if (request.action === "verification" && request.verifierId === "targeted-test") {',
    '    if (typeof request.targetPath !== "string") throw new Error("keiko-tool-invalid");',
    "    const targetPathHash = await sha256Hex(request.targetPath);",
    "    return { targetId: `targeted-test:${targetPathHash}`, targetPathHash };",
    "  }",
    '  if (request.action === "verification") return { targetId: request.verifierId };',
    '  if (request.action === "command") return { targetId: request.commandId };',
    "  if (isGitSync(request)) return { targetId: request.operation };",
    "  if (isGitBranch(request)) {",
    '    if (typeof request.branchName !== "string") throw new Error("keiko-tool-invalid");',
    "    const targetPathHash = await sha256Hex(request.branchName);",
    // The ask names the branch itself so the approval card shows it; the server re-derives the digest
    // from it and refuses a mismatch (#4491 U-27).
    "    return { targetId: `branch:${targetPathHash}`, targetPathHash, branchName: request.branchName };",
    "  }",
    '  return request.action === "git" && request.operation === "ci" ? { targetId: "ci" } : undefined;',
    "}",
    "async function toolApprovalProof(request) {",
    "  if (!toolApprovalRequired(request)) return;",
    "  const runId = process.env.KEIKO_CODING_RUN_ID;",
    "  const target = await toolApprovalTarget(request);",
    '  if (!runId || !target || typeof target.targetId !== "string") throw new Error("keiko-tool-invalid");',
    "  const { targetId, targetPathHash, branchName } = target;",
    '  const payload = JSON.stringify(["coding-tool-approval-v1", runId, request.action, request.actionId, request.idempotencyKey, targetId]);',
    "  const approvalDigest = await sha256Hex(payload);",
    "  return { actionId: request.actionId, idempotencyKey: request.idempotencyKey, approvalId: request.actionId, approvalDigest, ...(targetPathHash ? { targetPathHash } : {}), ...(branchName ? { branchName } : {}) };",
    "}",
  ];
}

function governedPermissionSource(version: "v1" | "v2" = "v1"): readonly string[] {
  return [
    ...facadeFetchSource(),
    `const governedPermission = ${JSON.stringify(OPENCODE_GOVERNED_ACTION_PERMISSION)};`,
    "function verificationPermission(args, approvalProof) {",
    '  if (typeof args.verifierId !== "string" || !approvalProof) throw new Error("keiko-tool-invalid");',
    "  return {",
    '    patterns: [args.verifierId], metadata: { kind: "command-execution", actionClass: "command-execution", reasonCode: "approval-required", actionKind: "verification-command", scopeLabel: "workspace-scope", risk: "low", policyReason: "approval-required", commandLabel: args.verifierId, packageDir: typeof args.packageDir === "string" ? args.packageDir : "", ...approvalProof },',
    "  };",
    "}",
    ...toolApprovalProofSource(),
    // A file edit asks no one here in any mode: its change review (the editor's Apply/Reject, which
    // the mode policy requires before any write) is its one human approval (owner decision,
    // 2026-09-26; ADR-0124 D6).
    "async function askForGovernedPermission(args, context, approvalProof, assertOpen) {",
    "  const mode = process.env.KEIKO_CODING_MODE;",
    "  let request;",
    '  if (mode === "governed-assist" && action === "verification") request = verificationPermission(args, approvalProof);',
    '  else if ((mode === "governed-assist" || mode === "supervised-coding") && action === "git-ci") request = ciObservationPermission(approvalProof);',
    '  else if ((mode === "governed-assist" || mode === "supervised-coding") && action === "git-sync") request = syncPermission(args.pull === true ? "pull" : "fetch", approvalProof);',
    '  else if ((mode === "governed-assist" || mode === "supervised-coding") && action === "git-branch") request = branchPermission(approvalProof);',
    "  if (!request) return;",
    // The ask expires with the one human-decision wait every governed layer budgets (PR #3452 review).
    `  const metadata = { ...request.metadata, expiresAt: new Date(Date.now() + ${String(GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS)}).toISOString() };`,
    ...(version === "v1"
      ? [
          "  await context.ask({ permission: governedPermission, patterns: request.patterns, always: [], metadata });",
        ]
      : v2GovernedAskSource()),
    "}",
  ];
}

// V2 plugin tools have no native ask API: the ask goes to Keiko's governed approval lane over the
// tool facade transport. A step the human declined, or nobody decided in time, comes back as the
// call's own refusal result, which the tool returns to the model in place of the call (ADR-0124 D6).
function v2GovernedAskSource(): readonly string[] {
  return [
    "  const endpoint = process.env.KEIKO_TOOL_FACADE_URL;",
    "  const capability = process.env.KEIKO_TOOL_FACADE_CAPABILITY;",
    "  const runId = process.env.KEIKO_CODING_RUN_ID;",
    '  if (!endpoint || !capability || !runId) throw new Error("keiko-tool-unavailable");',
    "  const seed = approvalProof.actionId;",
    '  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed));',
    '  const id = "per_" + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);',
    // #3612: the ask names its tool call, so the server can settle the call with the decision.
    "  const body = JSON.stringify({ action: 'permission-request', runId, actionId: seed, properties: { id, sessionID: context.sessionID, permission: governedPermission, patterns: request.patterns, always: [], metadata } });",
    // Bun ends a fetch that receives nothing for 5 minutes unless `timeout: false` is set; a human
    // approval may take up to an hour, so the AbortSignal above is the only bound (2026-11-29).
    `  const response = await facadeFetch(endpoint, { method: "POST", redirect: "manual", timeout: false, signal: AbortSignal.timeout(${String(outlastingPauseHold(GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS + GOVERNED_TOOL_SETTLEMENT_GRACE_MS))}), headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" }, body }, assertOpen);`,
    // A pause that ended without Resume answers 410 with a closed code (#4698 review): the ask ends
    // as an interruption, never as an invalid refusal result.
    '  if (response.status === 410) throw new Error("keiko-run-pause-ended");',
    "  if (response.status === 409) return refusalResult(response);",
    '  if (!response.ok || response.type === "opaqueredirect") throw new Error("keiko-tool-denied");',
    "}",
    // The call's own refusal result, which the tool returns in place of the call.
    "async function refusalResult(response) {",
    "  const text = await response.text();",
    '  if (text.length > MAX_RESPONSE_BYTES) throw new Error("keiko-tool-oversized");',
    "  const result = JSON.parse(text);",
    '  if (!validResult(result)) throw new Error("keiko-tool-invalid");',
    "  return { content: modelContent(result, text), output: result, metadata: {} };",
  ];
}

interface ToolSourceFormat {
  readonly start: readonly string[];
  readonly validation: readonly string[];
  readonly statusGuard: string;
  readonly identity: string;
  readonly approval: readonly string[];
  readonly assertOpen: readonly string[];
  /** The facade reader's check, before each retry, that the invocation is still open. */
  readonly retryOpenCheck: string;
  readonly subscribeAbort: readonly string[];
  readonly unsubscribeAbort: readonly string[];
  readonly result: string;
  readonly registrationEnd: readonly string[];
  readonly end: readonly string[];
}

function toolSourceFormat(
  action: GeneratedToolAction,
  name: string | undefined,
  version: "v1" | "v2",
  nativeCodeMode: boolean,
): ToolSourceFormat {
  if (version === "v1")
    return {
      start: [],
      validation: [],
      statusGuard:
        '  if (!["completed", "failed", "denied", "invalid", "cancelled", "timeout", "busy", "observed"].includes(value.status)) return false;',
      identity:
        "    const identity = `${context.sessionID}:${context.callID || context.messageID}`;",
      approval: ["    await askForGovernedPermission(args, context, approvalProof);"],
      assertOpen: [],
      retryOpenCheck: "",
      subscribeAbort: ['    context.abort.addEventListener("abort", abort, { once: true });'],
      unsubscribeAbort: ['      context.abort.removeEventListener("abort", abort);'],
      result: "      return { title: action, output: modelContent(result, text), metadata: {} };",
      registrationEnd: ["};"],
      end: [],
    };
  return {
    start: [`function register_${name ?? action}(editor) {`],
    validation: v2ResultEnvelopeSource(action),
    statusGuard: "  if (!validCanonicalEnvelope(value)) return false;",
    identity: `    args = JSON.parse(JSON.stringify(args)); const identity = await captureInvocationIdentity(context, ${String(nativeCodeMode)});`,
    approval: [
      `    const refusal = await askForGovernedPermission(args, context, approvalProof, () => assertInvocationOpen(context, ${String(nativeCodeMode)}));`,
      "    if (refusal !== undefined) return refusal;",
    ],
    assertOpen: [`    assertInvocationOpen(context, ${String(nativeCodeMode)});`],
    retryOpenCheck: `, () => assertInvocationOpen(context, ${String(nativeCodeMode)})`,
    subscribeAbort: [],
    unsubscribeAbort: [],
    // `truncated` is the producer's own opt-out: a result that already says whether it was cut is
    // never shortened again at the model-visible cap, which would cut the facade's JSON in the
    // middle. The facade bounds every result itself (CODING_TOOL_MAX_BODY_BYTES, per-tool windows).
    result:
      "      return { content: modelContent(result, text), output: result, metadata: { truncated: false } };",
    registrationEnd: ["      });"],
    end: ["}"],
  };
}

// eslint-disable-next-line max-lines-per-function -- emitted dependency-free tool source keeps all transport gates visible.
function toolSource(
  action: GeneratedToolAction,
  schemas: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  name?: string,
  version: "v1" | "v2" = "v1",
  nativeCodeMode = false,
): string {
  const argumentNames = Object.keys(schemas);
  const format = toolSourceFormat(action, name, version, nativeCodeMode);
  // The literal (non-model-supplied) wire fields for a fixed-shape git/delivery action, e.g.
  // `{ operation: "stage", phase: "propose" }`. `git-execute` builds its wire `action` and these
  // fields entirely from the model-supplied `kind` at call time instead (see the `wireAction`
  // override below), so it deliberately keeps the descriptive `action` literal here.
  const wire = wireRequestFor(action) ?? { action, literal: {} };
  return [
    ...format.start,
    `const MAX_RESPONSE_BYTES = ${String(CODING_TOOL_MAX_BODY_BYTES)};`,
    `const TIMEOUT_MS = ${String(toolClientTimeoutMs(action))};`,
    `const action = ${JSON.stringify(action)};`,
    `const wireAction = ${JSON.stringify(wire.action)};`,
    `const literalFields = ${JSON.stringify(wire.literal)};`,
    `const argumentNames = ${JSON.stringify(argumentNames)};`,
    `const inputSchemas = ${JSON.stringify(schemas)};`,
    ...format.validation,
    "function validResult(value) {",
    '  if (!value || typeof value !== "object" || Array.isArray(value)) return false;',
    format.statusGuard,
    '  if ((action !== "read" && action !== "discover" && action !== "egress") || value.status !== "completed") return true;',
    "  const read = value.read;",
    '  if (!read || typeof read !== "object" || Array.isArray(read) || typeof read.text !== "string" || !Number.isSafeInteger(read.byteCount) || !/^[a-f0-9]{64}$/.test(read.digest)) return false;',
    '  if (action !== "read" && action !== "discover") return true;',
    "  if (!Number.isSafeInteger(read.totalLines) || read.totalLines < 0) return false;",
    "  return read.nextStartLine === undefined || (Number.isSafeInteger(read.nextStartLine) && read.nextStartLine >= 2);",
    "}",
    ...GOVERNED_TOOL_MODEL_CONTENT_SOURCE,
    ...toolSourceRegistration(action, name, version, nativeCodeMode),
    "    const endpoint = process.env.KEIKO_TOOL_FACADE_URL;",
    "    const capability = process.env.KEIKO_TOOL_FACADE_CAPABILITY;",
    '    if (!endpoint || !capability) throw new Error("keiko-tool-unavailable");',
    format.identity,
    "    const request = { action: wireAction, actionId: identity, idempotencyKey: identity, ...literalFields };",
    "    for (const name of argumentNames) request[name] = args[name];",
    '    if (action === "verification" && request.targetPath === "") delete request.targetPath;',
    // #3902 AC2: keiko_git_stage proposes unstaging with `unstage: true`; the wire carries the
    // operation, never the flag -- codingToolIpc.ts's exact-key parsers would reject it.
    '    if (action === "git-stage") {',
    '      if (args.unstage === true) request.operation = "unstage";',
    "      delete request.unstage;",
    "    }",
    // #3902 AC2: keiko_git_sync's `pull` flag selects the operation; the wire carries the
    // operation, never the flag.
    '    if (action === "git-sync") {',
    '      request.operation = args.pull === true ? "pull" : "fetch";',
    "      delete request.pull;",
    "    }",
    // #3907: keiko_git_branch's `name` is the wire's `branchName`.
    '    if (action === "git-branch") {',
    "      request.branchName = args.name;",
    "      delete request.name;",
    "    }",
    // git-execute is the one action whose wire shape depends on a model-supplied argument
    // (`kind`): redeeming a stage or unstage proposal posts `{action:"git",operation:kind,...}`
    // while redeeming a commit/push/pull-request proposal posts `{action:"delivery",intent:kind,...}`.
    // `kind` itself is never a wire field -- codingToolIpc.ts's exact-key parsers would reject it.
    '    if (action === "git-execute") {',
    '      const index = args.kind === "stage" || args.kind === "unstage";',
    '      request.action = index ? "git" : "delivery";',
    '      request.phase = "execute";',
    "      if (index) request.operation = args.kind;",
    "      else request.intent = args.kind;",
    "      delete request.kind;",
    "    }",
    // repository-search is the one action whose wire shape nests the model-supplied arguments:
    // codingToolIpc.ts's `searchRequest` parser requires the exact keys
    // `["action","actionId","idempotencyKey","repositoryRequest"]`, so the flat fields the loop
    // above just set are moved under `repositoryRequest` (with the fixed `kind: "search"`) and
    // removed from the top level rather than left alongside it.
    '    if (action === "repository-search") {',
    '      request.repositoryRequest = { kind: "search", mode: args.mode, query: args.query, caseSensitive: args.caseSensitive, includeGlobs: args.includeGlobs, excludeGlobs: args.excludeGlobs, maxResults: args.maxResults };',
    "      for (const name of argumentNames) delete request[name];",
    "    }",
    "    const approvalProof = await toolApprovalProof(request);",
    ...format.assertOpen,
    ...format.approval,
    "    if (approvalProof) request.approvalProof = { approvalId: approvalProof.approvalId, approvalDigest: approvalProof.approvalDigest };",
    ...format.assertOpen,
    "    const body = JSON.stringify(request);",
    "    const controller = new AbortController();",
    "    const abort = () => controller.abort();",
    ...format.subscribeAbort,
    "    const timeout = setTimeout(abort, TIMEOUT_MS);",
    "    try {",
    // Bun ends a fetch that receives nothing for 5 minutes unless `timeout: false` is set; a human
    // approval may take up to an hour, so the AbortSignal above is the only bound (2026-11-29).
    '      const response = await facadeFetch(endpoint, { method: "POST", redirect: "manual", timeout: false, signal: controller.signal, headers: { Authorization: `Bearer ${capability}`, "Content-Type": "application/json" }, body }' +
      format.retryOpenCheck +
      ");",
    '      if (response.status === 410) throw new Error("keiko-run-pause-ended");',
    '      if (!response.ok || response.type === "opaqueredirect" || response.body === null) throw new Error("keiko-tool-denied");',
    "      const reader = response.body.getReader();",
    "      const chunks = [];",
    "      let total = 0;",
    "      for (;;) {",
    "        const chunk = await reader.read();",
    "        if (chunk.done) break;",
    "        total += chunk.value.length;",
    '        if (total > MAX_RESPONSE_BYTES) throw new Error("keiko-tool-oversized");',
    "        chunks.push(chunk.value);",
    "      }",
    "      const bytes = new Uint8Array(total);",
    "      let offset = 0;",
    "      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }",
    '      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);',
    "      const result = JSON.parse(text);",
    '      if (!validResult(result)) throw new Error("keiko-tool-invalid");',
    format.result,
    "    } finally {",
    "      clearTimeout(timeout);",
    ...format.unsubscribeAbort,
    "    }",
    "  },",
    ...format.registrationEnd,
    ...governedPermissionSource(version),
    ...format.end,
  ].join("\n");
}

function toolSourceRegistration(
  action: GeneratedToolAction,
  name: string | undefined,
  version: "v1" | "v2",
  nativeCodeMode: boolean,
): readonly string[] {
  if (version === "v1") {
    return [
      "export default {",
      `  description: ${JSON.stringify(toolDescription(action))},`,
      "  args: inputSchemas,",
      "  async execute(args, context) {",
    ];
  }
  return [
    "      editor.add({",
    `        name: ${JSON.stringify(name)},`,
    `        description: ${JSON.stringify(toolDescription(action))},`,
    "        input: { type: 'object', properties: inputSchemas, required: argumentNames, additionalProperties: false },",
    "        output: resultSchema,",
    `        options: { permission: ${JSON.stringify(name)}, codemode: ${String(nativeCodeMode)} },`,
    "        async execute(args, context) {",
  ];
}
