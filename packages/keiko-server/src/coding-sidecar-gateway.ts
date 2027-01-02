import { requiresReasoningContinuation } from "./coding-reasoning-continuation.js";
import { productAskHuman } from "./ask-human/product.js";
import {
  WORKBENCH_INFORMATION_STOP,
  workbenchAskHumanGateway,
  type WorkbenchGatewayDisposition,
} from "./ask-human/workbench-gateway.js";
import { ASK_HUMAN_GUIDANCE } from "./ask-human/model-guidance.js";
import {
  WORKBENCH_ASK_HUMAN_ACTION,
  isolateWorkbenchAskHuman,
  nativeWorkbenchRun,
} from "./ask-human/workbench-run.js";
import { protectWorkbenchReceipt } from "./ask-human/workbench-delivery.js";
import { MAX_TIMER_DELAY_MS } from "./abort-race.js";
import {
  addDiscardedUsage,
  foldDiscardedAttempt,
  LiveTextHold,
  TEXTUAL_TOOL_CALL_MAX_RETRIES,
  textualToolCallForm,
  toolIndex,
  withDiscardedAttempts,
  withTextualToolCallHint,
  type DiscardedAttempts,
  type TextualToolCallRecoveryOutcome,
  type ToolIndex,
} from "./coding-textual-tool-call.js";
import { distinctiveSecrets, redactContent } from "@oscharko-dev/keiko-security";
import { currentRedactionSecrets } from "./deps.js";
import { ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS } from "./activity-line-fields.js";
import {
  OPTIONAL_COUNT_FIELD,
  REQUIRED_COUNT_FIELD,
  REQUIRED_OPAQUE_ID_FIELD,
} from "./activity-log-field-shapes.js";
import { gatewaySpendRejectionReason } from "./gateway-spend-budget.js";
import { windowsWorkbenchShellEnabled } from "./coding-runtime/opencodeAgents.js";
import { CodingRuntimeLaunchRejectedError } from "./coding-runtime/launchFailure.js";
import { MAX_RUNTIME_MAX_DURATION_MINUTES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { runtimeMaxDurationMs } from "./coding-runtime/productionRuntimeWorkspaceAuthority.js";
import {
  CancelledError,
  CircuitOpenError,
  ContextOverflowError,
  takeDiscardedGatewayUsage,
  CallerAttemptAdmissionError,
  GatewayError,
  MalformedToolCallError,
  ModelRefusalError,
  ProviderEmptyAnswerError,
  ProviderError,
  ProviderOutputExhaustedError,
  RateLimitError,
  TimeoutError,
  TransportError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { countModelStream } from "./chat-model-progress.js";
import { createHash, randomUUID } from "node:crypto";
import {
  findConfiguredCapability,
  resolveCodingSafeSidecarGatewayProfile,
  toolCallingConfigurationFingerprint,
  ProviderResponseInvalidError,
  ResponseRedactionError,
  toolCallCorrector,
  type Gateway,
  type GatewayCallRequest,
  type GatewayConfig,
  type GatewayRequest,
  type GatewayRetryNotice,
  type GatewayRetryObserver,
  type GatewayStreamChunk,
  type ResolveCodingSafeSidecarGatewayProfileOptions,
  type NormalizedToolCall,
  type NormalizedResponse,
  type ToolDefinition,
  type ToolCallingVerification,
} from "@oscharko-dev/keiko-model-gateway";
import type { ModelTokenAccounting } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { gatewayRouteDeadlineMs } from "./gateway-route-deadline.js";
import {
  pausableRouteDeadline,
  runPauseSendGate,
  type HeldSendResources,
  type PausableRouteDeadline,
} from "./coding-sidecar-gateway-send-gate.js";
import {
  estimateRoutePrompt,
  recordRoutePromptUsage,
  routePromptEstimateOf,
} from "./coding-sidecar-prompt-estimate.js";
import {
  calibrationLayout,
  calibrationPromptTokens,
  promptCalibrationKey,
  type PromptCalibrationMark,
} from "@oscharko-dev/keiko-model-gateway/internal/prompt-calibration";
import type { MarkdownSkillDocument } from "@oscharko-dev/keiko-contracts/bff-wire";
import { protectMarkdownSkillRequest } from "./markdown-skill-admission.js";
import { renderMarkdownSkillInstructions } from "./markdown-skill-prompt.js";
import type {
  ChatMessageContentPart,
  CodingWorkbenchModelSource,
  CodingWorkbenchSidecarGatewayRunMetadata,
  CodingWorkbenchSidecarGatewayResult,
  CodingWorkbenchSidecarGatewayUnavailableReason,
  GatewayVerificationState,
  ModelReasoningEffort,
} from "@oscharko-dev/keiko-contracts";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import { CODING_WORKBENCH_MINIMUM_CODING_CONTEXT_PROMPT_TOKENS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type {
  CodingWorkbenchGatewayEventKind,
  CodingWorkbenchTurnFailureCode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  MODEL_REASONING_EFFORTS,
  codingWorkbenchModelEligibility,
  isToolCallingVerificationFresh,
  validateGatewaySamplingParameters,
  type GatewayEmptyAnswerEvidence,
  type GatewayOutputRepairOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import {
  currentGateway,
  currentGatewayConfig,
  currentConversationReadinessObservation,
  currentConversationReadinessPresentation,
  type RuntimeGatewayConfig,
  type UiHandlerDeps,
} from "./deps.js";
import {
  OPENCODE_RUNTIME_MODEL_ALIAS,
  OPENCODE_RUNTIME_READINESS_PROMPT,
  OPENCODE_RUNTIME_READINESS_REPLY,
} from "./coding-runtime/opencodeLaunchProfile.js";
import {
  createOpenCodeGatewayToolCatalogAdvertisement,
  createOpenCodeNativeToolAdvertisement,
  opencodeGatewayOfferLifetimeMs,
  hasExactOpenCodeVisibleToolContract,
  openCodeVisibleToolNames,
  type OpenCodeToolProfile,
  type OpenCodeGatewayHandlerCoverage,
} from "./coding-runtime/opencodeToolSchemas.js";
import {
  isGatewayMappedMcpToolName,
  isGatewayMappedWindowsShell,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { isAdmittedOpenCodeNativeToolContract } from "./coding-runtime/opencodeNativeTools.js";
import {
  pauseEndedSettled,
  requestDisconnect,
  type CodingRunPauseEnter,
  type CodingRunPausePass,
} from "./coding-runtime/codingRunPauseHold.js";
import type {
  CodingRunLiveness,
  CodingRunLivenessWatch,
} from "./coding-runtime/codingRunLiveness.js";
import type { OpenCodeOptionalToolName } from "./coding-runtime/opencodeLaunchProfile.js";
import { correlationIdOrUnknown, UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  describeError,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import { readJsonObject } from "./files.js";
import { safetyMarginTokensFor } from "@oscharko-dev/keiko-contracts/context-engineering";
import {
  awaitInitializedConversationReadiness,
  ensureCodingWorkbenchContextWindows,
  joinRunningWorkbenchProof,
  isCodingWorkbenchProbePending,
  workbenchToolRetryAfterMs,
  isConversationReadinessCheckRunning,
  renewConversationReadinessFromAnswer,
  withholdRunningWorkbenchProbesForLiveRun,
} from "./gateway-readiness.js";
import { getServerLogger } from "./observability/index.js";
import type { CodingRuntimeConversation } from "./coding-runtime/codingRuntimeContextUsage.js";
import { STREAMING, errorBody, type RouteContext, type RouteResult } from "./routes.js";
import { writeJson } from "./json-route-response.js";
import {
  sseBackpressureReporter,
  type SseBackpressureSignal,
  whenSseWritable,
  writeSseFrame,
} from "./sse-write.js";
import { startSseHeartbeat } from "./sse.js";
import { createCanonicalOpenCodeHandlerCoverage } from "./tool-catalog/catalogToolFacadeBridge.js";
import {
  CODING_SIDECAR_IMAGE_REJECTION_MESSAGES,
  CODING_SIDECAR_IMAGE_REJECTIONS,
  CODING_SIDECAR_MAX_IMAGE_PARTS,
  countImageContentParts,
  isImageUrlContentPartCandidate,
  parseImageUrlContentPart,
  type CodingSidecarImageRejection,
} from "./coding-sidecar-image-parts.js";
import {
  assertModelMistakesBounded,
  withModelMistakeCorrections,
  type ToolCallCorrector,
} from "./coding-sidecar-model-mistakes.js";
import {
  CODING_SIDECAR_DOCUMENT_REJECTION_MESSAGES,
  CODING_SIDECAR_DOCUMENT_REJECTIONS,
  CODING_SIDECAR_MAX_DOCUMENT_PARTS,
  countDocumentContentParts,
  isFileContentPartCandidate,
  parseFileContentPart,
  type CodingSidecarDocumentRejection,
} from "./coding-sidecar-document-parts.js";

const ENABLE_TOKENS = new Set(["1", "true", "on", "yes", "enabled"]);
const CODING_SIDECAR_DISABLED_ENV = "KEIKO_CODING_SIDECAR_DISABLED";
// KEIKO-0681: bounded concurrency for the coding-sidecar gateway chat/completions route,
// mirroring MAX_ACTIVE_CHAT_STREAMS_ENV in chat-stream-handlers.ts. Independent counter
// (not shared with desktop chat) so a bulkhead on one path does not starve the other. Rejected
// callers get a JSON 429 BEFORE any SSE header, so an SDK client can transparently retry.
export const MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV = "KEIKO_CODING_SIDECAR_MAX_ACTIVE_REQUESTS";
const DEFAULT_MAX_ACTIVE_CODING_GATEWAY_REQUESTS = 16;
const HARD_MAX_ACTIVE_CODING_GATEWAY_REQUESTS = 64;
let activeCodingGatewayRequests = 0;
// Calls that gave their slot back while their run was paused and wait to take one again, in arrival
// order; a freed slot is handed to the first of them in the same step (#4698 lab audit).
const gatewaySlotWaiters: (() => void)[] = [];

function maxActiveCodingGatewayRequests(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV];
  if (raw === undefined || raw.trim().length === 0)
    return DEFAULT_MAX_ACTIVE_CODING_GATEWAY_REQUESTS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_ACTIVE_CODING_GATEWAY_REQUESTS;
  return Math.min(parsed, HARD_MAX_ACTIVE_CODING_GATEWAY_REQUESTS);
}

// Test seam: not exported via index.ts. Module state; parallel test files each get their own
// module instance, so a reset keeps cases order-independent.
export function _resetActiveCodingGatewayRequestsForTests(): void {
  activeCodingGatewayRequests = 0;
  gatewaySlotWaiters.length = 0;
}

/**
 * One admitted model call of a run (#3384 wave-3 W3-3 "needs"). Keiko does not limit tokens
 * (#4346): `admitGatewayModelCall` only asks the run's authority whether the call may be
 * dispatched, and the call's pre-call ESTIMATE is not charged against anything. The exactly-once
 * settlement guard remains so the run's effort roll-up and the usage line record the provider's
 * REAL reported usage once known, instead of the estimate.
 */
interface PromptTokenReservation {
  readonly capability: string;
  readonly reservedPromptTokens: number;
  /**
   * The opaque identity the admitted reservation answered (#3873 run effort roll-up), handed back
   * with the settlement so the call is timed from its own reservation, never from another call's
   * of the same size. Absent when the authenticator answered none.
   */
  readonly modelCallId?: number | undefined;
  /**
   * The conversation this call belongs to, as digests. The route sees one run, but a run can hold
   * several conversations (subagents, forks) whose prompts differ in size; the context usage of a
   * call is attributed by this (#4359).
   */
  readonly conversation: CodingRuntimeConversation;
  /** What the provider's reported prompt usage is recorded against for later calibration. */
  readonly calibrationMark?: PromptCalibrationMark | undefined;
  settled: boolean;
  settlement?: PromptTokenSettlement;
}

interface PromptTokenSettlement {
  readonly promptTokens: number;
  readonly source: "provider-reported" | "reserved-estimate" | "released-unspent";
  readonly status: "settled" | "retained-after-refusal" | "unverified" | "not-wired";
}

function observedPromptSettlement(
  outcome: unknown,
  selected: PromptTokenSettlement,
  unverified: PromptTokenSettlement,
): PromptTokenSettlement {
  if (!isRecord(outcome)) return unverified;
  if (outcome.ok === true) return selected;
  if (outcome.ok === false) return { ...unverified, status: "retained-after-refusal" };
  return unverified;
}

function observeReportedPromptUsage(
  deps: UiHandlerDeps,
  reservation: PromptTokenReservation,
  promptTokens: number,
): void {
  // Only a report whose cache layout is known reaches here (see `settlePromptTokenReservation`).
  recordRoutePromptUsage(reservation.calibrationMark, promptTokens);
  runtimeCapabilityAuthenticator(deps)?.observeProviderPromptTokens?.(
    reservation.capability,
    promptTokens,
    reservation.conversation,
    reservation.modelCallId,
  );
}

/**
 * Settles an admitted model call. `actualPromptTokens` is the provider's real reported
 * usage when known; when the outcome is uncertain (dispatched but no usage was ever observed — a
 * mid-flight failure or cancellation) the estimate is recorded as spent, matching
 * the shared Model Gateway spend ledger's conservative-accounting rule. A no-op past the first call, so callers
 * may settle defensively from more than one exit path. Absent `settlePromptTokens` on the injected
 * authenticator (not every deployment wires it) is a silent no-op, never a failure.
 */
function settlePromptTokenReservation(
  deps: UiHandlerDeps,
  reservation: PromptTokenReservation,
  reportedUsage?: NormalizedResponse["usage"],
  discardedPromptTokens = 0,
): PromptTokenSettlement {
  // The shared gateway's normalized count: the whole prompt, cache tokens the provider reports
  // beside `prompt_tokens` included, so a cache-exclusive provider cannot under-calibrate.
  const actualPromptTokens =
    reportedUsage === undefined ? undefined : calibrationPromptTokens(reportedUsage);
  // An ambiguous cache layout cannot say whether the figure is the prompt's size or only its
  // uncached part: it is neither calibrated from, nor shown as the run's measured context size, nor
  // settled as provider-reported. The call settles on the reserved estimate, labelled as such, so a
  // real figure is never presented as a measurement it is not (the shared gateway's rule).
  const providerReported =
    actualPromptTokens !== undefined &&
    actualPromptTokens > 0 &&
    reportedUsage !== undefined &&
    calibrationLayout(reportedUsage) === "known";
  // The run's context usage reads the prompt size the provider reported for this call: the one
  // fact every native run sends through this gateway, whatever events its runtime emits (#4359).
  if (providerReported && !reservation.settled)
    observeReportedPromptUsage(deps, reservation, actualPromptTokens);
  return applyPromptTokenSettlement(deps, reservation, {
    promptTokens:
      (providerReported ? actualPromptTokens : reservation.reservedPromptTokens) +
      discardedPromptTokens,
    source: providerReported ? "provider-reported" : "reserved-estimate",
  });
}

/**
 * The prompt tokens of the attempts the gateway discarded on its way to this answer (#3873 review):
 * a steered repair's first answer, a catalog-rejected tool call, a stream that failed after its
 * usage arrived. The provider processed them, so the run's recorded usage counts them beside the
 * answer's own prompt.
 */
function discardedPromptTokens(response: NormalizedResponse): number {
  return response.discardedAttemptUsage?.promptTokens ?? 0;
}

/**
 * Releases an admission whose provider call never ran — the client would not take the opening
 * SSE frame, so the buffered path never called the chat factory and the streamed path never pulled
 * the gateway's generator. The conservative rule above records the estimate only for a call that
 * WAS dispatched; here nothing was spent, so the call records no usage (#3602 review). Same idempotence and same not-wired fallback as a settlement.
 */
function releasePromptTokenReservation(
  deps: UiHandlerDeps,
  reservation: PromptTokenReservation,
): PromptTokenSettlement {
  return applyPromptTokenSettlement(deps, reservation, {
    promptTokens: 0,
    source: "released-unspent",
  });
}

function applyPromptTokenSettlement(
  deps: UiHandlerDeps,
  reservation: PromptTokenReservation,
  usage: Pick<PromptTokenSettlement, "promptTokens" | "source">,
): PromptTokenSettlement {
  if (reservation.settled) {
    if (reservation.settlement === undefined) throw new TypeError("missing prompt settlement");
    return reservation.settlement;
  }
  reservation.settled = true;
  const unverified: PromptTokenSettlement = {
    promptTokens: reservation.reservedPromptTokens,
    source: "reserved-estimate",
    status: "unverified",
  };
  const selected: PromptTokenSettlement = { ...usage, status: "settled" };
  reservation.settlement = unverified;
  const authenticator = runtimeCapabilityAuthenticator(deps);
  if (authenticator?.settlePromptTokens === undefined) {
    reservation.settlement = { ...selected, status: "not-wired" };
    return reservation.settlement;
  }
  const outcome =
    reservation.modelCallId === undefined
      ? authenticator.settlePromptTokens(
          reservation.capability,
          reservation.reservedPromptTokens,
          usage.promptTokens,
        )
      : authenticator.settlePromptTokens(
          reservation.capability,
          reservation.reservedPromptTokens,
          usage.promptTokens,
          reservation.modelCallId,
        );
  reservation.settlement = observedPromptSettlement(outcome, selected, unverified);
  return reservation.settlement;
}

const CODING_SIDECAR_GATEWAY_ERROR_CODE = "CODING_SIDECAR_UNAVAILABLE";
const CODING_SIDECAR_GATEWAY_ROUTE = "POST /api/coding-sidecar/gateway/chat/completions";
const CODING_SAFE_SIDECAR_GATEWAY_PROFILE_ID = "coding-safe-openai-compatible";
const SIDECAR_SSE_HEARTBEAT_MS = 5_000;
// Bytes per token the sidecar ESTIMATES usage with. It never ends an answer by itself: a legitimate answer can be denser than this.
const OUTPUT_BYTES_PER_TOKEN_LIMIT = 4;
// The runaway backstop for a provider that ignores its output limit: a turn is cut only once its
// output is this many bytes per allowed token. It sits at twice the estimate so that dense tokenizers,
// escaped tool arguments and whitespace-heavy files that obey `max_tokens` are never cut mid-answer,
// and is applied identically while streaming and on the finished answer. A reasoning is bounded by
// the same allowance (owner decision 2026-11-24: eight bytes per token, one constant for both).
const OUTPUT_BYTES_PER_TOKEN_BACKSTOP = 8;
// The #2680 live-probe fingerprint (many model requests, zero keiko_* facade calls) becomes
// judgeable once the replayed history holds the two system messages, the task prompt, and three
// assistant/user rounds without one governed tool call; legitimate coding turns read a file
// within their first rounds.
const TOOL_ADOPTION_GAP_MESSAGE_THRESHOLD = 9;
const GOVERNED_TOOL_NAME_PREFIX = "keiko_";
const MODEL_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(MODEL_REASONING_EFFORTS);

/** A media part count on the request line: present only when the request carries such parts. */
const MEDIA_PART_COUNT_FIELD = { type: "integer", dataClass: "count", required: false } as const;

/**
 * Where `estimatedPromptTokens` came from: the local tokenizer, or the provider's reported usage of
 * the prefix this request extends plus the estimated growth. `localPromptTokens` is the local figure
 * either way. Optional only because lines written before these fields existed lack them.
 */
const PROMPT_ESTIMATE_SOURCE_FIELDS = {
  promptEstimateSource: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["local", "usage-calibrated"],
  },
  localPromptTokens: { type: "integer", dataClass: "count", required: false },
} as const;

function promptEstimateSourceEvidence(parsed: object): {
  readonly promptEstimateSource?: "local" | "usage-calibrated";
  readonly localPromptTokens?: number;
} {
  const estimate = routePromptEstimateOf(parsed);
  return estimate === undefined
    ? {}
    : { promptEstimateSource: estimate.source, localPromptTokens: estimate.localTokens };
}

const CODING_SIDECAR_GATEWAY_REQUEST_VALIDATED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.request-validated",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.logValidatedRequestBounds",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    maxRequestBytes: { type: "integer", dataClass: "count", required: true },
    inputTokenLimit: { type: "integer", dataClass: "count", required: false },
    admissiblePromptTokens: { type: "integer", dataClass: "count", required: false },
    maxPromptTokens: { type: "integer", dataClass: "count", required: true },
    estimatedPromptTokens: { type: "integer", dataClass: "count", required: true },
    ...PROMPT_ESTIMATE_SOURCE_FIELDS,
    // #3591 (1.1.7): the output allowance sent with this request, clamped to the window that
    // remains after the prompt — the value an output-exhausted turn has to be read against.
    maxOutputTokens: { type: "integer", dataClass: "count", required: false },
    inputMessageCount: { type: "integer", dataClass: "count", required: true },
    offeredToolCount: { type: "integer", dataClass: "count", required: false },
    // #3873 (F23): how many prior assistant messages carried nothing but the reasoning of a turn that
    // already ran and were dropped before the gateway request was built, so the estimate above and
    // `inputMessageCount` describe what is actually sent upstream. A count; the reasoning is never
    // recorded. `required: false` only because a record written before this field existed lacks it.
    droppedReasoningMessageCount: { type: "integer", dataClass: "count", required: false },
    // #4944: how many refused tool calls of the history carry a correction for the model, and how
    // many rounds in a row brought nothing but such mistakes. Present only when there are any.
    correctedToolCallCount: { type: "integer", dataClass: "count", required: false },
    mistakenToolRoundCount: { type: "integer", dataClass: "count", required: false },
    // #3907 AC3: how many assistant messages of the history carry text beside their tool calls; the
    // gateway resends that text upstream as the model wrote it. A count; the text is never recorded.
    toolCallTextMessageCount: { type: "integer", dataClass: "count", required: false },
    reasoningContinuationMessages: { type: "integer", dataClass: "count", required: false },
    reasoningContinuationBytes: { type: "integer", dataClass: "count", required: false },
    // #3897 S14: how many validated image parts the request carries; present only when it carries
    // any. The count is part of what `estimatedPromptTokens` is charged for (the gateway's image
    // allowance per image); the images themselves are never recorded.
    imageCount: MEDIA_PART_COUNT_FIELD,
    // #3906: how many validated PDF document parts the request carries; present only when it
    // carries any. Like an image, each takes the gateway's media allowance; never recorded itself.
    documentCount: MEDIA_PART_COUNT_FIELD,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-sidecar-gateway-request"],
  proofIds: ["coding-sidecar.gateway.request-validated.line"],
  releaseImpact: "patch",
});

// #4025, #3897 review: the private skill a run's task turn was bound to, attached to one productive
// dispatch. Its identity (revision and digest) and sizes only; the skill body is never recorded.
const CODING_SIDECAR_GATEWAY_SKILL_ATTACHED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.skill-attached",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.logSkillAttached",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    skillRevision: { type: "integer", dataClass: "count", required: true },
    skillDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    skillByteCount: { type: "integer", dataClass: "count", required: true },
    // The request's estimate with the skill attached, the figure admission is checked against.
    estimatedPromptTokens: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-sidecar-gateway-request"],
  proofIds: ["coding-sidecar.gateway.skill-attached.line"],
  releaseImpact: "minor",
});

const CODING_SIDECAR_GATEWAY_READINESS_INSUFFICIENT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.readiness-insufficient",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.gatewayReadinessProjection",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "model-context-window-insufficient",
        "no-tool-calling",
        "tool-calling-unverified",
        "model-verification-pending",
        "conversation-not-ready",
      ],
    },
    storedReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["model-context-window-insufficient", "no-tool-calling", "tool-calling-unverified"],
    },
    inputTokenLimit: { type: "integer", dataClass: "count", required: false },
    availablePromptTokens: { type: "integer", dataClass: "count", required: false },
    maxPromptTokens: { type: "integer", dataClass: "count", required: false },
    minimumRequiredPromptTokens: { type: "integer", dataClass: "count", required: false },
    probeMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["passive", "pending", "cooldown"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "capability",
  failureClasses: ["coding-sidecar-gateway-readiness"],
  proofIds: ["coding-sidecar.gateway.readiness-insufficient.line"],
  releaseImpact: "patch",
});

const CODING_SIDECAR_GATEWAY_TOOL_AVAILABILITY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.tool-availability",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.resolveToolCatalogHandlerCoverage",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    handlerSetDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    unavailableOptionalTools: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      maxItems: 4,
      values: ["keiko_research_fetch", "keiko_skill_discover", "keiko_skill", "keiko_child_agent"],
    },
    unavailableOptionalToolCount: { type: "integer", dataClass: "count", required: true },
    offeredOptionalTools: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      maxItems: 4,
      values: ["keiko_research_fetch", "keiko_skill_discover", "keiko_skill", "keiko_child_agent"],
    },
    offeredOptionalToolCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["coding-sidecar-tool-availability"],
  proofIds: ["coding-sidecar.gateway.tool-availability.line"],
  releaseImpact: "patch",
});

// #3390 closeout (AGENTS.md §8): every rejection this route can hand back gets ONE body-free
// activity-log line carrying the REASON, so a defect is reconstructable from the log alone instead
// of only the opaque HTTP status the client saw. `reason` is this closed vocabulary — never a raw
// message — and is threaded through every 400/403 rejection path below via `logGatewayRejection`.
// The readiness projection (`/api/coding-sidecar/gateway/profile`) demoting an otherwise
// "available" profile because its context window cannot survive a real request gets its own op:
// it is not a per-request rejection, it is a standing state of the profile itself.

type CodingSidecarGatewayRejectionReason =
  | "request-too-large"
  | "body-not-json"
  | "body-empty-messages"
  | "message-shape-invalid"
  | "content-part-unsupported"
  | CodingSidecarImageRejection
  | CodingSidecarDocumentRejection
  | "tools-not-openai-compatible"
  | "invalid-sampling"
  | "input-messages-exceeded"
  | "prompt-tokens-exceeded"
  | "invalid-model"
  | "reasoning-continuation-invalid"
  | "tool-contract-drift"
  | "tool-contract-missing"
  | "tool-contract-empty"
  | "origin-not-allowed"
  | "runtime-model-call-denied"
  | "capability-authenticator-unavailable"
  | "capability-missing"
  | "capability-invalid"
  | "spend-bound-unavailable"
  | "spend-ledger-unavailable"
  | "spend-budget-invalid"
  | "spend-pricing-unavailable"
  | "spend-budget-exceeded"
  | "skill-unavailable"
  | "pause-ended"
  | "unclassified-rejection";

const CODING_SIDECAR_GATEWAY_REJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.rejected",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.logGatewayRejection",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "request-too-large",
        "body-not-json",
        "body-empty-messages",
        "message-shape-invalid",
        "content-part-unsupported",
        "image-part-invalid",
        "image-mime-unsupported",
        "image-part-too-large",
        "image-count-exceeded",
        "image-input-unsupported",
        "document-part-invalid",
        "document-mime-unsupported",
        "document-part-too-large",
        "document-count-exceeded",
        "document-input-unsupported",
        "tools-not-openai-compatible",
        "invalid-sampling",
        "input-messages-exceeded",
        "prompt-tokens-exceeded",
        "invalid-model",
        "reasoning-continuation-invalid",
        "tool-contract-drift",
        "tool-contract-missing",
        "tool-contract-empty",
        "origin-not-allowed",
        "runtime-model-call-denied",
        "capability-authenticator-unavailable",
        "capability-missing",
        "capability-invalid",
        "spend-bound-unavailable",
        "spend-ledger-unavailable",
        "spend-budget-invalid",
        "spend-pricing-unavailable",
        "spend-budget-exceeded",
        "skill-unavailable",
        "pause-ended",
        "unclassified-rejection",
      ],
    },
    runId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    expectedToolCount: { type: "integer", dataClass: "count", required: false },
    receivedToolCount: { type: "integer", dataClass: "count", required: false },
    unexpectedToolCount: { type: "integer", dataClass: "count", required: false },
    missingToolCount: { type: "integer", dataClass: "count", required: false },
    toolMismatchSha256: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    estimatedPromptTokens: { type: "integer", dataClass: "count", required: false },
    ...PROMPT_ESTIMATE_SOURCE_FIELDS,
    inputTokenLimit: { type: "integer", dataClass: "count", required: false },
    maxPromptTokens: { type: "integer", dataClass: "count", required: false },
    // #3591 review: the bound the prompt was actually admitted against — `maxPromptTokens` less
    // the safety margin and the minimum output allowance (`admissiblePromptTokens`).
    admissiblePromptTokens: { type: "integer", dataClass: "count", required: false },
    inputMessageCount: { type: "integer", dataClass: "count", required: false },
    maxInputMessages: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-sidecar-gateway-rejection"],
  proofIds: ["coding-sidecar.gateway.rejected.line"],
  releaseImpact: "patch",
});

// #3873 (F17, F23): the gateway's one steered repair of an answer the model could not use — one that
// exhausted its output budget, or ended after reasoning without a tool call or any text — on every
// settlement line of a turn: whether it ran, and how the repaired attempt ended, so an
// `output-exhausted` or `empty-answer` turn the runtime may not retry names its cause, and a
// recovered turn shows the repair that saved it. `exhausted-again` and `empty-again` name how the
// repaired attempt ended (the whole budget spent once more; no text or tool call once more),
// whichever failure triggered the repair; `gateway.retry.scheduled` names that trigger. `required:
// false` only because a record written before these fields existed lacks them; every line written
// since carries `repairAttempted`, and `repairOutcome` whenever a repair ran.
const OUTPUT_REPAIR_FIELDS = {
  repairAttempted: { type: "boolean", dataClass: "closed-enum", required: false },
  repairOutcome: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["recovered", "exhausted-again", "empty-again", "failed"],
  },
} as const;

const CODING_SIDECAR_GATEWAY_TURN_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.turn-failed",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.reportGatewayTurnFailure",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    revision: { type: "integer", dataClass: "count", required: true },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["running", "paused"],
    },
    failureCode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "provider-failed",
        "stream-incomplete",
        "turn-rejected",
        "output-exhausted",
        "empty-answer",
        "invalid-tool-call",
        "context-overflow",
      ],
    },
    published: { type: "boolean", dataClass: "closed-enum", required: true },
    publicationReason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "published",
        "event-hub-unavailable",
        "terminal-run",
        "invalid-event",
        "sequence-exhausted",
        "capacity-pressure",
      ],
    },
    // Whether the answer to the runtime lets it retry the turn: `refused` for a provider rejection
    // no retry can change, which the runtime reads as final (lab 2026-09-26), and for an exhausted
    // or empty answer whose one steered repair failed the same way again (#3873, F17, F23).
    runtimeRetry: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["allowed", "refused"],
    },
    // #3873 review (PR #3876): `provider-failed` names a provider that rejected the turn and one that
    // stayed unavailable alike. `true` marks the second — a retryable provider status (408, 429,
    // 5xx), a rate limit or an open breaker that outlasted the gateway's outage window — so a run
    // that ends on this failure settles `provider-unavailable` and the log shows why. Absent for
    // every other failure; `required: false` because a line written before this field existed
    // lacks it.
    providerUnavailable: { type: "boolean", dataClass: "closed-enum", required: false },
    // How many consecutive provider-unavailable windows the run has now spent, on a
    // `providerUnavailable` failure. The runtime retries each one; at the cap (two) the turn is
    // refused (`runtimeRetry=refused`) and answered with the closed unavailable message, so a
    // gateway that never recovers no longer holds the run in "waiting for the model" without end.
    unavailableWindowCount: { type: "integer", dataClass: "count", required: false },
    ...OUTPUT_REPAIR_FIELDS,
    // O-11: on a turn that failed because the answer ended without text or a tool call, what the
    // provider's own usage says about it: `provider-reported-output` (it reported completion tokens
    // above zero, so it generated output that never arrived), `no-provider-output` (zero) or
    // `usage-unavailable` (it sent no usage). `providerCompletionTokens` is that count, absent when
    // the provider sent none. Closed word and a count only.
    emptyAnswerEvidence: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["provider-reported-output", "no-provider-output", "usage-unavailable"],
    },
    providerCompletionTokens: { type: "integer", dataClass: "count", required: false },
    // The Keiko-code frames and cause classes of the failure, when the turn failed on an error
    // (PR #3617 review): a model-answer failure writes no error-level diagnostic, so this line is
    // where its frames live.
    ...ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-sidecar-gateway-turn-failure"],
  proofIds: ["coding-sidecar.gateway.turn-failed.emitted-line"],
  releaseImpact: "patch",
});

// #3873 review: while the gateway rides out a provider outage the turn waits silently, and the
// Workbench's run status read "Waiting for the model" for the whole window. The first retry of an
// unavailable provider, or the first wait of a call's admission behind the circuit breaker or a
// provider cooldown, is published to the run's event replay as `model-gateway-retrying` (again when
// a later frame of the run superseded it while the call kept retrying, which ends the phase on the
// client), the answer that ends the outage as `model-gateway-recovered`, and a call the run
// cancelled before either as `model-gateway-retry-stopped`. This line records each publication and
// whether it reached the replay, so the status the operator saw can be rebuilt from the log. Counts
// and closed words only: the provider attempt that was retried and the policy it ran under, or the
// reason the admission was held.
const CODING_SIDECAR_GATEWAY_RETRY_SURFACED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.retry-surfaced",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.surfaceGatewayRetry",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    revision: { type: "integer", dataClass: "count", required: true },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["running", "paused"],
    },
    // `retry-stopped`: the call was retried or held and ended with neither an answer nor a
    // turn-failure frame, because the run cancelled it (a client that went away, a transport that
    // was cut, the route deadline); no answer recovered the outage and nothing is retrying it now.
    fact: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["retrying", "recovered", "retry-stopped"],
    },
    // What the `retrying` fact followed, and the policy the call ran under; only on a `retrying`
    // fact. A retry carries the failed PROVIDER `attempt` it followed, counted from 1: the call's
    // steered repair is not a provider attempt and is not counted, so after a repair this is lower
    // than the `attempt` of the `gateway.retry.scheduled` line of the same retry, which counts every
    // attempt of the call and joins this line on the same correlation id. A call whose admission
    // waited before any attempt of its own carries the `waitReason` that held it instead — the
    // closed reason of the `gateway.circuit.wait` line it joins on — and no attempt.
    attempt: { type: "integer", dataClass: "count", required: false },
    waitReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["provider-cooldown", "circuit-cooldown", "probe-saturated"],
    },
    retryPolicy: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["attempts", "outage-window"],
    },
    published: { type: "boolean", dataClass: "closed-enum", required: true },
    publicationReason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "published",
        "event-hub-unavailable",
        "terminal-run",
        "invalid-event",
        "sequence-exhausted",
        "capacity-pressure",
      ],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-sidecar-gateway-retry"],
  proofIds: ["coding-sidecar.gateway.retry-surfaced.emitted-line"],
  releaseImpact: "patch",
});

const CODING_SIDECAR_GATEWAY_USAGE_SETTLED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.usage-settled",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.logGatewayCompletionUsage",
  fields: {
    runId: REQUIRED_OPAQUE_ID_FIELD,
    completionTokens: REQUIRED_COUNT_FIELD,
    promptTokens: REQUIRED_COUNT_FIELD,
    // `released-unspent`: the provider call never ran, the whole reservation went back (#3602).
    promptSource: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["provider-reported", "reserved-estimate", "released-unspent"],
    },
    promptSettlementStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["settled", "retained-after-refusal", "unverified", "not-wired"],
    },
    outputBytes: REQUIRED_COUNT_FIELD,
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["provider-reported", "streamed-byte-estimate", "output-byte-estimate"],
    },
    // #3878: the turn's share of visible text and model reasoning, as counts beside `outputBytes`
    // (answer text, tool calls and structured output together): the UTF-8 size of the answer text,
    // of the reasoning the provider returned (also when it was not forwarded), and the provider's
    // own reasoning-token count when it reports one, never an estimate. Never the text itself.
    // `required: false`: lines written before these fields existed lack them.
    contentBytes: OPTIONAL_COUNT_FIELD,
    reasoningBytes: OPTIONAL_COUNT_FIELD,
    reasoningTokens: OPTIONAL_COUNT_FIELD,
    // #3873 review: the attempts of this turn the gateway discarded on its way to the answer (a
    // steered repair's first answer, a catalog-rejected tool call, a stream that failed after its
    // usage arrived), with their provider-reported tokens. `promptTokens` above already includes
    // the known discarded prompt tokens. Ambiguous cache layout is counted separately because it
    // provides no measured full prompt size. Absent when no attempt was discarded with usage.
    discardedAttemptCount: OPTIONAL_COUNT_FIELD,
    discardedPromptTokens: OPTIONAL_COUNT_FIELD,
    discardedCompletionTokens: OPTIONAL_COUNT_FIELD,
    discardedUnknownPromptCount: OPTIONAL_COUNT_FIELD,
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-sidecar-gateway-request"],
  proofIds: ["coding-sidecar.gateway.usage-settled.line"],
  releaseImpact: "patch",
});

const CODING_SIDECAR_GATEWAY_OUTCOME_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.gateway.outcome",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-gateway.recordGatewayOutcome",
  fields: {
    runId: REQUIRED_OPAQUE_ID_FIELD,
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["accepted", "cancelled", "failed", "output-limit"],
    },
    completionTokens: REQUIRED_COUNT_FIELD,
    outputBytes: REQUIRED_COUNT_FIELD,
    // O-11: `false` when `completionTokens` is the default of a turn that measured nothing (no
    // answer byte reached the gateway), not a count the provider or the byte estimate produced; the
    // provider's own count, when it sent one, is `providerCompletionTokens`. `required: false`: lines written before this field lack it.
    completionTokensMeasured: { type: "boolean", dataClass: "closed-enum", required: false },
    // O-11: the completion tokens the provider itself reported for the attempt that failed, absent
    // (never 0) when it sent no usage; only on a `failed` outcome. A count only.
    providerCompletionTokens: OPTIONAL_COUNT_FIELD,
    // #3878: the frames (or the one buffered answer) that carried model reasoning to the coding
    // runtime; 0 when the answer had none or the reasoning display is off. A count only.
    reasoningFrames: OPTIONAL_COUNT_FIELD,
    // #3873 review: the UTF-8 bytes of model reasoning the runtime actually received, beside the
    // frames that carried them. `required: false`: lines written before this field existed lack it.
    forwardedReasoningBytes: OPTIONAL_COUNT_FIELD,
    // #3873 review: on an `output-limit` turn, which byte bound ended it — the answer's or the
    // forwarded reasoning's — so a support analysis can tell the two cuts apart.
    limit: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["answer", "reasoning"],
    },
    // #3873 review: a complete buffered answer whose reasoning exceeded the reasoning byte bound is
    // delivered without it rather than refused; `true` says the reasoning was withheld.
    reasoningWithheld: { type: "boolean", dataClass: "closed-enum", required: false },
    // The route backstop armed for this turn (#3602 review); absent on lines written before 1.1.7.
    deadlineMs: { type: "integer", dataClass: "duration", required: false },
    // On a cancelled outcome only: which armed abort source ended the turn, so a stall that ran into
    // the backstop, or a slow client the shared SSE path killed, never reads like a client that left.
    cancellationCause: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["client-disconnect", "route-deadline", "backpressure-killed", "run-stopped"],
    },
    ...OUTPUT_REPAIR_FIELDS,
    // Live defect M-1: the model wrote its tool call as text and the gateway re-requested it. Present
    // only on a turn that needed the recovery: `retried-native` when a retry ended without markup,
    // `retry-exhausted` when the retries were spent, `retry-skipped` when prose had already reached
    // the runtime so a retry would have duplicated it — both then fail as an invalid tool call, the
    // prose already shown kept — and `retry-interrupted` when a retry failed or was cancelled. The
    // retry count is the number of extra model requests; the markup itself is never recorded.
    textualToolCallRecovery: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["retried-native", "retry-exhausted", "retry-skipped", "retry-interrupted"],
    },
    textualToolCallRetries: OPTIONAL_COUNT_FIELD,
    // Legacy field name (#3907 AC3): an accepted answer updates same-generation serving evidence
    // while preserving the readiness check timestamp. It extends no TTL and starts no probe;
    // `not-renewable` means no eligible positive observation or a replaced configuration.
    readinessRenewal: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["renewed", "not-renewable"],
    },
  },
  diagnosticWhen: [{ field: "outcome", values: ["cancelled", "failed", "output-limit"] }],
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-sidecar-gateway-request"],
  proofIds: ["coding-sidecar.gateway.outcome.line"],
  releaseImpact: "patch",
});

type GatewayRejectionEvidence = Partial<{
  readonly expectedToolCount: number;
  readonly receivedToolCount: number;
  readonly unexpectedToolCount: number;
  readonly missingToolCount: number;
  readonly toolMismatchSha256: string;
  readonly estimatedPromptTokens: number;
  readonly promptEstimateSource: "local" | "usage-calibrated";
  readonly localPromptTokens: number;
  readonly maxPromptTokens: number;
  readonly admissiblePromptTokens: number;
  readonly inputMessageCount: number;
  readonly maxInputMessages: number;
}>;

type GatewayRejectionErrorKind =
  | "invalid-request"
  | "validation-failed"
  | "permission-denied"
  | "authority-denied"
  | "unavailable";

const GATEWAY_REJECTION_ERROR_KINDS: ReadonlyMap<string, GatewayRejectionErrorKind> = new Map([
  ["capability-missing", "permission-denied"],
  ["capability-invalid", "permission-denied"],
  ["origin-not-allowed", "authority-denied"],
  ["runtime-model-call-denied", "authority-denied"],
  ["pause-ended", "authority-denied"],
  ["spend-budget-exceeded", "authority-denied"],
  ["unclassified-rejection", "validation-failed"],
]);

function gatewayRejectionErrorKind(
  reason: CodingSidecarGatewayRejectionReason,
): GatewayRejectionErrorKind {
  const fixed = GATEWAY_REJECTION_ERROR_KINDS.get(reason);
  if (fixed !== undefined) return fixed;
  if (reason.startsWith("tool-contract-")) return "authority-denied";
  return reason.includes("unavailable") ? "unavailable" : "invalid-request";
}

/** Body-free: `reason` is closed, `runId` and every `extra` field are counts/ids, never text. */
function logGatewayRejection(
  ctx: RouteContext,
  runId: string | undefined,
  status: number,
  reason: CodingSidecarGatewayRejectionReason,
  evidence: GatewayRejectionEvidence = {},
): void {
  getServerLogger().warn(
    activityLogEvent(
      CODING_SIDECAR_GATEWAY_REJECTED_OPERATION,
      {
        correlationId: correlationIdOrUnknown(ctx.correlationId),
        ...(runId === undefined ? {} : { parentCorrelationId: runId }),
        status,
        errorKind: gatewayRejectionErrorKind(reason),
      },
      {
        reason,
        ...(runId === undefined ? {} : { runId }),
        ...evidence,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

// One row per image refusal (#3897 S14); the messages are the fixed strings the image-part module
// owns, so a message change and its reason cannot drift apart.
const IMAGE_REJECTION_REASON_ROWS: readonly {
  readonly test: (message: string) => boolean;
  readonly reason: CodingSidecarImageRejection;
}[] = CODING_SIDECAR_IMAGE_REJECTIONS.map((reason) => ({
  test: (message: string): boolean => message === CODING_SIDECAR_IMAGE_REJECTION_MESSAGES[reason],
  reason,
}));

// One row per document refusal (#3906), with the same single owner of the messages.
const DOCUMENT_REJECTION_REASON_ROWS: readonly {
  readonly test: (message: string) => boolean;
  readonly reason: CodingSidecarDocumentRejection;
}[] = CODING_SIDECAR_DOCUMENT_REJECTIONS.map((reason) => ({
  test: (message: string): boolean =>
    message === CODING_SIDECAR_DOCUMENT_REJECTION_MESSAGES[reason],
  reason,
}));

// One row per message literal `badRequest`/`validationErrorForChatRequest` actually builds — a
// message change and this table must move together. A future unmatched shape receives the explicit
// `unclassified-rejection` reason instead of borrowing one of these known meanings.
const BAD_REQUEST_MESSAGE_REASONS: readonly {
  readonly test: (message: string) => boolean;
  readonly reason: CodingSidecarGatewayRejectionReason;
}[] = [
  {
    test: (message) => message.startsWith("Required reasoning continuation"),
    reason: "reasoning-continuation-invalid",
  },
  {
    test: (message) =>
      message === "Request body is not valid JSON." ||
      message === "Request body must be a JSON object.",
    reason: "body-not-json",
  },
  {
    test: (message) => message.startsWith("Request body messages exceed profile maxInputMessages"),
    reason: "input-messages-exceeded",
  },
  {
    test: (message) =>
      message.startsWith("Request body estimated prompt tokens exceed profile maxPromptTokens") ||
      message.startsWith("Request body estimated prompt tokens exceed profile inputTokenLimit"),
    reason: "prompt-tokens-exceeded",
  },
  {
    test: (message) => message === "Request body tools must be OpenAI-compatible function tools.",
    reason: "tools-not-openai-compatible",
  },
  {
    test: (message) => message === "Request body must include a non-empty messages array.",
    reason: "body-empty-messages",
  },
  {
    test: (message) => message.startsWith("Request body messages must be well-formed"),
    reason: "message-shape-invalid",
  },
  {
    test: (message) =>
      message === "Request body message content included an unsupported content part.",
    reason: "content-part-unsupported",
  },
  ...IMAGE_REJECTION_REASON_ROWS,
  ...DOCUMENT_REJECTION_REASON_ROWS,
  {
    test: (message) =>
      message.startsWith("Request body temperature") || message.startsWith("Request body top_p"),
    reason: "invalid-sampling",
  },
];

function badRequestErrorFields(result: RouteResult): {
  readonly code: string | undefined;
  readonly message: string | undefined;
} {
  const error = isRecord(result.body) ? result.body.error : undefined;
  return {
    code: isRecord(error) && typeof error.code === "string" ? error.code : undefined,
    message: isRecord(error) && typeof error.message === "string" ? error.message : undefined,
  };
}

/**
 * Classifies a rejection this file itself built (`badRequest`/`readJsonObject`/invalid-model)
 * into the closed reason vocabulary above by its fixed `code`/message shape.
 */
function classifyBadRequestReason(result: RouteResult): CodingSidecarGatewayRejectionReason {
  const { code, message } = badRequestErrorFields(result);
  if (code === "PAYLOAD_TOO_LARGE") return "request-too-large";
  if (code === "INVALID_MODEL") return "invalid-model";
  if (message === undefined) return "unclassified-rejection";
  return (
    BAD_REQUEST_MESSAGE_REASONS.find(({ test }) => test(message))?.reason ??
    "unclassified-rejection"
  );
}

// Test seam: keeps the future/unknown classification directly provable without inventing a
// production parser branch that does not exist yet.
export function _classifyBadRequestReasonForTests(
  result: RouteResult,
): CodingSidecarGatewayRejectionReason {
  return classifyBadRequestReason(result);
}

function isModelReasoningEffort(value: unknown): value is ModelReasoningEffort {
  return typeof value === "string" && MODEL_REASONING_EFFORT_SET.has(value);
}

export interface OpenCodeGatewayReadinessRegistry {
  /** Server-owned qualification choice; never selected from a request. */
  readonly toolProfile?: OpenCodeToolProfile;
  /** Captured from the server's launch geometry, including an explicitly ordinary route. */
  readonly bindContinuationRoute: (runId: string, digest: string | undefined) => void;
  readonly matchesContinuationRoute: (runId: string, digest: string | undefined) => boolean;
  /** Only a deployment eligible at launch can renew its tool proof for an admitted run. */
  readonly matchesToolRecheck?: (
    runId: string,
    modelId: string,
    holder: RuntimeGatewayConfig,
    admittedAtMs: number,
  ) => boolean;
  /** Server-selected at launch. A bound run can omit shell on read-only turns. */
  readonly bindWindowsShell?: (runId: string) => void;
  readonly windowsShellBound?: (runId: string) => boolean;
  /** The startup challenge always uses Build, even for an initial Plan task. */
  readonly windowsShellRequired?: (runId: string) => boolean;
  readonly bindMappedMcpTools?: (
    runId: string,
    serverAliases: readonly (readonly string[])[],
  ) => void;
  readonly mappedMcpTools?: (runId: string) => ReadonlySet<string> | undefined;
  readonly mappedMcpReadiness?: (
    runId: string,
    tools: readonly ToolDefinition[] | "invalid" | undefined,
  ) => boolean;
  readonly mappedMcpReadinessRejected?: (runId: string) => boolean;
  readonly claim: (runId: string) => boolean;
  readonly verifyObserved: (runId: string) => void;
  readonly isVerified: (runId: string) => boolean;
  readonly waitForObservedRequest: (runId: string, signal: AbortSignal) => Promise<boolean>;
  /**
   * Ends a run's pending gateway challenge at once when the route refused its request: a
   * deterministic 400 cannot turn into an observed request later, so the handshake must not wait
   * out the start timeout for it (#3603). A run without a pending challenge is unaffected.
   */
  readonly refuseChallenge: (runId: string) => void;
  /** True only on the first call per run — bounds the adoption-gap diagnostic to one per run. */
  readonly noteAdoptionGapDiagnosed: (runId: string) => boolean;
  readonly clear: (runId: string, preserveVerification?: boolean) => void;
}

// A run's one pending challenge wait: an observed request ends it with true; a refused request, a
// clear, the start signal, or a newer wait for the same run ends it with false and disarms the run.
function pendingChallengeWait(
  runId: string,
  signal: AbortSignal,
  armed: Set<string>,
  waiters: Map<string, (result: boolean) => void>,
): Promise<boolean> {
  waiters.get(runId)?.(false);
  armed.add(runId);
  return new Promise((resolve) => {
    const settle = (result: boolean): void => {
      signal.removeEventListener("abort", abort);
      if (waiters.get(runId) === settle) waiters.delete(runId);
      if (!result) armed.delete(runId);
      resolve(result);
    };
    const abort = (): void => {
      settle(false);
    };
    waiters.set(runId, settle);
    signal.addEventListener("abort", abort, { once: true });
  });
}

interface LaunchToolProofs {
  readonly generation: number;
  readonly proofs: ReadonlyMap<string, ToolCallingVerification>;
}

// The runtime and its native agents can use different models. Keep only the eligible deployments'
// content-free proofs alongside the run's route. A credential change advances the holder generation.
function launchToolProofs(holder: RuntimeGatewayConfig | undefined): LaunchToolProofs | undefined {
  const config = holder?.current();
  if (holder === undefined || config === undefined) return undefined;
  const proofs = new Map<string, ToolCallingVerification>();
  const nowMs = Date.now();
  for (const provider of config.providers) {
    const model = findConfiguredCapability(config, provider.modelId);
    if (model === undefined || codingWorkbenchModelEligibility(model, { nowMs }) !== "eligible")
      continue;
    const proof = model.toolCallingVerification;
    if (proof?.configurationFingerprint === toolCallingConfigurationFingerprint(provider))
      proofs.set(provider.modelId, { ...proof });
  }
  return { generation: holder.generation(), proofs };
}

function matchesToolRecheck(
  launch: LaunchToolProofs,
  holder: RuntimeGatewayConfig,
  modelId: string,
  admittedAtMs: number,
): boolean {
  if (launch.generation !== holder.generation()) return false;
  const original = launch.proofs.get(modelId);
  const config = holder.current();
  if (config === undefined || original === undefined) return false;
  const provider = config.providers.find((item) => item.modelId === modelId);
  const current = findConfiguredCapability(config, modelId)?.toolCallingVerification;
  return (
    provider !== undefined &&
    isToolCallingVerificationFresh(original, { nowMs: admittedAtMs }) &&
    current?.configurationFingerprint === original.configurationFingerprint &&
    current.configurationFingerprint === toolCallingConfigurationFingerprint(provider) &&
    Date.parse(current.checkedAt) > admittedAtMs
  );
}

function continuationRouteBinding(holder: RuntimeGatewayConfig | undefined): {
  readonly methods: Pick<
    OpenCodeGatewayReadinessRegistry,
    "bindContinuationRoute" | "matchesContinuationRoute" | "matchesToolRecheck"
  >;
  readonly clear: (runId: string) => void;
} {
  const continuationRoutes = new Map<
    string,
    {
      readonly digest: string | undefined;
      readonly tools: LaunchToolProofs | undefined;
    }
  >();
  return {
    methods: {
      bindContinuationRoute: (runId, digest): void => {
        if (
          (digest !== undefined && !/^[a-f0-9]{64}$/u.test(digest)) ||
          (continuationRoutes.has(runId) && continuationRoutes.get(runId)?.digest !== digest)
        )
          throw new TypeError("Native model continuation route cannot be rebound.");
        if (!continuationRoutes.has(runId))
          continuationRoutes.set(runId, { digest, tools: launchToolProofs(holder) });
      },
      matchesContinuationRoute: (runId, digest): boolean =>
        continuationRoutes.get(runId)?.digest === digest,
      matchesToolRecheck: (runId, modelId, current, admittedAtMs): boolean => {
        const tools = continuationRoutes.get(runId)?.tools;
        return (
          current === holder &&
          tools !== undefined &&
          matchesToolRecheck(tools, current, modelId, admittedAtMs)
        );
      },
    },
    clear: (runId): void => {
      continuationRoutes.delete(runId);
    },
  };
}

interface MappedMcpToolBinding {
  readonly aliases: ReadonlySet<string>;
  readonly serverAliases: readonly (readonly string[])[];
}

// LEGACY-WINDOWS-TOOLS: the mapped profile admits only the selected relay tool names.
function mappedMcpOffersAllServers(
  binding: MappedMcpToolBinding | undefined,
  tools: readonly ToolDefinition[] | undefined,
): boolean {
  if (binding === undefined) return true;
  const offered = new Set(tools?.map(({ name }) => name));
  return binding.serverAliases.every((aliases) => aliases.some((alias) => offered.has(alias)));
}

// LEGACY-WINDOWS-TOOLS: the mapped MCP readiness binding.
function mappedMcpBinding(
  profile: OpenCodeToolProfile,
  isChallengeArmed: (runId: string) => boolean,
): {
  readonly methods: Pick<
    OpenCodeGatewayReadinessRegistry,
    "bindMappedMcpTools" | "mappedMcpTools" | "mappedMcpReadiness" | "mappedMcpReadinessRejected"
  >;
  readonly clear: (runId: string) => void;
} {
  const bindings = new Map<string, MappedMcpToolBinding>();
  const rejected = new Set<string>();
  const mappedNames = new Set(openCodeVisibleToolNames("direct"));
  return {
    methods: {
      bindMappedMcpTools: (runId, serverAliases): void => {
        const names = serverAliases.flat();
        const aliases = new Set(names);
        if (
          profile !== "direct" ||
          bindings.has(runId) ||
          serverAliases.length === 0 ||
          serverAliases.some((group) => group.length === 0) ||
          names.some((name) => !isGatewayMappedMcpToolName(name) || mappedNames.has(name)) ||
          aliases.size !== names.length
        ) {
          throw new TypeError("Invalid mapped MCP run binding.");
        }
        bindings.set(runId, { aliases, serverAliases: serverAliases.map((group) => [...group]) });
      },
      mappedMcpTools: (runId): ReadonlySet<string> | undefined => bindings.get(runId)?.aliases,
      mappedMcpReadiness: (runId, tools): boolean => {
        if (!isChallengeArmed(runId)) return true;
        const ready = tools !== "invalid" && mappedMcpOffersAllServers(bindings.get(runId), tools);
        if (ready) rejected.delete(runId);
        else rejected.add(runId);
        return ready;
      },
      mappedMcpReadinessRejected: (runId): boolean => rejected.has(runId),
    },
    clear: (runId): void => {
      bindings.delete(runId);
      rejected.delete(runId);
    },
  };
}

function gatewayRunBindings(
  profile: OpenCodeToolProfile,
  isChallengeArmed: (runId: string) => boolean,
  holder: RuntimeGatewayConfig | undefined,
): {
  readonly methods: ReturnType<typeof continuationRouteBinding>["methods"] &
    ReturnType<typeof mappedMcpBinding>["methods"] &
    Pick<
      OpenCodeGatewayReadinessRegistry,
      "bindWindowsShell" | "windowsShellBound" | "windowsShellRequired"
    >;
  readonly clear: (runId: string) => void;
} {
  const routes = continuationRouteBinding(holder);
  const mcp = mappedMcpBinding(profile, isChallengeArmed);
  // LEGACY-WINDOWS-TOOLS: Windows shell bindings belong to the mapped profile.
  const shell = new Set<string>();
  const bindWindowsShell = (runId: string): void => {
    if (profile !== "direct" || runId.trim().length === 0 || shell.has(runId))
      throw new TypeError("Invalid Windows shell run binding.");
    shell.add(runId);
  };
  return {
    methods: {
      ...routes.methods,
      ...mcp.methods,
      ...(windowsWorkbenchShellEnabled() ? { bindWindowsShell } : {}),
      windowsShellBound: (runId): boolean => shell.has(runId),
      windowsShellRequired: (runId): boolean => shell.has(runId) && isChallengeArmed(runId),
    },
    clear: (runId): void => {
      routes.clear(runId);
      mcp.clear(runId);
      shell.delete(runId);
    },
  };
}

export function createOpenCodeGatewayReadinessRegistry(
  toolProfile: OpenCodeToolProfile = "direct",
  holder?: RuntimeGatewayConfig,
): OpenCodeGatewayReadinessRegistry {
  openCodeVisibleToolNames(toolProfile);
  const observed = new Set<string>();
  const armed = new Set<string>();
  const adoptionGapDiagnosed = new Set<string>();
  const waiters = new Map<string, (result: boolean) => void>();
  const bindings = gatewayRunBindings(toolProfile, (runId) => armed.has(runId), holder);
  const verifyObserved = (runId: string): void => {
    observed.add(runId);
    waiters.get(runId)?.(true);
  };
  return Object.freeze<OpenCodeGatewayReadinessRegistry>({
    toolProfile,
    ...bindings.methods,
    claim: (runId): boolean => {
      if (!armed.delete(runId)) return false;
      verifyObserved(runId);
      return true;
    },
    verifyObserved,
    isVerified: (runId): boolean => observed.has(runId),
    waitForObservedRequest: (runId, signal): Promise<boolean> => {
      if (observed.has(runId)) return Promise.resolve(true);
      if (signal.aborted) return Promise.resolve(false);
      return pendingChallengeWait(runId, signal, armed, waiters);
    },
    refuseChallenge: (runId): void => {
      if (!armed.delete(runId)) return;
      waiters.get(runId)?.(false);
    },
    noteAdoptionGapDiagnosed: (runId): boolean => {
      if (adoptionGapDiagnosed.has(runId)) return false;
      adoptionGapDiagnosed.add(runId);
      return true;
    },
    clear: (runId, preserveVerification = false): void => {
      if (!preserveVerification) {
        observed.delete(runId);
        bindings.clear(runId);
      }
      armed.delete(runId);
      adoptionGapDiagnosed.delete(runId);
      waiters.get(runId)?.(false);
    },
  });
}

export interface CodingSidecarGatewayChatCompletionRequest {
  readonly model?: string | undefined;
  readonly messages: readonly CodingSidecarGatewayChatMessage[];
  /**
   * How many prior assistant messages were dropped because they carried nothing but reasoning
   * (#3873, F23). They are not in `messages`, so neither the prompt estimate nor the message count
   * the route admits against includes them.
   */
  readonly droppedReasoningMessageCount: number;
  /** Refused tool calls of the history that carry a correction for the model. */
  readonly correctedToolCallCount?: number | undefined;
  /** Rounds at the end of the history in which every tool call was a mistake of the model. */
  readonly mistakenToolRoundCount?: number | undefined;
  readonly tools?: readonly ToolDefinition[] | undefined;
  readonly stream?: boolean | undefined;
  readonly temperature?: number | undefined;
  readonly top_p?: number | undefined;
}

export interface CodingSidecarGatewayChatMessage {
  readonly reasoningContent?: string | undefined;
  readonly role: "system" | "user" | "assistant" | "tool";
  /** The message text. With image parts it is the joined text parts; `contentParts` is complete. */
  readonly content: string;
  /** Present only on a message that carries at least one validated image part (#3897 S14). */
  readonly contentParts?: readonly ChatMessageContentPart[] | undefined;
  readonly toolCalls?: readonly NormalizedToolCall[] | undefined;
  readonly toolCallId?: string | undefined;
}

export type CodingSidecarGatewayChatFactory = (
  config: GatewayConfig,
  modelId: string,
) => (request: GatewayRequest) => Promise<NormalizedResponse>;

/** A testable stream seam; production defaults to Gateway.chatStream(). */
export type CodingSidecarGatewayChatStreamFactory = (
  config: GatewayConfig,
  modelId: string,
) => (request: GatewayCallRequest) => AsyncIterable<GatewayStreamChunk>;

/** Local until UiHandlerDeps owns this port (Issue #2256). */
export interface CodingSidecarGatewayCancellationRegistry {
  readonly signalFor: (runId: string) => AbortSignal | undefined;
}

type CodingSidecarGatewayRunOutcome = "accepted" | "cancelled" | "failed" | "output-limit";

/** Content-free, run-scoped accounting only; it must never be a durable request log. */
export interface CodingSidecarGatewayEvidenceAggregator {
  readonly record: (event: {
    readonly runId: string;
    readonly outcome: CodingSidecarGatewayRunOutcome;
    readonly completionTokens: number;
    readonly outputBytes: number;
  }) => void | Promise<void>;
}

interface ResolvedGatewayProfile {
  readonly config: GatewayConfig | undefined;
  readonly gateway: Gateway | undefined;
  readonly modelSource: CodingWorkbenchModelSource;
  readonly result: CodingWorkbenchSidecarGatewayResult;
}

type AvailableGatewayProfile = ResolvedGatewayProfile & {
  readonly config: GatewayConfig;
  readonly gateway: Gateway;
  readonly result: Extract<CodingWorkbenchSidecarGatewayResult, { readonly status: "available" }>;
};

function envEnabled(value: string | undefined): boolean {
  return value !== undefined && ENABLE_TOKENS.has(value.trim().toLowerCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRouteResult(value: unknown): value is RouteResult {
  return isRecord(value) && typeof value.status === "number" && "body" in value;
}

function isCodingSidecarGatewayChatRole(
  value: string,
): value is CodingSidecarGatewayChatMessage["role"] {
  return value === "system" || value === "user" || value === "assistant" || value === "tool";
}

function chatFactoryFor(deps: UiHandlerDeps, gateway: Gateway): CodingSidecarGatewayChatFactory {
  return deps.codingSidecarGatewayChatFactory ?? defaultChatFactoryFor(gateway);
}

// How every model call of a coding turn reaches the gateway, buffered or streamed: under the
// coding-workbench timeout floors (#3591), the explicit outage policy (#3873), which rides out a
// gateway overload for the configured `codingOutageWindowMs` instead of failing the autonomous run,
// and the explicit reasoning delivery (#3878, #3873 F23), which hands the model's reasoning to the
// Workbench. This route is the only one that sets the last two: an interactive surface that borrows
// the latency profile for its timeout floors (the commit draft) keeps the fail-fast attempt count
// and receives its answer without the model's reasoning.
// The OpenCode runtime is its own producer and uses the gateway as infrastructure only (owner
// decision, 2026-10-27, #4098): it receives the model's answer, reasoning and structured output as
// written, never Keiko's content heuristics, which replaced a quoted diff with `[REDACTED]`. The
// gateway still removes the credential floor, and tool-call arguments keep their own redaction.
const CODING_TURN_GATEWAY_POLICY = {
  latencyProfile: "coding-workbench",
  outagePolicy: "outage-window",
  reasoningDelivery: "forward",
  answerRepair: "steered",
  contentRedaction: "preserve",
} as const satisfies Pick<
  GatewayCallRequest,
  "latencyProfile" | "outagePolicy" | "reasoningDelivery" | "answerRepair" | "contentRedaction"
>;

function defaultChatFactoryFor(gateway: Gateway): CodingSidecarGatewayChatFactory {
  return (_config, modelId) => {
    return (request: GatewayRequest) =>
      gateway.chat({ ...request, modelId, ...CODING_TURN_GATEWAY_POLICY });
  };
}

function defaultChatStreamFactoryFor(gateway: Gateway): CodingSidecarGatewayChatStreamFactory {
  return (_config, modelId) => {
    return (request: GatewayRequest) =>
      gateway.chatStream({ ...request, modelId, ...CODING_TURN_GATEWAY_POLICY });
  };
}

function chatStreamFactoryFor(
  deps: UiHandlerDeps,
  gateway: Gateway,
): CodingSidecarGatewayChatStreamFactory {
  return deps.codingSidecarGatewayChatStreamFactory ?? defaultChatStreamFactoryFor(gateway);
}

function unavailableError(): RouteResult {
  return {
    status: 503,
    body: errorBody(CODING_SIDECAR_GATEWAY_ERROR_CODE, "Coding sidecar gateway is unavailable."),
  };
}

type ParsedMessagePiece<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "content-part-unsupported" }
  | { readonly kind: "image-rejected"; readonly reason: CodingSidecarImageRejection }
  | { readonly kind: "document-rejected"; readonly reason: CodingSidecarDocumentRejection }
  | { readonly kind: "invalid" };

/**
 * OpenAI-compatible content part accepted from the model: `{type:"text", text}`, or a validated
 * `image_url` data URL (below). A bare single-part prompt still arrives as `content: string`, but
 * when the server sends a multi-part prompt (opencodeHttpClient.ts `promptParts`: the task text
 * plus the issue context as a synthetic part), OpenCode's AI-SDK provider re-shapes the outgoing
 * user message as an OpenAI content-part ARRAY instead (#3390). Every other content-part type
 * (input_audio, file, or anything unrecognized) is rejected closed, never silently dropped.
 */
function isTextContentPart(
  value: unknown,
): value is { readonly type: "text"; readonly text: string } {
  return isRecord(value) && value.type === "text" && typeof value.text === "string";
}

interface ParsedMessageContent {
  readonly text: string;
  /** Set only when the message carries an image part; then it holds every part, in order. */
  readonly contentParts?: readonly ChatMessageContentPart[];
}

function parseContentPart(part: unknown): ParsedMessagePiece<ChatMessageContentPart> {
  if (isTextContentPart(part)) return { kind: "ok", value: { type: "text", text: part.text } };
  if (isImageUrlContentPartCandidate(part)) {
    const image = parseImageUrlContentPart(part);
    if (image.kind === "ok") return { kind: "ok", value: image.part };
    if (image.kind === "unsupported") return { kind: "content-part-unsupported" };
    return { kind: "image-rejected", reason: image.reason };
  }
  if (isFileContentPartCandidate(part)) {
    const document = parseFileContentPart(part);
    if (document.kind === "ok") return { kind: "ok", value: document.part };
    if (document.kind === "unsupported") return { kind: "content-part-unsupported" };
    return { kind: "document-rejected", reason: document.reason };
  }
  return isRecord(part) && typeof part.type === "string"
    ? { kind: "content-part-unsupported" }
    : { kind: "invalid" };
}

/**
 * Collapses an accepted OpenAI content-part array to the single string the Model Gateway core
 * consumes, joining text parts with a blank line. The synthetic issue-context part is untrusted
 * repository data, so it is kept inside the same user turn it arrived in rather than becoming a
 * second, unaccounted-for message. A message with an image part additionally keeps its complete,
 * ordered part list: the gateway projects `contentParts` over `content` (#3897 S14). Part count and
 * total byte size ride on the existing `readJsonObject` request-body budget enforced before this
 * runs; images add the per-image and per-request bounds of the image-part module.
 */
function parseMessageContent(value: unknown): ParsedMessagePiece<ParsedMessageContent> {
  if (typeof value === "string") return { kind: "ok", value: { text: value } };
  if (!Array.isArray(value) || value.length === 0) return { kind: "invalid" };
  const parts: ChatMessageContentPart[] = [];
  for (const part of value) {
    const parsed = parseContentPart(part);
    if (parsed.kind !== "ok") return parsed;
    parts.push(parsed.value);
  }
  const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
  return {
    kind: "ok",
    value: parts.some((part) => part.type !== "text") ? { text, contentParts: parts } : { text },
  };
}

function conflictingReasoningFields(value: Record<string, unknown>): boolean {
  return (
    typeof value.reasoning_content === "string" &&
    typeof value.reasoning === "string" &&
    value.reasoning_content !== value.reasoning
  );
}

function parseMessageReasoning(
  value: unknown,
  role: CodingSidecarGatewayChatMessage["role"],
  retainReasoning: boolean,
): ParsedMessagePiece<Pick<CodingSidecarGatewayChatMessage, "reasoningContent">> {
  if (retainReasoning && isRecord(value) && conflictingReasoningFields(value))
    return { kind: "invalid" };
  let reasoning: unknown;
  if (isRecord(value) && role === "assistant" && retainReasoning)
    reasoning =
      typeof value.reasoning_content === "string" ? value.reasoning_content : value.reasoning;
  return {
    kind: "ok",
    value:
      typeof reasoning === "string" && reasoning.length > 0 ? { reasoningContent: reasoning } : {},
  };
}

function parseMessageEntry(
  value: unknown,
  retainReasoning: boolean,
): ParsedMessagePiece<CodingSidecarGatewayChatMessage> {
  const base = parseMessageBase(value);
  if (base.kind !== "ok") return base;
  const continuation = parseMessageContinuation(value, base.value.role);
  if (continuation === undefined) return { kind: "invalid" };
  const reasoning = parseMessageReasoning(value, base.value.role, retainReasoning);
  if (reasoning.kind !== "ok") return reasoning;
  return {
    kind: "ok",
    value: {
      ...base.value,
      ...continuation,
      ...reasoning.value,
    },
  };
}

// A tool-calling assistant message may carry `content: null`; every other message parses its
// content. OpenAI-compatible providers take images from a user message only; the runtime carries a
// read image in a user turn, so an image on any other role is not a shape this route forwards.
function parseRoleContent(
  entry: Readonly<Record<string, unknown>>,
  role: CodingSidecarGatewayChatMessage["role"],
): ParsedMessagePiece<ParsedMessageContent> {
  if (
    entry.content === null &&
    role === "assistant" &&
    parseContinuationToolCalls(entry.tool_calls) !== undefined
  ) {
    return { kind: "ok", value: { text: "" } };
  }
  const content = parseMessageContent(entry.content);
  if (content.kind === "ok" && content.value.contentParts !== undefined && role !== "user") {
    return content.value.contentParts.some((part) => part.type === "file")
      ? { kind: "document-rejected", reason: "document-part-invalid" }
      : { kind: "image-rejected", reason: "image-part-invalid" };
  }
  return content;
}

function parseMessageBase(
  value: unknown,
): ParsedMessagePiece<Pick<CodingSidecarGatewayChatMessage, "role" | "content" | "contentParts">> {
  if (
    !isRecord(value) ||
    typeof value.role !== "string" ||
    !isCodingSidecarGatewayChatRole(value.role)
  ) {
    return { kind: "invalid" };
  }
  const content = parseRoleContent(value, value.role);
  if (content.kind !== "ok") return content;
  const { text, contentParts } = content.value;
  return {
    kind: "ok",
    value: {
      role: value.role,
      content: text,
      ...(contentParts === undefined ? {} : { contentParts }),
    },
  };
}

function parseMessageContinuation(
  value: unknown,
  role: CodingSidecarGatewayChatMessage["role"],
): Pick<CodingSidecarGatewayChatMessage, "toolCalls" | "toolCallId"> | undefined {
  if (!isRecord(value)) return undefined;
  const toolCalls = parseContinuationToolCalls(value.tool_calls);
  const toolCallId = typeof value.tool_call_id === "string" ? value.tool_call_id : undefined;
  if (invalidAssistantToolCalls(value.tool_calls, toolCalls, role)) return undefined;
  if (invalidToolCallId(value.tool_call_id, toolCallId, role)) return undefined;
  return {
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  };
}

function invalidAssistantToolCalls(
  supplied: unknown,
  toolCalls: readonly NormalizedToolCall[] | undefined,
  role: CodingSidecarGatewayChatMessage["role"],
): boolean {
  return supplied !== undefined && (toolCalls === undefined || role !== "assistant");
}

function invalidToolCallId(
  supplied: unknown,
  toolCallId: string | undefined,
  role: CodingSidecarGatewayChatMessage["role"],
): boolean {
  return supplied !== undefined && (toolCallId === undefined || role !== "tool");
}

function parseContinuationToolCalls(value: unknown): readonly NormalizedToolCall[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const calls: NormalizedToolCall[] = [];
  for (const call of value) {
    const parsed = parseContinuationToolCall(call);
    if (parsed === undefined) return undefined;
    calls.push(parsed);
  }
  return calls;
}

function parseContinuationToolCall(value: unknown): NormalizedToolCall | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || value.type !== "function")
    return undefined;
  const fn = value.function;
  if (!isRecord(fn) || typeof fn.name !== "string" || typeof fn.arguments !== "string") {
    return undefined;
  }
  try {
    const argumentsValue: unknown = JSON.parse(fn.arguments);
    return isRecord(argumentsValue)
      ? { id: value.id, name: fn.name, arguments: argumentsValue }
      : undefined;
  } catch {
    return undefined;
  }
}

// The fields an OpenAI-compatible message carries a model's reasoning in. The gateway reads the same
// two names off a provider's answer (`reasoningText`, keiko-model-gateway normalize.ts), and the
// sidecar hands reasoning to the runtime as `reasoning_content` (#3878), so a client that echoes an
// earlier assistant turn's reasoning back sends it under one of them.
const REASONING_MESSAGE_FIELDS = ["reasoning_content", "reasoning"] as const;

function carriesReasoning(entry: Readonly<Record<string, unknown>>): boolean {
  return REASONING_MESSAGE_FIELDS.some((field) => {
    const reasoning = entry[field];
    return typeof reasoning === "string" && reasoning.length > 0;
  });
}

// No answer text: absent, null, blank, or a list of nothing but blank text parts. A part of any other
// kind is not "no text" — it is left to the content parser, which rejects what it does not accept.
function hasNoAnswerText(content: unknown): boolean {
  if (content === undefined || content === null) return true;
  if (typeof content === "string") return content.trim().length === 0;
  return (
    Array.isArray(content) &&
    content.every((part) => isTextContentPart(part) && part.text.trim().length === 0)
  );
}

function hasNoToolCalls(toolCalls: unknown): boolean {
  return (
    toolCalls === undefined ||
    toolCalls === null ||
    (Array.isArray(toolCalls) && toolCalls.length === 0)
  );
}

/**
 * An assistant message that carries nothing but the reasoning of a turn that already ran (#3873,
 * F23): a reasoning field, no answer text and no tool call. The runtime keeps the reasoning the
 * sidecar forwarded for a turn that then failed in its history and sends that history back with
 * every later request (the live F23 run: about 6,200 prompt tokens and two messages more per failed
 * attempt). Prior reasoning is never resent upstream, so such a message is dropped; the reasoning of
 * a message that also carries text or a tool call is dropped with it by the parser, which copies no
 * reasoning field.
 */
function isReasoningOnlyAssistantMessage(entry: unknown): boolean {
  return (
    isRecord(entry) &&
    entry.role === "assistant" &&
    carriesReasoning(entry) &&
    hasNoAnswerText(entry.content) &&
    hasNoToolCalls(entry.tool_calls)
  );
}

function countToolCallTextMessages(messages: readonly CodingSidecarGatewayChatMessage[]): number {
  return messages.filter(
    (message) =>
      message.role === "assistant" &&
      (message.toolCalls?.length ?? 0) > 0 &&
      message.content.trim().length > 0,
  ).length;
}

interface ParsedMessages {
  readonly messages: readonly CodingSidecarGatewayChatMessage[];
  readonly droppedReasoningMessageCount: number;
}

/**
 * Distinguishes the two 400 reasons an unusable `messages` array can hand back (#3390): `undefined`
 * for the array being missing/empty (`body-empty-messages`), a `RouteResult` when entries were
 * present but at least one was unparsable — `content-part-unsupported` for a recognized-but-closed
 * content part, `message-shape-invalid` (carrying only the total entry COUNT, never any entry's
 * content) for every other malformed shape. Reasoning-only assistant messages are dropped and
 * counted (#3873, F23); a history that was nothing else is an empty one.
 */
function parseMessages(
  value: unknown,
  retainReasoning: boolean,
): ParsedMessages | RouteResult | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const messages: CodingSidecarGatewayChatMessage[] = [];
  let droppedReasoningMessageCount = 0;
  for (const entry of value) {
    if (isReasoningOnlyAssistantMessage(entry)) {
      droppedReasoningMessageCount += 1;
      continue;
    }
    const parsed = parseMessageEntry(entry, retainReasoning);
    if (parsed.kind !== "ok") return messageParseRefusal(parsed, value.length);
    messages.push(parsed.value);
  }
  if (countImageContentParts(messages) > CODING_SIDECAR_MAX_IMAGE_PARTS) {
    return badRequest(CODING_SIDECAR_IMAGE_REJECTION_MESSAGES["image-count-exceeded"]);
  }
  if (countDocumentContentParts(messages) > CODING_SIDECAR_MAX_DOCUMENT_PARTS) {
    return badRequest(CODING_SIDECAR_DOCUMENT_REJECTION_MESSAGES["document-count-exceeded"]);
  }
  return messages.length === 0 ? undefined : { messages, droppedReasoningMessageCount };
}

function messageParseRefusal(
  parsed: Exclude<ParsedMessagePiece<unknown>, { readonly kind: "ok" }>,
  entryCount: number,
): RouteResult {
  if (parsed.kind === "content-part-unsupported") {
    return badRequest("Request body message content included an unsupported content part.");
  }
  if (parsed.kind === "image-rejected") {
    return badRequest(CODING_SIDECAR_IMAGE_REJECTION_MESSAGES[parsed.reason]);
  }
  if (parsed.kind === "document-rejected") {
    return badRequest(CODING_SIDECAR_DOCUMENT_REJECTION_MESSAGES[parsed.reason]);
  }
  return badRequest(
    `Request body messages must be well-formed chat messages (entries: ${String(entryCount)}).`,
  );
}

function badRequest(message: string): RouteResult {
  return { status: 400, body: errorBody("BAD_REQUEST", message) };
}

function isOpenAiCompatibleFunctionToolFunction(value: unknown): value is {
  readonly name: string;
  readonly description?: string | undefined;
  readonly parameters: Record<string, unknown>;
} {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    (value.description === undefined || typeof value.description === "string") &&
    isRecord(value.parameters)
  );
}

function parseTools(value: unknown): readonly ToolDefinition[] | RouteResult | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return badRequest("Request body tools must be OpenAI-compatible function tools.");
  }
  const tools: ToolDefinition[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      entry.type !== "function" ||
      !isOpenAiCompatibleFunctionToolFunction(entry.function)
    ) {
      return badRequest("Request body tools must be OpenAI-compatible function tools.");
    }
    tools.push({
      name: entry.function.name,
      description: entry.function.description ?? "",
      parameters: entry.function.parameters,
    });
  }
  return tools;
}

function isMatchingModelAlias(
  model: string | undefined,
  modelAlias: string,
  runtimeAuthenticated: boolean,
  routedToAgentModel = false,
): boolean {
  // A runtime request names the run's alias, or the further gateway model its agent was routed to
  // (#3903 AC1, `agentModelProfile`); never the run's own upstream model id.
  if (!runtimeAuthenticated) return model === undefined || model === modelAlias;
  return model === OPENCODE_RUNTIME_MODEL_ALIAS || (routedToAgentModel && model === modelAlias);
}

/**
 * The exact managed set is advertised through the catalog, never forwarded raw: the model-gateway
 * bridge (packages/keiko-model-gateway/src/toolCatalogBridge.ts) derives its actual `tools` from a
 * `toolCatalog` projection and rejects any request that also carries a handwritten `tools` field
 * alongside a "bound" advertisement. `isExactManagedToolSet` is the same trust-boundary check
 * `runtimeGatewayAdmissionResponse` already applies to the incoming sidecar request below, so the
 * advertisement and the admission gate are provably the same source (ADR-0175 D1/D4).
 */
interface GatewayToolBinding {
  readonly toolProfile: OpenCodeToolProfile;
  readonly mappedMcpTools?: ReadonlySet<string> | undefined;
  readonly windowsShell?: boolean | undefined;
  readonly requireShell?: boolean | undefined;
}

function gatewayToolBinding(
  registry: OpenCodeGatewayReadinessRegistry | undefined,
  authentication: AuthenticatedGatewayRequest,
): GatewayToolBinding {
  const toolProfile = registry?.toolProfile ?? "direct";
  if (!registry || !authentication.runtimeAuthenticated || toolProfile !== "direct")
    return { toolProfile };
  return {
    toolProfile,
    mappedMcpTools: registry.mappedMcpTools?.(authentication.runId),
    windowsShell: registry.windowsShellBound?.(authentication.runId),
    requireShell: registry.windowsShellRequired?.(authentication.runId),
  };
}

/** The per-request facts the tool-catalog advertisement is minted from. */
interface GatewayToolCatalogOffer extends GatewayToolBinding {
  readonly coverage: OpenCodeGatewayHandlerCoverage | undefined;
  readonly offerLifetimeMs: number;
}

function toolCatalogFor(
  tools: readonly ToolDefinition[] | undefined,
  offer: GatewayToolCatalogOffer,
): GatewayCallRequest["toolCatalog"] {
  if (!isExactManagedToolSet(tools, offer)) return undefined;
  // The native profile (#3897) forwards OpenCode's own admitted definitions as data; the mapped
  // profiles advertise the Keiko catalog projection.
  if (offer.toolProfile === "native" && tools !== undefined) {
    return createOpenCodeNativeToolAdvertisement(tools, Date.now(), offer.offerLifetimeMs);
  }
  const now = Date.now();
  const mapped = createOpenCodeGatewayToolCatalogAdvertisement(
    now,
    offer.coverage,
    offer.offerLifetimeMs,
    offer.toolProfile,
  );
  const { mcp, shell } = mappedToolSplit(tools, offer);
  if (mcp.length === 0 && shell.length === 0) return mapped;
  return {
    ...mapped,
    ...(mcp.length === 0
      ? {}
      : {
          runtimeMcpTools: createOpenCodeNativeToolAdvertisement(mcp, now, offer.offerLifetimeMs),
        }),
    ...(shell.length === 0
      ? {}
      : {
          runtimeWindowsShell: createOpenCodeNativeToolAdvertisement(
            shell,
            now,
            offer.offerLifetimeMs,
          ),
        }),
  };
}

function toolRequestFields(
  parsed: CodingSidecarGatewayChatCompletionRequest,
  offer: GatewayToolCatalogOffer,
): Pick<GatewayCallRequest, "toolCatalog"> {
  const toolCatalog = toolCatalogFor(parsed.tools, offer);
  if (toolCatalog !== undefined) return { toolCatalog };
  return {};
}

/** A correction reads the offer at once and never sends it. */
const CORRECTION_OFFER_LIFETIME_MS = 60_000;

const OPENCODE_OPTIONAL_TOOL_NAMES: ReadonlySet<string> = new Set<OpenCodeOptionalToolName>([
  "keiko_research_fetch",
  "keiko_skill_discover",
  "keiko_skill",
  "keiko_child_agent",
]);

/**
 * #3384 wave-3 W3-1 redirect (reviewer 3941816393 / B1): `createOpenCodeGatewayToolCatalogAdvertisement`'s
 * `offered`/`readiness`/`handlerSetDigest` previously reflected the catalog's static declarations
 * only -- every tool always "ready" regardless of whether its handler is actually bound for this run
 * (#3413-AC1/#3414-AC4/AC9). `runtimeCapabilityAuthenticator(deps)?.unavailableOptionalTools` is the
 * real per-run fact (`productionManagedWorktreeTools.ts`'s `deriveOptionalToolAvailability`, wired
 * through `productionCodingRuntimeResolver.ts` the same way `admitModelCall`/
 * `settlePromptTokens` already are). The catalog's thirteen mandatory tools are never gated by this
 * check -- only the three optional tools (`keiko_research_fetch`/`keiko_skill`/`keiko_child_agent`)
 * can ever be reported unavailable -- so a structural (no-coverage) first pass is used only to learn
 * the compiled projection's real tool ids/aliases, never to decide readiness itself. Absent
 * capability info (no run bound, or an older composition that has not wired this yet) preserves the
 * advertisement's prior, structural-only behaviour byte-for-byte.
 */
function resolveToolCatalogHandlerCoverage(
  deps: UiHandlerDeps,
  runId: string,
  correlationId: string | undefined,
): OpenCodeGatewayHandlerCoverage | undefined {
  const unavailable = runtimeCapabilityAuthenticator(deps)?.unavailableOptionalTools?.(runId);
  if (unavailable === undefined) return undefined;
  const unavailableOptionalTools = [...OPENCODE_OPTIONAL_TOOL_NAMES]
    .filter((name): name is OpenCodeOptionalToolName =>
      unavailable.has(name as OpenCodeOptionalToolName),
    )
    .sort(compareStrings);
  const offeredOptionalTools = [...OPENCODE_OPTIONAL_TOOL_NAMES]
    .filter(
      (name): name is OpenCodeOptionalToolName =>
        !unavailable.has(name as OpenCodeOptionalToolName),
    )
    .sort(compareStrings);
  const coverage = createCanonicalOpenCodeHandlerCoverage(
    unavailable,
    gatewayReadinessRegistry(deps)?.toolProfile ?? "direct",
  );
  getServerLogger().info(
    activityLogEvent(
      CODING_SIDECAR_GATEWAY_TOOL_AVAILABILITY_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        runId,
        handlerSetDigest: coverage.handlerSetDigest,
        unavailableOptionalTools,
        unavailableOptionalToolCount: unavailableOptionalTools.length,
        offeredOptionalTools,
        offeredOptionalToolCount: offeredOptionalTools.length,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
  return coverage;
}

/** Reads a refused call against what this very request offers; the offer is minted at most once. */
function offeredToolCorrector(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  tools: readonly ToolDefinition[] | undefined,
): ToolCallCorrector {
  let correct: ToolCallCorrector | undefined;
  return (call) => {
    correct ??= newOfferedToolCorrector(deps, authentication, tools);
    return correct(call);
  };
}

function newOfferedToolCorrector(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  tools: readonly ToolDefinition[] | undefined,
): ToolCallCorrector {
  const binding = gatewayToolBinding(gatewayReadinessRegistry(deps), authentication);
  const unavailable =
    binding.toolProfile === "native"
      ? undefined
      : runtimeCapabilityAuthenticator(deps)?.unavailableOptionalTools?.(authentication.runId);
  const offer = toolCatalogFor(tools, {
    ...binding,
    coverage:
      unavailable === undefined
        ? undefined
        : createCanonicalOpenCodeHandlerCoverage(unavailable, binding.toolProfile),
    offerLifetimeMs: CORRECTION_OFFER_LIFETIME_MS,
  });
  return offer === undefined ? (): undefined => undefined : toolCallCorrector(offer, Date.now);
}

// Native OpenCode binds the managed server to the live session instead of mapping MCP aliases.
function workbenchAskHumanBound(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
): boolean {
  const binding = gatewayToolBinding(gatewayReadinessRegistry(deps), authentication);
  if (binding.toolProfile !== "native")
    return binding.mappedMcpTools?.has(WORKBENCH_ASK_HUMAN_ACTION) === true;
  const product = productAskHuman(deps);
  return (
    product?.isEnabled() === true &&
    nativeWorkbenchRun(product, authentication.runId)?.current() === true
  );
}

/** Bind the instruction to this round's actual MCP offer before estimating the prompt. */
function withWorkbenchInformationGuidance(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  parsed: CodingSidecarGatewayChatCompletionRequest,
): readonly CodingSidecarGatewayChatMessage[] {
  const { messages, tools } = parsed;
  if (!tools?.some(({ name }) => name === WORKBENCH_ASK_HUMAN_ACTION)) return messages;
  if (!workbenchAskHumanBound(deps, authentication)) return messages;
  const last = messages.map(({ role }) => role).lastIndexOf("system");
  if (last < 0) return [{ role: "system", content: ASK_HUMAN_GUIDANCE }, ...messages];
  return messages.map((message, index) =>
    index === last ? { ...message, content: `${message.content} ${ASK_HUMAN_GUIDANCE}` } : message,
  );
}

/** The transcript with what was wrong told on each mistaken call, before the prompt is estimated. */
function withToolCallCorrections(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  parsed: CodingSidecarGatewayChatCompletionRequest,
): CodingSidecarGatewayChatCompletionRequest {
  if (!authentication.runtimeAuthenticated) return parsed;
  const { messages, correctedToolCallCount, mistakenToolRoundCount } = withModelMistakeCorrections(
    withWorkbenchInformationGuidance(deps, authentication, parsed),
    offeredToolCorrector(deps, authentication, parsed.tools),
  );
  return {
    ...parsed,
    messages,
    ...(correctedToolCallCount === 0 ? {} : { correctedToolCallCount }),
    ...(mistakenToolRoundCount === 0 ? {} : { mistakenToolRoundCount }),
  };
}

/** What one gateway call of a sidecar turn is bound to, beside the parsed request itself. */
interface ChatRequestBinding {
  readonly modelAlias: string;
  readonly cancellationSignal: AbortSignal;
  readonly maxOutputTokens: number;
  readonly correlationId: string | undefined;
  readonly parentCorrelationId: string;
  readonly reasoningEffort: ModelReasoningEffort | undefined;
  readonly toolCatalogOffer: GatewayToolCatalogOffer;
}

function buildChatRequest(
  parsed: CodingSidecarGatewayChatCompletionRequest,
  binding: ChatRequestBinding,
): GatewayCallRequest {
  const {
    modelAlias,
    cancellationSignal,
    maxOutputTokens,
    correlationId,
    parentCorrelationId,
    reasoningEffort,
    toolCatalogOffer,
  } = binding;
  return {
    modelId: modelAlias,
    messages: parsed.messages,
    ...toolRequestFields(parsed, toolCatalogOffer),
    ...(parsed.temperature === undefined ? {} : { temperature: parsed.temperature }),
    ...(parsed.top_p === undefined ? {} : { topP: parsed.top_p }),
    cancellationSignal,
    maxOutputTokens,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    logContext: { correlationId, parentCorrelationId },
  };
}

function chatRequestOptions(
  body: Record<string, unknown>,
  tools: readonly ToolDefinition[] | undefined,
): Pick<
  CodingSidecarGatewayChatCompletionRequest,
  "model" | "tools" | "stream" | "temperature" | "top_p"
> {
  return {
    ...(typeof body.model === "string" && body.model.length > 0 ? { model: body.model } : {}),
    ...(tools === undefined ? {} : { tools }),
    ...(typeof body.stream === "boolean" ? { stream: body.stream } : {}),
    ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
    ...(typeof body.top_p === "number" ? { top_p: body.top_p } : {}),
  };
}

function parseChatRequest(
  body: Record<string, unknown>,
  retainReasoning = false,
): CodingSidecarGatewayChatCompletionRequest | RouteResult | undefined {
  const parsedMessages = parseMessages(body.messages, retainReasoning);
  if (parsedMessages === undefined) {
    return undefined;
  }
  if (isRouteResult(parsedMessages)) {
    return parsedMessages;
  }
  const tools = parseTools(body.tools);
  if (isRouteResult(tools)) {
    return tools;
  }
  return {
    messages: parsedMessages.messages,
    droppedReasoningMessageCount: parsedMessages.droppedReasoningMessageCount,
    ...chatRequestOptions(body, tools),
  };
}

function openAiResponse(modelId: string, response: NormalizedResponse): RouteResult {
  return {
    status: 200,
    body: {
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: response.content,
            // #3878: the field OpenCode's OpenAI-compatible provider reads as a reasoning part.
            ...(response.reasoning === undefined ? {} : { reasoning_content: response.reasoning }),
            ...(response.toolCalls.length === 0
              ? {}
              : { tool_calls: openAiToolCalls(response.toolCalls) }),
          },
          finish_reason: response.finishReason,
        },
      ],
      usage: {
        prompt_tokens: response.usage.promptTokens,
        completion_tokens: response.usage.completionTokens,
        total_tokens: response.usage.promptTokens + response.usage.completionTokens,
      },
    },
  };
}

function openAiToolCalls(calls: readonly NormalizedToolCall[]): readonly Record<string, unknown>[] {
  return calls.map((call, index) => ({
    index,
    id: call.id,
    type: "function",
    function: {
      name: call.name,
      // A call handed back with unreadable arguments goes on as the model wrote it, so the runtime
      // refuses it with its own words instead of running it with none (ADR-0003).
      arguments: call.unparsedArguments ?? JSON.stringify(call.arguments),
    },
  }));
}

/** Single source for the `KEIKO_CODING_SIDECAR_DISABLED` kill-switch token semantics. */
export function codingSidecarDisabledByPolicy(env: UiHandlerDeps["env"]): boolean {
  return envEnabled(env[CODING_SIDECAR_DISABLED_ENV]);
}

function sidecarPolicyDisabled(deps: UiHandlerDeps): boolean {
  return codingSidecarDisabledByPolicy(deps.env);
}

function currentModelSource(deps: UiHandlerDeps): CodingWorkbenchModelSource {
  return (
    deps.codingSidecarGatewayModelSourceResolver?.() ??
    deps.codingSidecarGatewayModelSource ??
    "keiko-model-gateway"
  );
}

function resolveGatewayProfile(
  deps: UiHandlerDeps,
  selectedModelId?: string,
  verificationAtMs?: number,
): ResolvedGatewayProfile {
  const config = currentGatewayConfig(deps);
  const gateway = config === undefined ? undefined : currentGateway(deps);
  const modelSource = currentModelSource(deps);
  // F-01: the projection carries the selected model's own last live-probe outcome, not just the
  // stored config. The admission decision is deliberately unchanged: a stale negative probe must not
  // lock out a gateway that answers now — a request that cannot be served fails on its own live
  // error, while the projection is what a surface is allowed to CLAIM.
  const result = withModelVerification(
    deps,
    resolveCodingSafeSidecarGatewayProfile(config, {
      deploymentPolicyDisabled: sidecarPolicyDisabled(deps),
      modelSource,
      ...(selectedModelId === undefined ? {} : { modelId: selectedModelId }),
      // An admitted run's calls judge the tool-calling proof as of its admission (F73); the profile
      // projection and every new run judge it now.
      ...(verificationAtMs === undefined ? {} : { verificationAtMs }),
    }),
  );
  return { config, gateway, modelSource, result };
}

function cancellationRegistry(
  deps: UiHandlerDeps,
): CodingSidecarGatewayCancellationRegistry | undefined {
  return deps.codingSidecarGatewayCancellationRegistry;
}

function evidenceAggregator(
  deps: UiHandlerDeps,
): CodingSidecarGatewayEvidenceAggregator | undefined {
  return deps.codingSidecarGatewayEvidenceAggregator;
}

function emitGatewayEvidenceAggregationDiagnostic(deps: UiHandlerDeps, runId: string): void {
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: runId,
    timestamp: new Date(Date.now()).toISOString(),
    operation: CODING_SIDECAR_GATEWAY_ROUTE,
    source: "coding-sidecar-gateway.evidence-aggregation",
    errorClass: "CodingSidecarGatewayEvidenceAggregationFailure",
    message: "sidecar-gateway-evidence-aggregation-failed",
  });
}

// A cancelled outcome names the abort source that ended the turn. Without an aborted source it is
// the transport path — an SSE or terminal write found the response gone before its `close`
// listener ran — which is the client leaving, never the deadline.
function gatewayOutcomeCancellationCause(
  cancellation: GatewayRequestCancellation,
  outcome: CodingSidecarGatewayRunOutcome,
): { readonly cancellationCause: CodingSidecarGatewayCancellationCause } | undefined {
  if (outcome !== "cancelled") return undefined;
  return { cancellationCause: cancellation.cause() ?? "client-disconnect" };
}

/** What a turn handed the coding runtime, as counts for its outcome line. */
interface GatewayOutcomeMetrics {
  readonly completionTokens: number;
  readonly outputBytes: number;
  /** O-11: the completion tokens the provider reported for the attempt that failed, if it did. */
  readonly providerCompletionTokens?: number;
  /** Frames (or the one buffered answer) that carried model reasoning to the runtime (#3878). */
  readonly reasoningFrames: number;
  /** The UTF-8 bytes of reasoning those frames carried (#3873 review). */
  readonly forwardedReasoningBytes: number;
  /** On an `output-limit` turn, the byte bound that ended it (#3873 review). */
  readonly limit?: "answer" | "reasoning";
  /** A delivered buffered answer whose oversized reasoning was withheld (#3873 review). */
  readonly reasoningWithheld?: true;
  /** On an accepted answer, whether it renewed the model's chat readiness (#3907 AC3). */
  readonly readinessRenewal?: "renewed" | "not-renewable";
  /** On an accepted answer, how the model finished: only a serving finish counts as answered. */
  readonly finishReason?: NormalizedResponse["finishReason"];
  /** A turn whose tool call was written as text and re-requested (live defect M-1). */
  readonly textualRecovery?: TextualRecoveryRecord;
}

/** What the textual tool-call recovery did for one runtime request: its outcome and extra requests. */
interface TextualRecoveryRecord {
  readonly outcome: TextualToolCallRecoveryOutcome;
  readonly retries: number;
}

function textualRecoveryFields(recovery: TextualRecoveryRecord | undefined): {
  readonly textualToolCallRecovery?: TextualToolCallRecoveryOutcome;
  readonly textualToolCallRetries?: number;
} {
  return recovery === undefined
    ? {}
    : { textualToolCallRecovery: recovery.outcome, textualToolCallRetries: recovery.retries };
}

const NO_GATEWAY_OUTPUT: GatewayOutcomeMetrics = {
  completionTokens: 0,
  outputBytes: 0,
  reasoningFrames: 0,
  forwardedReasoningBytes: 0,
};

/**
 * What an outcome line can say about the gateway's steered repair (#3873, F17, F23). A line written
 * from the settled answer or error knows whether a repair ran and how it ended; a line written
 * before the call settled — a turn cut at a byte bound, a cancellation mid-stream — cannot know, and
 * omits both fields (#3873 review): absent means unknown, never "no repair ran".
 */
type RepairEvidence =
  | { readonly settled: true; readonly outcome: GatewayOutputRepairOutcome | undefined }
  | { readonly settled: false };

const REPAIR_NOT_SETTLED: RepairEvidence = { settled: false };

function settledRepair(outcome: GatewayOutputRepairOutcome | undefined): RepairEvidence {
  return { settled: true, outcome };
}

// The gateway's one steered repair of an exhausted or empty answer (#3873, F17, F23), read off what
// the call settled with: `recovered` rides on the response (`NormalizedResponse.outputRepair`), the
// failures on the error the repaired attempt surfaced. Absent when no repair ran.
function outputRepairOf(error: unknown): GatewayOutputRepairOutcome | undefined {
  return error instanceof GatewayError ? error.outputRepair : undefined;
}

function repairEvidence(evidence: RepairEvidence): {
  readonly repairAttempted?: boolean;
  readonly repairOutcome?: GatewayOutputRepairOutcome;
} {
  if (!evidence.settled) return {};
  const { outcome } = evidence;
  return {
    repairAttempted: outcome !== undefined,
    ...(outcome === undefined ? {} : { repairOutcome: outcome }),
  };
}

function recordGatewayOutcome(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  cancellation: GatewayRequestCancellation,
  outcome: CodingSidecarGatewayRunOutcome,
  metrics: GatewayOutcomeMetrics,
  repair: RepairEvidence,
): void {
  const { completionTokens, outputBytes } = metrics;
  const answered = outcome === "accepted" && isServingFinish(metrics.finishReason);
  if (answered) forgetProviderUnavailableRun(runId);
  getServerLogger().info(
    activityLogEvent(
      CODING_SIDECAR_GATEWAY_OUTCOME_OPERATION,
      { correlationId: correlationIdOrUnknown(ctx.correlationId), parentCorrelationId: runId },
      {
        runId,
        outcome,
        completionTokens,
        outputBytes,
        completionTokensMeasured: completionTokens > 0 || outputBytes > 0,
        ...(metrics.providerCompletionTokens === undefined
          ? {}
          : { providerCompletionTokens: metrics.providerCompletionTokens }),
        reasoningFrames: metrics.reasoningFrames,
        forwardedReasoningBytes: metrics.forwardedReasoningBytes,
        ...(metrics.limit === undefined ? {} : { limit: metrics.limit }),
        ...(metrics.reasoningWithheld === undefined ? {} : { reasoningWithheld: true }),
        ...(metrics.readinessRenewal === undefined
          ? {}
          : { readinessRenewal: metrics.readinessRenewal }),
        deadlineMs: cancellation.deadlineMs,
        ...gatewayOutcomeCancellationCause(cancellation, outcome),
        ...repairEvidence(repair),
        ...textualRecoveryFields(metrics.textualRecovery),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
  if (outcome === "output-limit") reportGatewayOutputCut(ctx, deps, runId, repair);
  recordGatewayEvidence(deps, runId, cancellation, { outcome, answered, metrics });
}

function recordGatewayEvidence(
  deps: UiHandlerDeps,
  runId: string,
  cancellation: GatewayRequestCancellation,
  turn: {
    readonly outcome: CodingSidecarGatewayRunOutcome;
    readonly answered: boolean;
    readonly metrics: GatewayOutcomeMetrics;
  },
): void {
  const { completionTokens, outputBytes } = turn.metrics;
  try {
    void Promise.resolve(
      evidenceAggregator(deps)?.record({
        runId,
        outcome: evidenceOutcome(turn.outcome, turn.answered, cancellation),
        completionTokens,
        outputBytes,
      }),
    ).catch(() => {
      emitGatewayEvidenceAggregationDiagnostic(deps, runId);
    });
  } catch {
    emitGatewayEvidenceAggregationDiagnostic(deps, runId);
  }
}

// What the run's evidence records for a turn: an accepted answer that did not finish as the model
// serving it (an error or content-filter finish) and an abort the route itself caused are failed
// model calls, so neither supersedes an earlier failure as an answer.
function evidenceOutcome(
  outcome: CodingSidecarGatewayRunOutcome,
  answered: boolean,
  cancellation: GatewayRequestCancellation,
): CodingSidecarGatewayRunOutcome {
  if (outcome === "accepted") return answered ? "accepted" : "failed";
  if (outcome === "cancelled" && isGatewayFailureAbort(cancellation)) return "failed";
  return outcome;
}

// A call the gateway cut at its output bound is a failed model call with cause `output-exhausted`
// for the run: the run's settlement names it, and no later bookkeeping may count it as answered.
// `recordGatewayOutcome` is the one place every cut (reasoning or answer, streamed or buffered)
// passes through, so the frame is published once per cut. The cut is the gateway's own only when no
// steered repair preceded it: a finished answer that still exceeds the budget after a repair ran is
// the model exhausting its output again, which the run settles as `output-exhausted-repeated`. A
// line written before the call settled (a cut stream) cannot know of a repair and keeps the mark.
function reportGatewayOutputCut(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  repair: RepairEvidence,
): void {
  reportGatewayTurnFailure(ctx, deps, runId, {
    failureCode: "output-exhausted",
    runtimeRetry: "refused",
    gatewayCut: !repair.settled || repair.outcome === undefined,
  });
}

/** The byte bound of one output (an answer's text or a reasoning) at `maxOutputTokens`. */
export function outputByteBackstop(maxOutputTokens: number): number {
  return maxOutputTokens * OUTPUT_BYTES_PER_TOKEN_BACKSTOP;
}

function incrementalUtf8ByteCount(
  token: string,
  previousEndedWithHighSurrogate: boolean,
): { readonly bytes: number; readonly endsWithHighSurrogate: boolean } {
  if (token.length === 0) {
    return { bytes: 0, endsWithHighSurrogate: previousEndedWithHighSurrogate };
  }
  // codePointAt reports the trailing code unit itself at these positions unless the token starts
  // a full surrogate pair, whose combined code point falls outside both surrogate ranges anyway.
  const firstCodeUnit = token.codePointAt(0) ?? 0;
  const lastCodeUnit = token.codePointAt(token.length - 1) ?? 0;
  const joinsSplitSurrogatePair =
    previousEndedWithHighSurrogate && firstCodeUnit >= 0xdc00 && firstCodeUnit <= 0xdfff;
  return {
    // Buffer encodes each isolated surrogate as a three-byte replacement. When
    // provider chunks split a valid pair, the accumulated string encodes it as
    // one four-byte scalar, so remove the two-byte replacement overcount.
    bytes: Buffer.byteLength(token, "utf8") - (joinsSplitSurrogatePair ? 2 : 0),
    endsWithHighSurrogate: lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff,
  };
}

function outputMetrics(response: NormalizedResponse): {
  readonly completionTokens: number;
  readonly outputBytes: number;
} {
  // Include every provider-produced output field, including tool arguments and
  // structured output, rather than counting only visible assistant prose.
  const output = JSON.stringify({
    content: response.content,
    toolCalls: response.toolCalls,
    structuredOutput: response.structuredOutput,
  });
  return {
    completionTokens: response.usage.completionTokens,
    outputBytes: Buffer.byteLength(output, "utf8"),
  };
}

// The bytes the model actually produced, on the basis the stream counts them: the answer text as is
// plus the tool calls and structured output as JSON. `outputMetrics` reports the same fields inside
// a JSON envelope, whose keys the model never wrote; the output guard judges this count so a finished
// answer is never stricter than the stream that carried it.
function producedOutputBytes(response: NormalizedResponse): number {
  const calls = response.toolCalls.length === 0 ? "" : JSON.stringify(response.toolCalls);
  const structured =
    response.structuredOutput === null ? "" : JSON.stringify(response.structuredOutput);
  return (
    Buffer.byteLength(response.content, "utf8") +
    Buffer.byteLength(calls, "utf8") +
    Buffer.byteLength(structured, "utf8")
  );
}

function finishedAnswerExceedsBudget(
  response: NormalizedResponse,
  usage: ReturnType<typeof completionUsage>,
  maxOutputTokens: number,
): boolean {
  const guarded = {
    completionTokens: usage.completionTokens,
    outputBytes: producedOutputBytes(response),
  };
  return exceedsOutputBudget(guarded, maxOutputTokens, usage.source === "provider-reported");
}

// Whether a turn spent more than its output allowance. The provider's own token count is the
// authority when it reported one (`providerReportedTokens`): an answer within its token budget is
// never cut for its byte size. Without a provider count, tokens are only a byte estimate and cannot
// end an answer. In both cases the byte backstop still stops a provider that ignores its limit.
function exceedsOutputBudget(
  metrics: { readonly completionTokens: number; readonly outputBytes: number },
  maxOutputTokens: number,
  providerReportedTokens: boolean,
): boolean {
  return (
    (providerReportedTokens && metrics.completionTokens > maxOutputTokens) ||
    metrics.outputBytes > outputByteBackstop(maxOutputTokens)
  );
}

function samplingValidationMessage(
  parsed: CodingSidecarGatewayChatCompletionRequest,
): string | undefined {
  const [issue] = validateGatewaySamplingParameters({
    temperature: parsed.temperature,
    topP: parsed.top_p,
  });
  if (issue === undefined) {
    return undefined;
  }
  return `Request body ${issue.message.replace("topP", "top_p")}.`;
}

// The figure a request is admitted against: calibrated from the provider's reported usage of the
// prefix it extends when one is known, else the local estimate (see `estimateRoutePrompt`).
function promptTokenEstimate(
  parsed: CodingSidecarGatewayChatCompletionRequest,
  profile: AvailableGatewayProfile,
): number {
  return estimateRoutePrompt(parsed, promptTokenAccounting(profile), routeCalibrationKey(profile));
}

// Keyed by the provider behind the alias, so an alias pointed at another deployment or endpoint
// never reuses the previous one's measured ratio.
function routeCalibrationKey(profile: AvailableGatewayProfile): string {
  const alias = profile.result.modelAlias;
  const provider = profile.config.providers.find((entry) => entry.modelId === alias);
  return provider === undefined ? alias : promptCalibrationKey(provider);
}

function promptTokenAccounting(profile: AvailableGatewayProfile): ModelTokenAccounting | undefined {
  return findConfiguredCapability(profile.config, profile.result.modelAlias)?.tokenAccounting;
}

interface OpenAiCompatibleContextOverflowBody {
  readonly error: {
    readonly code: "context_length_exceeded";
    readonly message: string;
  };
}

function openAiCompatibleContextOverflowBody(message: string): OpenAiCompatibleContextOverflowBody {
  return { error: { code: "context_length_exceeded", message } };
}

function contextOverflowRequest(message: string): RouteResult {
  return { status: 400, body: openAiCompatibleContextOverflowBody(message) };
}

function promptOverflowMessage(
  bounds: CodingWorkbenchSidecarGatewayRunMetadata,
  admissible: number,
): string {
  if (bounds.inputTokenLimit !== undefined && admissible === bounds.inputTokenLimit) {
    return `Request body estimated prompt tokens exceed profile inputTokenLimit (${String(bounds.inputTokenLimit)}).`;
  }
  return `Request body estimated prompt tokens exceed profile maxPromptTokens (${String(bounds.maxPromptTokens)}) less the reserved output allowance (${String(admissible)} admissible).`;
}

function declaredInputBound(
  bounds: Pick<CodingWorkbenchSidecarGatewayRunMetadata, "inputTokenLimit">,
): { readonly inputTokenLimit?: number } {
  return bounds.inputTokenLimit === undefined ? {} : { inputTokenLimit: bounds.inputTokenLimit };
}

function budgetValidationError(
  parsed: CodingSidecarGatewayChatCompletionRequest,
  runMetadata: CodingWorkbenchSidecarGatewayRunMetadata,
  estimatedPromptTokens: number,
): RouteResult | undefined {
  if (parsed.messages.length > runMetadata.maxInputMessages) {
    return contextOverflowRequest(
      `Request body messages exceed profile maxInputMessages (${String(runMetadata.maxInputMessages)}).`,
    );
  }
  const admissible = admissiblePromptTokens(runMetadata);
  if (estimatedPromptTokens > admissible) {
    return contextOverflowRequest(promptOverflowMessage(runMetadata, admissible));
  }
  return undefined;
}

// The body was read once at the route's intake, before the run's pause gate (#4698 review).
function chatCompletionRequestOf(
  body: Record<string, unknown> | RouteResult,
  parse: typeof parseChatRequest,
): CodingSidecarGatewayChatCompletionRequest | RouteResult {
  if (isRouteResult(body)) {
    return body;
  }
  if (!isRecord(body)) {
    return badRequest("Request body must be a JSON object.");
  }
  const parsed = parse(body);
  if (parsed === undefined) {
    return badRequest("Request body must include a non-empty messages array.");
  }
  return parsed;
}

// Image input is native-profile only and only for a model whose configuration declares it, the same
// declaration the native provider binding carries (#3897 S14). The runtime of a text-only model or
// of a mapped profile declares no image input, so a request carrying one is outside its contract.
function imageInputRefusal(
  parsed: CodingSidecarGatewayChatCompletionRequest,
  runMetadata: CodingWorkbenchSidecarGatewayRunMetadata,
  toolProfile: OpenCodeToolProfile,
): RouteResult | undefined {
  if (countImageContentParts(parsed.messages) === 0) return undefined;
  if (runMetadata.supportsImageInput === true && toolProfile === "native") return undefined;
  return badRequest(CODING_SIDECAR_IMAGE_REJECTION_MESSAGES["image-input-unsupported"]);
}

// PDF input follows the image rule (#3906): native profile only, and only for a model whose
// `document_input` capability the configuration or readiness probe established. Anything else is
// refused openly instead of silently dropping the document the model was meant to read.
function documentInputRefusal(
  parsed: CodingSidecarGatewayChatCompletionRequest,
  runMetadata: CodingWorkbenchSidecarGatewayRunMetadata,
  toolProfile: OpenCodeToolProfile,
): RouteResult | undefined {
  if (countDocumentContentParts(parsed.messages) === 0) return undefined;
  if (runMetadata.supportsDocumentInput === true && toolProfile === "native") return undefined;
  return badRequest(CODING_SIDECAR_DOCUMENT_REJECTION_MESSAGES["document-input-unsupported"]);
}

function validationErrorForChatRequest(
  parsed: CodingSidecarGatewayChatCompletionRequest | RouteResult,
  modelAlias: string,
  runMetadata: CodingWorkbenchSidecarGatewayRunMetadata,
  runtimeAuthenticated: boolean,
  estimatedPromptTokens: number,
  toolProfile: OpenCodeToolProfile,
  routedToAgentModel = false,
): RouteResult | undefined {
  if (isRouteResult(parsed)) {
    return parsed;
  }
  const invalidSamplingMessage = samplingValidationMessage(parsed);
  if (invalidSamplingMessage !== undefined) {
    return badRequest(invalidSamplingMessage);
  }
  const mediaRefusal =
    imageInputRefusal(parsed, runMetadata, toolProfile) ??
    documentInputRefusal(parsed, runMetadata, toolProfile);
  if (mediaRefusal !== undefined) return mediaRefusal;
  const invalidBudget = budgetValidationError(parsed, runMetadata, estimatedPromptTokens);
  if (invalidBudget !== undefined) return invalidBudget;
  if (!isMatchingModelAlias(parsed.model, modelAlias, runtimeAuthenticated, routedToAgentModel)) {
    return {
      status: 400,
      body: errorBody("INVALID_MODEL", "Request model does not match the selected profile."),
    };
  }
  return undefined;
}

function gatewayDiagnosticCorrelation(
  ctx: RouteContext,
  runId: string,
): { readonly correlationId: string; readonly parentCorrelationId?: string } {
  const correlationId = ctx.correlationId ?? runId;
  return correlationId === runId
    ? { correlationId }
    : { correlationId, parentCorrelationId: runId };
}

// A turn the model ended without a usable answer -- nothing at all, reasoning until its output budget
// ran out, or a tool call that never parsed or matched its schema -- is the model's answer, not a
// server fault: the warn-level turn-failed line names it. An error-level diagnostic opened a support
// incident for every such turn; a lab run of the 1.1.8 candidate behind a LiteLLM hosted_vllm route
// opened one on its first empty answer. The runtime may retry these, with one exception: an
// exhausted or empty answer whose steered gateway repair failed the same way again is answered as
// final (`runtimeRetryFor`, #3873 F17, F23) — the identical turn ran away identically, and a third
// attempt would only burn the envelope's duration.
const MODEL_ANSWER_FAILURES: ReadonlySet<CodingWorkbenchTurnFailureCode> = new Set([
  "output-exhausted",
  "empty-answer",
  "invalid-tool-call",
  // The runtime compacts a rejected context and retries. The failed-turn line retains the cause.
  "context-overflow",
]);

function isModelAnswerFailure(error: unknown): boolean {
  const cause = modelTurnFailureCode(error);
  return cause !== undefined && MODEL_ANSWER_FAILURES.has(cause);
}

// A model-answer failure writes no error-level diagnostic only when its warn-level turn-failed line
// was written. A run no longer running or paused gets no such line, so the diagnostic keeps the
// failure's class and frames (PR #3617 review).
function emitGatewayFailureDiagnostic(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: unknown,
  runId: string,
  turnFailureRecorded: boolean,
  // Absent for a failure before any cancellation source is armed for the request.
  cancellation?: GatewayRequestCancellation,
): void {
  if (turnFailureRecorded && isModelAnswerFailure(error)) return;
  if (cancellation !== undefined && isUserInitiatedCancellation(cancellation)) return;
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      ...gatewayDiagnosticCorrelation(ctx, runId),
      operation: CODING_SIDECAR_GATEWAY_ROUTE,
      source: "coding-sidecar-gateway.chat",
      error,
      redact: (message) => String(deps.redactor(message)),
    }),
  );
}

/**
 * Writes the run's turn-failed line; false for a run that is no longer running or paused.
 * `runtimeRetry` is what the answer the runtime receives lets it do (PR #3625 review): the caller
 * names it from that answer, so the line never states the opposite of what the runtime got.
 */
function reportGatewayTurnFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  failure: {
    readonly failureCode: CodingWorkbenchTurnFailureCode;
    readonly runtimeRetry: RuntimeRetry;
    readonly error?: unknown;
    /** True when the gateway itself ended the call at its output bound (no provider error). */
    readonly gatewayCut?: boolean;
  },
): boolean {
  const { failureCode, runtimeRetry, error } = failure;
  const run = liveRunSnapshot(deps, runId);
  if (run === undefined) return false;
  const providerUnavailable = failureCode === "provider-failed" && providerUnavailableFault(error);
  const publicationReason = gatewayTurnFailurePublication(deps, runId, run, failureCode, {
    providerUnavailable,
    gatewayCut: failure.gatewayCut === true,
  });
  logGatewayTurnFailure(
    ctx,
    runId,
    run,
    failureCode,
    {
      publicationReason,
      runtimeRetry,
      providerUnavailable,
      ...(providerUnavailable && providerUnavailableWindows.has(runId)
        ? { unavailableWindowCount: providerUnavailableWindows.get(runId) }
        : {}),
    },
    error,
  );
  return true;
}

/** A turn the gateway refused itself, with no error: its answer's status decides the retry. */
function reportGatewayTurnRejection(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  answer: RouteResult,
  failureCode: CodingWorkbenchTurnFailureCode = "turn-rejected",
): void {
  reportGatewayTurnFailure(ctx, deps, runId, {
    failureCode,
    runtimeRetry: runtimeRetryForStatus(answer.status),
  });
}

type GatewayFailurePublicationReason =
  | "published"
  | "event-hub-unavailable"
  | "invalid-event"
  | "sequence-exhausted"
  | "capacity-pressure"
  | "terminal-run";

function gatewayTurnFailurePublication(
  deps: UiHandlerDeps,
  runId: string,
  snapshot: LiveRunSnapshot,
  failureCode: CodingWorkbenchTurnFailureCode,
  evidence: { readonly providerUnavailable: boolean; readonly gatewayCut: boolean },
): GatewayFailurePublicationReason {
  const publication = deps.codingRuntimeEventHub?.publishTurnFailure(
    runId,
    snapshot.state,
    snapshot.revision,
    failureCode,
    evidence,
  );
  const publicationReason =
    publication?.ok === true ? "published" : (publication?.reason ?? "event-hub-unavailable");
  return publicationReason;
}

// The coding turn's ear on the gateway's outage (#3873 review): the first retry of an unavailable
// provider, or the first wait of the call's admission behind the circuit breaker or a provider
// cooldown (a call that follows no failed attempt of its own), is surfaced as
// `model-gateway-retrying`, and the answer that ends the outage as `model-gateway-recovered`.
//
// The Workbench reads the NEWEST frame of the run's replay, so the fact is one frame per outage only
// while it stays the newest one: a later frame of the run (a pause, a mode change, a research
// revoke) ends the phase on the client while the call keeps retrying, and the next retry or wait
// publishes the fact again. A publication the replay refused is not a publication, so the next
// notice tries again. A call that fails for good surfaces nothing of its own: its turn-failure
// frame follows. A call that ends with neither an answer nor a failure frame (the run cancelled it:
// a client that went away, a cut transport, the route deadline) would leave the fact standing as
// the newest frame while the next call generates, so the route closes it with
// `model-gateway-retry-stopped` when the call ends (`end`). The observer runs inside the gateway's
// retry loop and admission wait, so a failure is recorded, never raised.
interface GatewayRetryTrace {
  /** Handed to the gateway call: hears the call's outage. */
  readonly observer: GatewayRetryObserver;
  /** The route is done with the call: closes the fact its answer or a failure frame did not. */
  readonly end: () => void;
}

function gatewayRetryTrace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
): GatewayRetryTrace {
  // True from the moment this call's `retrying` fact reached the replay until its answer or its end
  // closes it. A failed call stays open: its turn-failure frame, or `end`, decides what closes it.
  let open = false;
  const retryingShown = (): boolean =>
    deps.codingRuntimeEventHub?.modelGatewayRetrying(runId) === true;
  const hear = (notice: GatewayRetryNotice): void => {
    if (notice.kind === "settled") {
      if (open && notice.outcome === "answered") {
        open = false;
        surfaceGatewayRetry(ctx, deps, runId, "recovered");
      }
      return;
    }
    if (open && retryingShown()) return;
    if (surfaceGatewayRetry(ctx, deps, runId, "retrying", notice)) open = true;
  };
  const finish = (): void => {
    if (!open) return;
    open = false;
    if (retryingShown()) surfaceGatewayRetry(ctx, deps, runId, "retry-stopped");
  };
  return {
    observer: (notice): void => {
      runRetryTraceStep(ctx, deps, runId, () => {
        hear(notice);
      });
    },
    end: (): void => {
      runRetryTraceStep(ctx, deps, runId, finish);
    },
  };
}

// Runs one step of the trace; a failure of the step goes to the operator diagnostic and nowhere else.
function runRetryTraceStep(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  step: () => void,
): void {
  try {
    step();
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        ...gatewayDiagnosticCorrelation(ctx, runId),
        operation: CODING_SIDECAR_GATEWAY_ROUTE,
        source: "coding-sidecar-gateway.retry-observer",
        error,
        redact: (message) => String(deps.redactor(message)),
      }),
    );
  }
}

type GatewayRetryFact = "retrying" | "recovered" | "retry-stopped";

// The event kind each fact is published as.
const GATEWAY_FACT_EVENT_KINDS: Readonly<
  Record<GatewayRetryFact, CodingWorkbenchGatewayEventKind>
> = {
  retrying: "model-gateway-retrying",
  recovered: "model-gateway-recovered",
  "retry-stopped": "model-gateway-retry-stopped",
};

interface LiveRunSnapshot {
  readonly state: "running" | "paused";
  readonly revision: number;
}

// The run's state while it can still show a status: running or paused. Any other run (stopping,
// settled, unknown) has none, and the gateway's own retry line is its record.
function liveRunSnapshot(deps: UiHandlerDeps, runId: string): LiveRunSnapshot | undefined {
  const snapshot = deps.resolveCodingRun?.(runId)?.orchestrator?.getSnapshot(runId);
  if (snapshot?.state !== "running" && snapshot?.state !== "paused") return undefined;
  return { state: snapshot.state, revision: snapshot.revision };
}

function publishGatewayRetryFact(
  deps: UiHandlerDeps,
  runId: string,
  run: LiveRunSnapshot,
  fact: GatewayRetryFact,
): GatewayFailurePublicationReason {
  const publication = deps.codingRuntimeEventHub?.publishModelGatewayFact(
    runId,
    run.state,
    run.revision,
    GATEWAY_FACT_EVENT_KINDS[fact],
  );
  return publication?.ok === true ? "published" : (publication?.reason ?? "event-hub-unavailable");
}

// What a `retrying` fact followed: a retry the call's failed attempt was met with, or a wait of its
// admission before any attempt of its own.
type GatewayRetryCause = Exclude<GatewayRetryNotice, { readonly kind: "settled" }>;

// The body-free fields the fact's line records for its cause: the failed attempt of a retry, or the
// reason an admission was held, and the policy the call ran under either way.
function gatewayRetryCauseFields(cause: GatewayRetryCause): {
  readonly attempt?: number;
  readonly waitReason?: Extract<GatewayRetryCause, { readonly kind: "admission-wait" }>["reason"];
  readonly retryPolicy: GatewayRetryCause["retryPolicy"];
} {
  return cause.kind === "scheduled"
    ? { attempt: cause.attempt, retryPolicy: cause.retryPolicy }
    : { waitReason: cause.reason, retryPolicy: cause.retryPolicy };
}

// Publishes the fact to the run's event replay and records the publication. True when the replay
// took the frame; a run that has no status to show (not live) and a refused publication are both
// false, so the caller never counts a fact the Workbench cannot see as shown.
function surfaceGatewayRetry(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  fact: GatewayRetryFact,
  cause?: GatewayRetryCause,
): boolean {
  const run = liveRunSnapshot(deps, runId);
  if (run === undefined) return false;
  const publicationReason = publishGatewayRetryFact(deps, runId, run, fact);
  const published = publicationReason === "published";
  const event = activityLogEvent(
    CODING_SIDECAR_GATEWAY_RETRY_SURFACED_OPERATION,
    {
      ...gatewayDiagnosticCorrelation(ctx, runId),
      ...(published ? {} : { errorKind: "unavailable" as const }),
    },
    {
      runId,
      revision: run.revision,
      state: run.state,
      fact,
      ...(cause === undefined ? {} : gatewayRetryCauseFields(cause)),
      published,
      publicationReason,
      completeness: "complete",
      loss: "none",
    },
  );
  if (published) getServerLogger().info(event);
  else getServerLogger().warn(event);
  return published;
}

// O-11: what the provider reported for the failed attempt, and for an empty answer the closed word
// the gateway derived from it.
function providerEvidence(error: unknown): {
  readonly emptyAnswerEvidence?: GatewayEmptyAnswerEvidence;
  readonly providerCompletionTokens?: number;
} {
  if (!(error instanceof GatewayError)) return {};
  const tokens = error.providerUsage?.completionTokens;
  return {
    ...(error instanceof ProviderEmptyAnswerError && error.emptyAnswerEvidence !== undefined
      ? { emptyAnswerEvidence: error.emptyAnswerEvidence }
      : {}),
    ...(tokens === undefined ? {} : { providerCompletionTokens: tokens }),
  };
}

function logGatewayTurnFailure(
  ctx: RouteContext,
  runId: string,
  { revision, state }: { readonly revision: number; readonly state: "running" | "paused" },
  failureCode: CodingWorkbenchTurnFailureCode,
  {
    publicationReason,
    runtimeRetry,
    providerUnavailable,
    unavailableWindowCount,
  }: {
    readonly publicationReason: GatewayFailurePublicationReason;
    readonly runtimeRetry: RuntimeRetry;
    readonly providerUnavailable: boolean;
    readonly unavailableWindowCount?: number | undefined;
  },
  error: unknown,
): void {
  const { frames, causeChain } = describeError(error);
  getServerLogger().warn(
    activityLogEvent(
      CODING_SIDECAR_GATEWAY_TURN_FAILED_OPERATION,
      {
        ...gatewayDiagnosticCorrelation(ctx, runId),
        errorKind: isRequestRefusal(failureCode) ? "validation-failed" : "unavailable",
      },
      {
        runId,
        revision,
        state,
        failureCode,
        published: publicationReason === "published",
        publicationReason,
        runtimeRetry,
        // Present only when the provider could not serve the call (a retryable status, a rate limit,
        // an open breaker): the fact a run that ends on this failure settles `provider-unavailable`.
        ...(providerUnavailable ? { providerUnavailable } : {}),
        ...(unavailableWindowCount === undefined ? {} : { unavailableWindowCount }),
        // The turn failed with a settled gateway error, which says whether a repair ran.
        ...repairEvidence(settledRepair(outputRepairOf(error))),
        ...providerEvidence(error),
        ...(error === undefined || frames === undefined ? {} : { frames }),
        ...(error === undefined || causeChain === undefined ? {} : { causeChain }),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

// The request itself was refused: nothing was unavailable.
function isRequestRefusal(failureCode: CodingWorkbenchTurnFailureCode): boolean {
  return failureCode === "turn-rejected" || failureCode === "context-overflow";
}

// The causes the buffered and the streamed path name the same way. Both output-budget exhaustion
// and an empty answer are HTTP 200 provider errors, so they are resolved before any status check.
function modelTurnFailureCode(error: unknown): CodingWorkbenchTurnFailureCode | undefined {
  // The gateway's own redaction refused an answer nested too deep to walk: a Workbench guard
  // rejected the turn, whether or not a tool was called, so it is no invalid tool call and keeps
  // its error-level diagnostic (PR #3617 review). It extends MalformedToolCallError, so it is named
  // before that check.
  if (error instanceof ContextOverflowError) return "context-overflow";
  if (
    error instanceof CallerAttemptAdmissionError ||
    error instanceof ModelRefusalError ||
    error instanceof ResponseRedactionError
  )
    return "turn-rejected";
  if (error instanceof ProviderOutputExhaustedError) return "output-exhausted";
  if (error instanceof ProviderEmptyAnswerError) return "empty-answer";
  if (error instanceof MalformedToolCallError) return "invalid-tool-call";
  return undefined;
}

// A gateway error that says the call stopped answering rather than that it was refused: a timeout, a
// refused or dropped connection, a stream that ended without its terminal answer (HTTP 200).
function isStreamInterruption(error: unknown): boolean {
  return (
    error instanceof TimeoutError ||
    error instanceof TransportError ||
    // An answer over the size limit is HTTP 200 too, but the same request answers the same way: that
    // is a final rejection. A damaged answer broke off mid-way like a cut stream and is retried.
    (error instanceof ProviderError &&
      error.httpStatus === 200 &&
      (!(error instanceof ProviderResponseInvalidError) || error.retryable))
  );
}

function gatewayTurnFailureCode(error: unknown): CodingWorkbenchTurnFailureCode {
  if (error instanceof BoundSkillAttemptRefused) return "turn-rejected";
  const modelCause = modelTurnFailureCode(error);
  if (modelCause !== undefined) return modelCause;
  return isStreamInterruption(error) ? "stream-incomplete" : "provider-failed";
}

// The streamed path names `stream-incomplete` only for a call that stopped answering: an
// interruption, or a failure that is no gateway error at all (a decoder or socket fault inside the
// stream). Every other gateway error — a refused credential, a configuration or egress refusal, an
// unknown model, a provider status — is named `provider-failed`, as the buffered path always named
// it. Before (#3873 review, PR #3876) the default bucket was `stream-incomplete`, so a configuration
// or egress error that reached the stream settled the whole run `provider-unavailable`: "nothing was
// rejected, check that the gateway is running".
function gatewayStreamFailureCode(error: unknown): CodingWorkbenchTurnFailureCode {
  if (gatewaySpendRejectionReason(error) !== undefined) return "turn-rejected";
  if (error instanceof BoundSkillAttemptRefused) return "turn-rejected";
  const modelCause = modelTurnFailureCode(error);
  if (modelCause !== undefined) return modelCause;
  return error instanceof GatewayError && !isStreamInterruption(error)
    ? "provider-failed"
    : "stream-incomplete";
}

// Whether the provider could not serve the call, as opposed to rejecting it: a retryable provider
// status (408, 429, 5xx), a rate limit or an open breaker. `provider-failed` names both alike, and
// the gateway has by now retried through its outage window, so such a failure means the provider
// stayed unavailable (#3873 review, F10). Positively identified from the error, never inferred from
// the turn-failure bucket; an output-exhausted or empty answer is an HTTP 200 and never one.
function providerUnavailableFault(error: unknown): boolean {
  if (error instanceof RateLimitError || error instanceof CircuitOpenError) return true;
  return (
    error instanceof ProviderError &&
    (error.httpStatus === 408 || error.httpStatus === 429 || error.httpStatus >= 500)
  );
}

type RuntimeRetry = "allowed" | "refused";

// A rejection no retry can change — a provider 4xx other than 408/409/429, a refused credential, an
// invalid configuration, an exhausted spend budget — which the gateway's own retry policy already
// treats as terminal. A breaker's cooldown and a cancellation are no verdict on the turn, so they
// stay retryable. A spend rejection is final on every path: answered retryable on a stream, it was
// retried by the runtime without end, the same way as the lab's rejected turn (PR #3625 review).
function runtimeRetryFor(
  error: unknown,
  failureCode: CodingWorkbenchTurnFailureCode,
): RuntimeRetry {
  if (gatewaySpendRejectionReason(error) !== undefined) return "refused";
  if (error instanceof BoundSkillAttemptRefused) return "refused";
  if (error instanceof ResponseRedactionError) return "refused";
  // The identical request overflows again; only the compacted one can pass.
  if (error instanceof ContextOverflowError) return "refused";
  if (repairFailedAgain(error, failureCode)) return "refused";
  // The gateway already owns bounded schema/transport correction. Repeating the identical
  // malformed turn in OpenCode adds no correction and can loop without an attempt limit.
  if (failureCode === "invalid-tool-call") return "refused";
  return isFinalProviderRejection(error, failureCode) ? "refused" : "allowed";
}

// The runtime retries a provider that stayed unavailable: each retry is a new call that rides out
// its own outage window. Owner decision 2026-11-24: Keiko runs on the customer's own models, so a
// provider outage ends no run by a count of windows; the run waits for as long as its own duration
// envelope allows, and the person's Stop ends it earlier. Only an outage that has outlasted the
// longest supported run duration is final, and the runtime then reads the closed unavailable
// message. A turn the provider answers resets the streak. The map is per process and bounded by the
// oldest-first eviction below.
const MAX_PROVIDER_UNAVAILABLE_STREAK_MS = runtimeMaxDurationMs(MAX_RUNTIME_MAX_DURATION_MINUTES);
const MAX_TRACKED_UNAVAILABLE_RUNS = 256;
const PROVIDER_UNAVAILABLE_MESSAGE =
  "The model provider stayed unavailable. Start a new coding task once it is back.";
const providerUnavailableWindows = new Map<string, number>();
const providerUnavailableSince = new Map<string, number>();
const unavailableCappedErrors = new WeakSet();

// One more consecutive unavailable window for the run; the oldest tracked run is dropped past the bound.
function countProviderUnavailableWindow(runId: string): number {
  const windows = (providerUnavailableWindows.get(runId) ?? 0) + 1;
  providerUnavailableWindows.delete(runId);
  providerUnavailableWindows.set(runId, windows);
  if (!providerUnavailableSince.has(runId)) providerUnavailableSince.set(runId, Date.now());
  if (providerUnavailableWindows.size > MAX_TRACKED_UNAVAILABLE_RUNS) {
    const oldest = providerUnavailableWindows.keys().next().value;
    if (oldest !== undefined) forgetProviderUnavailableRun(oldest);
  }
  return windows;
}

function forgetProviderUnavailableRun(runId: string): void {
  providerUnavailableWindows.delete(runId);
  providerUnavailableSince.delete(runId);
}

/**
 * What the runtime may do after a failed turn of this run: `runtimeRetryFor`, then the bound on how
 * long one outage may last. The count is the number of windows the run has now spent, readable by
 * the turn-failed line through `providerUnavailableWindows`.
 */
function runtimeRetryForRun(
  runId: string,
  error: unknown,
  failureCode: CodingWorkbenchTurnFailureCode,
  cancelled = false,
): RuntimeRetry {
  const retry = runtimeRetryFor(error, failureCode);
  // A turn the run cancelled is no window the provider spent.
  if (cancelled) return retry;
  if (failureCode !== "provider-failed" || !providerUnavailableFault(error)) {
    forgetProviderUnavailableRun(runId);
    return retry;
  }
  if (retry === "refused") return retry;
  countProviderUnavailableWindow(runId);
  const since = providerUnavailableSince.get(runId) ?? Date.now();
  if (Date.now() - since <= MAX_PROVIDER_UNAVAILABLE_STREAK_MS) return retry;
  if (typeof error === "object" && error !== null) unavailableCappedErrors.add(error);
  return "refused";
}

/** Test seam: forget every run's consecutive-unavailable count. */
export function resetProviderUnavailableWindowsForTests(): void {
  providerUnavailableWindows.clear();
  providerUnavailableSince.clear();
}

// How the repaired attempt of each model-answer failure ends when the model fails that way again.
const REPAIRED_ANSWER_FAILED_AGAIN: ReadonlyMap<
  CodingWorkbenchTurnFailureCode,
  GatewayOutputRepairOutcome
> = new Map([
  ["output-exhausted", "exhausted-again"],
  ["empty-answer", "empty-again"],
]);

// #3873 (F17, F23): the gateway already steered the one repair an exhausted or empty answer gets,
// and the model failed the same way again. A runtime retry of the identical turn would run away
// identically (run 324076066246415201273338647160811469441: three seven-minute attempts, no
// progress; run 74202984158312182524609898190850427735: seven attempts that each ended empty after
// reasoning), so the turn is final. A first failure the call's budget could not repair, and a
// repair that failed for another reason, stay retryable.
function repairFailedAgain(error: unknown, failureCode: CodingWorkbenchTurnFailureCode): boolean {
  const again = REPAIRED_ANSWER_FAILED_AGAIN.get(failureCode);
  return again !== undefined && outputRepairOf(error) === again;
}

function isFinalProviderRejection(
  error: unknown,
  failureCode: CodingWorkbenchTurnFailureCode,
): boolean {
  return (
    failureCode === "provider-failed" &&
    error instanceof GatewayError &&
    !error.retryable &&
    !(error instanceof CircuitOpenError) &&
    !(error instanceof CancelledError) &&
    !(error instanceof ProviderError && runtimeRetriesStatus(error.httpStatus))
  );
}

// The provider statuses OpenCode 2.0.10 retries on its own (408, 409, 429, 5xx): a rejection with one
// of them is no verdict on the turn, whatever Keiko's own retry policy did with it (PR #3625 review:
// a LiteLLM 409 is not retryable for Keiko's gateway, yet the runtime must still retry it).
function runtimeRetriesStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

// What the runtime does with an HTTP answer of this status: it retries the statuses above and ends
// the turn on any other 4xx.
function runtimeRetryForStatus(status: number): RuntimeRetry {
  return runtimeRetriesStatus(status) ? "allowed" : "refused";
}

// OpenCode 2.0.10 reads an error chunk whose numeric `code` is an HTTP status as that status (its
// OpenAIChat protocol, then its provider-error classifier): a 400 `invalid_request_error` ends the
// turn at once. `finish_reason: "error"` reads as an unknown provider error, which it retries without
// end — lab 2026-09-26: ten retries of the same rejected turn until the fault was removed.
const PROVIDER_REJECTION_MESSAGE = "The model provider rejected this turn.";
const PROVIDER_REJECTION_CHUNK = {
  error: { code: 400, type: "invalid_request_error", message: PROVIDER_REJECTION_MESSAGE },
} as const;

function providerRejectionMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && unavailableCappedErrors.has(error)) {
    return PROVIDER_UNAVAILABLE_MESSAGE;
  }
  return PROVIDER_REJECTION_MESSAGE;
}

const CONTEXT_OVERFLOW_MESSAGE = "The conversation exceeds the model's context window.";

// The runtime compacts the history and asks again only when it reads `context_length_exceeded`
// (keiko-lab #54, shown on the pinned runtime), so a provider's overflow says what our own bound does.
function providerRejectionError(error?: unknown): RouteResult {
  if (error instanceof ContextOverflowError)
    return contextOverflowRequest(CONTEXT_OVERFLOW_MESSAGE);
  return { status: 400, body: errorBody("BAD_REQUEST", providerRejectionMessage(error)) };
}

/**
 * A mid-stream failure aborts an in-flight coding turn. Before this the cause went into a bare
 * `catch {}` — the pattern AGENTS.md §7 forbids — leaving `settleGatewayStreamError` to emit the SSE
 * error frame with nothing recorded anywhere, on the coding path. The frame and the run outcome are
 * unchanged; only the redacted cause is added, keyed by the request and linked to its run,
 * separated from the pre-stream failure by `source` so an operator can tell "the stream never opened" from "the
 * stream died after N deltas". `partialUsage` rides along through `serverDiagnosticFromError`, so an
 * interrupted turn's accumulated token counts stay visible instead of vanishing with the error.
 */
function emitGatewayStreamFailureDiagnostic(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: unknown,
  runId: string,
  turnFailureRecorded: boolean,
  chunkCount: number,
): void {
  if (turnFailureRecorded && isModelAnswerFailure(error)) return;
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      ...gatewayDiagnosticCorrelation(ctx, runId),
      operation: CODING_SIDECAR_GATEWAY_ROUTE,
      source: "coding-sidecar-gateway.stream",
      error,
      // A provider that failed on its first pull delivered nothing: "mid-response" would claim
      // output that never existed, and sends an operator looking for a partial answer.
      summary:
        chunkCount === 0
          ? "The coding sidecar gateway stream failed before the first response chunk."
          : "The coding sidecar gateway stream failed mid-response.",
      redact: (message) => String(deps.redactor(message)),
    }),
  );
}

interface RuntimeCapabilityAuthenticator {
  readonly authenticate: (capability: string, audience: "model-gateway" | "tool-facade") => unknown;
  /** The run's ONE pause gate for its model, tool and relay calls (#4698 R10). */
  readonly enterPause?: CodingRunPauseEnter | undefined;
  /** Whether the run's authority still stands, for the call's waits (#4698 review). */
  readonly watchRun?: CodingRunLivenessWatch | undefined;
  /** Admits one model call of the run (liveness and limits other than tokens); books nothing. */
  readonly admitModelCall?:
    ((capability: string, estimatedPromptTokens: number) => unknown) | undefined;
  readonly settlePromptTokens?:
    | ((
        capability: string,
        reservedPromptTokens: number,
        actualPromptTokens: number,
        modelCallId?: number,
      ) => unknown)
    | undefined;
  /** A prompt size the provider reported for an admitted call, never an estimate (#4359). */
  readonly observeProviderPromptTokens?:
    | ((
        capability: string,
        providerPromptTokens: number,
        conversation: CodingRuntimeConversation,
        modelCallId?: number,
      ) => unknown)
    | undefined;
  // #3384 wave-3 W3-1 redirect (reviewer 3941816393 / B1): the real per-run fact behind the
  // outgoing tool-catalog advertisement's readiness (#3413-AC1/#3414-AC4/AC9). `undefined` for a
  // runId this capability has no record of (or an authenticator that predates this wiring)
  // preserves the advertisement's prior, structural-only behaviour.
  readonly unavailableOptionalTools?:
    ((runId: string) => ReadonlySet<OpenCodeOptionalToolName> | undefined) | undefined;
}

type RuntimeAdapterKind = "model-gateway-sidecar" | "codex-cli-adapter";

function runtimeCapabilityAuthenticator(
  deps: UiHandlerDeps,
): RuntimeCapabilityAuthenticator | undefined {
  return deps.runtimeCapabilityAuthenticator;
}

interface AuthenticatedRuntimeBinding {
  readonly runId: string;
  readonly adapterKind?: RuntimeAdapterKind | undefined;
  readonly modelProfileId?: string | undefined;
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
  // When the run was admitted (its capability issued): a sidecar call judges the model's
  // tool-calling proof as of this instant, so a proof that ages out mid-run cannot strand the run
  // (coding run 24, F73).
  readonly admittedAtMs?: number | undefined;
}

function authenticatedRuntimeBinding(value: unknown): AuthenticatedRuntimeBinding | undefined {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.binding)) return undefined;
  if (typeof value.binding.runId !== "string" || value.binding.runId.length === 0) return undefined;
  return {
    runId: value.binding.runId,
    ...optionalBindingFields(value.binding),
    ...(isAdmissionInstant(value.issuedAtMs) ? { admittedAtMs: value.issuedAtMs } : {}),
  };
}

function optionalBindingFields(
  binding: Readonly<Record<string, unknown>>,
): Omit<AuthenticatedRuntimeBinding, "runId" | "admittedAtMs"> {
  const adapterKind = runtimeAdapterKind(binding.adapterKind);
  const effort = binding.reasoningEffort;
  return {
    ...(adapterKind === undefined ? {} : { adapterKind }),
    ...(typeof binding.modelProfileId === "string"
      ? { modelProfileId: binding.modelProfileId }
      : {}),
    ...(isModelReasoningEffort(effort) ? { reasoningEffort: effort } : {}),
  };
}

function isAdmissionInstant(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function runtimeAdapterKind(value: unknown): RuntimeAdapterKind | undefined {
  return value === "model-gateway-sidecar" || value === "codex-cli-adapter" ? value : undefined;
}

function promptReservationRunId(value: unknown): string | undefined {
  if (!isRecord(value) || value.ok !== true) return undefined;
  return typeof value.runId === "string" && value.runId.length > 0 ? value.runId : undefined;
}

// The identity an admitted reservation answers beside its run, when it answers one: a safe integer
// the settlement hands back verbatim. Anything else is no identity, and the call is then untracked.
function promptReservationModelCallId(value: unknown): number | undefined {
  if (!isRecord(value) || value.ok !== true) return undefined;
  return typeof value.modelCallId === "number" && Number.isSafeInteger(value.modelCallId)
    ? value.modelCallId
    : undefined;
}

function gatewayReadinessRegistry(
  deps: UiHandlerDeps,
): OpenCodeGatewayReadinessRegistry | undefined {
  return deps.openCodeGatewayReadinessRegistry;
}

function hasOrigin(ctx: RouteContext): boolean {
  return ctx.req.headers.origin !== undefined;
}

function bearerCapability(ctx: RouteContext): string | undefined {
  const value = ctx.req.headers.authorization;
  if (typeof value !== "string" || !value.startsWith("Bearer ")) return undefined;
  const capability = value.slice("Bearer ".length);
  return capability.length > 0 ? capability : undefined;
}

function mappedToolSplit(
  tools: readonly ToolDefinition[] | undefined,
  binding: GatewayToolBinding,
): {
  readonly managed: readonly ToolDefinition[] | undefined;
  readonly mcp: readonly ToolDefinition[];
  readonly shell: readonly ToolDefinition[];
} {
  const { toolProfile, mappedMcpTools, windowsShell } = binding;
  if (
    tools === undefined ||
    toolProfile !== "direct" ||
    (mappedMcpTools === undefined && windowsShell !== true)
  )
    return { managed: tools, mcp: [], shell: [] };
  const managed: ToolDefinition[] = [];
  const mcp: ToolDefinition[] = [];
  const shell: ToolDefinition[] = [];
  for (const tool of tools) {
    if (windowsShell === true && tool.name === "shell") shell.push(tool);
    else if (mappedMcpTools?.has(tool.name) === true) mcp.push(tool);
    else managed.push(tool);
  }
  return { managed, mcp, shell };
}

function gatewayToolContractStatus(
  tools: readonly ToolDefinition[] | undefined,
  binding: GatewayToolBinding,
): "exact" | "managed-invalid" | "mapped-mcp-invalid" {
  const { managed, mcp, shell } = mappedToolSplit(tools, binding);
  if (!hasExactOpenCodeVisibleToolContract(managed, binding.toolProfile)) return "managed-invalid";
  if (
    (binding.requireShell === true || shell.length > 0) &&
    (!isGatewayMappedWindowsShell(shell) || !isAdmittedOpenCodeNativeToolContract(shell))
  )
    return "managed-invalid";
  return mcp.length === 0 || isAdmittedOpenCodeNativeToolContract(mcp)
    ? "exact"
    : "mapped-mcp-invalid";
}

function isExactManagedToolSet(
  tools: readonly ToolDefinition[] | undefined,
  binding: GatewayToolBinding,
): boolean {
  return gatewayToolContractStatus(tools, binding) === "exact";
}

function isAdmittedManagedToolSet(
  tools: readonly ToolDefinition[] | undefined,
  registry: OpenCodeGatewayReadinessRegistry | undefined,
  runId: string,
  exact: boolean,
): boolean {
  return exact || (tools === undefined && registry?.isVerified(runId) === true);
}

function isRuntimeReadinessProbe(parsed: CodingSidecarGatewayChatCompletionRequest): boolean {
  const readiness = parsed.messages.at(-1);
  return (
    readiness?.role === "user" &&
    readiness.content === OPENCODE_RUNTIME_READINESS_PROMPT &&
    parsed.messages.slice(0, -1).every((message) => message.role === "system")
  );
}

function toolContractRejectionReason(tools: readonly ToolDefinition[] | undefined): {
  readonly code: string;
  readonly reason: CodingSidecarGatewayRejectionReason;
} {
  if (tools === undefined) {
    return { code: "CODING_GATEWAY_TOOL_CONTRACT_MISSING", reason: "tool-contract-missing" };
  }
  if (tools.length === 0) {
    return { code: "CODING_GATEWAY_TOOL_CONTRACT_EMPTY", reason: "tool-contract-empty" };
  }
  return { code: "CODING_GATEWAY_TOOL_CONTRACT_DRIFT", reason: "tool-contract-drift" };
}

/**
 * Identifiers only — the mismatching tool NAMES, never a schema or a body — so the activity-log
 * line this feeds stays body-free (AGENTS.md §8) while still naming exactly which tools drifted.
 */
function toolNameSetDigest(names: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update("keiko.coding-sidecar.tool-mismatch.v1\0");
  for (const name of [...names].sort(compareStrings)) hash.update(`${String(name.length)}:${name}`);
  return hash.digest("hex");
}

function toolContractMismatch(
  tools: readonly ToolDefinition[] | undefined,
  binding: GatewayToolBinding,
): GatewayRejectionEvidence {
  const expected = new Set<string>(openCodeVisibleToolNames(binding.toolProfile));
  const received = new Set(tools?.map((tool) => tool.name) ?? []);
  // A selected server can expose a subset of its aliases. Count only those it offered.
  const { mcp, shell } = mappedToolSplit(tools, binding);
  for (const tool of mcp) expected.add(tool.name);
  if (binding.requireShell === true || shell.length > 0) expected.add("shell");
  const unexpected = [...received].filter((name) => !expected.has(name));
  const missing = [...expected].filter((name) => !received.has(name));
  return {
    expectedToolCount: expected.size,
    receivedToolCount: received.size,
    unexpectedToolCount: unexpected.length,
    missingToolCount: missing.length,
    toolMismatchSha256: toolNameSetDigest([...unexpected, "--missing--", ...missing]),
  };
}

function refuseGatewayToolContract(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  binding: GatewayToolBinding,
): RouteResult {
  const { tools } = parsed;
  const { code, reason } = toolContractRejectionReason(tools);
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    parentCorrelationId: runId,
    timestamp: new Date(Date.now()).toISOString(),
    operation: CODING_SIDECAR_GATEWAY_ROUTE,
    source: "coding-sidecar-gateway.tool-contract",
    errorClass: "CodingSidecarGatewayToolContractRejection",
    message: "coding-sidecar-gateway-tool-contract-rejected",
    code,
  });
  const answer = forbiddenGatewayRequest();
  logGatewayRejection(ctx, runId, answer.status, reason, toolContractMismatch(tools, binding));
  refuseReadinessChallenge(deps, runId, parsed);
  reportGatewayTurnRejection(ctx, deps, runId, answer);
  return answer;
}

// Ends a pending readiness challenge at once when the route refused the challenge's own request: a
// deterministic refusal of the readiness prompt cannot turn into an observed request later (#3603).
// A refused side request, a title or compaction call the runtime sends meanwhile, leaves the
// challenge waiting for the readiness prompt (PR #3617 review).
function refuseReadinessChallenge(
  deps: UiHandlerDeps,
  runId: string,
  parsed: CodingSidecarGatewayChatCompletionRequest | undefined,
): void {
  if (parsed !== undefined && isRuntimeReadinessProbe(parsed)) {
    gatewayReadinessRegistry(deps)?.refuseChallenge(runId);
  }
}

/**
 * True when a long managed-tool-set history never invoked one governed keiko_* tool: the model is
 * burning turns without adopting the projected suite. Question/todowrite calls do not count as
 * adoption — a planning-only loop is the same operator-facing gap.
 */
function hasToolAdoptionGapFingerprint(
  messages: readonly CodingSidecarGatewayChatMessage[],
): boolean {
  if (messages.length < TOOL_ADOPTION_GAP_MESSAGE_THRESHOLD) return false;
  return !messages.some(
    (message) =>
      message.toolCalls?.some((call) => call.name.startsWith(GOVERNED_TOOL_NAME_PREFIX)) === true,
  );
}

/**
 * Diagnostic only — the request keeps flowing; fixed labels only, never message content. One
 * record per run: a stuck planning loop keeps matching the fingerprint on every request, and the
 * registry mark keeps that from flooding the operator log (a missing registry never suppresses).
 */
function noteToolAdoptionGap(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  messages: readonly CodingSidecarGatewayChatMessage[],
): void {
  // The fingerprint names the mapped `keiko_*` tools; a native run calls OpenCode's own.
  if (gatewayReadinessRegistry(deps)?.toolProfile === "native") return;
  if (!hasToolAdoptionGapFingerprint(messages)) return;
  if (gatewayReadinessRegistry(deps)?.noteAdoptionGapDiagnosed(runId) === false) return;
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    timestamp: new Date(Date.now()).toISOString(),
    operation: CODING_SIDECAR_GATEWAY_ROUTE,
    source: "coding-sidecar-gateway.tool-adoption",
    errorClass: "CodingSidecarGatewayToolAdoptionGap",
    message: "coding-sidecar-gateway-tool-adoption-gap",
    code: "CODING_GATEWAY_TOOL_ADOPTION_GAP",
  });
}

function forbiddenGatewayRequest(): RouteResult {
  return { status: 403, body: errorBody("FORBIDDEN", "Coding sidecar gateway request is denied.") };
}

function unauthorizedGatewayRequest(): RouteResult {
  return {
    status: 401,
    body: errorBody("UNAUTHORIZED", "Coding sidecar gateway authentication failed."),
  };
}

interface AuthenticatedGatewayRequest {
  readonly runtimeAuthenticated: boolean;
  readonly runId: string;
  readonly capability: string;
  readonly adapterKind?: RuntimeAdapterKind | undefined;
  readonly modelProfileId?: string | undefined;
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
  readonly admittedAtMs?: number | undefined;
}

// The optional facts a runtime capability carries onto the authenticated request.
function runtimeBindingFields(
  binding: AuthenticatedRuntimeBinding,
): Omit<AuthenticatedGatewayRequest, "runtimeAuthenticated" | "runId" | "capability"> {
  return {
    ...(binding.adapterKind === undefined ? {} : { adapterKind: binding.adapterKind }),
    ...(binding.modelProfileId === undefined ? {} : { modelProfileId: binding.modelProfileId }),
    ...(binding.reasoningEffort === undefined ? {} : { reasoningEffort: binding.reasoningEffort }),
    ...(binding.admittedAtMs === undefined ? {} : { admittedAtMs: binding.admittedAtMs }),
  };
}

function authenticateGatewayRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): AuthenticatedGatewayRequest | RouteResult {
  if (hasOrigin(ctx)) {
    // No runId yet — this refusal happens before capability authentication resolves one.
    logGatewayRejection(ctx, undefined, 403, "origin-not-allowed");
    return forbiddenGatewayRequest();
  }
  const authenticator = runtimeCapabilityAuthenticator(deps);
  const capability = bearerCapability(ctx);
  if (authenticator === undefined) {
    // No runId yet — capability authentication never ran.
    logGatewayRejection(ctx, undefined, 401, "capability-authenticator-unavailable");
    return unauthorizedGatewayRequest();
  }
  if (capability === undefined) {
    logGatewayRejection(ctx, undefined, 401, "capability-missing");
    return unauthorizedGatewayRequest();
  }
  const binding = authenticatedRuntimeBinding(
    authenticator.authenticate(capability, "model-gateway"),
  );
  if (binding === undefined) {
    // No runId available — the presented capability failed to bind to a runtime.
    logGatewayRejection(ctx, undefined, 401, "capability-invalid");
    return unauthorizedGatewayRequest();
  }
  // Runtime launch wires the readiness registry. Other callers still require the
  // same bound bearer, but do not claim the one-shot OpenCode readiness challenge.
  return {
    runtimeAuthenticated:
      binding.adapterKind === "model-gateway-sidecar" ||
      gatewayReadinessRegistry(deps) !== undefined,
    runId: binding.runId,
    capability,
    ...runtimeBindingFields(binding),
  };
}

// An admitted run keeps its proof through ordinary aging (F73). A successful recheck replaces
// the sole catalog entry with a timestamp after admission. Only for that same bound deployment
// may the complete profile be checked again against the real clock.
function resolveAuthenticatedGatewayProfile(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  modelId: string | undefined,
): ResolvedGatewayProfile {
  const { admittedAtMs, runId } = authentication;
  const profile = resolveGatewayProfile(deps, modelId, admittedAtMs);
  if (
    !authentication.runtimeAuthenticated ||
    admittedAtMs === undefined ||
    modelId === undefined ||
    profile.result.status !== "unavailable" ||
    profile.result.reason !== "tool-calling-unverified" ||
    deps.gatewayConfig === undefined ||
    !gatewayReadinessRegistry(deps)?.matchesToolRecheck?.(
      runId,
      modelId,
      deps.gatewayConfig,
      admittedAtMs,
    )
  )
    return profile;
  return resolveGatewayProfile(deps, modelId);
}

function gatewayProfileModelIdForAuthentication(
  authentication: AuthenticatedGatewayRequest,
): string | undefined {
  return isRuntimeTransportProfileId(authentication.modelProfileId)
    ? undefined
    : authentication.modelProfileId;
}

function isRuntimeTransportProfileId(modelProfileId: string | undefined): boolean {
  return (
    modelProfileId === undefined ||
    modelProfileId === OPENCODE_RUNTIME_MODEL_ALIAS ||
    modelProfileId === CODING_SAFE_SIDECAR_GATEWAY_PROFILE_ID
  );
}

/**
 * The conversation a request continues, as digests of its head and never any of its text: the
 * system prompt names the agent, the system prompt with the first user message names the head
 * (a subagent starts from its own, a compaction continues the same agent under a new one), and
 * only a request that offers tools belongs to a conversation of the run.
 */
function conversationOf(
  request: Pick<CodingSidecarGatewayChatCompletionRequest, "messages" | "tools">,
): CodingRuntimeConversation {
  const digestOf = (roles: readonly ("system" | "user")[]): string => {
    const hash = createHash("sha256");
    hash.update("keiko.coding-sidecar.conversation.v2\0");
    for (const role of roles) {
      const content = request.messages.find((message) => message.role === role)?.content ?? "";
      hash.update(`${role}:${String(content.length)}:${content}\0`);
    }
    return hash.digest("hex");
  };
  return {
    agentKey: digestOf(["system"]),
    headKey: digestOf(["system", "user"]),
    toolBearing: (request.tools?.length ?? 0) > 0,
  };
}

function admitGatewayModelCall(
  deps: UiHandlerDeps,
  capability: string,
  runId: string,
  reservedPromptTokens: number,
  conversation: CodingRuntimeConversation,
  calibrationMark?: PromptCalibrationMark,
): PromptTokenReservation | undefined {
  const reserved = runtimeCapabilityAuthenticator(deps)?.admitModelCall?.(
    capability,
    reservedPromptTokens,
  );
  if (promptReservationRunId(reserved) !== runId) return undefined;
  const modelCallId = promptReservationModelCallId(reserved);
  return {
    capability,
    reservedPromptTokens,
    conversation,
    calibrationMark,
    ...(modelCallId === undefined ? {} : { modelCallId }),
    settled: false,
  };
}

function isAvailableGatewayProfile(
  resolved: ResolvedGatewayProfile,
): resolved is AvailableGatewayProfile {
  return (
    resolved.result.status === "available" &&
    resolved.config !== undefined &&
    resolved.gateway !== undefined
  );
}

function unavailableGatewayProfile(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  resolved: ResolvedGatewayProfile,
  authentication: AuthenticatedGatewayRequest,
): RouteResult {
  const selectedModelId = gatewayProfileModelIdForAuthentication(authentication);
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: authentication.runtimeAuthenticated
      ? authentication.runId
      : (ctx.correlationId ?? UNKNOWN_CORRELATION_ID),
    timestamp: new Date(Date.now()).toISOString(),
    operation: CODING_SIDECAR_GATEWAY_ROUTE,
    source: "coding-sidecar-gateway.chat",
    errorClass: "CodingSidecarGatewayUnavailable",
    message: "coding-sidecar-gateway-profile-unavailable",
    code: unavailableGatewayProfileCode(resolved, selectedModelId, authentication),
  });
  const answer = unavailableError();
  reportGatewayTurnRejection(ctx, deps, authentication.runId, answer);
  return answer;
}

function unavailableGatewayProfileCode(
  resolved: ResolvedGatewayProfile,
  selectedModelId: string | undefined,
  authentication: AuthenticatedGatewayRequest,
): string {
  const reason = unavailableGatewayReason(resolved);
  const config = resolved.config === undefined ? "missing-config" : "configured";
  const gateway = resolved.gateway === undefined ? "missing-gateway" : "configured";
  const source =
    resolved.modelSource === "chatgpt-codex-subscription-profile"
      ? "subscription"
      : "model-gateway";
  const selector = gatewaySelectorKind(selectedModelId);
  const authority = gatewayAuthorityKind(authentication);
  return `status=unavailable:reason=${reason}:config=${config}:gateway=${gateway}:source=${source}:selector=${selector}:authority=${authority}`;
}

function gatewaySelectorKind(selectedModelId: string | undefined): string {
  if (selectedModelId === undefined) return "absent";
  if (selectedModelId === OPENCODE_RUNTIME_MODEL_ALIAS) return "runtime-alias";
  if (selectedModelId === CODING_SAFE_SIDECAR_GATEWAY_PROFILE_ID) return "runtime-profile";
  return "provider-model";
}

function gatewayAuthorityKind(authentication: AuthenticatedGatewayRequest): string {
  if (authentication.adapterKind === "model-gateway-sidecar") return "sidecar";
  if (authentication.runtimeAuthenticated) return "runtime";
  return "gateway";
}

function unavailableGatewayReason(
  resolved: ResolvedGatewayProfile,
): CodingWorkbenchSidecarGatewayUnavailableReason {
  return resolved.result.status === "unavailable" ? resolved.result.reason : "missing-provider";
}

/** Which of the four armed abort sources ended a cancelled turn; the outcome line's closed value. */
type CodingSidecarGatewayCancellationCause =
  "client-disconnect" | "route-deadline" | "backpressure-killed" | "run-stopped";

// The sidecar's SSE frames go through the server's shared flow-controlled write path
// (`writeSseFrame`): a frame above Node's high-water mark waits for `drain`, and only a reader that
// drains nothing within the shared stalled-reader bound aborts this controller, reports the
// body-free backpressure diagnostic and loses its socket, exactly as on every other SSE route. The
// controller is one of the request's abort sources, so the outcome line can name the kill instead
// of guessing.
interface SidecarSseTransport {
  readonly backpressure: AbortController;
  readonly onBackpressure: (signal: SseBackpressureSignal) => void;
  /**
   * The one id the outcome line, the backpressure diagnostic and the `sse.stream.closed` line
   * share, so a termination can be joined across its evidence: the request's own correlation id,
   * or the sanctioned `UNKNOWN_CORRELATION_ID` fallback — never a fresh mint on one line only.
   */
  readonly correlationId: string;
}

function sidecarSseTransport(ctx: RouteContext, deps: UiHandlerDeps): SidecarSseTransport {
  const correlationId = correlationIdOrUnknown(ctx.correlationId);
  return {
    backpressure: new AbortController(),
    onBackpressure: sseBackpressureReporter(deps, "coding-sidecar-gateway", correlationId),
    correlationId,
  };
}

interface GatewayRequestCancellation {
  readonly signal: AbortSignal;
  /** The route backstop armed for this request, recorded on the outcome line. */
  readonly deadlineMs: number;
  readonly transport: SidecarSseTransport;
  /** The run's pause gate for every physical provider send of this call (#4698 lab audit). */
  readonly sendGate: GatewayCallRequest["sendGate"];
  /** The source that aborted first, or undefined while nothing has aborted. */
  readonly cause: () => CodingSidecarGatewayCancellationCause | undefined;
  readonly dispose: () => void;
}

interface GatewayCancellationSources {
  readonly client: AbortSignal;
  readonly deadline: AbortSignal;
  readonly backpressure: AbortSignal;
}

// `AbortSignal.any` carries the reason of the source that aborted first, so a client that leaves
// after the deadline already fired still reads as the deadline, never the other way round.
function gatewayCancellationCause(
  signal: AbortSignal,
  sources: GatewayCancellationSources,
): CodingSidecarGatewayCancellationCause | undefined {
  if (!signal.aborted) return undefined;
  if (signal.reason === sources.client.reason) return "client-disconnect";
  if (signal.reason === sources.deadline.reason) return "route-deadline";
  if (signal.reason === sources.backpressure.reason) return "backpressure-killed";
  return "run-stopped";
}

// The route's deadline is a backstop BEHIND the gateway's own end-to-end budget, never the budget
// itself (`gateway-route-deadline.ts`, shared with the commit draft since the #3602 review). It used
// to be the provider's per-attempt `timeoutMs`: the first attempt that hung spent it, and this
// deadline, armed before the gateway started its own clock, aborted the retry the gateway had just
// scheduled, so a provider timeout surfaced as a cancellation nobody had asked for and failed the
// run (coding run 23, 2026-09-11).
export function codingSidecarGatewayRequestDeadlineMs(
  config: GatewayConfig,
  modelId: string,
  maxOutputTokens?: number,
): number {
  // The sidecar reaches the gateway both ways — a buffered `chat()` answer or a `chatStream()`
  // read — so its backstop sits behind the longer of the two budgets, each extended by the outage
  // window these calls ride out (#3873 review): the route must not cut the configured window short.
  return gatewayRouteDeadlineMs(
    config,
    modelId,
    ["buffered", "streamed"],
    CODING_TURN_GATEWAY_POLICY.outagePolicy,
    maxOutputTokens,
  );
}

/**
 * The ONE budget of a sidecar model turn (#4698 review): textual recovery may ask again up to
 * `TEXTUAL_TOOL_CALL_MAX_RETRIES` times under the same route, so the turn's backstop and its tool
 * catalog offer cover every allowed attempt at its own full budget
 * (`codingSidecarGatewayRequestDeadlineMs`), never one attempt shared by all. The run's own end
 * still ends the turn at once, as a stop.
 */
export function codingSidecarGatewayTurnDeadlineMs(
  config: GatewayConfig,
  modelId: string,
  maxOutputTokens?: number,
): number {
  const attemptMs = codingSidecarGatewayRequestDeadlineMs(config, modelId, maxOutputTokens);
  return Math.min(MAX_TIMER_DELAY_MS, attemptMs * (1 + TEXTUAL_TOOL_CALL_MAX_RETRIES));
}

function gatewayRequestCancellation(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  config: GatewayConfig,
  modelId: string,
  runId: string,
  maxOutputTokens: number,
  pause: GatewayCallPause | undefined,
): GatewayRequestCancellation {
  const client = new AbortController();
  // A pause that ends without Resume ends the call as the run stopping, never a failed turn.
  const pauseEnded = new AbortController();
  const abortClient = (): void => {
    client.abort();
  };
  ctx.req.once("aborted", abortClient);
  ctx.res.once("close", abortClient);
  const deadlineMs = codingSidecarGatewayTurnDeadlineMs(config, modelId, maxOutputTokens);
  const routeDeadline = pausableRouteDeadline(deadlineMs);
  const deadline = routeDeadline.signal;
  const transport = sidecarSseTransport(ctx, deps);
  const runSignal = cancellationRegistry(deps)?.signalFor(runId);
  const signals = [
    client.signal,
    deadline,
    transport.backpressure.signal,
    runSignal,
    pauseEnded.signal,
  ].filter((signal): signal is AbortSignal => signal !== undefined);
  const signal = AbortSignal.any(signals);
  const sources = { client: client.signal, deadline, backpressure: transport.backpressure.signal };
  return {
    signal,
    deadlineMs,
    transport,
    sendGate:
      pause === undefined
        ? undefined
        : runPauseSendGate(pause.pass, heldCallResources(routeDeadline, pause.slot), () => {
            pauseEnded.abort();
          }),
    cause: (): CodingSidecarGatewayCancellationCause | undefined =>
      gatewayCancellationCause(signal, sources),
    dispose: (): void => {
      routeDeadline.dispose();
      ctx.req.removeListener("aborted", abortClient);
      ctx.res.removeListener("close", abortClient);
    },
  };
}

interface GatewayChatDelivery {
  readonly toolBinding: GatewayToolBinding;
  readonly reportRunProgress: boolean;
  readonly modelAlias: string;
  readonly maxOutputTokens: number;
  readonly upstreamStreamingSupported: boolean;
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
  readonly promptTokenReservation: PromptTokenReservation;
  readonly toolCatalogCoverage: OpenCodeGatewayHandlerCoverage | undefined;
  // How long the per-request tool-catalog offer stays bindable: the request deadline the gateway
  // enforces for this model plus the bridge's settlement grace (`opencodeGatewayOfferLifetimeMs`),
  // so a legitimately long generation never comes back to an expired offer.
  readonly offerLifetimeMs: number;
  // Narrows every physical attempt, a retry included, to the run's bound skill (#4025 AC5).
  readonly protectRequest?: ((request: GatewayCallRequest) => GatewayCallRequest) | undefined;
  // The call's place at its run's pause gate and its gateway slot; while the run is paused every
  // physical send waits, the slot given back.
  readonly pause?: GatewayCallPause | undefined;
}

interface PinnedGatewayBinding {
  readonly config: GatewayConfig;
  readonly gateway: Gateway;
}

interface GatewayChatDispatchContext {
  readonly deps: UiHandlerDeps;
  readonly binding: PinnedGatewayBinding;
  readonly modelAlias: string;
  readonly reportRunProgress: boolean;
  readonly request: GatewayRequest;
  readonly runId: string;
  readonly cancellation: GatewayRequestCancellation;
  readonly promptTokenReservation: PromptTokenReservation;
  /** The request's textual tool-call recovery, shared with the failure path (live defect M-1). */
  readonly textualRecovery: TextualRecoveryState;
}

/**
 * What the textual tool-call recovery of one runtime request knows: the tools the request advertised
 * (empty for a model that needs exact reasoning continuation, whose discarded attempt would leave its
 * continuation state behind: it keeps today's pass-through), the usage of the attempts it discarded,
 * the extra requests it made and, once known, how it ended. It lives outside the dispatch so a
 * failing retry still settles the spend of the attempts already paid for.
 */
interface TextualRecoveryState {
  readonly tools: ToolIndex;
  readonly discarded: DiscardedAttempts;
  retries: number;
  outcome?: TextualToolCallRecoveryOutcome;
  /** The final attempt once the retries were spent: never delivered, but measured and paid for. */
  exhausted?: NormalizedResponse;
}

function textualRecoveryStateFor(
  config: GatewayConfig,
  modelAlias: string,
  tools: readonly ToolDefinition[] | undefined,
): TextualRecoveryState {
  return {
    tools: requiresReasoningContinuation(config, modelAlias)
      ? toolIndex([])
      : toolIndex(tools ?? []),
    discarded: { attemptCount: 0, promptTokens: 0, completionTokens: 0 },
    retries: 0,
  };
}

// What the outcome line records. A recovery that made requests and never reached a verdict was cut
// short: a failing retry, a cancellation or an output bound.
function textualRecoveryRecord(state: TextualRecoveryState): TextualRecoveryRecord | undefined {
  const outcome = state.outcome ?? (state.retries > 0 ? "retry-interrupted" : undefined);
  return outcome === undefined ? undefined : { outcome, retries: state.retries };
}

// The reservation of a call that failed or was cancelled: the attempts the recovery discarded were
// paid for, so their prompt tokens settle with it (beside the estimate of the attempt that never
// finished) and the usage line names them. A recovery that spent its retries did finish its final
// attempt: that attempt settles from its own measured usage, as a delivered answer would. A no-op
// once the reservation was settled.
function settleReservationAfterFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  reservation: PromptTokenReservation,
  state: TextualRecoveryState,
): void {
  if (state.exhausted !== undefined) {
    settleExhaustedRecovery(ctx, deps, runId, reservation, {
      final: state.exhausted,
      discarded: state.discarded,
    });
    return;
  }
  const alreadySettled = reservation.settled;
  const { discarded } = state;
  const settlement = settlePromptTokenReservation(
    deps,
    reservation,
    undefined,
    discarded.promptTokens,
  );
  if (alreadySettled || discarded.attemptCount === 0) return;
  logGatewayCompletionUsage(
    ctx,
    runId,
    {
      completionTokens: 0,
      outputBytes: 0,
      contentBytes: 0,
      reasoningBytes: 0,
      discarded,
    },
    "output-byte-estimate",
    settlement,
  );
}

// The final attempt of an exhausted recovery settles exactly like a delivered answer: its measured
// prompt and completion usage, with the earlier discarded attempts beside it.
function settleExhaustedRecovery(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  reservation: PromptTokenReservation,
  attempts: { readonly final: NormalizedResponse; readonly discarded: DiscardedAttempts },
): void {
  if (reservation.settled) return;
  const final = withDiscardedAttempts(attempts.final, attempts.discarded);
  const settlement = settlePromptTokenReservation(
    deps,
    reservation,
    final.usage,
    discardedPromptTokens(final),
  );
  const output = outputMetrics(final);
  const usage = completionUsage(final, output.outputBytes, 0);
  logGatewayCompletionUsage(
    ctx,
    runId,
    { ...output, completionTokens: usage.completionTokens, ...answerShares(final) },
    usage.source,
    settlement,
  );
}

function failedOutputMetrics(state: TextualRecoveryState): GatewayOutcomeMetrics {
  const textualRecovery = textualRecoveryRecord(state);
  return textualRecovery === undefined
    ? NO_GATEWAY_OUTPUT
    : { ...NO_GATEWAY_OUTPUT, textualRecovery };
}

function gatewayDispatchRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  binding: PinnedGatewayBinding,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  runId: string,
  delivery: GatewayChatDelivery,
  gateway: {
    readonly signal: AbortSignal;
    readonly observer: GatewayRetryObserver;
    readonly sendGate: GatewayCallRequest["sendGate"];
  },
): GatewayCallRequest {
  assertModelMistakesBounded(parsed.mistakenToolRoundCount ?? 0);
  return {
    ...requestForGatewayDelivery(ctx, parsed, delivery, gateway.signal, gateway.observer, runId),
    ...(gateway.sendGate === undefined ? {} : { sendGate: gateway.sendGate }),
    ...(requiresReasoningContinuation(binding.config, delivery.modelAlias)
      ? { reasoningStateSecrets: currentRedactionSecrets(deps) }
      : {}),
  };
}

function requestForGatewayDelivery(
  ctx: RouteContext,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  delivery: GatewayChatDelivery,
  signal: AbortSignal,
  retryObserver: GatewayRetryObserver,
  runId: string,
): GatewayCallRequest {
  const request: GatewayCallRequest = {
    ...buildChatRequest(parsed, {
      modelAlias: delivery.modelAlias,
      cancellationSignal: signal,
      maxOutputTokens: delivery.maxOutputTokens,
      correlationId: ctx.correlationId,
      parentCorrelationId: runId,
      reasoningEffort: delivery.reasoningEffort,
      toolCatalogOffer: {
        coverage: delivery.toolCatalogCoverage,
        offerLifetimeMs: delivery.offerLifetimeMs,
        ...delivery.toolBinding,
      },
    }),
    retryObserver,
    reasoningScope: `coding:${runId}`,
  };
  return delivery.protectRequest?.(request) ?? request;
}

async function executeGatewayChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  binding: PinnedGatewayBinding,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  runId: string,
  delivery: GatewayChatDelivery,
): Promise<RouteResult | typeof STREAMING> {
  const cancellation = gatewayRequestCancellation(
    ctx,
    deps,
    binding.config,
    delivery.modelAlias,
    runId,
    delivery.maxOutputTokens,
    delivery.pause,
  );
  try {
    return await dispatchGatewayChat(ctx, deps, binding, parsed, runId, delivery, cancellation);
  } finally {
    cancellation.dispose();
  }
}

// Extracted so `executeGatewayChat` stays under AGENTS.md §6's 50-line ceiling.
async function dispatchGatewayChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  binding: PinnedGatewayBinding,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  runId: string,
  delivery: GatewayChatDelivery,
  cancellation: GatewayRequestCancellation,
): Promise<RouteResult | typeof STREAMING> {
  const { modelAlias, upstreamStreamingSupported } = delivery;
  const retries = gatewayRetryTrace(ctx, deps, runId);
  const textualRecovery = textualRecoveryStateFor(binding.config, modelAlias, parsed.tools);
  let bufferedStream: BufferedOpenAiStreamSession | undefined;
  try {
    const dispatch = {
      deps,
      binding,
      modelAlias,
      reportRunProgress: delivery.reportRunProgress,
      // Built inside the settlement: a bound skill that is already gone refuses here (#4025 AC5).
      request: gatewayDispatchRequest(ctx, deps, binding, parsed, runId, delivery, {
        signal: cancellation.signal,
        observer: retries.observer,
        sendGate: cancellation.sendGate,
      }),
      runId,
      cancellation,
      promptTokenReservation: delivery.promptTokenReservation,
      textualRecovery,
    } satisfies GatewayChatDispatchContext;
    if (parsed.stream && upstreamStreamingSupported) {
      return await streamGatewayChat(ctx, dispatch);
    }
    if (parsed.stream) {
      bufferedStream = beginBufferedOpenAiStream(ctx, modelAlias, cancellation.transport);
      if (bufferedStream === undefined) return settleUndeliverableBufferedStream(ctx, dispatch);
    }
    return await executeBufferedGatewayChat(ctx, dispatch, bufferedStream);
  } catch (error) {
    const failed = { promptTokenReservation: delivery.promptTokenReservation, textualRecovery };
    return settleFailedGatewayChat(ctx, deps, runId, cancellation, error, failed, bufferedStream);
  } finally {
    // After the answer, or the failure frame, has been settled: what is still the newest frame is
    // a retrying fact nothing closed.
    retries.end();
  }
}

// The opening frame could not be queued because the response was already gone (the client left, or
// an earlier stalled-reader teardown), so no provider call is started for an answer nobody can
// receive, exactly as `beginGatewayStream` ends the streamed path (#3602 review). The outcome names
// the abort source.
function settleUndeliverableBufferedStream(
  ctx: RouteContext,
  dispatch: GatewayChatDispatchContext,
): typeof STREAMING {
  const { deps, runId, cancellation, promptTokenReservation } = dispatch;
  // No provider call was started, so no repair can have run.
  recordGatewayOutcome(
    ctx,
    deps,
    runId,
    cancellation,
    "cancelled",
    NO_GATEWAY_OUTPUT,
    settledRepair(undefined),
  );
  releaseUndispatchedPromptBudget(ctx, deps, runId, promptTokenReservation);
  return STREAMING;
}

// A handshake the client would not take leaves no provider call behind, so the admission is
// released rather than recorded as spent, and the usage line records the release (zero prompt
// tokens, `released-unspent`) so the movement is reconstructible from the log.
function releaseUndispatchedPromptBudget(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  reservation: PromptTokenReservation,
): void {
  const settlement = releasePromptTokenReservation(deps, reservation);
  logGatewayCompletionUsage(
    ctx,
    runId,
    { completionTokens: 0, outputBytes: 0, contentBytes: 0, reasoningBytes: 0 },
    "output-byte-estimate",
    settlement,
  );
}

// Extracted so `executeGatewayChat` stays under AGENTS.md §6's 50-line ceiling.
function settleFailedGatewayChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  cancellation: GatewayRequestCancellation,
  error: unknown,
  delivery: Pick<GatewayChatDelivery, "promptTokenReservation"> & {
    readonly textualRecovery: TextualRecoveryState;
  },
  bufferedStream: BufferedOpenAiStreamSession | undefined,
): RouteResult | typeof STREAMING {
  const cancelled = cancellation.signal.aborted;
  addDiscardedUsage(delivery.textualRecovery.discarded, takeDiscardedGatewayUsage(error));
  recordGatewayOutcome(
    ctx,
    deps,
    runId,
    cancellation,
    cancelled ? "cancelled" : "failed",
    failedOutputMetrics(delivery.textualRecovery),
    settledRepair(outputRepairOf(error)),
  );
  const failureCode =
    gatewaySpendRejectionReason(error) === undefined
      ? gatewayTurnFailureCode(error)
      : "turn-rejected";
  const runtimeRetry = runtimeRetryForRun(runId, error, failureCode, cancelled);
  const turnFailureRecorded = cancelled
    ? reportGatewayAbortFailure(ctx, deps, runId, cancellation, error)
    : reportGatewayTurnFailure(ctx, deps, runId, { failureCode, runtimeRetry, error });
  emitGatewayFailureDiagnostic(ctx, deps, error, runId, turnFailureRecorded, cancellation);
  settleReservationAfterFailure(
    ctx,
    deps,
    runId,
    delivery.promptTokenReservation,
    delivery.textualRecovery,
  );
  const refusal = bufferedStream === undefined ? refusalAnswer(ctx, runId, error) : undefined;
  if (refusal !== undefined) return refusal;
  const refused = !cancelled && runtimeRetry === "refused";
  if (bufferedStream === undefined)
    return refused ? providerRejectionError(error) : unavailableError();
  return refused
    ? settleBufferedOpenAiStreamRejection(bufferedStream, error)
    : settleBufferedOpenAiStreamError(bufferedStream, "error");
}

// What the route answers for an attempt it refused itself, before any output reached the runtime:
// the spend budget's refusal, or the bound skill's (#4025 AC5).
function refusalAnswer(ctx: RouteContext, runId: string, error: unknown): RouteResult | undefined {
  const spendReason = gatewaySpendRejectionReason(error);
  if (spendReason !== undefined) {
    logGatewayRejection(ctx, runId, 403, spendReason);
    return forbiddenGatewayRequest();
  }
  if (!(error instanceof BoundSkillAttemptRefused)) return undefined;
  return error.capabilityRevoked ? unauthorizedGatewayRequest() : skillSelectionChanged(ctx);
}

function assertCompleteBufferedReasoning(
  config: GatewayConfig,
  modelAlias: string,
  response: NormalizedResponse,
): void {
  if (
    requiresReasoningContinuation(config, modelAlias) &&
    (response.reasoning?.trim().length ?? 0) === 0
  )
    throw new ResponseRedactionError("Required model continuation state is unavailable.");
}

function bufferedDeliveryRefusal(
  dispatch: GatewayChatDispatchContext,
  stream: BufferedOpenAiStreamSession | undefined,
  response: NormalizedResponse,
  usage: ReturnType<typeof completionUsage>,
  record: RecordBufferedOutcome,
): RouteResult | typeof STREAMING | undefined {
  const { binding, modelAlias, request, cancellation } = dispatch;
  if (cancellation.signal.aborted) {
    record("cancelled");
    return stream === undefined
      ? unavailableError()
      : settleBufferedOpenAiStreamError(stream, "error");
  }
  assertCompleteBufferedReasoning(binding.config, modelAlias, response);
  const maxOutputTokens = request.maxOutputTokens ?? 1;
  if (finishedAnswerExceedsBudget(response, usage, maxOutputTokens)) {
    record("output-limit", { limit: "answer" });
    return stream === undefined
      ? unavailableError()
      : settleBufferedOpenAiStreamError(stream, "length");
  }
  if (
    requiresReasoningContinuation(binding.config, modelAlias) &&
    exceedsReasoningBudget(response, maxOutputTokens)
  ) {
    record("output-limit");
    return stream === undefined
      ? unavailableError()
      : settleBufferedOpenAiStreamError(stream, "error");
  }
  return undefined;
}

/**
 * A turn that still wrote its tool call as text after every corrective retry did not call a tool:
 * the call fails as an invalid tool call, so the run never settles as succeeded on markup and the
 * Workbench names the cause (lab run 2026-12-12). The markup itself is never forwarded or logged.
 */
function textualToolCallUnrecovered(): MalformedToolCallError {
  return new MalformedToolCallError(
    "model wrote its tool call as text after every corrective retry",
  );
}

/**
 * One buffered model request, re-requested (at most `TEXTUAL_TOOL_CALL_MAX_RETRIES` times) while its
 * answer is a turn that wrote a tool call as text. Each retry resends the ORIGINAL request plus the
 * one fixed hint; the discarded answers never reach the runtime and their usage is counted beside
 * the final answer's. When the retries are spent the call fails as an invalid tool call.
 */
async function requestBufferedWithTextualRecovery(
  dispatch: GatewayChatDispatchContext,
): Promise<NormalizedResponse> {
  const { deps, binding, modelAlias, request, textualRecovery: state } = dispatch;
  const call = chatFactoryFor(deps, binding.gateway)(binding.config, modelAlias);
  for (;;) {
    const response = await call(state.retries === 0 ? request : withTextualToolCallHint(request)); // NOSONAR typescript:S9382 -- each retry depends on the previous answer
    const recovered = withDiscardedAttempts(response, state.discarded);
    if (textualToolCallForm(response, state.tools) === undefined) {
      if (state.retries > 0) state.outcome = "retried-native";
      return recovered;
    }
    if (state.retries >= TEXTUAL_TOOL_CALL_MAX_RETRIES) {
      state.outcome = "retry-exhausted";
      state.exhausted = response;
      throw textualToolCallUnrecovered();
    }
    foldDiscardedAttempt(state.discarded, response);
    state.retries += 1;
  }
}

async function executeBufferedGatewayChat(
  ctx: RouteContext,
  dispatch: GatewayChatDispatchContext,
  stream: BufferedOpenAiStreamSession | undefined,
): Promise<RouteResult | typeof STREAMING> {
  const { deps, modelAlias, request, runId, promptTokenReservation } = dispatch;
  const response = await requestBufferedWithTextualRecovery(dispatch);
  const recovery = textualRecoveryRecord(dispatch.textualRecovery);
  const promptSettlement = settlePromptTokenReservation(
    deps,
    promptTokenReservation,
    response.usage,
    discardedPromptTokens(response),
  );
  const output = outputMetrics(response);
  const usage = completionUsage(response, output.outputBytes, 0);
  const metrics = {
    ...output,
    completionTokens: usage.completionTokens,
    ...(recovery === undefined ? {} : { textualRecovery: recovery }),
  };
  const settledResponse = {
    ...response,
    usage: { ...response.usage, completionTokens: usage.completionTokens },
  };
  logGatewayCompletionUsage(
    ctx,
    runId,
    { ...metrics, ...answerShares(response) },
    usage.source,
    promptSettlement,
  );
  const record = bufferedOutcomeRecorder(ctx, dispatch, metrics, response);
  const refusal = bufferedDeliveryRefusal(dispatch, stream, settledResponse, usage, record);
  if (refusal !== undefined) return refusal;
  const isolated = withWorkbenchAskHumanDelivery(deps, runId, settledResponse);
  return deliverBufferedGatewayAnswer(
    ctx,
    modelAlias,
    stream,
    withinReasoningBudget(isolated, request.maxOutputTokens ?? 1),
    record,
  );
}

function withWorkbenchAskHumanDelivery(
  deps: UiHandlerDeps,
  runId: string,
  response: NormalizedResponse,
): NormalizedResponse {
  const toolCalls = isolateWorkbenchAskHuman(productAskHuman(deps), runId, response.toolCalls);
  return toolCalls === response.toolCalls ? response : { ...response, toolCalls };
}

interface BufferedReasoningDelivery {
  readonly limit?: "answer";
  readonly reasoningFrames?: number;
  readonly forwardedReasoningBytes?: number;
  readonly reasoningWithheld?: true;
}

type RecordBufferedOutcome = (
  outcome: CodingSidecarGatewayRunOutcome,
  delivery?: BufferedReasoningDelivery,
) => void;

// The outcome line of a buffered turn: the answer's counts, the reasoning it carried to the
// runtime (#3878) or withheld, and — from the settled answer — the gateway's steered repair (#3873).
// The finish reasons that prove the model served the turn (ADR-0171): an error, a cancellation or a
// content filter never updates the serving observation, even when its answer reached the runtime.
const SERVING_FINISH_REASONS: ReadonlySet<NormalizedResponse["finishReason"]> = new Set<
  NormalizedResponse["finishReason"]
>(["stop", "tool_calls", "length"]);

function isServingFinish(finishReason: NormalizedResponse["finishReason"] | undefined): boolean {
  return finishReason !== undefined && SERVING_FINISH_REASONS.has(finishReason);
}

function answeredReadiness(
  deps: UiHandlerDeps,
  modelAlias: string,
  answeredConfig: GatewayConfig,
  outcome: CodingSidecarGatewayRunOutcome,
  finishReason: NormalizedResponse["finishReason"] | undefined,
): Pick<GatewayOutcomeMetrics, "readinessRenewal"> {
  if (outcome !== "accepted") return {};
  if (!isServingFinish(finishReason)) return { readinessRenewal: "not-renewable" };
  return {
    readinessRenewal: renewConversationReadinessFromAnswer(deps, modelAlias, answeredConfig),
  };
}

function bufferedOutcomeRecorder(
  ctx: RouteContext,
  dispatch: GatewayChatDispatchContext,
  metrics: Pick<GatewayOutcomeMetrics, "completionTokens" | "outputBytes" | "textualRecovery">,
  response: NormalizedResponse,
): RecordBufferedOutcome {
  const { deps, runId, cancellation } = dispatch;
  return (outcome, delivery = {}): void => {
    recordGatewayOutcome(
      ctx,
      deps,
      runId,
      cancellation,
      outcome,
      {
        reasoningFrames: 0,
        forwardedReasoningBytes: 0,
        ...metrics,
        ...delivery,
        finishReason: response.finishReason,
        ...answeredReadiness(
          deps,
          dispatch.modelAlias,
          dispatch.binding.config,
          outcome,
          response.finishReason,
        ),
      },
      settledRepair(response.outputRepair),
    );
  };
}

// A buffered answer is complete when it arrives: its own output bound decides whether it may be
// delivered, never the size of the reasoning beside it (#3873 review). A reasoning over the byte
// bound of one model attempt is withheld from the runtime — display-only text — and the answer is
// delivered without it; the outcome line says so (`reasoningWithheld`).
function withinReasoningBudget(
  response: NormalizedResponse,
  maxOutputTokens: number,
): BoundedBufferedAnswer {
  if (!exceedsReasoningBudget(response, maxOutputTokens)) return { response, withheld: false };
  const { reasoning: _withheld, ...withoutReasoning } = response;
  return { response: withoutReasoning, withheld: true };
}

interface BoundedBufferedAnswer {
  readonly response: NormalizedResponse;
  readonly withheld: boolean;
}

function deliverBufferedGatewayAnswer(
  ctx: RouteContext,
  modelAlias: string,
  stream: BufferedOpenAiStreamSession | undefined,
  answer: BoundedBufferedAnswer,
  record: RecordBufferedOutcome,
): RouteResult | typeof STREAMING {
  const { response } = answer;
  const delivery: BufferedReasoningDelivery = {
    reasoningFrames: response.reasoning === undefined ? 0 : 1,
    forwardedReasoningBytes:
      response.reasoning === undefined ? 0 : Buffer.byteLength(response.reasoning, "utf8"),
    ...(answer.withheld ? { reasoningWithheld: true } : {}),
  };
  if (stream === undefined) {
    record("accepted", delivery);
    return openAiResponse(modelAlias, response);
  }
  completeBufferedOpenAiStream(stream, response);
  const delivered = ctx.res.writableEnded && !ctx.res.destroyed;
  record(delivered ? "accepted" : "cancelled", delivered ? delivery : {});
  return STREAMING;
}

function openGatewayStream(
  dispatch: GatewayChatDispatchContext,
  request: GatewayRequest,
): AsyncIterator<GatewayStreamChunk> {
  const { deps, binding, modelAlias, runId } = dispatch;
  const call = chatStreamFactoryFor(deps, binding.gateway)(binding.config, modelAlias);
  // All native agents share a run id. Opening a step for a different model would retire the
  // active model's meter even if the agent never produced a single character.
  const progress = dispatch.reportRunProgress ? deps.beginCodingModelStep?.(runId) : undefined;
  const stream =
    progress === undefined
      ? call(request)
      : countModelStream((generationObserver) => call({ ...request, generationObserver }), {
          ...progress,
          signal: request.cancellationSignal,
        });
  return stream[Symbol.asyncIterator]();
}

// Closed stream state machine keeps iterator, cancellation, and SSE backpressure transitions together.
async function streamGatewayChat(
  ctx: RouteContext,
  dispatch: GatewayChatDispatchContext,
): Promise<RouteResult | typeof STREAMING> {
  const { deps, request, runId, promptTokenReservation } = dispatch;
  let iterator: AsyncIterator<GatewayStreamChunk>;
  try {
    iterator = openGatewayStream(dispatch, request);
  } catch (error) {
    recordGatewayOutcome(
      ctx,
      deps,
      runId,
      dispatch.cancellation,
      "failed",
      NO_GATEWAY_OUTPUT,
      settledRepair(outputRepairOf(error)),
    );
    const failureCode = gatewayTurnFailureCode(error);
    const runtimeRetry = runtimeRetryForRun(runId, error, failureCode);
    const turnFailureRecorded = reportGatewayTurnFailure(ctx, deps, runId, {
      failureCode,
      runtimeRetry,
      error,
    });
    emitGatewayFailureDiagnostic(ctx, deps, error, runId, turnFailureRecorded);
    addDiscardedUsage(dispatch.textualRecovery.discarded, takeDiscardedGatewayUsage(error));
    settleReservationAfterFailure(
      ctx,
      deps,
      runId,
      promptTokenReservation,
      dispatch.textualRecovery,
    );
    return runtimeRetry === "refused" ? providerRejectionError(error) : unavailableError();
  }
  return await runGatewayStream(ctx, dispatch, iterator);
}

async function runGatewayStream(
  ctx: RouteContext,
  dispatch: GatewayChatDispatchContext,
  iterator: AsyncIterator<GatewayStreamChunk>,
): Promise<typeof STREAMING> {
  const { deps, runId, promptTokenReservation } = dispatch;
  const session = createGatewayStreamSession(ctx, dispatch, iterator);
  try {
    if (beginGatewayStream(session)) {
      await pumpGatewayStreamWithCancellation(deps, session);
    } else {
      // The gateway's stream is an async generator: nothing was sent before the first pull, and
      // the handshake failed before it, so the admission is released, not recorded as spent.
      releaseUndispatchedPromptBudget(ctx, deps, runId, promptTokenReservation);
    }
    return STREAMING;
  } finally {
    // Every exit path above returns/throws without necessarily having observed real usage
    // (cancelled before the first chunk, mid-stream failure, or budget/cancellation cutoff).
    // Idempotent: a no-op once `streamGatewayResponse` has already settled with real usage.
    settleReservationAfterFailure(
      session.ctx,
      session.deps,
      session.runId,
      session.promptTokenReservation,
      session.recovery.state,
    );
  }
}

async function pumpGatewayStreamWithCancellation(
  deps: UiHandlerDeps,
  session: GatewayStreamSession,
): Promise<void> {
  const { cancellation } = session;
  const cancellationSignal = cancellation.signal;
  const cancelIterator = (): void => {
    void session.iterator.return?.();
  };
  cancellationSignal.addEventListener("abort", cancelIterator, { once: true });
  // A live turn keeps the same keep-alive the buffered answer always had (lab ledger F2): a model
  // that thinks before its first token, or generates a tool call the sidecar forwards only once it
  // is whole, leaves the runtime's connection silent for as long as that takes.
  const stopHeartbeat = sidecarSseHeartbeat(session.ctx, cancellation.transport);
  try {
    await pumpGatewayStream(session);
  } catch (error) {
    addDiscardedUsage(session.recovery.state.discarded, takeDiscardedGatewayUsage(error));
    // A flush that found the response gone already settled the turn as cancelled.
    if (!(await flushPrefaceBeforeFailure(session))) return;
    const failureCode = gatewayStreamFailureCode(error);
    const runtimeRetry = runtimeRetryForRun(
      session.runId,
      error,
      failureCode,
      cancellationSignal.aborted,
    );
    const turnFailureRecorded =
      !cancellationSignal.aborted &&
      reportGatewayTurnFailure(session.ctx, deps, session.runId, {
        failureCode,
        runtimeRetry,
        error,
      });
    if (!isUserInitiatedCancellation(cancellation)) {
      emitGatewayStreamFailureDiagnostic(
        session.ctx,
        deps,
        error,
        session.runId,
        turnFailureRecorded,
        session.metrics.chunkCount,
      );
    }
    settleGatewayStreamError(session, error, runtimeRetry, outputRepairOf(error));
  } finally {
    stopHeartbeat();
    cancellationSignal.removeEventListener("abort", cancelIterator);
  }
}

// The first attempt's short prose can still reach the runtime before a failure frame. A correction's
// held text waits for the terminal payload to pass its combined limit. A failed write or output cut
// already settled the turn and returns false to keep the failure path from settling it again.
function flushPrefaceBeforeFailure(session: GatewayStreamSession): Promise<boolean> {
  const { hold, state } = session.recovery;
  if (state.retries > 0 || hold.isHolding || session.cancellation.signal.aborted)
    return Promise.resolve(true);
  return releaseInitialHeldText(session);
}

interface GatewayStreamSession {
  readonly ctx: RouteContext;
  readonly deps: UiHandlerDeps;
  readonly id: string;
  readonly created: number;
  readonly modelId: string;
  readonly request: GatewayRequest;
  readonly runId: string;
  readonly cancellation: GatewayRequestCancellation;
  /** The configuration the answer came from; only it can renew the model's readiness. */
  readonly answeredConfig: GatewayConfig;
  /** The provider stream of the current attempt; a textual tool-call retry replaces it. */
  iterator: AsyncIterator<GatewayStreamChunk>;
  readonly promptTokenReservation: PromptTokenReservation;
  readonly recovery: StreamTextualRecovery;
  readonly metrics: {
    // Provider chunks pulled so far (answer, reasoning or terminal), so a failure can say whether
    // anything had been delivered when it happened.
    chunkCount: number;
    completionTokens: number;
    promptTokens: number;
    outputBytes: number;
    // O-11: set when the stream failed and the provider had reported its completion tokens.
    providerCompletionTokens?: number;
    previousDeltaEndedWithHighSurrogate: boolean;
    /** All assistant text already forwarded, across attempts and including whitespace. */
    forwardedText: ReturnType<typeof incrementalUtf8ByteCount>;
    // #3878: the model reasoning forwarded so far, bounded apart from the answer's output budget.
    reasoningFrames: number;
    forwardedReasoningBytes: number;
    previousReasoningEndedWithHighSurrogate: boolean;
  };
}

/**
 * The textual tool-call recovery of a live turn (live defect M-1). Text that may be markup is held
 * back (`hold`) until the attempt finishes; a finished attempt whose answer is a tool call written
 * as text is discarded unseen and the stream restarts with the fixed hint, up to the retry bound.
 */
interface StreamTextualRecovery {
  readonly state: TextualRecoveryState;
  readonly hold: LiveTextHold;
  readonly restart: (request: GatewayRequest) => AsyncIterator<GatewayStreamChunk>;
  /** Whether text other than whitespace already reached the runtime during this attempt. */
  proseForwarded: boolean;
  /** A complete leading sample kept visible while a corrective attempt replaces its unseen tail. */
  visibleSamplePrefix: string | undefined;
  continuationText: string;
}

function createStreamTextualRecovery(dispatch: GatewayChatDispatchContext): StreamTextualRecovery {
  const { textualRecovery } = dispatch;
  return {
    state: textualRecovery,
    hold: new LiveTextHold(textualRecovery.tools.size > 0, textualRecovery.tools),
    restart: (request) => openGatewayStream(dispatch, request),
    proseForwarded: false,
    visibleSamplePrefix: undefined,
    continuationText: "",
  };
}

function createGatewayStreamSession(
  ctx: RouteContext,
  dispatch: GatewayChatDispatchContext,
  iterator: AsyncIterator<GatewayStreamChunk>,
): GatewayStreamSession {
  const { deps, modelAlias, request, runId, cancellation, promptTokenReservation } = dispatch;
  return {
    ctx,
    deps,
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    modelId: modelAlias,
    request,
    runId,
    cancellation,
    answeredConfig: dispatch.binding.config,
    iterator,
    promptTokenReservation,
    recovery: createStreamTextualRecovery(dispatch),
    metrics: {
      chunkCount: 0,
      completionTokens: 0,
      promptTokens: 0,
      outputBytes: 0,
      previousDeltaEndedWithHighSurrogate: false,
      forwardedText: { bytes: 0, endsWithHighSurrogate: false },
      reasoningFrames: 0,
      forwardedReasoningBytes: 0,
      previousReasoningEndedWithHighSurrogate: false,
    },
  };
}

/** Returns false when the initial SSE handshake could not be delivered. */
function beginGatewayStream(session: GatewayStreamSession): boolean {
  const { ctx, id, created, modelId } = session;
  ctx.res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  const opened = writeOpenAiSse(
    ctx,
    openAiStreamChunk(id, created, modelId, { role: "assistant" }, null),
    session.cancellation.transport,
  );
  if (!opened) {
    ctx.res.destroy();
    // The gateway's generator was never pulled: no provider call, so no repair can have run.
    recordSessionOutcome(session, "cancelled", settledRepair(undefined));
    return false;
  }
  return true;
}

function textualRecoveryMetrics(
  state: TextualRecoveryState,
): Pick<GatewayOutcomeMetrics, "textualRecovery"> {
  const textualRecovery = textualRecoveryRecord(state);
  return textualRecovery === undefined ? {} : { textualRecovery };
}

function recordSessionOutcome(
  session: GatewayStreamSession,
  outcome: CodingSidecarGatewayRunOutcome,
  repair: RepairEvidence,
  limit?: "answer" | "reasoning",
  finishReason?: NormalizedResponse["finishReason"],
): void {
  const { ctx, deps, runId, cancellation, metrics } = session;
  recordGatewayOutcome(
    ctx,
    deps,
    runId,
    cancellation,
    outcome,
    {
      completionTokens: metrics.completionTokens,
      outputBytes: Math.max(metrics.outputBytes, metrics.forwardedText.bytes),
      ...(metrics.providerCompletionTokens === undefined
        ? {}
        : { providerCompletionTokens: metrics.providerCompletionTokens }),
      reasoningFrames: metrics.reasoningFrames,
      forwardedReasoningBytes: metrics.forwardedReasoningBytes,
      ...textualRecoveryMetrics(session.recovery.state),
      ...(limit === undefined ? {} : { limit }),
      ...(finishReason === undefined ? {} : { finishReason }),
      ...answeredReadiness(deps, session.modelId, session.answeredConfig, outcome, finishReason),
    },
    repair,
  );
}

function writeSessionTerminal(
  session: GatewayStreamSession,
  finishReason: NormalizedResponse["finishReason"],
): void {
  const { ctx, id, created, modelId, metrics, cancellation } = session;
  writeStreamTerminal(
    { ctx, id, created, modelId, transport: cancellation.transport },
    finishReason,
    metrics.promptTokens,
    metrics.completionTokens,
  );
}

// A stream aborted by the route deadline or a run stop leaves the runtime connected: nobody closed
// the socket, so the response must end here, with the same error finish the buffered path writes. A
// client that left (or one the backpressure guard destroyed) has no response left to end.
function settleAbortedStream(session: GatewayStreamSession, repair: RepairEvidence): void {
  const cause = session.cancellation.cause();
  if (cause === "route-deadline" || cause === "run-stopped") writeSessionTerminal(session, "error");
  recordSessionOutcome(session, "cancelled", repair);
  const { ctx, deps, runId, cancellation } = session;
  reportGatewayAbortFailure(ctx, deps, runId, cancellation, cancellation.signal.reason);
}

async function pumpGatewayStream(session: GatewayStreamSession): Promise<void> {
  const { cancellation } = session;
  const cancellationSignal = cancellation.signal;
  for (;;) {
    // Pull the provider no faster than the runtime reads: while the response is above Node's
    // high-water mark the next chunk waits for `drain` (or the stalled-reader bound's teardown).
    await whenSseWritable(session.ctx.res); // NOSONAR typescript:S9382 -- backpressure: the next chunk waits for the reader
    if (isGatewayRequestCancelled(cancellationSignal)) {
      await session.iterator.return?.(); // NOSONAR typescript:S9382 -- closes the provider stream once, then leaves the loop
      settleAbortedStream(session, REPAIR_NOT_SETTLED);
      return;
    }
    const next = await session.iterator.next(); // NOSONAR typescript:S9382 -- a stream yields its chunks in order
    if (cancellationSignal.aborted) {
      settleAbortedStream(session, REPAIR_NOT_SETTLED);
      return;
    }
    if (next.done) break;
    const chunk = next.value;
    session.metrics.chunkCount += 1;
    if (chunk.type !== "done") {
      if (await streamGatewayText(session, chunk)) continue;
      return;
    }
    if ((await settleTerminalResponse(session, chunk.response)) === "next-attempt") continue; // NOSONAR typescript:S9382 -- the next attempt starts only after this one settled
    return;
  }
  // A stream without a terminal response must reach the shared diagnostic and turn-event path.
  throw new ProviderError("provider stream ended without a terminal response", 200);
}

// The terminal response is an attempt's last chunk: either a textual tool-call retry starts the next
// attempt, or the response is delivered and the provider stream is released at once instead of
// being left suspended behind a reader that is still behind.
async function settleTerminalResponse(
  session: GatewayStreamSession,
  response: NormalizedResponse,
): Promise<"next-attempt" | "ended"> {
  const verdict = await settleTextualRecovery(session, response);
  if (verdict === "retry") return "next-attempt";
  if (verdict === "deliver") {
    await streamGatewayResponse(
      session,
      withDiscardedAttempts(response, session.recovery.state.discarded),
    );
  }
  await session.iterator.return?.();
  return "ended";
}

// Retry a textual call while its candidate markup is unseen. A complete leading sample can stay
// visible while its held tail is replaced.
async function settleTextualRecovery(
  session: GatewayStreamSession,
  response: NormalizedResponse,
): Promise<"retry" | "deliver" | "stop"> {
  const { state } = session.recovery;
  if (textualToolCallForm(response, state.tools) !== undefined) {
    await settleTextualAnswer(session, response);
    return "retry";
  }
  if (state.retries > 0) {
    state.outcome = "retried-native";
    // The correction's remaining held text and terminal tool payload share its delivery bound.
    return "deliver";
  }
  return (await releaseInitialHeldText(session)) ? "deliver" : "stop";
}

function releaseInitialHeldText(session: GatewayStreamSession): Promise<boolean> {
  const text = session.recovery.hold.release();
  if (text.length === 0) return Promise.resolve(true);
  // The held suffix completes the first attempt's text, which was already measured per delta.
  return forwardAnswerText(session, text, {
    bytes: session.metrics.outputBytes,
    endsWithHighSurrogate: session.metrics.previousDeltaEndedWithHighSurrogate,
  });
}

// An answer that wrote its tool call as text: it is asked for again, or fails. A call that cannot be
// asked for again fails as an invalid tool call. Any text already shown stays, and held markup
// is discarded. The failed attempt's provider usage still settles.
async function settleTextualAnswer(
  session: GatewayStreamSession,
  response: NormalizedResponse,
): Promise<void> {
  const { recovery } = session;
  const { state, proseForwarded } = recovery;
  const sample = recovery.hold.completedSamplePrefix;
  const retriesLeft = state.retries < TEXTUAL_TOOL_CALL_MAX_RETRIES;
  if (retriesLeft && (!proseForwarded || sample !== undefined)) {
    if (sample !== undefined) recovery.visibleSamplePrefix = sample;
    await startTextualToolCallRetry(session, response);
    return;
  }
  state.outcome = retriesLeft ? "retry-skipped" : "retry-exhausted";
  session.recovery.hold.restart(false);
  state.exhausted = response;
  throw textualToolCallUnrecovered();
}

function continuationAfterSample(prefix: string, content: string): string {
  const afterWhitespace = content.trimStart();
  const sample = prefix.trimStart();
  if (afterWhitespace.startsWith(sample)) return afterWhitespace.slice(sample.length);
  return afterWhitespace.trimEnd() === sample.trimEnd() ? "" : content;
}

// Discards the unseen call and asks again with the fixed hint. The final answer's usage includes
// discarded provider work, and its delivery bound still counts all text the runtime already saw.
async function startTextualToolCallRetry(
  session: GatewayStreamSession,
  response: NormalizedResponse,
): Promise<void> {
  const { recovery, metrics } = session;
  const { state } = recovery;
  foldDiscardedAttempt(state.discarded, response);
  state.retries += 1;
  recovery.proseForwarded = false;
  recovery.continuationText = "";
  // The last attempt is held too: markup it writes again must never reach the runtime as an answer.
  recovery.hold.restart(true);
  await session.iterator.return?.();
  metrics.outputBytes = 0;
  metrics.completionTokens = 0;
  metrics.previousDeltaEndedWithHighSurrogate = false;
  session.iterator = recovery.restart(withTextualToolCallHint(session.request));
}

/** Returns true when the stream may continue with the next chunk. */
function streamGatewayText(
  session: GatewayStreamSession,
  chunk: Exclude<GatewayStreamChunk, { readonly type: "done" }>,
): Promise<boolean> {
  if (chunk.type === "delta") return streamGatewayDelta(session, chunk.token);
  // The reasoning of a retried attempt is not forwarded: the first attempt's was already shown.
  return session.recovery.state.retries > 0
    ? Promise.resolve(true)
    : streamGatewayReasoning(session, chunk.token);
}

/** Returns true when the stream may continue with the next chunk. */
async function streamGatewayDelta(session: GatewayStreamSession, token: string): Promise<boolean> {
  const { request, metrics } = session;
  const previousProviderEnd = metrics.previousDeltaEndedWithHighSurrogate;
  const deltaMetrics = incrementalUtf8ByteCount(token, previousProviderEnd);
  metrics.outputBytes += deltaMetrics.bytes;
  metrics.previousDeltaEndedWithHighSurrogate = deltaMetrics.endsWithHighSurrogate;
  metrics.completionTokens = Math.ceil(metrics.outputBytes / OUTPUT_BYTES_PER_TOKEN_LIMIT);
  const budget = { completionTokens: metrics.completionTokens, outputBytes: metrics.outputBytes };
  // Mid-stream only the byte backstop applies: the token count here is an estimate.
  const overBudget = exceedsOutputBudget(budget, request.maxOutputTokens ?? 1, false);
  if (overBudget) return forwardStreamText(session, {}, "answer");
  if (session.recovery.visibleSamplePrefix !== undefined) {
    // Buffer the gateway's credential-projected deltas, preserving their streaming projection.
    session.recovery.continuationText += token;
    return true;
  }
  const forwarded = session.recovery.hold.push(token);
  if (forwarded.length === 0) return true;
  const sent = await forwardAnswerText(
    session,
    forwarded,
    forwarded === token && metrics.forwardedText.endsWithHighSurrogate === previousProviderEnd
      ? { ...deltaMetrics, bytes: metrics.forwardedText.bytes + deltaMetrics.bytes }
      : undefined,
  );
  if (sent) session.recovery.proseForwarded ||= forwarded.trim().length > 0;
  return sent;
}

function forwardedTextWith(
  session: GatewayStreamSession,
  text: string,
): ReturnType<typeof incrementalUtf8ByteCount> {
  const previous = session.metrics.forwardedText;
  const delta = incrementalUtf8ByteCount(text, previous.endsWithHighSurrogate);
  return {
    bytes: previous.bytes + delta.bytes,
    endsWithHighSurrogate: delta.endsWithHighSurrogate,
  };
}

async function forwardAnswerText(
  session: GatewayStreamSession,
  text: string,
  projected = forwardedTextWith(session, text),
): Promise<boolean> {
  const { metrics, request } = session;
  if (projected.bytes > outputByteBackstop(request.maxOutputTokens ?? 1)) {
    metrics.outputBytes = Math.max(metrics.outputBytes, projected.bytes);
    return forwardStreamText(session, {}, "answer");
  }
  const wrote = await forwardStreamText(session, { content: text }, undefined);
  if (wrote) metrics.forwardedText = projected;
  return wrote;
}

// The reasoning passages one turn may carry: the first attempt that forwards reasoning and the
// gateway's one steered repair (#3873 F17, F23, option iii). The gateway forwards no further
// passage — a provider retry after forwarded reasoning streams its reasoning undelivered — so the
// second passage is the repair working, not an overgrown reasoning.
const REASONING_PASSAGES_PER_TURN = 2;

// #3878: the model's reasoning reaches the coding runtime as `delta.reasoning_content`, the field
// OpenCode's OpenAI-compatible provider turns into a reasoning part, as it arrives. It is bounded
// apart from the answer, by the same byte allowance per model attempt for the attempts a turn may
// carry, so a reasoning model keeps its whole answer budget and a provider that ignores its output
// limit still cannot stream without end.
async function streamGatewayReasoning(
  session: GatewayStreamSession,
  token: string,
): Promise<boolean> {
  const { request, metrics } = session;
  const counted = incrementalUtf8ByteCount(token, metrics.previousReasoningEndedWithHighSurrogate);
  const total = metrics.forwardedReasoningBytes + counted.bytes;
  const passages = requiresReasoningContinuation(session.answeredConfig, session.modelId)
    ? 1
    : REASONING_PASSAGES_PER_TURN;
  const overBudget = total > outputByteBackstop(request.maxOutputTokens ?? 1) * passages;
  const forwarded = await forwardStreamText(
    session,
    { reasoning_content: token },
    overBudget ? "reasoning" : undefined,
  );
  if (forwarded) {
    // Only bytes the runtime actually received count as forwarded (#3873 review).
    metrics.forwardedReasoningBytes = total;
    metrics.previousReasoningEndedWithHighSurrogate = counted.endsWithHighSurrogate;
    metrics.reasoningFrames += 1;
  }
  return forwarded;
}

// One text frame of a live turn, or its end: past a byte bound (`limit`: the answer's or the
// forwarded reasoning's) the turn ends with `length`, and a frame that no longer reaches the client
// ends it as cancelled. The gateway call has not settled at either point, so neither line can say
// whether a steered repair ran. Returns true when the stream may continue with the next chunk.
async function forwardStreamText(
  session: GatewayStreamSession,
  delta: Readonly<Record<string, string>>,
  limit: "answer" | "reasoning" | undefined,
): Promise<boolean> {
  const { ctx, id, created, modelId, iterator } = session;
  if (limit !== undefined) {
    await iterator.return?.();
    recordSessionOutcome(session, "output-limit", REPAIR_NOT_SETTLED, limit);
    writeSessionTerminal(
      session,
      limit === "reasoning" && requiresReasoningContinuation(session.answeredConfig, modelId)
        ? "error"
        : "length",
    );
    return false;
  }
  const wrote = writeOpenAiSse(
    ctx,
    openAiStreamChunk(id, created, modelId, delta, null),
    session.cancellation.transport,
  );
  if (!wrote) {
    ctx.res.destroy();
    await iterator.return?.();
    recordSessionOutcome(session, "cancelled", REPAIR_NOT_SETTLED);
    return false;
  }
  return true;
}

function assertCompleteStreamReasoning(
  session: GatewayStreamSession,
  response: NormalizedResponse,
): void {
  const { metrics, request } = session;
  if (
    requiresReasoningContinuation(session.answeredConfig, session.modelId) &&
    (metrics.forwardedReasoningBytes === 0 ||
      exceedsReasoningBudget(response, request.maxOutputTokens ?? 1))
  )
    throw new ResponseRedactionError("Required model continuation state is unavailable.");
}

type PreparedStreamOutput =
  | { readonly allowed: false; readonly bytes: number }
  | {
      readonly allowed: true;
      readonly bytes: number;
      readonly toolCalls: ReturnType<typeof openAiToolCalls>;
      readonly continuation:
        | { readonly text: string; readonly projected: ReturnType<typeof incrementalUtf8ByteCount> }
        | undefined;
    };

/** Check provider output first, then the combined payload the runtime can receive after recovery. */
function prepareStreamOutput(
  session: GatewayStreamSession,
  response: NormalizedResponse,
): PreparedStreamOutput {
  const maxOutputTokens = session.request.maxOutputTokens ?? 1;
  const providerBytes = Math.max(producedOutputBytes(response), session.metrics.outputBytes);
  const completionTokens = response.usage.completionTokens;
  if (
    exceedsOutputBudget(
      { completionTokens, outputBytes: providerBytes },
      maxOutputTokens,
      completionTokens > 0,
    )
  )
    return { allowed: false, bytes: providerBytes };

  const toolCalls = openAiToolCalls(
    withWorkbenchAskHumanDelivery(session.deps, session.runId, response).toolCalls,
  );
  const { state, hold, visibleSamplePrefix, continuationText } = session.recovery;
  if (state.retries === 0)
    return { allowed: true, bytes: providerBytes, toolCalls, continuation: undefined };

  const text =
    visibleSamplePrefix === undefined
      ? hold.release()
      : continuationAfterSample(visibleSamplePrefix, continuationText);
  const toolBytes = toolCalls.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(toolCalls));
  const projected = forwardedTextWith(session, text);
  const deliveredBytes = projected.bytes + toolBytes;
  const bytes = Math.max(providerBytes, deliveredBytes);
  return deliveredBytes > outputByteBackstop(maxOutputTokens)
    ? { allowed: false, bytes }
    : { allowed: true, bytes, toolCalls, continuation: { text, projected } };
}

async function streamGatewayResponse(
  session: GatewayStreamSession,
  response: NormalizedResponse,
): Promise<void> {
  const { ctx, iterator, metrics, promptTokenReservation } = session;
  const outcome = outputMetrics(response);
  const output = prepareStreamOutput(session, response);
  metrics.outputBytes = Math.max(outcome.outputBytes, output.bytes);
  metrics.promptTokens = response.usage.promptTokens;
  const promptSettlement = settlePromptTokenReservation(
    session.deps,
    promptTokenReservation,
    response.usage,
    discardedPromptTokens(response),
  );
  settleStreamCompletionUsage(session, response, outcome, promptSettlement);
  assertCompleteStreamReasoning(session, response);
  if (!output.allowed) {
    await iterator.return?.();
    recordSessionOutcome(session, "output-limit", settledRepair(response.outputRepair), "answer");
    writeSessionTerminal(session, "length");
    return;
  }
  const { continuation, toolCalls } = output;
  if (
    continuation?.text &&
    !(await forwardAnswerText(session, continuation.text, continuation.projected))
  )
    return;
  if (!(await writeStreamedToolCalls(session, response, toolCalls))) return;
  writeSessionTerminal(session, response.finishReason);
  recordSessionOutcome(
    session,
    ctx.res.writableEnded && !ctx.res.destroyed ? "accepted" : "cancelled",
    settledRepair(response.outputRepair),
    undefined,
    response.finishReason,
  );
}

/** Writes the answer's tool calls as one chunk; false when the reader went away mid-write. */
async function writeStreamedToolCalls(
  session: GatewayStreamSession,
  response: NormalizedResponse,
  toolCalls: ReturnType<typeof openAiToolCalls>,
): Promise<boolean> {
  if (toolCalls.length === 0) return true;
  const { ctx, id, created, modelId, iterator } = session;
  const wrote = writeOpenAiSse(
    ctx,
    openAiStreamChunk(id, created, modelId, { tool_calls: toolCalls }, null),
    session.cancellation.transport,
  );
  if (wrote) return true;
  ctx.res.destroy();
  await iterator.return?.();
  recordSessionOutcome(session, "cancelled", settledRepair(response.outputRepair));
  return false;
}

function settleStreamCompletionUsage(
  session: GatewayStreamSession,
  response: NormalizedResponse,
  outcome: ReturnType<typeof outputMetrics>,
  promptSettlement: PromptTokenSettlement,
): void {
  const { metrics, ctx, runId } = session;
  const usage = completionUsage(response, outcome.outputBytes, metrics.completionTokens);
  metrics.completionTokens = usage.completionTokens;
  logGatewayCompletionUsage(
    ctx,
    runId,
    {
      completionTokens: metrics.completionTokens,
      outputBytes: Math.max(outcome.outputBytes, metrics.outputBytes),
      ...answerShares(response),
    },
    usage.source,
    promptSettlement,
  );
}

type CompletionUsageSource =
  "provider-reported" | "streamed-byte-estimate" | "output-byte-estimate";

function completionUsage(
  response: NormalizedResponse,
  outputBytes: number,
  streamedCompletionTokens: number,
): { readonly completionTokens: number; readonly source: CompletionUsageSource } {
  if (response.usage.completionTokens > 0) {
    return { completionTokens: response.usage.completionTokens, source: "provider-reported" };
  }
  if (response.toolCalls.length > 0 || response.structuredOutput !== null) {
    return {
      completionTokens: Math.ceil(outputBytes / OUTPUT_BYTES_PER_TOKEN_LIMIT),
      source: "output-byte-estimate",
    };
  }
  if (streamedCompletionTokens > 0) {
    return { completionTokens: streamedCompletionTokens, source: "streamed-byte-estimate" };
  }
  const hasOutput = response.content.length > 0;
  return {
    completionTokens: hasOutput ? Math.ceil(outputBytes / OUTPUT_BYTES_PER_TOKEN_LIMIT) : 0,
    source: "output-byte-estimate",
  };
}

/**
 * #3878: the turn's visible text and model reasoning share, as counts only. `reasoningBytes` is the
 * size of the reasoning the provider returned as the gateway measured it, so it stays visible where
 * the reasoning display is off and nothing was forwarded; `reasoningTokens` is the provider's own
 * count and absent unless the provider reports it.
 */
interface AnswerShares {
  readonly contentBytes: number;
  readonly reasoningBytes: number;
  readonly reasoningTokens?: number;
  readonly discarded?: NormalizedResponse["discardedAttemptUsage"];
}

function answerShares(response: NormalizedResponse): AnswerShares {
  const { reasoningBytes, reasoningTokens } = response.usage;
  return {
    contentBytes: Buffer.byteLength(response.content, "utf8"),
    reasoningBytes: reasoningBytes ?? 0,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    discarded: response.discardedAttemptUsage,
  };
}

// A forwarded reasoning is bounded by the turn's output allowance in bytes, apart from the answer.
function exceedsReasoningBudget(response: NormalizedResponse, maxOutputTokens: number): boolean {
  return (
    response.reasoning !== undefined &&
    Buffer.byteLength(response.reasoning, "utf8") > outputByteBackstop(maxOutputTokens)
  );
}

function discardedAttemptFields(discarded: AnswerShares["discarded"]): {
  readonly discardedAttemptCount?: number;
  readonly discardedPromptTokens?: number;
  readonly discardedCompletionTokens?: number;
  readonly discardedUnknownPromptCount?: number;
} {
  if (discarded === undefined) return {};
  const { attemptCount, promptTokens, completionTokens, unknownPromptCount } = discarded;
  return {
    discardedAttemptCount: attemptCount,
    discardedPromptTokens: promptTokens,
    discardedCompletionTokens: completionTokens,
    ...(unknownPromptCount === undefined
      ? {}
      : { discardedUnknownPromptCount: unknownPromptCount }),
  };
}

function logGatewayCompletionUsage(
  ctx: RouteContext,
  runId: string,
  metrics: { readonly completionTokens: number; readonly outputBytes: number } & AnswerShares,
  source: CompletionUsageSource,
  promptSettlement: PromptTokenSettlement,
): void {
  getServerLogger().info(
    activityLogEvent(
      CODING_SIDECAR_GATEWAY_USAGE_SETTLED_OPERATION,
      { correlationId: correlationIdOrUnknown(ctx.correlationId), parentCorrelationId: runId },
      {
        runId,
        completionTokens: metrics.completionTokens,
        promptTokens: promptSettlement.promptTokens,
        promptSource: promptSettlement.source,
        promptSettlementStatus: promptSettlement.status,
        outputBytes: metrics.outputBytes,
        source,
        contentBytes: metrics.contentBytes,
        reasoningBytes: metrics.reasoningBytes,
        ...(metrics.reasoningTokens === undefined
          ? {}
          : { reasoningTokens: metrics.reasoningTokens }),
        ...discardedAttemptFields(metrics.discarded),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function settleGatewayStreamError(
  session: GatewayStreamSession,
  error: unknown,
  runtimeRetry: RuntimeRetry,
  repair?: GatewayOutputRepairOutcome,
): void {
  if (session.cancellation.signal.aborted) {
    settleAbortedStream(session, settledRepair(repair));
    return;
  }
  const providerCompletionTokens =
    error instanceof GatewayError ? error.providerUsage?.completionTokens : undefined;
  if (providerCompletionTokens !== undefined) {
    session.metrics.providerCompletionTokens = providerCompletionTokens;
  }
  recordSessionOutcome(session, "failed", settledRepair(repair));
  if (runtimeRetry === "refused") {
    const { ctx, id, created, modelId, cancellation } = session;
    writeStreamRejection({ ctx, id, created, modelId, transport: cancellation.transport }, error);
  } else {
    writeSessionTerminal(session, "error");
  }
}

// A user stop or a client that left is the human's own decision, not a failure: the outcome line
// already names it (`cancelled` with its `cancellationCause`), so it writes no error-level
// diagnostic, which would also open a spurious support-incident candidate. A route-deadline or
// backpressure abort is a real fault and keeps its diagnostic.
function isUserInitiatedCancellation(cancellation: GatewayRequestCancellation): boolean {
  if (!cancellation.signal.aborted) return false;
  const cause = cancellation.cause();
  return cause === "client-disconnect" || cause === "run-stopped";
}

// A route-deadline or backpressure abort is the turn failing, not a person cancelling it: the
// runtime retries the 503 / error finish the abort produces, so the failure must reach the run's
// turn-failed line and its evidence like any other failed model call.
function isGatewayFailureAbort(cancellation: GatewayRequestCancellation): boolean {
  if (!cancellation.signal.aborted) return false;
  const cause = cancellation.cause();
  return cause === "route-deadline" || cause === "backpressure-killed";
}

function reportGatewayAbortFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  cancellation: GatewayRequestCancellation,
  error: unknown,
): boolean {
  if (!isGatewayFailureAbort(cancellation)) return false;
  const failureCode: CodingWorkbenchTurnFailureCode = "stream-incomplete";
  return reportGatewayTurnFailure(ctx, deps, runId, {
    failureCode,
    runtimeRetry: runtimeRetryFor(error, failureCode),
    error,
  });
}

function isGatewayRequestCancelled(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** What a terminal chunk needs to know about its stream; both session shapes carry it. */
interface OpenAiSseStreamIdentity {
  readonly ctx: RouteContext;
  readonly id: string;
  readonly created: number;
  readonly modelId: string;
  readonly transport: SidecarSseTransport;
}

interface BufferedOpenAiStreamSession extends OpenAiSseStreamIdentity {
  readonly stopHeartbeat: () => void;
}

/** Returns undefined when the opening SSE frame could not be delivered; the response is destroyed. */
function beginBufferedOpenAiStream(
  ctx: RouteContext,
  modelId: string,
  transport: SidecarSseTransport,
): BufferedOpenAiStreamSession | undefined {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  ctx.res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  const opened = writeOpenAiSse(
    ctx,
    openAiStreamChunk(id, created, modelId, { role: "assistant" }, null),
    transport,
  );
  if (!opened) {
    ctx.res.destroy();
    return undefined;
  }
  return {
    ctx,
    id,
    created,
    modelId,
    transport,
    stopHeartbeat: sidecarSseHeartbeat(ctx, transport),
  };
}

// SSE comments that keep the runtime's connection alive while the model is silent, written through
// the shared flow-controlled path, so a reader that drains nothing within the stalled-reader bound
// loses the stream exactly as it would on any frame.
function sidecarSseHeartbeat(ctx: RouteContext, transport: SidecarSseTransport): () => void {
  return startSseHeartbeat(ctx.res, SIDECAR_SSE_HEARTBEAT_MS, undefined, {
    controller: transport.backpressure,
    onBackpressure: transport.onBackpressure,
    correlationId: transport.correlationId,
  });
}

function completeBufferedOpenAiStream(
  session: BufferedOpenAiStreamSession,
  response: NormalizedResponse,
): typeof STREAMING {
  const { ctx, id, created, modelId, transport, stopHeartbeat } = session;
  stopHeartbeat();
  if (
    response.content.length > 0 ||
    response.toolCalls.length > 0 ||
    response.reasoning !== undefined
  ) {
    const wrote = writeOpenAiSse(
      ctx,
      openAiStreamChunk(id, created, modelId, bufferedAnswerDelta(response), null),
      transport,
    );
    if (!wrote) {
      ctx.res.destroy();
      return STREAMING;
    }
  }
  writeStreamTerminal(
    session,
    response.finishReason,
    response.usage.promptTokens,
    response.usage.completionTokens,
  );
  return STREAMING;
}

// The whole buffered answer as one streamed delta: the model's reasoning (#3878), then the answer
// and its tool calls, the order in which the runtime shows them.
function bufferedAnswerDelta(response: NormalizedResponse): Readonly<Record<string, unknown>> {
  return {
    ...(response.reasoning === undefined ? {} : { reasoning_content: response.reasoning }),
    ...(response.content.length === 0 ? {} : { content: response.content }),
    ...(response.toolCalls.length === 0 ? {} : { tool_calls: openAiToolCalls(response.toolCalls) }),
  };
}

function settleBufferedOpenAiStreamError(
  session: BufferedOpenAiStreamSession,
  finishReason: "error" | "length",
): typeof STREAMING {
  session.stopHeartbeat();
  writeStreamTerminal(session, finishReason, 0, 0);
  return STREAMING;
}

function settleBufferedOpenAiStreamRejection(
  session: BufferedOpenAiStreamSession,
  error?: unknown,
): typeof STREAMING {
  session.stopHeartbeat();
  writeStreamRejection(session, error);
  return STREAMING;
}

// The turn's final answer when the provider rejected it for good: an error chunk the runtime reads
// as HTTP 400, then the stream's end.
function writeStreamRejection(stream: OpenAiSseStreamIdentity, error?: unknown): void {
  const { ctx, transport } = stream;
  const chunk: Readonly<Record<string, unknown>> =
    error instanceof ContextOverflowError
      ? { ...openAiCompatibleContextOverflowBody(CONTEXT_OVERFLOW_MESSAGE) }
      : { error: { ...PROVIDER_REJECTION_CHUNK.error, message: providerRejectionMessage(error) } };
  writeOpenAiSse(ctx, chunk, transport);
  if (!ctx.res.writableEnded && !ctx.res.destroyed) ctx.res.end("data: [DONE]\n\n");
}

function bufferedOpenAiStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  modelId: string,
  response: NormalizedResponse,
): typeof STREAMING {
  const session = beginBufferedOpenAiStream(ctx, modelId, sidecarSseTransport(ctx, deps));
  return session === undefined ? STREAMING : completeBufferedOpenAiStream(session, response);
}

// False means the frame could not be queued because the response is already gone: the client's own
// `close`, or an earlier stalled-reader teardown (whose controller is the abort source that names
// it). A caller that sees false stops producing; it never resumes.
function writeOpenAiSse(
  ctx: RouteContext,
  payload: Readonly<Record<string, unknown>>,
  transport: SidecarSseTransport,
): boolean {
  if (ctx.res.writableEnded || ctx.res.destroyed) return false;
  return writeSseFrame(
    ctx.res,
    `data: ${JSON.stringify(payload)}\n\n`,
    transport.backpressure,
    transport.onBackpressure,
    transport.correlationId,
  );
}

function writeStreamTerminal(
  stream: OpenAiSseStreamIdentity,
  finishReason: NormalizedResponse["finishReason"],
  promptTokens: number,
  completionTokens: number,
): void {
  const { ctx, id, created, modelId, transport } = stream;
  writeOpenAiSse(ctx, openAiStreamChunk(id, created, modelId, {}, finishReason), transport);
  writeOpenAiSse(
    ctx,
    {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    },
    transport,
  );
  if (!ctx.res.writableEnded && !ctx.res.destroyed) ctx.res.end("data: [DONE]\n\n");
}

function openAiStreamChunk(
  id: string,
  created: number,
  model: string,
  delta: Readonly<Record<string, unknown>>,
  finishReason: NormalizedResponse["finishReason"] | null,
): Readonly<Record<string, unknown>> {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function configuredConversationSubset(
  config: GatewayConfig,
  holder: RuntimeGatewayConfig | undefined,
  freshOnly: boolean,
): GatewayConfig {
  const providers = config.providers.filter((provider) => {
    const readiness =
      holder?.current() === config
        ? currentConversationReadinessObservation({ gatewayConfig: holder }, provider.modelId)
        : undefined;
    return freshOnly ? readiness === true : readiness !== false;
  });
  const ids = new Set(providers.map((provider) => provider.modelId));
  return {
    ...config,
    providers,
    ...(config.capabilities === undefined
      ? {}
      : { capabilities: config.capabilities.filter((model) => ids.has(model.id)) }),
  };
}

/** A new run needs a positive current-generation serving observation; its age never starts a probe. */
function resolveFreshCodingProfile(
  config: GatewayConfig | undefined,
  holder: RuntimeGatewayConfig | undefined,
  options: ResolveCodingSafeSidecarGatewayProfileOptions,
): CodingWorkbenchSidecarGatewayResult {
  const configured = resolveCodingSafeSidecarGatewayProfile(config, options);
  if (configured.status !== "available" || config === undefined) return configured;
  const fresh = resolveCodingSafeSidecarGatewayProfile(
    configuredConversationSubset(config, holder, true),
    options,
  );
  if (fresh.status === "available") return fresh;
  // Preserve a structural window refusal; an untested connection cannot repair that shortfall.
  if (!codingContextFits(configured)) return configured;
  // Startup checks no model (ADR-0171 D2, amended 2026-11-16): a model without a positive
  // observation is not activated, not about to be checked.
  return { status: "unavailable", reason: "conversation-not-ready" };
}

/**
 * What the Workbench may claim before a run, judged as Chat judges its picker: an observed failure
 * is not ready. An unknown choice remains selectable, but run minting requires its positive startup
 * or explicit Settings observation; neither picker reads nor run starts initiate a probe. An age-only projection turned
 * every expired answer into "Keiko is still checking the model source" with no check running
 * (customer, 1.3.4).
 */
function resolveUsableCodingProfile(
  config: GatewayConfig | undefined,
  holder: RuntimeGatewayConfig | undefined,
  options: ResolveCodingSafeSidecarGatewayProfileOptions,
): CodingWorkbenchSidecarGatewayResult {
  const configured = resolveCodingSafeSidecarGatewayProfile(config, options);
  if (configured.status !== "available" || config === undefined) return configured;
  // An activated model is elected ahead of one nobody activated (ADR-0171 D2, amended 2026-11-16).
  const activated = resolveCodingSafeSidecarGatewayProfile(
    configuredConversationSubset(config, holder, true),
    options,
  );
  if (activated.status === "available") return activated;
  const usable = resolveCodingSafeSidecarGatewayProfile(
    configuredConversationSubset(config, holder, false),
    options,
  );
  if (usable.status === "available") return usable;
  // Preserve a structural window refusal; an untested connection cannot repair that shortfall.
  if (!codingContextFits(configured)) return configured;
  return { status: "unavailable", reason: "conversation-not-ready" };
}

function usableCodingProfile(
  deps: UiHandlerDeps,
  modelId: string | undefined,
): CodingWorkbenchSidecarGatewayResult {
  return resolveUsableCodingProfile(currentGatewayConfig(deps), deps.gatewayConfig, {
    deploymentPolicyDisabled: sidecarPolicyDisabled(deps),
    modelSource: currentModelSource(deps),
    ...(modelId === undefined ? {} : { modelId }),
  });
}

// "Keiko is still checking" is said only while a check of that model actually runs; the Workbench
// re-reads until it settles. A tracked model nobody activated in Settings > Models is not ready:
// startup checks no model, so an unknown answer is no longer "about to be checked" (2026-11-16).
function passiveCodingProfile(
  deps: UiHandlerDeps,
  modelId: string | undefined,
): CodingWorkbenchSidecarGatewayResult {
  const result = withModelVerification(deps, usableCodingProfile(deps, modelId));
  if (result.status !== "available") return unverifiedWithoutActivation(deps, result, modelId);
  if (result.verification === "verified") return result;
  if (isConversationReadinessCheckRunning(deps, result.modelAlias))
    return { status: "unavailable", reason: "model-verification-pending" };
  return deps.gatewayConfig === undefined
    ? result
    : { status: "unavailable", reason: "conversation-not-ready" };
}

// #4492 finding 8: tool calling can only be checked on a model the person activated, so while no
// configured model is activated the Workbench names the activation (Settings > Models), not a
// "Check tool calling" button it cannot offer. While that activation check runs, it says so.
function unverifiedWithoutActivation(
  deps: UiHandlerDeps,
  result: Extract<CodingWorkbenchSidecarGatewayResult, { readonly status: "unavailable" }>,
  modelId: string | undefined,
): CodingWorkbenchSidecarGatewayResult {
  if (result.reason !== "tool-calling-unverified" || deps.gatewayConfig === undefined) {
    return result;
  }
  const providers = currentGatewayConfig(deps)?.providers;
  if (
    providers === undefined ||
    providers.some(
      (provider) => currentConversationReadinessPresentation(deps, provider.modelId) === true,
    )
  )
    return result;
  const checking = providers.some(
    (provider) =>
      (modelId === undefined || provider.modelId === modelId) &&
      isConversationReadinessCheckRunning(deps, provider.modelId),
  );
  return {
    status: "unavailable",
    reason: checking ? "model-verification-pending" : "conversation-not-ready",
  };
}

/**
 * The start of a coding run checks its model the way a Chat request does: a model that is not ready
 * now (its answer expired, or it was never checked) is checked first, and the start waits for that
 * check; a ready model adds nothing. Admission afterwards still requires a fresh success. Without
 * this, a start after five idle minutes was refused as "still checking" and started no check
 * (customer 1.3.4).
 */
export async function awaitCodingRunModelReadiness(
  deps: UiHandlerDeps,
  modelId: string | undefined,
  correlationId: string | undefined,
): Promise<void> {
  // A run is starting: a background proof of a model nobody chose that is already in flight gives
  // the gateway's single slot back now, not when its own bound ends.
  withholdRunningWorkbenchProbesForLiveRun(deps);
  const usable = usableCodingProfile(deps, modelId);
  if (usable.status !== "available") return;
  if (currentConversationReadinessObservation(deps, usable.modelAlias) === true) return;
  await awaitInitializedConversationReadiness(deps, usable.modelAlias, correlationId);
}

// The Workbench's source is one model, so its readiness is that model's own current chat
// observation. The gateway-wide word is whatever the last probe of ANY model wrote: on a gateway
// with one overloaded model, every failed probe of it demoted a ready coding model, and the
// Workbench showed "Keiko is still checking the model source" until a manual check (customer,
// 1.3.4).
function withModelVerification(
  deps: UiHandlerDeps,
  result: CodingWorkbenchSidecarGatewayResult,
): CodingWorkbenchSidecarGatewayResult {
  if (result.status !== "available") return result;
  return {
    ...result,
    verification: modelVerificationState(
      currentConversationReadinessObservation(deps, result.modelAlias),
    ),
  };
}

function modelVerificationState(ready: boolean | undefined): GatewayVerificationState {
  if (ready === undefined) return "unverified";
  return ready ? "verified" : "failed";
}

// The Workbench reads the profile of the model its picker selected; a read that names none, or a
// model the gateway does not configure, judges the elected default.
function profileModelId(ctx: RouteContext, deps: UiHandlerDeps): string | undefined {
  const modelId = ctx.url.searchParams.get("modelId");
  if (modelId === null) return undefined;
  return currentGatewayConfig(deps)?.providers.some((provider) => provider.modelId === modelId) ===
    true
    ? modelId
    : undefined;
}

function conversationShortfall(
  result: CodingWorkbenchSidecarGatewayResult,
): CodingWorkbenchReadinessShortfall | undefined {
  if (result.status === "available") return undefined;
  return result.reason === "model-verification-pending" ||
    result.reason === "conversation-not-ready"
    ? result.reason
    : undefined;
}

/**
 * Readiness dimension (#3390 closeout): a profile can be "available" per the stored config and
 * probe yet still be unusable — its `runMetadata.maxPromptTokens` (derived from the capability via
 * `deriveContextProfileFromCapability`) can sit below what a coding run's fixed system prompt and
 * governed tool schemas alone need. That capability reports itself ready and then dies on the
 * FIRST gateway call. This demotes the readiness projection before a run ever starts, WITHOUT
 * touching the live admission gate below (`isAvailableGatewayProfile`) — an already-minted run's
 * requests keep failing exactly as before, unchanged by this readiness-only check.
 */
function gatewayReadinessProjection(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  modelId: string | undefined,
): CodingWorkbenchSidecarGatewayResult {
  const result = passiveCodingProfile(deps, modelId);
  if (codingContextFits(result)) return result;
  const conversation = conversationShortfall(result);
  if (conversation !== undefined) {
    logReadinessShortfall(ctx, result, conversation);
    return result;
  }
  const shortfall =
    result.status === "available" ? "model-context-window-insufficient" : result.reason;
  if (
    shortfall !== "model-context-window-insufficient" &&
    shortfall !== "no-tool-calling" &&
    shortfall !== "tool-calling-unverified"
  )
    return result;
  // #3591 (1.1.7): while the automatic probe is still running against a slow gateway the shortfall
  // is not a verdict. The profile says so, and the Workbench re-reads it instead of refusing.
  // Only the model that was asked for counts: a check of another one says nothing about it.
  return projectModelShortfall(ctx, deps, result, modelId, shortfall);
}

type StoredModelShortfall =
  "model-context-window-insufficient" | "no-tool-calling" | "tool-calling-unverified";

function projectModelShortfall(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  result: CodingWorkbenchSidecarGatewayResult,
  modelId: string | undefined,
  shortfall: StoredModelShortfall,
): CodingWorkbenchSidecarGatewayResult {
  const asked = result.status === "available" ? result.modelAlias : modelId;
  const pending = readinessProbePending(deps, asked);
  const reason = settledShortfallReason(shortfall, pending);
  const retryAfterMs =
    reason === "tool-calling-unverified" ? toolRetryDelay(deps, asked) : undefined;
  logReadinessShortfall(ctx, result, reason, shortfall, retryAfterMs);
  if (retryAfterMs !== undefined) return { status: "unavailable", reason, retryAfterMs };
  // An open verification replaces the stored shortfall for an unavailable projection too (an
  // unverified tool-calling proof whose probe is still running), or the Workbench would stop
  // reading and keep the refusal until an unrelated refresh.
  if (result.status === "available" || reason !== shortfall)
    return { status: "unavailable", reason };
  return result;
}

function toolRetryDelay(deps: UiHandlerDeps, asked: string | undefined): number | undefined {
  const config = currentGatewayConfig(deps);
  return config === undefined || asked === undefined
    ? undefined
    : workbenchToolRetryAfterMs(config, asked);
}

function settledShortfallReason(
  shortfall: StoredModelShortfall,
  pending: boolean,
): CodingWorkbenchReadinessShortfall {
  return pending ? "model-verification-pending" : shortfall;
}

// One owner for the rule a coding run's prompt needs: the readiness projection of the default model
// and the start of a run with a model chosen in the picker both read it (#3603).
function codingContextFits(result: CodingWorkbenchSidecarGatewayResult): boolean {
  return (
    result.status === "available" &&
    Math.min(
      result.runMetadata.maxPromptTokens,
      result.runMetadata.inputTokenLimit ?? Number.POSITIVE_INFINITY,
    ) >= CODING_WORKBENCH_MINIMUM_CODING_CONTEXT_PROMPT_TOKENS
  );
}

/**
 * Why an available coding profile cannot hold a coding run's prompt, or undefined when it can
 * (#3603). While the automatic probe that could raise the window is still running, the shortfall
 * is not a verdict yet; the start then names the pending verification instead.
 */
export function codingContextShortfall(
  config: GatewayConfig | undefined,
  result: Extract<CodingWorkbenchSidecarGatewayResult, { readonly status: "available" }>,
): "model-context-window-insufficient" | "model-verification-pending" | undefined {
  if (codingContextFits(result)) return undefined;
  return config !== undefined && isCodingWorkbenchProbePending(config, result.modelAlias)
    ? "model-verification-pending"
    : "model-context-window-insufficient";
}

/**
 * The profile a coding run starts with, for the model chosen in the picker or the default one. A
 * model the gateway does not admit right now is a typed refusal that names the sidecar's reason
 * (#3565 Observation 17), never a bare Error the orchestrator can only report as
 * `authority-resolution-failed`; so is a model whose window cannot hold the run's prompt (#3603).
 * Only a fresh basic-chat success in the same current runtime holder admits a new run; already
 * admitted F73 requests keep their captured profile and never use this new-run guard.
 */
export function admitCodingRunModel(
  config: GatewayConfig | undefined,
  modelId: string | undefined,
  reasoningEffort: ModelReasoningEffort | undefined,
  holder: RuntimeGatewayConfig | undefined,
): { readonly profileId: string; readonly reasoningEffort?: ModelReasoningEffort } {
  const resolved = resolveFreshCodingProfile(config, holder, {
    ...(modelId === undefined ? {} : { modelId }),
  });
  if (resolved.status !== "available" || config === undefined) {
    throw new CodingRuntimeLaunchRejectedError(
      "model-unavailable",
      false,
      resolved.status === "available" ? "missing-config" : resolved.reason,
    );
  }
  const contextShortfall = codingContextShortfall(config, resolved);
  if (contextShortfall !== undefined) {
    throw new CodingRuntimeLaunchRejectedError("model-unavailable", false, contextShortfall);
  }
  return {
    profileId: resolved.modelAlias,
    ...admittedReasoningEffort(config, resolved.modelAlias, reasoningEffort),
  };
}

function admittedReasoningEffort(
  config: GatewayConfig,
  modelAlias: string,
  reasoningEffort: ModelReasoningEffort | undefined,
): { readonly reasoningEffort?: ModelReasoningEffort } {
  if (reasoningEffort === undefined) return {};
  const efforts = findConfiguredCapability(config, modelAlias)?.reasoningEfforts;
  if (efforts?.includes(reasoningEffort) !== true) {
    throw new CodingRuntimeLaunchRejectedError(
      "model-unavailable",
      false,
      "reasoning-effort-unavailable",
    );
  }
  return { reasoningEffort };
}

type CodingWorkbenchReadinessShortfall =
  | "model-context-window-insufficient"
  | "no-tool-calling"
  | "tool-calling-unverified"
  | "model-verification-pending"
  | "conversation-not-ready";

// An unavailable projection names no model, so without a pick its verification is open while a check
// of any model the Workbench could still elect is.
function readinessProbePending(deps: UiHandlerDeps, asked: string | undefined): boolean {
  const config = currentGatewayConfig(deps);
  if (config === undefined) return false;
  if (asked !== undefined) return modelCheckOpen(deps, config, asked);
  return config.providers.some((provider) => modelCheckOpen(deps, config, provider.modelId));
}

// A running activation check from Settings > Models precedes the tool-calling proof: the shortfall
// is not a verdict yet (ADR-0171 D2, amended 2026-11-16).
function modelCheckOpen(deps: UiHandlerDeps, config: GatewayConfig, modelId: string): boolean {
  return (
    isConversationReadinessCheckRunning(deps, modelId) ||
    isCodingWorkbenchProbePending(config, modelId)
  );
}

// A verification that is still running is a state the Workbench re-reads, not a shortfall, so it is
// recorded at info. Every settled shortfall (context window, tool calling, conversation not ready)
// stays a warning.
function readinessShortfallLevel(reason: CodingWorkbenchReadinessShortfall): "info" | "warn" {
  return reason === "model-verification-pending" ? "info" : "warn";
}

function logReadinessShortfall(
  ctx: RouteContext,
  result: CodingWorkbenchSidecarGatewayResult,
  reason: CodingWorkbenchReadinessShortfall,
  storedReason?: StoredModelShortfall,
  retryAfterMs?: number,
): void {
  const unheldMode = reason === "model-verification-pending" ? "pending" : "passive";
  const probeMode = retryAfterMs === undefined ? unheldMode : "cooldown";
  getServerLogger()[readinessShortfallLevel(reason)](
    activityLogEvent(
      CODING_SIDECAR_GATEWAY_READINESS_INSUFFICIENT_OPERATION,
      {
        correlationId: correlationIdOrUnknown(ctx.correlationId),
        errorKind: "unavailable",
      },
      {
        reason,
        ...(storedReason !== undefined && storedReason !== reason ? { storedReason } : {}),
        probeMode,
        ...(result.status === "available"
          ? {
              maxPromptTokens: result.runMetadata.maxPromptTokens,
              ...declaredInputBound(result.runMetadata),
              ...(result.runMetadata.inputTokenLimit === undefined
                ? {}
                : {
                    availablePromptTokens: Math.min(
                      result.runMetadata.maxPromptTokens,
                      result.runMetadata.inputTokenLimit,
                    ),
                  }),
              minimumRequiredPromptTokens: CODING_WORKBENCH_MINIMUM_CODING_CONTEXT_PROMPT_TOKENS,
            }
          : {}),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function probeCuresShortfall(reason: CodingWorkbenchSidecarGatewayUnavailableReason): boolean {
  return (
    reason === "tool-calling-unverified" ||
    reason === "no-tool-calling" ||
    reason === "non-coding-capable"
  );
}

// The proofs a profile read waits for, by what asked: only `check=1` dispatches one.
function profileChecksFor(
  checkParam: string | null,
  ctx: RouteContext,
  deps: UiHandlerDeps,
  subject: string | undefined,
): readonly Promise<unknown>[] {
  if (checkParam === "1") {
    // A person's pick or Start asks: a check that ended without a verdict runs again. The model
    // picked is the one proven, even while its own shortfall (a lapsed or missing tool-call proof)
    // keeps it unavailable; without a pick, the model elected now. Only a model the person
    // activated in Settings > Models is proven; the pick never starts its basic-chat check
    // (ADR-0171 D2, amended 2026-11-16). No other listed model receives a request.
    return [ensureCodingWorkbenchContextWindows(deps, subject, ctx.correlationId, true)];
  }
  // A window opening (`check=use`) waits, bounded, for a proof that already runs; a read that
  // asks nothing answers at once with the state it has.
  return checkParam === "use" ? [joinRunningWorkbenchProof(deps, subject)] : [];
}

export async function handleCodingSidecarGatewayProfile(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  // What Keiko can determine itself it determines itself: a model whose gateway declared no token
  // limits gets its context window proven here, before the projection judges it.
  const modelId = profileModelId(ctx, deps);
  const elected = resolveGatewayProfile(deps, modelId).result;
  const subject = modelId ?? (elected.status === "available" ? elected.modelAlias : undefined);
  // Only `check=1`, a person's explicit pick or Start, dispatches a check. A window opening, a
  // restored selection or a passive re-read (`check=use`, or none) may only join a check that
  // already runs and report the state: Workbench choices and page loads never initiate provider
  // work (#4351).
  const checkParam = ctx.url.searchParams.get("check");
  // Only while the gateway is the usable source: a subscription source, a disabled policy or a
  // missing configuration must never cause a paid provider probe (ADR-0124 D5). A probe can cure a
  // lapsed proof and a model nobody proved yet (#3578); the targets decide whether any model needs
  // one, and a refuted or non-chat model never does.
  if (elected.status === "available" || probeCuresShortfall(elected.reason)) {
    // #3591 (1.1.7): the browser reads this profile with a 15 s deadline while a probe against a
    // slow gateway may take minutes. Wait a bounded moment for the elected model's proof; past it,
    // answer with the projection (`model-verification-pending` while the probe runs) and let
    // the Workbench read again — never leave the read hanging until the browser gives up.
    await settleProfileChecks(ctx, deps, profileChecksFor(checkParam, ctx, deps, subject));
  }
  return { status: 200, body: gatewayReadinessProjection(ctx, deps, modelId) };
}

// Bounded wait for the checks a profile read asks for. A check that fails is reported under this
// read's correlation id and never turns the read into a 500: the projection is still answered.
async function settleProfileChecks(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  checks: readonly Promise<unknown>[],
): Promise<void> {
  try {
    await Promise.race([Promise.all(checks), boundedProfileWait()]);
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: correlationIdOrUnknown(ctx.correlationId),
        operation: "gateway.readiness",
        source: "coding-sidecar-gateway.profile-check",
        error,
        summary: "A gateway readiness probe could not be completed.",
        redact: (message): string => String(deps.redactor(message)),
      }),
    );
  }
}

// Under the browser's 15 s read deadline for this profile (keiko-ui `DEFAULT_READ_TIMEOUT_MS`).
export const PROFILE_PROBE_WAIT_MS = 8_000;

function boundedProfileWait(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, PROFILE_PROBE_WAIT_MS);
    timer.unref();
  });
}

// Lab ledger F2 (#3873): a streamed request is answered live wherever the resolved profile streams
// (the model's capability streams and `codingStreaming` is not "off"), so the coding runtime sees
// the answer as the provider produces it instead of only once it exists. An injected stream seam
// streams; an injected buffered seam alone stands in for the whole gateway, which then has no
// stream to read.
function upstreamGatewayStreamingSupported(
  deps: UiHandlerDeps,
  advertisedSupport: boolean,
): boolean {
  if (deps.codingSidecarGatewayChatStreamFactory !== undefined) return true;
  return advertisedSupport && deps.codingSidecarGatewayChatFactory === undefined;
}

/** A single explicit result shape for `runtimeGatewayAdmissionResponse`: every branch returns an
 * object literal discriminated on `kind`, instead of mixing a `RouteResult`/`STREAMING` payload
 * with a bare `undefined` "proceed" signal. */
type RuntimeGatewayAdmission =
  | { readonly kind: "handled"; readonly result: RouteResult | typeof STREAMING }
  | { readonly kind: "proceed" };

/** The unmanaged-tool-contract rejection applies before authentication is even known, so it stays
 * its own check: extracting it keeps `runtimeGatewayAdmissionResponse` and
 * `authenticatedGatewayAdmission` each under the complexity ceiling instead of one function
 * carrying every branch. */
function rejectUnmanagedGatewayToolContract(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  authentication: AuthenticatedGatewayRequest,
): RouteResult | undefined {
  const declaresTools = parsed.tools !== undefined && parsed.tools.length > 0;
  const registry = gatewayReadinessRegistry(deps);
  const binding = gatewayToolBinding(registry, authentication);
  if (!declaresTools || isExactManagedToolSet(parsed.tools, binding)) return undefined;
  return refuseGatewayToolContract(ctx, deps, authentication.runId, parsed, binding);
}

function runtimeGatewayAdmissionResponse(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  authentication: AuthenticatedGatewayRequest,
  modelAlias: string,
): RuntimeGatewayAdmission {
  const contractRejection = rejectUnmanagedGatewayToolContract(ctx, deps, parsed, authentication);
  if (contractRejection !== undefined) return { kind: "handled", result: contractRejection };
  if (!authentication.runtimeAuthenticated) return { kind: "proceed" };
  return authenticatedGatewayAdmission(ctx, deps, parsed, authentication, modelAlias);
}

function authenticatedGatewayAdmission(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  authentication: AuthenticatedGatewayRequest,
  modelAlias: string,
): RuntimeGatewayAdmission {
  const registry = gatewayReadinessRegistry(deps);
  const binding = gatewayToolBinding(registry, authentication);
  const exact = isExactManagedToolSet(parsed.tools, binding);
  if (!isAdmittedManagedToolSet(parsed.tools, registry, authentication.runId, exact)) {
    return {
      kind: "handled",
      result: refuseGatewayToolContract(ctx, deps, authentication.runId, parsed, binding),
    };
  }
  const readiness = exact
    ? gatewayReadinessResponse(ctx, deps, parsed, authentication.runId, modelAlias, binding)
    : undefined;
  if (readiness !== undefined) return { kind: "handled", result: readiness };
  if (!mappedMcpRunVerified(registry, binding.mappedMcpTools, authentication.runId)) {
    return {
      kind: "handled",
      result: refuseGatewayToolContract(ctx, deps, authentication.runId, parsed, binding),
    };
  }
  if (exact) registry?.verifyObserved(authentication.runId);
  noteToolAdoptionGap(ctx, deps, authentication.runId, parsed.messages);
  return { kind: "proceed" };
}

function mappedMcpRunVerified(
  registry: OpenCodeGatewayReadinessRegistry | undefined,
  mappedMcp: ReadonlySet<string> | undefined,
  runId: string,
): boolean {
  return mappedMcp === undefined || registry?.isVerified(runId) === true;
}

function gatewayReadinessResponse(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  runId: string,
  modelAlias: string,
  binding: GatewayToolBinding,
): RouteResult | typeof STREAMING | undefined {
  if (!isRuntimeReadinessProbe(parsed)) return undefined;
  const registry = gatewayReadinessRegistry(deps);
  if (registry?.mappedMcpReadiness?.(runId, parsed.tools) === false)
    return refuseGatewayToolContract(ctx, deps, runId, parsed, binding);
  return registry?.claim(runId) === true
    ? fixedReadinessResponse(ctx, deps, modelAlias, parsed.stream === true)
    : undefined;
}

export async function handleCodingSidecarGatewayChatCompletions(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult | typeof STREAMING> {
  // The caller's disconnect is one signal from the route's entry (#4698 review): a sidecar that
  // left while its body was read is never held or served after Resume.
  const disconnect = requestDisconnect(ctx.req, ctx.res);
  const slot: GatewaySlot = { release: acquireGatewaySlot() };
  let pass: CodingRunPausePass | undefined;
  let liveness: CodingRunLiveness | undefined;
  try {
    if (slot.release === undefined) return tooManyGatewayRequests(ctx);
    const intake = await intakeGatewayRequest(ctx, deps, slot, disconnect.signal);
    if (isRouteResult(intake)) return intake;
    ({ pass, liveness } = intake);
    const gated = await passGatewayPause(ctx, intake, slot);
    if (isRouteResult(gated)) return gated;
    const admitted = gated === "resumed" ? admitGatewayRoute(ctx, deps) : intake;
    if (isRouteResult(admitted)) return admitted;
    return await runHandleCodingSidecarGatewayChatCompletions(ctx, deps, admitted, intake.body, {
      disconnected: disconnect.signal,
      pause:
        pass === undefined
          ? undefined
          : {
              pass,
              slot,
              beforeAskHumanReply: () => passGatewayPause(ctx, intake, slot, true),
            },
    });
  } finally {
    pass?.release();
    liveness?.release();
    slot.release?.();
    disconnect.detach();
  }
}

// KEIKO-0681: fail-closed concurrency bulkhead. Reject with a JSON 429 BEFORE any SSE header,
// BEFORE authentication, and BEFORE any upstream connection so a burst of requests cannot fan out
// unbounded upstream connections. It bounds the intake (authentication and the body read) and the
// productive dispatch; a call its paused run holds gives its place back while it waits (#4698
// review), bounded by the run's own pause gate instead.
interface GatewaySlot {
  release: (() => void) | undefined;
}

interface GatewayCallPause {
  readonly pass: CodingRunPausePass;
  readonly slot: GatewaySlot;
  readonly beforeAskHumanReply: () => ReturnType<typeof passGatewayPause>;
}

function acquireGatewaySlot(): (() => void) | undefined {
  if (
    gatewaySlotWaiters.length > 0 ||
    activeCodingGatewayRequests >= maxActiveCodingGatewayRequests()
  )
    return undefined;
  activeCodingGatewayRequests += 1;
  return gatewaySlotRelease();
}

// A freed slot goes to exactly one call waiting to take one again, the longest waiting first.
function gatewaySlotRelease(): () => void {
  let held = true;
  return (): void => {
    if (!held) return;
    held = false;
    const next = gatewaySlotWaiters.shift();
    if (next === undefined) activeCodingGatewayRequests -= 1;
    else next();
  };
}

/**
 * Takes the slot again for a call its paused run held without one (#4698 lab audit): at once when
 * one is free, otherwise in arrival order as slots free, never refused, so a held call never
 * starves another run's calls and is never answered busy after Resume. `false` when the caller left.
 */
function retakeGatewaySlot(slot: GatewaySlot, signal: AbortSignal): Promise<boolean> {
  if (slot.release !== undefined) return Promise.resolve(true);
  slot.release = acquireGatewaySlot();
  if (slot.release !== undefined) return Promise.resolve(true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const receive = (): void => {
      signal.removeEventListener("abort", left);
      slot.release = gatewaySlotRelease();
      resolve(true);
    };
    const left = (): void => {
      const index = gatewaySlotWaiters.indexOf(receive);
      if (index !== -1) gatewaySlotWaiters.splice(index, 1);
      resolve(false);
    };
    gatewaySlotWaiters.push(receive);
    signal.addEventListener("abort", left, { once: true });
  });
}

/** Gives the slot back while the call's run holds it; `retakeGatewaySlot` takes it again. */
function leaveGatewaySlot(slot: GatewaySlot): void {
  slot.release?.();
  slot.release = undefined;
}

// What a held provider send gives back while it waits, in one place: the route's backstop deadline
// stands still and the gateway slot goes to other calls; going on, the slot is taken again first.
function heldCallResources(deadline: PausableRouteDeadline, slot: GatewaySlot): HeldSendResources {
  return {
    hold: () => {
      const resumeDeadline = deadline.hold();
      leaveGatewaySlot(slot);
      return async (goingOn, signal): Promise<void> => {
        try {
          if (goingOn && !(await retakeGatewaySlot(slot, signal)))
            throw new CancelledError("The call's caller left while it waited for a gateway slot.");
        } finally {
          resumeDeadline();
        }
      };
    },
  };
}

function tooManyGatewayRequests(ctx: RouteContext): RouteResult {
  return {
    status: 429,
    headers: { "retry-after": "1" },
    body: errorBody(
      "TOO_MANY_CODING_GATEWAY_REQUESTS",
      "Too many concurrent coding-sidecar gateway requests; retry shortly.",
      ctx.correlationId,
    ),
  };
}

/** The run, its profile and its continuation route, as admitted now. */
interface GatewayRouteAdmission {
  readonly authentication: AuthenticatedGatewayRequest;
  readonly runProfile: AvailableGatewayProfile;
}

interface GatewayIntake extends GatewayRouteAdmission {
  readonly body: Record<string, unknown> | RouteResult;
  readonly pass: CodingRunPausePass | undefined;
  /** Whether the call waited for its place at the paused run's gate (it met the pause). */
  readonly waited: boolean;
  /** The caller's disconnect, joined by the run's end once the run is known (#4698 review). */
  readonly signal: AbortSignal;
  /** The caller's disconnect alone: what a pause that ended without Resume waits for. */
  readonly disconnect: AbortSignal;
  readonly liveness: CodingRunLiveness | undefined;
}

// A wait of an authenticated call (for a gate place, a pause, a gateway slot) ends when its caller
// leaves or its run ends, whichever comes first (#4698 review).
function runBoundSignal(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  signal: AbortSignal,
): { readonly signal: AbortSignal; readonly liveness: CodingRunLiveness | undefined } {
  const liveness = authentication.runtimeAuthenticated
    ? runtimeCapabilityAuthenticator(deps)?.watchRun?.(authentication.runId)
    : undefined;
  return {
    signal: liveness === undefined ? signal : AbortSignal.any([signal, liveness.signal]),
    liveness,
  };
}

function admitGatewayRoute(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult | GatewayRouteAdmission {
  const authentication = authenticateGatewayRequest(ctx, deps);
  if (isRouteResult(authentication)) return authentication;
  const runProfile = resolveAuthenticatedGatewayProfile(
    deps,
    authentication,
    gatewayProfileModelIdForAuthentication(authentication),
  );
  if (!isAvailableGatewayProfile(runProfile))
    return unavailableGatewayProfile(ctx, deps, runProfile, authentication);
  const routeRefusal = validateRunContinuationRoute(ctx, deps, authentication, runProfile);
  if (routeRefusal !== undefined) return routeRefusal;
  return { authentication, runProfile };
}

// Only an authenticated request is read, and a run's call enters its pause gate BEFORE the body is
// buffered, so a paused run parks a bounded number of requests (#4698 review).
async function intakeGatewayRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  slot: GatewaySlot,
  signal: AbortSignal,
): Promise<RouteResult | GatewayIntake> {
  const admitted = admitGatewayRoute(ctx, deps);
  if (isRouteResult(admitted)) return admitted;
  const { authentication, runProfile } = admitted;
  const entered = authentication.runtimeAuthenticated
    ? runtimeCapabilityAuthenticator(deps)?.enterPause?.(authentication.capability, {
        kind: "model",
        correlationId: correlationIdOrUnknown(ctx.correlationId),
      })
    : undefined;
  const bound = runBoundSignal(deps, authentication, signal);
  let handedOver = false;
  try {
    const placed = await placedAtGate(ctx, entered, slot, {
      signal: bound.signal,
      disconnect: signal,
      runId: authentication.runId,
    });
    if (isRouteResult(placed)) return placed;
    const body = await readJsonObject(ctx.req, runProfile.result.runMetadata.maxRequestBytes);
    handedOver = true;
    return {
      authentication,
      runProfile,
      body,
      pass: entered,
      waited: placed === "waited",
      disconnect: signal,
      ...bound,
    };
  } finally {
    if (!handedOver) {
      entered?.release();
      bound.liveness?.release();
    }
  }
}

// Beyond the paused run's bound a call waits for its place, its body unread and holding no gateway
// slot; it is never refused as busy (#4698 lab audit). Only a caller that left, or the run's end,
// ends it. A call that waited met the pause: it is admitted again before it goes on (#4698 review).
async function placedAtGate(
  ctx: RouteContext,
  pass: CodingRunPausePass | undefined,
  slot: GatewaySlot,
  waits: {
    readonly signal: AbortSignal;
    readonly disconnect: AbortSignal;
    readonly runId: string;
  },
): Promise<RouteResult | "placed" | "waited"> {
  if (pass?.queued() !== true) return "placed";
  leaveGatewaySlot(slot);
  // One hold of the receive deadline spans every wait before the body is read: the place, then the
  // gateway slot (#4698 lab audit).
  const placed = await pass.whileUnread(
    ctx.req,
    async () => (await pass.ready(waits.signal)) && retakeGatewaySlot(slot, waits.signal),
  );
  if (placed) return "waited";
  // A run that ended (Stop) is answered only once its caller left or the settle bound passed, so
  // the runtime's own abort ends the call as an interruption (#4698 lab audit).
  await pauseEndedSettled(waits.disconnect);
  return pauseRefusal(ctx, waits.runId);
}

/**
 * A model call that reaches a paused run waits for the run to leave the pause, booking nothing and
 * holding no gateway slot (#4698 R10 and review). Resume sends it back through the whole admission
 * (the run, its live gateway profile and route); a pause that ends any other way (Stop, the run
 * gone, the sidecar leaving) ends the call as an interruption, never a failed turn.
 */
async function passGatewayPause(
  ctx: RouteContext,
  intake: GatewayIntake,
  slot: GatewaySlot,
  afterRead = false,
): Promise<RouteResult | "not-held" | "resumed"> {
  const { pass, signal } = intake;
  if (pass === undefined) return "not-held";
  if (!pass.holdsNow()) return intake.waited ? "resumed" : "not-held";
  // The first hold gives the call's gate place back; a pause that begins again while the call
  // retook its gateway slot holds it again, without a place, until the run leaves the pause.
  let wait = afterRead ? pass.waitSend : pass.wait;
  do {
    leaveGatewaySlot(slot);
    const outcome = await wait(signal);
    wait = pass.waitSend;
    if (outcome === "ended" || !(await retakeGatewaySlot(slot, signal))) {
      await pauseEndedSettled(intake.disconnect);
      return pauseRefusal(ctx, intake.authentication.runId);
    }
  } while (pass.holdsNow());
  // The call met the pause, so it is admitted again whatever Resume raced it (#4698 review).
  return "resumed";
}

function pauseRefusal(ctx: RouteContext, runId: string): RouteResult {
  const answer: RouteResult = {
    status: 403,
    body: errorBody(
      "CODING_RUN_PAUSE_ENDED",
      "The run's pause ended without Resume.",
      ctx.correlationId,
    ),
  };
  logGatewayRejection(ctx, runId, answer.status, "pause-ended");
  return answer;
}

function logChatRequestRejection(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string,
  validationError: RouteResult,
  observed?: {
    readonly parsed: CodingSidecarGatewayChatCompletionRequest;
    readonly bounds: CodingWorkbenchSidecarGatewayRunMetadata;
    readonly estimatedPromptTokens: number;
  },
): void {
  const reason = classifyBadRequestReason(validationError);
  const boundedEvidence =
    observed !== undefined &&
    (reason === "input-messages-exceeded" || reason === "prompt-tokens-exceeded")
      ? {
          estimatedPromptTokens: observed.estimatedPromptTokens,
          ...promptEstimateSourceEvidence(observed.parsed),
          maxPromptTokens: observed.bounds.maxPromptTokens,
          ...declaredInputBound(observed.bounds),
          admissiblePromptTokens: admissiblePromptTokens(observed.bounds),
          inputMessageCount: observed.parsed.messages.length,
          maxInputMessages: observed.bounds.maxInputMessages,
        }
      : undefined;
  logGatewayRejection(ctx, runId, validationError.status, reason, boundedEvidence);
  refuseReadinessChallenge(deps, runId, observed?.parsed);
  const overflow = reason === "input-messages-exceeded" || reason === "prompt-tokens-exceeded";
  reportGatewayTurnRejection(
    ctx,
    deps,
    runId,
    validationError,
    overflow ? "context-overflow" : undefined,
  );
}

interface ValidatedChatRequest {
  readonly parsed: CodingSidecarGatewayChatCompletionRequest;
  readonly estimatedPromptTokens: number;
  /** The profile the request runs on: the run's own, or its agent's gateway model (#3903 AC1). */
  readonly resolved: AvailableGatewayProfile;
}

/**
 * A native run's agent may name another model the gateway serves (#3903 AC1, owner decision
 * 2026-10-25): the request then runs on that model's own profile -- its bounds, accounting and
 * provider -- under the run's capability. A model the gateway does not serve keeps
 * the run's profile, whose alias check then refuses the request.
 */
function agentModelProfile(
  deps: UiHandlerDeps,
  parsed: Pick<CodingSidecarGatewayChatCompletionRequest, "model"> | RouteResult,
  resolved: AvailableGatewayProfile,
  authentication: AuthenticatedGatewayRequest,
): AvailableGatewayProfile {
  if (!authentication.runtimeAuthenticated || isRouteResult(parsed)) return resolved;
  const model = parsed.model;
  if (model === undefined || model === OPENCODE_RUNTIME_MODEL_ALIAS) return resolved;
  if ((gatewayReadinessRegistry(deps)?.toolProfile ?? "direct") !== "native") return resolved;
  const routed = resolveAuthenticatedGatewayProfile(deps, authentication, model);
  // The run's own model keeps the run's alias: its upstream id is never a runtime model name.
  if (!isAvailableGatewayProfile(routed) || routed.result.modelAlias === resolved.result.modelAlias)
    return resolved;
  return routed;
}

function invalidContinuationState(
  state: string | undefined,
  withTools: boolean,
  secrets: readonly string[],
): boolean {
  if (withTools && (state?.trim().length ?? 0) === 0) return true;
  return (
    state !== undefined && redactContent(state, "preserve", distinctiveSecrets(secrets)) !== state
  );
}

function validateReasoningContinuation(
  deps: UiHandlerDeps,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  resolved: AvailableGatewayProfile,
): RouteResult | undefined {
  if (!requiresReasoningContinuation(resolved.config, resolved.result.modelAlias)) return undefined;
  const withTools = (parsed.tools?.length ?? 0) > 0;
  const secrets = currentRedactionSecrets(deps);
  for (const message of parsed.messages) {
    if (message.role !== "assistant") continue;
    if (invalidContinuationState(message.reasoningContent, withTools, secrets))
      return badRequest(
        "Required reasoning continuation is missing or cannot pass the credential floor.",
      );
  }
  return undefined;
}

function routedChatRequest(
  body: Record<string, unknown> | RouteResult,
  deps: UiHandlerDeps,
  runProfile: AvailableGatewayProfile,
  authentication: AuthenticatedGatewayRequest,
): {
  readonly parsed: CodingSidecarGatewayChatCompletionRequest | RouteResult;
  readonly resolved: AvailableGatewayProfile;
} {
  let resolved = runProfile;
  const parsed = chatCompletionRequestOf(body, (body) => {
    resolved = agentModelProfile(
      deps,
      { model: typeof body.model === "string" ? body.model : undefined },
      runProfile,
      authentication,
    );
    return parseChatRequest(
      body,
      authentication.runtimeAuthenticated &&
        requiresReasoningContinuation(resolved.config, resolved.result.modelAlias),
    );
  });
  return { parsed, resolved };
}

// A readiness request advertises descriptors without sending them to a model. Classify its mapped
// contract before prompt estimation can turn an oversized advertisement into a context error.
function mappedMcpReadinessRefusal(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  registry: OpenCodeGatewayReadinessRegistry | undefined,
  admitted: GatewayRouteAdmission,
  routed: ReturnType<typeof routedChatRequest>,
): RouteResult | undefined {
  const { authentication, runProfile } = admitted;
  const { parsed, resolved } = routed;
  if (
    isRouteResult(parsed) ||
    !authentication.runtimeAuthenticated ||
    !isRuntimeReadinessProbe(parsed) ||
    !isMatchingModelAlias(parsed.model, resolved.result.modelAlias, true, resolved !== runProfile)
  ) {
    return undefined;
  }
  const runId = authentication.runId;
  const binding = gatewayToolBinding(registry, authentication);
  if (!invalidMappedMcpReadiness(registry, binding, runId, parsed.tools)) return undefined;
  return refuseGatewayToolContract(ctx, deps, runId, parsed, binding);
}

function invalidMappedMcpReadiness(
  registry: OpenCodeGatewayReadinessRegistry | undefined,
  binding: GatewayToolBinding,
  runId: string,
  tools: readonly ToolDefinition[] | undefined,
): boolean {
  return (
    binding.mappedMcpTools !== undefined &&
    gatewayToolContractStatus(tools, binding) === "mapped-mcp-invalid" &&
    registry?.mappedMcpReadiness?.(runId, "invalid") === false
  );
}

function validatedChatRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: GatewayRouteAdmission,
  body: Record<string, unknown> | RouteResult,
): RouteResult | ValidatedChatRequest {
  const { runProfile, authentication } = admitted;
  const routed = routedChatRequest(body, deps, runProfile, authentication);
  const registry = gatewayReadinessRegistry(deps);
  const readinessRefusal = mappedMcpReadinessRefusal(ctx, deps, registry, admitted, routed);
  if (readinessRefusal !== undefined) return readinessRefusal;
  const { resolved } = routed;
  const parsed = isRouteResult(routed.parsed)
    ? routed.parsed
    : withToolCallCorrections(deps, authentication, routed.parsed);
  const estimatedPromptTokens = isRouteResult(parsed) ? 0 : promptTokenEstimate(parsed, resolved);
  const validationError = validationErrorForChatRequest(
    parsed,
    resolved.result.modelAlias,
    resolved.result.runMetadata,
    authentication.runtimeAuthenticated,
    estimatedPromptTokens,
    registry?.toolProfile ?? "direct",
    resolved !== runProfile,
  );
  if (validationError !== undefined) {
    logChatRequestRejection(
      ctx,
      deps,
      authentication.runId,
      validationError,
      isRouteResult(parsed)
        ? undefined
        : { parsed, bounds: resolved.result.runMetadata, estimatedPromptTokens },
    );
    return validationError;
  }
  if (isRouteResult(parsed)) return parsed;
  const continuationError = validateReasoningContinuation(deps, parsed, resolved);
  if (continuationError !== undefined) {
    logChatRequestRejection(ctx, deps, authentication.runId, continuationError, {
      parsed,
      bounds: resolved.result.runMetadata,
      estimatedPromptTokens,
    });
    return continuationError;
  }
  return { parsed, estimatedPromptTokens, resolved };
}

function validateRunContinuationRoute(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  runProfile: AvailableGatewayProfile,
): RouteResult | undefined {
  const routeDigest = runProfile.result.runMetadata.continuationRouteDigest;
  const registry = gatewayReadinessRegistry(deps);
  if (
    authentication.runtimeAuthenticated &&
    !(
      registry?.matchesContinuationRoute(authentication.runId, routeDigest) ??
      routeDigest === undefined
    )
  ) {
    const refusal = badRequest("Required reasoning continuation model route changed.");
    logChatRequestRejection(ctx, deps, authentication.runId, refusal);
    return refusal;
  }
  return undefined;
}

interface GatewayReplyScope {
  readonly disconnected: AbortSignal;
  readonly pause: GatewayCallPause | undefined;
}

async function runHandleCodingSidecarGatewayChatCompletions(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: GatewayRouteAdmission,
  body: Record<string, unknown> | RouteResult,
  scope: GatewayReplyScope,
): Promise<RouteResult | typeof STREAMING> {
  const { authentication } = admitted;
  const validated = validatedChatRequest(ctx, deps, admitted, body);
  if (isRouteResult(validated)) return validated;
  const { parsed, estimatedPromptTokens, resolved } = validated;
  logValidatedRequestBounds(
    ctx,
    authentication.runId,
    parsed,
    resolved.result.runMetadata,
    estimatedPromptTokens,
  );
  const admission = runtimeGatewayAdmissionResponse(
    ctx,
    deps,
    parsed,
    authentication,
    resolved.result.modelAlias,
  );
  if (admission.kind === "handled") return admission.result;
  return dispatchValidatedWorkbenchChat(ctx, deps, admitted, validated, scope);
}

async function dispatchValidatedWorkbenchChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: GatewayRouteAdmission,
  validated: ValidatedChatRequest,
  scope: GatewayReplyScope,
): Promise<RouteResult | typeof STREAMING> {
  const { authentication } = admitted;
  const { parsed, resolved } = validated;
  const { disconnected, pause } = scope;
  const current = (): boolean =>
    !disconnected.aborted && !ctx.res.destroyed && runCapabilityStillBound(deps, authentication);
  const workbench = await askHumanGatewayDecision(deps, authentication, parsed, pause, current);
  if (isRouteResult(workbench)) return workbench;
  if (workbench.kind !== "continue" && workbench.kind !== "accept-receipt")
    return replyToAskHumanGateway(ctx, deps, authentication, resolved.result.modelAlias, {
      parsed,
      workbench,
      pause,
      current,
    });
  const admittedReceipt = withNativeAskHumanReceipt(validated, workbench);
  const productive = withBoundRunSkill(ctx, deps, resolved, authentication, admittedReceipt);
  if (isRouteResult(productive)) return productive;
  const profile = productiveChatOptions(ctx, deps, admitted, productive);
  return executeBudgetedGatewayChat(
    ctx,
    deps,
    resolved,
    productive.parsed,
    authentication,
    productive.estimatedPromptTokens,
    { ...profile, pause, protectRequest: gatewayReceiptProtection(profile, workbench) },
  );
}

async function askHumanGatewayDecision(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  pause: GatewayCallPause | undefined,
  current: () => boolean,
): Promise<WorkbenchGatewayDisposition | RouteResult> {
  if (!authentication.runtimeAuthenticated) return { kind: "continue" };
  let refusal: RouteResult | undefined;
  const afterRead = async (): Promise<boolean> => {
    if (pause?.pass.holdsNow() !== true) return current();
    const result = await pause.beforeAskHumanReply();
    if (isRouteResult(result)) refusal = result;
    return refusal === undefined && current();
  };
  const decision = await workbenchAskHumanGateway(
    productAskHuman(deps),
    authentication.runId,
    parsed.messages,
    current,
    afterRead,
  );
  return refusal ?? decision;
}

async function replyToAskHumanGateway(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  modelId: string,
  input: {
    readonly parsed: CodingSidecarGatewayChatCompletionRequest;
    readonly workbench: WorkbenchGatewayDisposition;
    readonly pause: GatewayCallPause | undefined;
    readonly current: () => boolean;
  },
): Promise<RouteResult | typeof STREAMING> {
  const { parsed, workbench, pause } = input;
  while (pause?.pass.holdsNow() === true) {
    const gated = await pause.beforeAskHumanReply();
    if (isRouteResult(gated)) return gated;
  }
  if (!mayWriteAskHumanReply(workbench, input.current)) {
    const response = forbiddenGatewayRequest();
    logGatewayRejection(ctx, authentication.runId, response.status, "capability-invalid");
    return response;
  }
  if (workbench.kind === "hold") return unconfirmedInformationReceipt(ctx, authentication.runId);
  // The pause pass stays live through the last check and both synchronous response writes.
  const result = fixedReadinessResponse(
    ctx,
    deps,
    modelId,
    parsed.stream === true,
    workbench.kind === "status-step" ? "" : WORKBENCH_INFORMATION_STOP,
    workbench.kind === "status-step" ? [workbench.call] : [],
  );
  if (result !== STREAMING)
    writeJson(ctx.req, ctx.res, result.status, result.body, result.headers, "identity");
  return STREAMING;
}

function mayWriteAskHumanReply(
  decision: WorkbenchGatewayDisposition,
  current: () => boolean,
): boolean {
  return (
    decision.kind !== "refused" && current() && (!("current" in decision) || decision.current())
  );
}

function unconfirmedInformationReceipt(ctx: RouteContext, runId: string): RouteResult {
  const status = 409;
  logGatewayRejection(ctx, runId, status, "runtime-model-call-denied");
  return {
    status,
    body: errorBody(
      "ASK_HUMAN_CONTINUATION_UNCONFIRMED",
      "The Workbench information continuation has not reached a delivery point.",
      ctx.correlationId,
    ),
  };
}

function gatewayReceiptProtection(
  profile: Pick<GatewayChatDelivery, "protectRequest">,
  decision: WorkbenchGatewayDisposition,
): GatewayChatDelivery["protectRequest"] {
  if (decision.kind !== "accept-receipt") return profile.protectRequest;
  return (request) =>
    protectWorkbenchReceipt(profile.protectRequest?.(request) ?? request, decision.delivery);
}

function withNativeAskHumanReceipt(
  validated: ValidatedChatRequest,
  decision: WorkbenchGatewayDisposition,
): ValidatedChatRequest {
  if (decision.kind !== "accept-receipt") return validated;
  const { callId, content } = decision.receipt;
  const parsed = {
    ...validated.parsed,
    // Use the application result recovered from the actual native receipt, without display framing.
    messages: validated.parsed.messages.map((message) =>
      message.role === "tool" && message.toolCallId === callId ? { ...message, content } : message,
    ),
  };
  return {
    ...validated,
    parsed,
    estimatedPromptTokens: Math.max(
      validated.estimatedPromptTokens,
      promptTokenEstimate(parsed, validated.resolved),
    ),
  };
}

function productiveChatOptions(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: GatewayRouteAdmission,
  productive: ProductiveChatRequest,
): Parameters<typeof executeBudgetedGatewayChat>[6] {
  const { authentication, runProfile } = admitted;
  const { resolved, estimatedPromptTokens, skillTurnMessageId } = productive;
  return {
    ...boundSkillProtection(ctx, deps, authentication, skillTurnMessageId),
    reportRunProgress: resolved === runProfile,
    modelAlias: resolved.result.modelAlias,
    maxOutputTokens: admittedOutputTokens(resolved.result.runMetadata, estimatedPromptTokens),
    upstreamStreamingSupported: upstreamGatewayStreamingSupported(
      deps,
      resolved.result.supportsStreaming,
    ),
    ...(authentication.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: authentication.reasoningEffort }),
  };
}

type BoundRunSkill =
  | { readonly kind: "none" }
  | { readonly kind: "bound"; readonly skill: MarkdownSkillDocument; readonly messageId: string }
  | { readonly kind: "unavailable" };

/** A productive dispatch, and the task turn whose bound skill it carries. */
interface ProductiveChatRequest extends ValidatedChatRequest {
  readonly skillTurnMessageId?: string | undefined;
}

// The run's capability, authenticated again: a stopped, revoked or expired run sends no attempt.
function runCapabilityStillBound(
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
): boolean {
  const authenticated = runtimeCapabilityAuthenticator(deps)?.authenticate(
    authentication.capability,
    "model-gateway",
  );
  return authenticatedRuntimeBinding(authenticated)?.runId === authentication.runId;
}

/**
 * The check every physical attempt passes before it reaches the provider, a gateway retry and a
 * stream retry included (#4025 AC5): the turn's bound revision must still resolve, intact, and the
 * run's capability must still be current. Resolving once before the call let a retry carry a skill
 * deleted after the first attempt. Composes with, never replaces, the request's own admission.
 */
function boundSkillProtection(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  authentication: AuthenticatedGatewayRequest,
  messageId: string | undefined,
): Pick<GatewayChatDelivery, "protectRequest"> {
  if (messageId === undefined) return {};
  const { runId } = authentication;
  const authority = (): boolean => runCapabilityStillBound(deps, authentication);
  const refused = (error: unknown): BoundSkillAttemptRefused => {
    const revoked = !runCapabilityStillBound(deps, authentication);
    if (revoked) logGatewayRejection(ctx, runId, 401, "capability-invalid");
    else logGatewayRejection(ctx, runId, 409, "skill-unavailable");
    return new BoundSkillAttemptRefused(error, revoked);
  };
  return {
    protectRequest: (request): GatewayCallRequest => {
      let guarded: GatewayCallRequest;
      try {
        guarded = protectMarkdownSkillRequest(
          request,
          deps.store.markdownSkills,
          messageId,
          authority,
        );
      } catch (error) {
        throw refused(error);
      }
      const admit = guarded.attemptAdmission;
      if (admit === undefined) return guarded;
      return {
        ...guarded,
        attemptAdmission: (input): ReturnType<typeof admit> => {
          try {
            return admit(input);
          } catch (error) {
            throw refused(error);
          }
        },
      };
    },
  };
}

/**
 * An attempt the bound skill's own check refused (#4025 AC5): the turn's revision was deleted or
 * failed its integrity check, or the run's capability is no longer current. The turn is final, as
 * the same refusal before the first attempt is: a runtime retry would be refused again.
 */
class BoundSkillAttemptRefused extends Error {
  public constructor(
    cause: unknown,
    public readonly capabilityRevoked: boolean,
  ) {
    super("The skill selected for this coding task is no longer available.", { cause });
    this.name = "BoundSkillAttemptRefused";
  }
}

function skillSelectionChanged(ctx: RouteContext): RouteResult {
  return {
    status: 409,
    body: errorBody(
      "SKILL_SELECTION_CHANGED",
      "The skill selected for this coding task is no longer available.",
      ctx.correlationId,
    ),
  };
}

/**
 * The private Markdown skill the run's task turn was bound to when the run began (#4025, #3897
 * review): Coding History stores the task intent as the conversation's user message, which takes
 * the conversation's skill selection of that moment as its immutable turn binding. The binding is
 * resolved again for every dispatch, as Chat does for every attempt: a replaced skill keeps its
 * bound revision, and a deleted one is unavailable, so it never keeps flowing silently.
 */
function boundRunSkill(ctx: RouteContext, deps: UiHandlerDeps, runId: string): BoundRunSkill {
  const messageId = deps.store.codingHistory?.intentMessageId(runId);
  if (messageId === undefined) return { kind: "none" };
  try {
    const skill = deps.store.markdownSkills.forTurn(messageId);
    return skill === undefined ? { kind: "none" } : { kind: "bound", skill, messageId };
  } catch {
    // The store refuses a deleted skill or a failed integrity check (409/500): the dispatch is
    // refused with that closed reason instead of being sent without the selected method.
    logGatewayRejection(ctx, runId, 409, "skill-unavailable");
    return { kind: "unavailable" };
  }
}

/** The skill's instructions lead the request's first user message, the task turn of the run. */
function withSkillInstructions(
  parsed: CodingSidecarGatewayChatCompletionRequest,
  skill: MarkdownSkillDocument,
): CodingSidecarGatewayChatCompletionRequest {
  const instructions = renderMarkdownSkillInstructions(skill);
  const index = parsed.messages.findIndex((message) => message.role === "user");
  if (index < 0) {
    const leading = parsed.messages.findIndex((message) => message.role !== "system");
    const at = leading < 0 ? parsed.messages.length : leading;
    const messages = [...parsed.messages];
    messages.splice(at, 0, { role: "user", content: instructions });
    return { ...parsed, messages };
  }
  return {
    ...parsed,
    messages: parsed.messages.map((message, position) =>
      position === index ? withLeadingText(message, instructions) : message,
    ),
  };
}

function withLeadingText(
  message: CodingSidecarGatewayChatMessage,
  text: string,
): CodingSidecarGatewayChatMessage {
  const { contentParts } = message;
  return {
    ...message,
    content: text + message.content,
    ...(contentParts === undefined
      ? {}
      : { contentParts: [{ type: "text" as const, text }, ...contentParts] }),
  };
}

/**
 * Attaches the run's bound skill to a productive dispatch and admits the request again with it, so
 * the estimate, the prompt bound and the output allowance all count the skill like any other
 * prompt content (#3897 review: no unbudgeted text). Readiness challenges were answered before.
 */
function withBoundRunSkill(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  resolved: AvailableGatewayProfile,
  authentication: AuthenticatedGatewayRequest,
  validated: ValidatedChatRequest,
): RouteResult | ProductiveChatRequest {
  const bound = boundRunSkill(ctx, deps, authentication.runId);
  if (bound.kind === "none") return validated;
  if (bound.kind === "unavailable") {
    const refusal = skillSelectionChanged(ctx);
    reportGatewayTurnRejection(ctx, deps, authentication.runId, refusal);
    return refusal;
  }
  const parsed = withSkillInstructions(validated.parsed, bound.skill);
  const estimatedPromptTokens = promptTokenEstimate(parsed, resolved);
  const validationError = validationErrorForChatRequest(
    parsed,
    resolved.result.modelAlias,
    resolved.result.runMetadata,
    authentication.runtimeAuthenticated,
    estimatedPromptTokens,
    gatewayReadinessRegistry(deps)?.toolProfile ?? "direct",
    // The first validation admitted a model other than the run alias only as a routed agent model.
    validated.parsed.model !== OPENCODE_RUNTIME_MODEL_ALIAS,
  );
  if (validationError !== undefined) {
    logChatRequestRejection(ctx, deps, authentication.runId, validationError, {
      parsed,
      bounds: resolved.result.runMetadata,
      estimatedPromptTokens,
    });
    return validationError;
  }
  logSkillAttached(ctx, authentication.runId, bound.skill, estimatedPromptTokens);
  return { parsed, estimatedPromptTokens, resolved, skillTurnMessageId: bound.messageId };
}

function logSkillAttached(
  ctx: RouteContext,
  runId: string,
  skill: MarkdownSkillDocument,
  estimatedPromptTokens: number,
): void {
  getServerLogger().info(
    activityLogEvent(
      CODING_SIDECAR_GATEWAY_SKILL_ATTACHED_OPERATION,
      { correlationId: correlationIdOrUnknown(ctx.correlationId), parentCorrelationId: runId },
      {
        runId,
        skillRevision: skill.revision,
        skillDigest: skill.digest,
        skillByteCount: skill.byteCount,
        estimatedPromptTokens,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

// #3591 (1.1.7): the run's output reserve (8k for an undeclared limit) is a reserve against the
// whole window, and `maxPromptTokens` IS that whole window. A prompt close to the window would
// leave the provider a request larger than its window, so the allowance actually sent is what
// remains after the prompt and the safety margin — and the least allowance that still lets the
// model answer (and report an exhausted budget instead of failing silently) is reserved at
// admission, never added on top of a prompt that already fills the window.
export const MINIMUM_ADMITTED_OUTPUT_TOKENS = 512;

type OutputBounds = Pick<
  CodingWorkbenchSidecarGatewayRunMetadata,
  "maxPromptTokens" | "maxOutputTokens" | "inputTokenLimit"
>;

// What a prompt must leave free of `maxPromptTokens`: the window's safety margin plus the minimum
// allowance (or the whole reserve, when that is smaller).
function reservedWindowTokens(bounds: OutputBounds): number {
  return (
    safetyMarginTokensFor(bounds.maxPromptTokens, bounds.maxOutputTokens) +
    Math.min(MINIMUM_ADMITTED_OUTPUT_TOKENS, bounds.maxOutputTokens)
  );
}

// Review of #3591 (P1): admission used to check the prompt against `maxPromptTokens` alone while
// the allowance floored at 512, so a prompt just under the window was sent WITH 512 output tokens
// — past the window the probe had proven, and the provider refused the turn. The prompt must
// leave the margin and the minimum allowance free, or the turn is refused before any call.
export function admissiblePromptTokens(bounds: OutputBounds): number {
  return Math.min(
    bounds.maxPromptTokens - reservedWindowTokens(bounds),
    bounds.inputTokenLimit ?? Number.POSITIVE_INFINITY,
  );
}

// The allowance an ADMITTED turn sends: the run's reserve, shrunk to what the prompt leaves after
// the safety margin. Admission (`admissiblePromptTokens`) guarantees at least the minimum.
export function admittedOutputTokens(bounds: OutputBounds, estimatedPromptTokens: number): number {
  const remaining =
    bounds.maxPromptTokens -
    estimatedPromptTokens -
    safetyMarginTokensFor(bounds.maxPromptTokens, bounds.maxOutputTokens);
  return Math.min(bounds.maxOutputTokens, remaining);
}

function logValidatedRequestBounds(
  ctx: RouteContext,
  runId: string,
  request: CodingSidecarGatewayChatCompletionRequest,
  bounds: CodingWorkbenchSidecarGatewayRunMetadata,
  estimatedPromptTokens: number,
): void {
  getServerLogger().info(
    activityLogEvent(
      CODING_SIDECAR_GATEWAY_REQUEST_VALIDATED_OPERATION,
      {
        correlationId: correlationIdOrUnknown(ctx.correlationId),
        parentCorrelationId: runId,
      },
      {
        runId,
        maxRequestBytes: bounds.maxRequestBytes,
        maxPromptTokens: bounds.maxPromptTokens,
        ...declaredInputBound(bounds),
        ...(bounds.inputTokenLimit === undefined
          ? {}
          : { admissiblePromptTokens: admissiblePromptTokens(bounds) }),
        estimatedPromptTokens,
        ...promptEstimateSourceEvidence(request),
        maxOutputTokens: admittedOutputTokens(bounds, estimatedPromptTokens),
        inputMessageCount: request.messages.length,
        offeredToolCount: request.tools?.length ?? 0,
        droppedReasoningMessageCount: request.droppedReasoningMessageCount,
        ...modelMistakeEvidence(request),
        toolCallTextMessageCount: countToolCallTextMessages(request.messages),
        reasoningContinuationMessages: request.messages.filter(
          (message) => message.reasoningContent !== undefined,
        ).length,
        reasoningContinuationBytes: request.messages.reduce(
          (bytes, message) => bytes + Buffer.byteLength(message.reasoningContent ?? "", "utf8"),
          0,
        ),
        ...imageCountEvidence(request),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function modelMistakeEvidence(request: CodingSidecarGatewayChatCompletionRequest): {
  readonly correctedToolCallCount?: number;
  readonly mistakenToolRoundCount?: number;
} {
  const { correctedToolCallCount, mistakenToolRoundCount } = request;
  return {
    ...(correctedToolCallCount === undefined ? {} : { correctedToolCallCount }),
    ...(mistakenToolRoundCount === undefined ? {} : { mistakenToolRoundCount }),
  };
}

function imageCountEvidence(request: CodingSidecarGatewayChatCompletionRequest): {
  readonly imageCount?: number;
  readonly documentCount?: number;
} {
  const imageCount = countImageContentParts(request.messages);
  const documentCount = countDocumentContentParts(request.messages);
  return {
    ...(imageCount === 0 ? {} : { imageCount }),
    ...(documentCount === 0 ? {} : { documentCount }),
  };
}

function executeBudgetedGatewayChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  binding: PinnedGatewayBinding,
  parsed: CodingSidecarGatewayChatCompletionRequest,
  authentication: AuthenticatedGatewayRequest,
  estimatedPromptTokens: number,
  profile: {
    readonly modelAlias: string;
    readonly reportRunProgress: boolean;
    readonly maxOutputTokens: number;
    readonly upstreamStreamingSupported: boolean;
    readonly protectRequest?: GatewayChatDelivery["protectRequest"];
    readonly pause?: GatewayCallPause | undefined;
  },
): Promise<RouteResult | typeof STREAMING> {
  const promptTokenReservation = admitGatewayModelCall(
    deps,
    authentication.capability,
    authentication.runId,
    estimatedPromptTokens,
    conversationOf(parsed),
    routePromptEstimateOf(parsed)?.mark,
  );
  if (promptTokenReservation === undefined) {
    const answer = forbiddenGatewayRequest();
    logGatewayRejection(ctx, authentication.runId, answer.status, "runtime-model-call-denied");
    reportGatewayTurnRejection(ctx, deps, authentication.runId, answer);
    return Promise.resolve(answer);
  }
  return executeGatewayChat(ctx, deps, binding, parsed, authentication.runId, {
    ...profile,
    promptTokenReservation,
    toolBinding: gatewayToolBinding(gatewayReadinessRegistry(deps), authentication),
    // The native profile (#3897) forwards OpenCode's own tool definitions: the mapped handler
    // coverage neither applies nor is advertised, and its availability line would name `keiko_*`
    // tools the run never offers (#3897 lab, T7). `gateway.tool-catalog.projected` records the
    // native contract instead.
    toolCatalogCoverage:
      gatewayReadinessRegistry(deps)?.toolProfile === "native"
        ? undefined
        : resolveToolCatalogHandlerCoverage(deps, authentication.runId, ctx.correlationId),
    offerLifetimeMs: opencodeGatewayOfferLifetimeMs(
      codingSidecarGatewayTurnDeadlineMs(
        binding.config,
        profile.modelAlias,
        profile.maxOutputTokens,
      ),
    ),
  });
}

function fixedReadinessResponse(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  modelId: string,
  stream: boolean,
  content: string = OPENCODE_RUNTIME_READINESS_REPLY,
  toolCalls: readonly NormalizedToolCall[] = [],
): RouteResult | typeof STREAMING {
  const response: NormalizedResponse = {
    modelId,
    content,
    finishReason: toolCalls.length === 0 ? "stop" : "tool_calls",
    toolCalls,
    structuredOutput: null,
    usage: {
      requestId: "opencode-readiness",
      promptTokens: 0,
      completionTokens: 0,
      latencyMs: 0,
      costClass: "low",
    },
  };
  return stream
    ? bufferedOpenAiStream(ctx, deps, modelId, response)
    : openAiResponse(modelId, response);
}
