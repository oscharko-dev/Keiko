import { noteReasoningRejection } from "./reasoning-fold.js";
import type { GatewayCallRequest } from "./gateway.js";
import { abortError, requestSignal } from "./caller-abort.js";
import { physicalSendRequest, SendHeldError } from "./gateway-physical-send.js";
import type { ContentRedactionPolicy } from "@oscharko-dev/keiko-contracts";
import {
  callerAdmittedRequest,
  observeTransportFailure,
  onceCallerReservation,
  settleCallerAttempt,
  settleFailedCallerAttempt,
  CallerAttemptAdmissionError,
  transportAttemptAdmission,
  type TransportAttemptRequest,
} from "./gateway-attempt-admission.js";
// Zero-dependency OpenAI-compatible HTTP adapter built on globalThis.fetch and
// AbortSignal. fetch, clock, request-id, and cost class are injected so tests run
// with no network I/O and no real time. The raw provider body is never echoed into
// an error; only a redacted, status-level summary is surfaced.

import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  AuthenticationError,
  CallerDeadlineError,
  CancelledError,
  ContextOverflowError,
  ERROR_CODES,
  GatewayEgressError,
  GatewayError,
  MalformedToolCallError,
  ModelRefusalError,
  ProviderEmptyAnswerError,
  ProviderError,
  ProviderOutputExhaustedError,
  ProviderResponseInvalidError,
  RateLimitError,
  TimeoutError,
  TransportError,
  type GatewayEgressErrorCode,
  type PartialStreamUsage,
  type ProviderReportedUsage,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  apiKeyHeaderValue,
  DEFAULT_API_KEY_HEADER_NAME,
  MAX_TIMER_DELAY_MS,
  trimTrailingAzureOpenAiSegment,
  trimTrailingSlash,
} from "./config.js";
import {
  gatewayFetch,
  GatewayResponseBodyValidationError,
  MAX_RESPONSE_BYTES,
  OutboundHttpEgressError,
  readJsonCapped,
  readSseStream,
  SseIdleTimeoutError,
  type OutboundHttpEgressErrorCode,
} from "./http.js";
import {
  createGatewayToolCatalogBridge,
  GatewayToolCatalogError,
  retainMeasuredCatalogFailureUsage,
  type GatewayToolCatalogBridge,
} from "./toolCatalogBridge.js";
import { retainHandBack } from "./toolCallHandBack.js";
import {
  bindNormalizedToolCalls,
  carriedReasoning,
  normalizeChatResponse,
  normalizeForHandBack,
  normalizedFinishReason,
  normalizedTokenUsage,
  partialUsageFromAnswer,
  reasoningOfChatPayload,
  reasoningText,
  reportedCount,
  reportedPartialTokenUsage,
  textFromContent,
} from "./normalize.js";
import {
  distinctiveSecrets,
  redact,
  redactContent,
  redactSecretLiterals,
} from "@oscharko-dev/keiko-security";
import {
  CODE_REDACTION_REVISION,
  createStreamingRedactor,
} from "@oscharko-dev/keiko-security/redaction";
import { assertValidGatewaySamplingParameters } from "./types.js";
import {
  OTHER_OUTPUT_TOKEN_FIELD,
  providerOutputTokenLimit,
  rejectsOutputTokenField,
  rejectsReasoningEffortParameter,
  rejectsSamplingField,
  requiresNoReasoningWithTools,
  SAMPLING_FIELDS,
  type OutputTokenField,
  type SamplingField,
} from "./output-token-limit.js";
import {
  countGatewayPromptTokens,
  openAiCompatiblePromptMessage,
  openAiCompatiblePromptTools,
  type OpenAiCompatiblePromptMessage,
} from "./prompt-token-accounting.js";
import {
  activityLogErrorKind,
  logCorrelationId,
  logEndpointHost,
  logLevelEnabled,
  logModelId,
  logTimer,
  resolveLogSink,
  withCorrelationId,
  type ModelGatewayLogContext,
  type ModelGatewayLogSink,
} from "./observability.js";
import type {
  CostClass,
  FinishReason,
  GatewayRequest,
  GatewayStreamChunk,
  ModelProviderConfig,
  ModelReasoningEffort,
  NormalizedResponse,
  NormalizedToolCall,
  ProviderAdapter,
  StreamReadBounds,
  ToolDefinition,
} from "./types.js";

// #3640: "none" is a WIRE-only value — the override reasoningEffortField applies once tools are
// attached to a GPT-5.6 deployment. It is never added to the product-wide, user-selectable
// ModelReasoningEffort union (packages/keiko-contracts): the provider's requirement is a hard
// constraint whenever tools are present, not a preference to expose in the Coding Workbench's
// reasoning-effort picker.
type DispatchedReasoningEffort = "none" | ModelReasoningEffort;

const PROVIDER_EMPTY_ASSISTANT_STATUS = 200;

const CHAT_REQUEST_DISPATCH_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.request.dispatch",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "openai-adapter.logChatDispatch",
  fields: {
    endpointDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    modelId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
    messageCount: { type: "integer", dataClass: "count", required: true },
    bodyBytes: { type: "integer", dataClass: "count", required: true },
    timeoutMs: { type: "number", dataClass: "duration", required: true },
    stream: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    streamUsageRequested: {
      type: "boolean",
      dataClass: "closed-enum",
      required: false,
    },
    contentRedactionEnabled: { type: "boolean", dataClass: "closed-enum", required: false },
    // Historical chat.request.dispatch lines predate this diagnostic; old bundles remain readable.
    toolCount: { type: "integer", dataClass: "count", required: false },
    readBudgetMs: { type: "number", dataClass: "duration", required: false },
    // #3591: the output-token budget actually sent on the wire (as `max_tokens` or
    // `max_completion_tokens`, per providerOutputTokenLimit) — absent when the request declared
    // none, in which case the provider's own default governs. Lets an operator tell "the model
    // spent a small budget on reasoning" (finish_reason "length", ProviderOutputExhaustedError)
    // apart from "no budget was ever declared".
    maxOutputTokens: { type: "integer", dataClass: "count", required: false },
    // #3640: the reasoning effort actually placed on the wire — absent when the request declared
    // none and no override applied. "none" can only ever appear here as the tool-calling override
    // (reasoningEffortField): it is not a selectable value anywhere the operator chooses one, so an
    // operator reading this line can tell "the provider's own tool-calling requirement replaced the
    // selected effort" apart from every value the product actually offers a Coding Workbench turn.
    reasoningEffort: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["none", "minimal", "low", "medium", "high", "xhigh"],
    },
    // Sampling fields left out because the deployment refused them before; absent when none.
    omittedSamplingFieldCount: { type: "integer", dataClass: "count", required: false },
    // What became of a preference the server only asked for (`reasoningPreference`): `sent`;
    // `held-back` ("low" neither listed by the capability nor for a deployment seen reasoning yet);
    // `omitted` (the provider rejected the value); `overridden` (an explicit effort or the
    // tool-calling rule decided). Absent when the request preferred nothing.
    reasoningPreference: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["sent", "held-back", "omitted", "overridden"],
    },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-chat-provider-call"],
  proofIds: ["chat.request.dispatch.emitted-line"],
  releaseImpact: "patch",
});

const CHAT_REQUEST_COMPATIBILITY_RETRY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.request.compatibility-retry",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "openai-adapter.dispatchCompatibleStream",
  fields: {
    endpointDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    modelId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
    // The field the retry left out: the optional stream fields, or the output-token field the
    // deployment rejected in favour of the other one (#3639), or the preferred-off reasoning effort,
    // or a sampling field the deployment does not support.
    omittedField: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "stream_options",
        "stream",
        "max_tokens",
        "max_completion_tokens",
        "reasoning_effort",
        "temperature",
        "top_p",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-chat-provider-call"],
  proofIds: ["chat.request.compatibility-retry.emitted-line"],
  releaseImpact: "patch",
});

// A provider config object already carries the credential identity. Weak keys keep the memo scoped
// to that config without deriving, storing, or logging any digest of its secret material.
type ChatCompatibilityMode = "omit-usage" | "whole-body";
interface ChatCompatibilityMemo {
  readonly mode: ChatCompatibilityMode;
  readonly expiresAt: number;
}

let chatCompatibilityEndpoints = new WeakMap<object, Map<string, ChatCompatibilityMemo>>();

// Codex review #16: the stream shape one logical call was told by name to drop. Recorded before
// the corrected request is sent, so an outage retry of the same call (after a 503 or a reset before
// headers) never sends the rejected shape again; the endpoint memo still keeps only an accepted one.
const callChatCompatibility = new WeakMap<object, ChatCompatibilityMode>();

// #3639: the output-token field a deployment turned out to accept when its name led to the other
// one (a GPT-5 deployment named "prod-chat" gets max_tokens by default and rejects it). Scoped and
// bounded like the stream memo; an operator's explicit outputTokenParameter always wins.
// The field one logical call switched to after the provider refused the other by name; keyed by
// the call's compatibility scope (one per gateway call), else its request object, which every
// compatibility and outage retry of that call shares.
const callOutputTokenFields = new WeakMap<object, OutputTokenField>();

let outputTokenFieldEndpoints = new WeakMap<object, Map<string, OutputTokenField>>();

function rememberedOutputTokenField(scope: object, url: string): OutputTokenField | undefined {
  return outputTokenFieldEndpoints.get(scope)?.get(url);
}

function rememberOutputTokenField(scope: object, url: string, field: OutputTokenField): void {
  const endpoints = outputTokenFieldEndpoints.get(scope) ?? new Map<string, OutputTokenField>();
  endpoints.delete(url);
  if (endpoints.size >= MAX_STRICT_STREAM_OPTIONS_ENDPOINTS) {
    const oldest = endpoints.keys().next().value;
    if (oldest !== undefined) endpoints.delete(oldest);
  }
  endpoints.set(url, field);
  outputTokenFieldEndpoints.set(scope, endpoints);
}

// The output-token field this request sends, if it sends one at all.
function sentOutputTokenField(
  request: ProviderGatewayRequest,
  config: ModelProviderConfig,
): OutputTokenField | undefined {
  const limit = providerOutputTokenLimit(request.maxOutputTokens, config);
  if ("max_completion_tokens" in limit) return "max_completion_tokens";
  return "max_tokens" in limit ? "max_tokens" : undefined;
}

// The config one dispatch sends with, pinned to the output-token field the fallback chose.
function withOutputTokenField(
  config: ModelProviderConfig,
  field: OutputTokenField | undefined,
): ModelProviderConfig {
  return field === undefined ? config : { ...config, outputTokenParameter: field };
}

type OutputTokenSend = (field: OutputTokenField | undefined) => Promise<DispatchedResponse>;
const MAX_STRICT_STREAM_OPTIONS_ENDPOINTS = 256;
const STRICT_STREAM_OPTIONS_REPROBE_MS = 15 * 60_000;

function chatCompatibilityMode(
  scope: object,
  url: string,
  now: () => number,
): ChatCompatibilityMode | undefined {
  const endpoints = chatCompatibilityEndpoints.get(scope);
  const memo = endpoints?.get(url);
  if (memo === undefined) return undefined;
  if (memo.expiresAt > now()) return memo.mode;
  endpoints?.delete(url);
  return undefined;
}

function rememberChatCompatibility(
  scope: object,
  url: string,
  mode: ChatCompatibilityMode,
  now: number,
): void {
  let endpoints = chatCompatibilityEndpoints.get(scope);
  if (endpoints === undefined) {
    endpoints = new Map<string, ChatCompatibilityMemo>();
    chatCompatibilityEndpoints.set(scope, endpoints);
  }
  if (endpoints.has(url)) endpoints.delete(url);
  if (endpoints.size >= MAX_STRICT_STREAM_OPTIONS_ENDPOINTS) {
    const oldest = endpoints.keys().next().value;
    if (oldest !== undefined) endpoints.delete(oldest);
  }
  endpoints.set(url, { mode, expiresAt: now + STRICT_STREAM_OPTIONS_REPROBE_MS });
}

// Deployments that rejected the `reasoning_effort` a request only preferred (reasoningPreference),
// keyed by endpoint URL, model id (one gateway URL serves many models) and the preferred wire value
// (a model that rejects "none" may accept "low"); later requests omit it. Scoped and bounded like
// the memos above, and set only once a retry was accepted.
let reasoningOmittedEndpoints = new WeakMap<object, Set<string>>();

// Deployments seen reasoning: an answer that reported reasoning tokens or returned reasoning text
// (#4844). A "low" preference is sent only to them and to a model whose capability lists "low", so it
// never switches reasoning on for an undeclared model that answers without it by default. Learned from
// the provider's own answers, never from a list of model names; keyed and bounded like the memos
// above.
let reasoningObservedEndpoints = new WeakMap<object, Set<string>>();

// What one logical call settled about its reasoning, keyed like the other per-call memos (the call
// scope, else the request object).
interface ReasoningCallState {
  // Decided at the first send and kept for the whole call (#4844): a concurrent answer or rejection
  // that changes the shared memos never changes what this call's retries send. A rejection of the
  // call's own preference turns it to "omitted".
  preference?: "sent" | "held-back" | "omitted";
  // Whether the last request body of the call carried a reasoning level, noted at send time.
  carriedLevel: boolean;
}
const reasoningCalls = new WeakMap<object, ReasoningCallState>();

// Deployments that refused a sampling field (a GPT-5 class model takes no `temperature: 0`), keyed by
// endpoint URL, model id, reasoning level sent (some models refuse the field only while they reason)
// and field.
let samplingOmittedEndpoints = new WeakMap<object, Set<string>>();

function samplingMemoKey(
  url: string,
  config: ModelProviderConfig,
  request: ProviderGatewayRequest,
  field: SamplingField,
): string {
  const effort = reasoningEffortField(request, config).reasoning_effort ?? "default";
  return memoKey(url, config.modelId, effort, field);
}

function sentSamplingFields(request: GatewayRequest): readonly SamplingField[] {
  return SAMPLING_FIELDS.filter(
    (field) => (field === "temperature" ? request.temperature : request.topP) !== undefined,
  );
}

// One encoding for every composite memo key: no part can run into the next, whatever it contains.
function memoKey(...parts: readonly string[]): string {
  return JSON.stringify(parts);
}

function reasoningEndpointKey(url: string, modelId: string): string {
  return memoKey(url, modelId);
}

function reasoningMemoKey(url: string, modelId: string, preference: ReasoningPreference): string {
  return memoKey(url, modelId, preference);
}

function reasoningOmitted(scope: object, key: string): boolean {
  return reasoningOmittedEndpoints.get(scope)?.has(key) === true;
}

function rememberBounded(memo: WeakMap<object, Set<string>>, scope: object, key: string): void {
  const endpoints = memo.get(scope) ?? new Set<string>();
  endpoints.delete(key);
  if (endpoints.size >= MAX_STRICT_STREAM_OPTIONS_ENDPOINTS) {
    const oldest = endpoints.values().next().value;
    if (oldest !== undefined) endpoints.delete(oldest);
  }
  endpoints.add(key);
  memo.set(scope, endpoints);
}

function rememberReasoningOmitted(scope: object, key: string): void {
  rememberBounded(reasoningOmittedEndpoints, scope, key);
}

function reasoningObserved(scope: object, key: string): boolean {
  return reasoningObservedEndpoints.get(scope)?.has(key) === true;
}

// Whether an answer shows the model reasoned: the provider's own reasoning-token count, or
// reasoning text it returned beside the answer.
function answerShowsReasoning(
  reasoningTokens: number | undefined,
  reasoningBytes: number,
): boolean {
  return (reasoningTokens ?? 0) > 0 || reasoningBytes > 0;
}

function forgetReasoningOmitted(scope: object, key: string): void {
  reasoningOmittedEndpoints.get(scope)?.delete(key);
}

export function resetChatCompatibilityMemoForTests(): void {
  samplingOmittedEndpoints = new WeakMap<object, Set<string>>();
  reasoningOmittedEndpoints = new WeakMap<object, Set<string>>();
  reasoningObservedEndpoints = new WeakMap<object, Set<string>>();
  chatCompatibilityEndpoints = new WeakMap<object, Map<string, ChatCompatibilityMemo>>();
  outputTokenFieldEndpoints = new WeakMap<object, Map<string, OutputTokenField>>();
}

const CHAT_RESPONSE_STREAMED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.response.streamed",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "openai-adapter.logStreamRead",
  fields: {
    modelId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "whole-body", "stalled", "failed"],
    },
    dataEvents: { type: "integer", dataClass: "count", required: true },
    firstDataMs: { type: "number", dataClass: "duration", required: false },
    maxGapMs: { type: "number", dataClass: "duration", required: true },
    silenceMs: { type: "number", dataClass: "duration", required: true },
    readBudgetMs: { type: "number", dataClass: "duration", required: false },
    silentForMs: { type: "number", dataClass: "duration", required: false },
    // #3591: true only when this read failed on a ProviderOutputExhaustedError — an HTTP 200
    // answer that spent its whole output budget on reasoning before any content — false on every
    // other outcome, including a genuine success. `required: false` (PR #3602 review): a record
    // written before this field existed (1.1.6) lacks it, and a missing REQUIRED field reads as an
    // incomplete record to the analyzer, which this one is not.
    outputExhausted: {
      type: "boolean",
      dataClass: "closed-enum",
      required: false,
    },
    // #3878: how much model reasoning (`reasoning_content`) the read carried: the provider events
    // that held some and its UTF-8 size. Counts only — the reasoning is a body and never enters the
    // log. `required: false`: records written before this field existed lack both.
    reasoningEvents: { type: "integer", dataClass: "count", required: false },
    reasoningBytes: { type: "integer", dataClass: "count", required: false },
    // O-11: the usage the PROVIDER reported for this read (the final `include_usage` chunk, or a
    // whole body's `usage`): its completion tokens and the reasoning share of them. Absent, never 0,
    // when the provider sent none, so "it generated output that never arrived" is told apart from
    // "it generated nothing". Counts only.
    providerCompletionTokens: { type: "integer", dataClass: "count", required: false },
    providerReasoningTokens: { type: "integer", dataClass: "count", required: false },
    // O-11: on a read that failed because the answer ended without text or a tool call, what the
    // provider's own usage says about it: `provider-reported-output` (completion tokens above zero),
    // `no-provider-output` (zero) or `usage-unavailable` (it sent no usage).
    emptyAnswerEvidence: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["provider-reported-output", "no-provider-output", "usage-unavailable"],
    },
    // Streamed tool-call fragments placed by array position because they carried no numeric
    // `index`, and fragments dropped as unplaceable. Counts only; absent on records written before.
    toolCallFragmentsPositional: { type: "integer", dataClass: "count", required: false },
    toolCallFragmentsDropped: { type: "integer", dataClass: "count", required: false },
    codeRedactionRevision: { type: "integer", dataClass: "count", required: false },
    streamCodeRegions: { type: "integer", dataClass: "count", required: false },
    streamCodeDepthRefusals: { type: "integer", dataClass: "count", required: false },
    streamCodeSizeRefusals: { type: "integer", dataClass: "count", required: false },
    streamCodeSyntaxRefusals: { type: "integer", dataClass: "count", required: false },
    redactionMaxPendingChars: { type: "integer", dataClass: "count", required: false },
    redactionPendingChars: { type: "integer", dataClass: "count", required: false },
    redactionPublishedBlocks: { type: "integer", dataClass: "count", required: false },
  },
  diagnosticWhen: [
    { field: "outcome", values: ["stalled", "failed"] },
    { field: "outputExhausted", values: [true] },
    { field: "toolCallFragmentsDropped", positive: true },
  ],
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-stream-read"],
  proofIds: ["chat.response.streamed.emitted-line"],
  releaseImpact: "patch",
});

// #4009: the arguments of a governed changeset edit lost a configured provider secret before
// reaching the tool. They are otherwise passed byte for byte, so this is the only change the gateway
// makes to them; a positive count is a diagnostic fact (an `oldString` it touched cannot match).
const TOOL_ARGUMENTS_REDACTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.tool-arguments.redacted",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "openai-adapter.logToolArgumentsRedacted",
  fields: {
    modelId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
    toolCallCount: { type: "integer", dataClass: "count", required: true },
    redactedStringCount: { type: "integer", dataClass: "count", required: true },
  },
  diagnosticWhen: [{ field: "redactedStringCount", positive: true }],
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-tool-arguments"],
  proofIds: ["gateway.tool-arguments.redacted.emitted-line"],
  releaseImpact: "patch",
});
const GATEWAY_EGRESS_CODES: Record<OutboundHttpEgressErrorCode, GatewayEgressErrorCode> = {
  PROXY_UNREACHABLE: ERROR_CODES.PROXY_UNREACHABLE,
  PROXY_AUTH_REQUIRED: ERROR_CODES.PROXY_AUTH_REQUIRED,
  PROXY_EGRESS_FAILED: ERROR_CODES.PROXY_EGRESS_FAILED,
  PROXY_BLOCKED_BY_POLICY: ERROR_CODES.PROXY_BLOCKED_BY_POLICY,
  TLS_CA_FAILURE: ERROR_CODES.TLS_CA_FAILURE,
};

const GATEWAY_EGRESS_MESSAGES: Record<OutboundHttpEgressErrorCode, string> = {
  PROXY_UNREACHABLE: "configured proxy is unreachable",
  PROXY_AUTH_REQUIRED: "configured proxy requires authentication",
  PROXY_EGRESS_FAILED: "configured proxy failed outbound egress",
  PROXY_BLOCKED_BY_POLICY: "configured proxy blocked outbound egress",
  TLS_CA_FAILURE: "TLS certificate verification failed for outbound egress",
};

export interface AdapterDeps {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly requestId: string;
  readonly costClass: CostClass;
  /** Stable, credential-scoped provider identity before per-call timeout copies are made. */
  readonly compatibilityMemoScope?: object | undefined;
  /** The reasoning levels the routed model's capability lists; a preferred "low" among them is sent. */
  readonly declaredReasoningEfforts?: readonly ModelReasoningEffort[] | undefined;
  /**
   * One gateway call's own scope, shared by every attempt of that call (its outage retries too):
   * a request-shape correction the call proved (the output-token field the provider named as
   * unsupported) holds for the rest of the call, never for another call. Absent, the scope is the
   * request object of one attempt.
   */
  readonly compatibilityCallScope?: object | undefined;
  readonly now?: (() => number) | undefined;
  /**
   * The clock a tool offer's lifetime is read on: the gateway call's own, which leaves out the time
   * a caller held the call's sends (#4698 review). Absent, `now`. A held call has no second offer
   * deadline on purpose: the run's fixed wall-clock envelope, pause included, is the one bound on
   * how long a held call may last (owner decision 2026-12-14).
   */
  readonly catalogNow?: (() => number) | undefined;
  // Activity-log sink (ADR-0019: a local port, see `observability.ts`). Unset means no-op.
  readonly log?: ModelGatewayLogSink | undefined;
  // The enclosing operation's correlation id, stamped on every line this adapter produces —
  // including the transport lines, since the sink handed to `gatewayFetch` is already bound to
  // it. An unwired caller receives the contract's sanctioned unknown-correlation marker.
  readonly logContext?: ModelGatewayLogContext | undefined;
}

// THE ATTEMPT LINE for a chat completion, mirroring `EmbeddingDispatchFields` /
// `openai-embedding-adapter.ts`'s `logDispatch` field-for-field: written before the socket work
// starts, so a hung provider call leaves the same evidence the embedding ladder does instead of
// the silence `http.gateway.fetch.*` alone cannot fill for a real chat call (AdapterDeps carried
// no sink at all before this change).
interface ChatDispatchFields {
  readonly endpointDigest: string;
  readonly modelId: string;
  readonly messageCount: number;
  // UTF-8 BYTES on the wire, not `String.length`'s UTF-16 code units — see the identical note on
  // `EmbeddingDispatchFields`.
  readonly bodyBytes: number;
  // A read with bounds (ADR-0003): `timeoutMs` is then the bound on its start (the silence bound of
  // a streamed read, the budget of a buffered one), `readBudgetMs` its budget.
  readonly timeoutMs: number;
  readonly stream: boolean;
  readonly contentRedactionEnabled: boolean;
  readonly streamUsageRequested?: boolean;
  readonly toolCount: number;
  readonly readBudgetMs?: number;
  // #3591: the output-token budget actually sent, so a spent-on-reasoning failure
  // (ProviderOutputExhaustedError) can be told apart from "no budget was ever declared".
  readonly maxOutputTokens?: number;
  // #3640: the reasoning effort actually sent, once reasoningEffortField's tool-calling override
  // is applied — never simply request.reasoningEffort, which can silently disagree with the wire.
  readonly reasoningEffort?: DispatchedReasoningEffort;
  // Sampling fields the caller asked for and the deployment had refused, so they were not sent.
  readonly omittedSamplingFieldCount?: number;
  readonly reasoningPreference?: ReasoningPreferenceOutcome;
}

type ReasoningPreferenceOutcome = "sent" | "held-back" | "omitted" | "overridden";

// `info`, not `debug`: a line that only appears once the operator has already reproduced the hang
// under a raised threshold is not evidence of the hang.
//
// Named `logChatDispatch`, deliberately NOT `logDispatch`: `scripts/generate-op-catalog.mjs`'s
// POSITIONAL_OP_HELPERS table matches a call site by function name alone and has an existing
// `{ name: "logDispatch", category: "embedding" }` entry for the embedding module's identically
// shaped helper. Reusing that name here would silently mislabel every op this function emits as
// category "embedding" in the generated catalog instead of "gateway".
function logChatDispatch(log: ModelGatewayLogSink, fields: ChatDispatchFields): void {
  if (!logLevelEnabled(log, "info")) return;
  const correlationId = logCorrelationId(log);
  log.write(
    activityLogEvent(
      CHAT_REQUEST_DISPATCH_OPERATION,
      { level: "info", ...(correlationId === undefined ? {} : { correlationId }) },
      fields,
    ),
  );
}

// The output-token budget actually placed on the wire, whichever of `max_tokens` /
// `max_completion_tokens` `providerOutputTokenLimit` chose for this provider — the single source
// both `buildBody`/`buildStreamBody` and this dispatch line derive from, so the two can never drift
// (#3591).
function dispatchedMaxOutputTokens(
  request: GatewayRequest,
  config: ModelProviderConfig,
): number | undefined {
  const limit = providerOutputTokenLimit(request.maxOutputTokens, config);
  return limit.max_tokens ?? limit.max_completion_tokens;
}

function omittedSamplingField(
  count: number,
): Pick<ChatDispatchFields, "omittedSamplingFieldCount"> {
  return count === 0 ? {} : { omittedSamplingFieldCount: count };
}

function chatDispatchFields(
  shape: LateSendShape,
  request: ProviderGatewayRequest,
  body: string,
): ChatDispatchFields {
  const { url, config, stream, includeUsage, readBounds: bounds } = shape;
  const maxOutputTokens = dispatchedMaxOutputTokens(request, config);
  const reasoningEffort = reasoningEffortField(request, config).reasoning_effort;
  return {
    endpointDigest: sha256Hex(logEndpointHost(url) ?? "invalid-endpoint"),
    modelId: logModelId(config.modelId),
    messageCount: request.messages.length,
    bodyBytes: Buffer.byteLength(body, "utf8"),
    timeoutMs: bounds?.silenceMs ?? config.timeoutMs,
    stream,
    contentRedactionEnabled: contentPolicy(request) === "redact",
    ...(stream ? { streamUsageRequested: includeUsage } : {}),
    toolCount: request.tools?.length ?? 0,
    ...(bounds === undefined ? {} : { readBudgetMs: bounds.budgetMs }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...omittedSamplingField(shape.omittedSampling),
    ...reasoningDispatchFields(shape, reasoningEffort),
  };
}

function reasoningDispatchFields(
  shape: LateSendShape,
  reasoningEffort: DispatchedReasoningEffort | undefined,
): Pick<ChatDispatchFields, "reasoningEffort" | "reasoningPreference"> {
  return {
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(shape.reasoningPreference === undefined
      ? {}
      : { reasoningPreference: shape.reasoningPreference }),
  };
}

function requestAbortError(
  signal: AbortSignal,
  modelId: string,
  secrets: readonly string[],
  phase = "",
): CancelledError | TimeoutError {
  const suffix = phase.length === 0 ? "" : ` ${phase}`;
  return abortError(
    signal,
    {
      timedOut: `request for '${modelId}' timed out${suffix}`,
      cancelled: `request for '${modelId}' cancelled${suffix}`,
    },
    secrets,
  );
}

interface ChatRequestBody {
  readonly model: string;
  readonly messages: readonly OpenAiCompatiblePromptMessage[];
  readonly tools?: unknown;
  readonly response_format?: unknown;
  readonly temperature?: number;
  readonly top_p?: number;
  readonly seed?: number;
  readonly reasoning_effort?: string;
  readonly max_tokens?: number;
  readonly max_completion_tokens?: number;
  readonly stream?: boolean;
  readonly stream_options?: { readonly include_usage: boolean };
}

interface DispatchedResponse {
  readonly reservation?: ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>>;
  readonly response: Response;
  readonly signal: AbortSignal;
  // Clears the timers of the request's deadline; every dispatched request ends with one call.
  readonly dispose: () => void;
}

interface ChatCompatibilityContext {
  readonly request: ProviderGatewayRequest;
  readonly config: ModelProviderConfig;
  readonly secrets: readonly string[];
  readonly bounds: StreamReadBounds | undefined;
  readonly startedAt: number;
  readonly memoScope: object;
  readonly url: string;
}

// A request's deadline. Without read bounds it is the attempt's `timeoutMs` for the whole request,
// as always. With them (ADR-0003) the provider must START its response within `silenceMs` and the
// whole read ends at `budgetMs`, however live: a long generation that keeps producing is no longer
// cut off at `timeoutMs` and generated a second time (coding run 30), and a silent one still ends.
// Both fire a TimeoutError DOMException, which `requestAbortError` maps onto the typed, retryable
// TimeoutError.
interface RequestDeadline {
  readonly signal: AbortSignal;
  readonly responseStarted: () => void;
  readonly dispose: () => void;
}

function noop(): void {
  // A deadline without timers of its own has nothing to settle.
}

function timedAbort(
  ms: number,
  message: string,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController();
  // Past the timer ceiling a timer fires at once and would end the read the moment it starts; no
  // caller's bound may do that (PR #3452 review).
  const timer = setTimeout(
    () => {
      controller.abort(new DOMException(message, "TimeoutError"));
    },
    Math.min(ms, MAX_TIMER_DELAY_MS),
  );
  return {
    signal: controller.signal,
    dispose: (): void => {
      clearTimeout(timer);
    },
  };
}

// The bounds one dispatched request runs under. A buffered (`stream: false`) answer sends nothing,
// headers included, until its generation ends, so only the read budget bounds when it starts; the
// silence bound belongs to a streamed read, whose provider proves it is alive as it goes (PR #3600
// review).
function dispatchedReadBounds(
  stream: boolean,
  bounds: StreamReadBounds | undefined,
): StreamReadBounds | undefined {
  return stream || bounds === undefined
    ? bounds
    : { silenceMs: bounds.budgetMs, budgetMs: bounds.budgetMs };
}

function requestDeadline(
  timeoutMs: number,
  bounds: StreamReadBounds | undefined,
  cancel: AbortSignal | undefined,
): RequestDeadline {
  if (bounds === undefined) {
    return {
      signal: requestSignal([AbortSignal.timeout(timeoutMs)], cancel),
      responseStarted: noop,
      dispose: noop,
    };
  }
  const start = timedAbort(bounds.silenceMs, "the provider did not start its response in time");
  const budget = timedAbort(bounds.budgetMs, "the provider response outlasted its budget");
  return {
    signal: requestSignal([start.signal, budget.signal], cancel),
    responseStarted: start.dispose,
    dispose: (): void => {
      start.dispose();
      budget.dispose();
    },
  };
}

// GEN-AI-GATEWAY-002 (RB-4): honor Azure deployment routing for chat providers instead of silently
// misrouting an Azure-configured provider to the OpenAI-compatible path. Mirrors the voice adapters'
// joinAzureDeploymentUrl. `apiVersion` is guaranteed present for the azure style by config-time
// validation (assertProviderEndpointVersion enforces the biconditional). The OpenAI-compatible
// branch trims a trailing slash, exactly like the sibling adapters — a file/env-authored base URL
// ending in "/" otherwise yields '//chat/completions', which LiteLLM answers with a 404 (LiteLLM
// production audit). The Azure branch additionally strips a base URL's own trailing "/openai"
// segment before appending one (#3643) — see trimTrailingAzureOpenAiSegment.
function chatCompletionsUrl(config: ModelProviderConfig): string {
  if (config.endpointStyle === "azure-openai-deployment") {
    const trimmed = trimTrailingAzureOpenAiSegment(config.baseUrl);
    return `${trimmed}/openai/deployments/${encodeURIComponent(
      config.modelId,
    )}/chat/completions?api-version=${encodeURIComponent(config.apiVersion ?? "")}`;
  }
  return `${trimTrailingSlash(config.baseUrl)}/chat/completions`;
}

// Always returns the array shape: the plain-string case is handled at the call site so this
// helper itself never mixes return types (sonarjs/function-return-type).
type ProviderGatewayRequest = TransportAttemptRequest & {
  readonly tools?: readonly ToolDefinition[] | undefined;
};

function toolsField(tools: readonly ToolDefinition[] | undefined): Pick<ChatRequestBody, "tools"> {
  if (tools === undefined) return {};
  return { tools: openAiCompatiblePromptTools(tools) };
}

function responseFormatField(
  request: ProviderGatewayRequest,
): Pick<ChatRequestBody, "response_format"> {
  const format = request.responseFormat;
  if (format?.type !== "json_schema") return {};
  return {
    response_format: {
      type: "json_schema",
      json_schema: {
        schema: format.schema,
        ...(format.name !== undefined ? { name: format.name } : {}),
        ...(format.strict !== undefined ? { strict: format.strict } : {}),
      },
    },
  };
}

// The three scalar sampling knobs the provider accepts unchanged from the gateway request;
// grouped so buildBody's own complexity stays under the repository ceiling (AGENTS.md §6).
// `reasoning_effort` is NOT one of them — see reasoningEffortField below.
function samplingFields(
  request: GatewayRequest,
): Pick<ChatRequestBody, "temperature" | "top_p" | "seed"> {
  return {
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.topP !== undefined ? { top_p: request.topP } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
  };
}

// #3640: a GPT-5.6 deployment rejects a Chat Completions request that attaches function tools
// unless `reasoning_effort` is exactly "none"; the model's own default effort is not "none", so
// omitting the field does not help (Microsoft's documented contract). This OVERRIDES whatever
// effort a Coding Workbench turn selected once tools are attached to such a model: "none" is the
// one value the provider accepts then. Every other model keeps the selected effort.
function reasoningEffortField(
  request: ProviderGatewayRequest,
  config: ModelProviderConfig,
): { readonly reasoning_effort?: DispatchedReasoningEffort } {
  if (request.tools !== undefined && requiresNoReasoningWithTools(config.modelId)) {
    return { reasoning_effort: "none" };
  }
  if (request.reasoningEffort !== undefined) return { reasoning_effort: request.reasoningEffort };
  // A server-chosen preference: lowest precedence; "off" is the wire-only "none".
  const preference = request.reasoningPreference;
  return preference === undefined ? {} : { reasoning_effort: preferredReasoningWire(preference) };
}

type ReasoningPreference = NonNullable<ProviderGatewayRequest["reasoningPreference"]>;

function preferredReasoningWire(preference: ReasoningPreference): DispatchedReasoningEffort {
  return preference === "off" ? "none" : preference;
}

// Whether the wire "none" comes from the preference alone: an explicit effort or the tool-calling
// override (reasoningEffortField) decides otherwise and is never answered as a preference.
function sendsReasoningPreference(
  request: ProviderGatewayRequest,
  config: ModelProviderConfig,
): boolean {
  return (
    request.reasoningPreference !== undefined &&
    request.reasoningEffort === undefined &&
    !(request.tools !== undefined && requiresNoReasoningWithTools(config.modelId))
  );
}

function buildBody(request: ProviderGatewayRequest, config: ModelProviderConfig): ChatRequestBody {
  assertValidGatewaySamplingParameters(request);
  return {
    model: request.modelId,
    // The gateway has removed every echo it could not prove, so reasoning that is still here is sent,
    // also to a deployment without a setting that only showed by a rejection that it wants it back.
    messages: request.messages.map((message) =>
      openAiCompatiblePromptMessage(message, config.reasoningHistoryField),
    ),
    ...toolsField(request.tools),
    ...responseFormatField(request),
    ...samplingFields(request),
    ...reasoningEffortField(request, config),
    ...providerOutputTokenLimit(request.maxOutputTokens, config),
  };
}

// Streaming body: identical to buildBody plus the OpenAI/Azure streaming flags.
// A stream read without bounds (a desktop chat stream) that stops producing data events
// (half-open socket, wedged proxy, stalled upstream) ends after this long without one, as a typed,
// retry-classified TimeoutError; its whole read stays bounded by `timeoutMs`. A read with bounds
// uses its own silence bound instead (ADR-0003). Exported for tests.
export const STREAM_IDLE_TIMEOUT_MS = 60_000;

// The wire bytes one generated token may cost in a streamed answer: its own text plus the SSE
// frame and JSON chunk envelope a gateway wraps around EVERY delta (a LiteLLM chunk is 250-400
// bytes for a one-token delta). A long reasoning stream of many tiny deltas crossed the fixed
// 10 MB response cap at about 30k tokens and ended as a final, never-retried invalid response.
export const STREAM_WIRE_BYTES_PER_TOKEN = 1_024;
const STREAM_WIRE_MARGIN_BYTES = 1_048_576;
const STREAM_WIRE_CEILING_BYTES = 536_870_912;

// The cumulative byte cap of one streamed read: the response cap, raised to what the call's output
// allowance can legitimately put on the wire. A stream that overruns even that is runaway and still
// ends as a `size-exceeded` invalid response.
export function streamWireByteCap(maxOutputTokens: number | undefined): number {
  if (maxOutputTokens === undefined || !Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) {
    return MAX_RESPONSE_BYTES;
  }
  const allowance = Math.ceil(maxOutputTokens) * STREAM_WIRE_BYTES_PER_TOKEN;
  return Math.min(
    Math.max(MAX_RESPONSE_BYTES, allowance + STREAM_WIRE_MARGIN_BYTES),
    STREAM_WIRE_CEILING_BYTES,
  );
}

// `include_usage` requests a final usage-only chunk so token accounting survives.
function buildStreamBody(
  request: ProviderGatewayRequest,
  config: ModelProviderConfig,
  includeUsage: boolean,
): ChatRequestBody {
  return {
    ...buildBody(request, config),
    stream: true,
    ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
  };
}

function firstStreamChoice(chunk: unknown): Record<string, unknown> | undefined {
  if (!isRecord(chunk) || !Array.isArray(chunk.choices)) {
    return undefined;
  }
  const choices = chunk.choices as readonly unknown[];
  const choice = choices[0];
  return isRecord(choice) ? choice : undefined;
}

// Extracts the assistant content delta from a streaming chunk, when present.
function deltaFromChunk(chunk: unknown): string | undefined {
  const choice = firstStreamChoice(chunk);
  const delta = choice !== undefined && isRecord(choice.delta) ? choice.delta : undefined;
  if (delta === undefined || !("content" in delta)) {
    return undefined;
  }
  const content = textFromContent(delta.content);
  return content.length > 0 ? content : undefined;
}

// #3878: the model reasoning a streaming chunk carries (`delta.reasoning_content`), kept apart from
// its answer text, when present.
function reasoningFromChunk(chunk: unknown): string | undefined {
  const choice = firstStreamChoice(chunk);
  return choice !== undefined && isRecord(choice.delta) ? reasoningText(choice.delta) : undefined;
}

function finishReasonFromChunk(chunk: unknown): FinishReason | undefined {
  const choice = firstStreamChoice(chunk);
  const raw = choice?.finish_reason;
  return normalizedFinishReason(raw);
}

// O-11: the counts the provider itself reported in a usage record, only when it reported them. A
// missing or malformed count stays absent: it is never read as zero.
function providerReportedUsageOf(usage: unknown): ProviderReportedUsage | undefined {
  if (!isRecord(usage)) return undefined;
  const completionTokens = reportedCount(usage.completion_tokens);
  const details = isRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : undefined;
  const reasoningTokens = reportedCount(details?.reasoning_tokens);
  if (completionTokens === undefined && reasoningTokens === undefined) return undefined;
  return {
    ...(completionTokens === undefined ? {} : { completionTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

function emptyAnswerEvidenceOf(
  usage: ProviderReportedUsage | undefined,
): NonNullable<ProviderEmptyAnswerError["emptyAnswerEvidence"]> {
  if (usage?.completionTokens === undefined) return "usage-unavailable";
  return usage.completionTokens > 0 ? "provider-reported-output" : "no-provider-output";
}

// O-11: puts what the provider reported on the error this read ended with, so the call's failure
// line can say it too, and classifies an empty answer by it. Never overwrites a usage an inner layer
// already attached.
function annotateProviderUsage(error: unknown, usage: ProviderReportedUsage | undefined): void {
  if (!(error instanceof GatewayError)) return;
  if (usage !== undefined) error.providerUsage ??= usage;
  if (error instanceof ProviderEmptyAnswerError) {
    error.emptyAnswerEvidence ??= emptyAnswerEvidenceOf(error.providerUsage);
  }
}

interface ToolCallDeltaEntry {
  readonly id: string;
  readonly name: string;
  readonly argumentsText: string;
}
// Tracks its largest index as entries arrive, so placing a fragment never rescans every key.
class ToolCallAccumulator extends Map<number, ToolCallDeltaEntry> {
  maxIndex = Number.NEGATIVE_INFINITY;
  override set(key: number, value: ToolCallDeltaEntry): this {
    if (key > this.maxIndex) this.maxIndex = key;
    return super.set(key, value);
  }
}

// Standard OpenAI-compatible streaming shape: `delta.tool_calls` carries one fragment per call,
// indexed by `index`, with `id`/`function.name` arriving once and `function.arguments` arriving as
// concatenated JSON-text fragments across chunks.
function toolCallDeltasFromChunk(chunk: unknown): readonly unknown[] | undefined {
  const choice = firstStreamChoice(chunk);
  const delta = choice !== undefined && isRecord(choice.delta) ? choice.delta : undefined;
  const raw = delta?.tool_calls;
  return Array.isArray(raw) ? raw : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmptyOrFallback(value: string | undefined, fallback: string): string {
  return value === undefined || value.length === 0 ? fallback : value;
}

function toolCallDeltaFields(raw: unknown): {
  id: string | undefined;
  name: string | undefined;
  argumentsText: string | undefined;
} {
  const record = isRecord(raw) ? raw : {};
  const fn = isRecord(record.function) ? record.function : undefined;
  return {
    id: stringOrUndefined(record.id),
    name: stringOrUndefined(fn?.name),
    argumentsText: stringOrUndefined(fn?.arguments),
  };
}

function mergedToolCallDelta(
  existing: ToolCallDeltaEntry | undefined,
  raw: unknown,
): ToolCallDeltaEntry {
  const delta = toolCallDeltaFields(raw);
  return {
    id: nonEmptyOrFallback(delta.id, existing?.id ?? ""),
    name: nonEmptyOrFallback(delta.name, existing?.name ?? ""),
    argumentsText: (existing?.argumentsText ?? "") + nonEmptyOrFallback(delta.argumentsText, ""),
  };
}

// Counts of the fragments a read could not place by their own `index`: the ones placed by array
// position instead, and the ones that carried nothing placeable at all. Counts only (never a fragment).
interface ToolCallFragmentCounters {
  toolCallFragmentsPositional: number;
  toolCallFragmentsDropped: number;
}

// A fragment without a numeric `index` (some OpenAI-compatible backends omit it) is placed by its
// position within the delta's `tool_calls` array, like every conforming single-call stream; a
// fragment that announces a different non-empty `id` than the call already at that position starts
// the next call instead of corrupting it.
function positionalToolCallIndex(
  accumulator: ToolCallAccumulator,
  raw: Record<string, unknown>,
  position: number,
): number {
  const announced = stringOrUndefined(raw.id);
  const existing = accumulator.get(position);
  if (
    announced === undefined ||
    announced.length === 0 ||
    existing === undefined ||
    existing.id.length === 0 ||
    existing.id === announced
  ) {
    return position;
  }
  return accumulator.maxIndex + 1;
}

function applyToolCallDelta(
  accumulator: ToolCallAccumulator,
  chunk: unknown,
  counters?: ToolCallFragmentCounters,
): void {
  const deltas = toolCallDeltasFromChunk(chunk);
  if (deltas === undefined) return;
  deltas.forEach((raw, position) => {
    if (!isRecord(raw)) {
      if (counters !== undefined) counters.toolCallFragmentsDropped += 1;
      return;
    }
    let index: number;
    if (typeof raw.index === "number") {
      index = raw.index;
    } else {
      index = positionalToolCallIndex(accumulator, raw, position);
      if (counters !== undefined) counters.toolCallFragmentsPositional += 1;
    }
    accumulator.set(index, mergedToolCallDelta(accumulator.get(index), raw));
  });
}

// The accumulated tool-call fragments in the wire shape of a whole answer, ordered by index, so the
// buffered path's own normalizer parses them (normalize.ts `parseNormalizedToolCalls`).
function rawToolCalls(accumulator: ToolCallAccumulator): readonly Record<string, unknown>[] {
  return [...accumulator.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, entry]) => ({
      id: entry.id,
      type: "function",
      function: { name: entry.name, arguments: entry.argumentsText },
    }));
}

function boundedRetryAfterMs(milliseconds: number): number | null {
  return Number.isFinite(milliseconds)
    ? Math.max(0, Math.min(milliseconds, MAX_TIMER_DELAY_MS))
    : null;
}

function retryAfterDate(header: string): number {
  // RFC 9110 section 5.6.7: obsolete asctime HTTP dates omit the zone but still represent UTC.
  const asctime =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Za-z]{3} (?:\d{2}| \d) \d{2}:\d{2}:\d{2} \d{4}$/;
  return Date.parse(asctime.test(header) ? `${header} GMT` : header);
}

function retryAfterMs(header: string): number | null {
  if (/^\d+$/.test(header.trim())) {
    return boundedRetryAfterMs(Number(header) * 1000);
  }
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(header)) return null;
  return boundedRetryAfterMs(retryAfterDate(header) - Date.now());
}

function retryAfterObservation(response: Response): {
  readonly milliseconds: number | null;
  readonly state: NonNullable<RateLimitError["retryAfterHeader"]>;
} {
  const header = response.headers.get("retry-after");
  if (header === null) return { milliseconds: null, state: "absent" };
  const milliseconds = retryAfterMs(header);
  if (milliseconds === null) return { milliseconds, state: "unparseable" };
  return { milliseconds, state: milliseconds > 0 ? "valid" : "elapsed" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Locally defined (not in @oscharko-dev/keiko-security's gateway error taxonomy) for the same
// reason GatewayToolCatalogError lives in toolCatalogBridge.ts rather than there: it is thrown only
// within this package. Exported like that sibling, so a caller can name it apart from a malformed
// tool call: the coding sidecar gateway reports it as a rejected turn (PR #3617 review). Never the
// provider's fault —
// the gateway's OWN redaction pass refused to keep walking a pathologically deep response body —
// so recordProviderFailure (gateway.ts) excludes it from circuit breaker accounting the same way
// it already excludes CancelledError/ConfigInvalidError (review findings on PR #3394 against
// gateway.ts:161 and openai-adapter.ts:444: an untyped RangeError from this recursion used to slip
// through both). Extends MalformedToolCallError so it carries a real, already-catalogued
// GATEWAY_MALFORMED_TOOL_CALL code and is redacted/retryable=false like every sibling GatewayError,
// without minting a new ERROR_CODES entry for one call site. Deterministic on the payload shape, so
// retrying the identical response can never succeed.
export class ResponseRedactionError extends MalformedToolCallError {}

// KEIKO-0778 sibling (see qualityIntelligence/redaction.ts and promptEnhancement/redaction.ts,
// which already fix the identical defect for their own deepRedact): without a ceiling, a
// pathologically deep tool-call-arguments or JSON-mode structured-output payload drives this
// recursion into an uncaught, untyped RangeError instead of the typed GatewayError every other
// gateway failure surfaces. No cycle guard is needed here: this value always originates from
// JSON.parse (normalize.ts), whose output is a tree, never a graph. 32 mirrors the sibling ceiling
// exactly — it comfortably covers any real tool schema or structured-output shape while
// empirically staying well clear of the engine's own stack limit (this repeatedly overflowed at
// ~3,000 levels of nesting in this runtime; a well-formed production payload is nowhere near even
// this constant, let alone that limit).
const MAX_REDACT_DEPTH = 32;

// How a model value is scrubbed: the call's content policy for content, structured output and tool
// arguments, `redact()` (configured literals plus heuristic shapes) for arguments that leave for the
// public internet, or the configured literals alone for changeset-edit arguments, which are workspace
// file content (#4009). `changed` counts the strings the scrub altered.
interface ValueScrub {
  readonly secrets: readonly string[];
  readonly text: (value: string) => string;
  changed: number;
}

function heuristicScrub(secrets: readonly string[]): ValueScrub {
  return { secrets, text: (value) => redact(value, secrets), changed: 0 };
}

function literalScrub(secrets: readonly string[]): ValueScrub {
  return { secrets, text: (value) => redactSecretLiterals(value, secrets), changed: 0 };
}

function redactUnknown(value: unknown, scrub: ValueScrub, depth = 0): unknown {
  if (depth >= MAX_REDACT_DEPTH) {
    throw new ResponseRedactionError(
      "gateway response payload exceeds the maximum redaction depth",
      scrub.secrets,
    );
  }
  if (typeof value === "string") {
    const scrubbed = scrub.text(value);
    if (scrubbed !== value) scrub.changed += 1;
    return scrubbed;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, scrub, depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactUnknown(item, scrub, depth + 1)]),
    );
  }
  return value;
}

function redactRecord(
  value: Record<string, unknown> | null,
  secrets: readonly string[],
  policy: ContentRedactionPolicy,
): Record<string, unknown> | null {
  return value === null
    ? null
    : (redactUnknown(value, {
        secrets,
        text: (text) => redactContent(text, policy, secrets),
        changed: 0,
      }) as Record<string, unknown>);
}

// #4098: a call keeps the default content projection unless its caller asked to preserve
// authorized content (`GatewayCallRequest.contentRedaction`, set by Chat under the deployment
// policy).
function contentPolicy(request: GatewayCallRequest): ContentRedactionPolicy {
  return request.contentRedaction === "preserve" ? "preserve" : "redact";
}

// A tool call's name is matched against the offered catalog. The governed changeset edit executes
// its arguments exactly as they arrive: an `oldString` must match its file and a `newString` is the
// content that gets written, so they lose only the configured provider secrets, never text that
// merely looks like a credential (#4009). `keiko_research_fetch` goes out to the public internet, so
// its arguments always keep the full heuristic redaction. Every other tool's arguments follow the
// call's content policy: a Jira draft or a `question` is what a person reads, and under `preserve`
// keeps its dates, IBANs and standard names (owner decision 2026-11-04), losing the credential floor.
const OUTWARD_TOOL_NAME = "keiko_research_fetch";

function contentScrub(secrets: readonly string[], policy: ContentRedactionPolicy): ValueScrub {
  return policy === "preserve"
    ? { secrets, text: (value) => redactContent(value, "preserve", secrets), changed: 0 }
    : heuristicScrub(secrets);
}

function toolArgumentScrub(
  name: string,
  secrets: readonly string[],
  exactContent: ValueScrub,
  isExactContentTool: (alias: string) => boolean,
  policy: ContentRedactionPolicy,
): ValueScrub {
  if (isExactContentTool(name)) return exactContent;
  return contentScrub(secrets, name === OUTWARD_TOOL_NAME ? "redact" : policy);
}

function redactToolCall(
  call: NormalizedToolCall,
  secrets: readonly string[],
  exactContent: ValueScrub,
  isExactContentTool: (alias: string) => boolean,
  policy: ContentRedactionPolicy,
  offered: ReadonlySet<string>,
): NormalizedToolCall {
  // The name of an offered tool is Keiko's own: rewritten, the call would match no tool.
  const name = offered.has(call.name) ? call.name : redact(call.name, secrets);
  const scrub = toolArgumentScrub(name, secrets, exactContent, isExactContentTool, policy);
  return {
    ...call,
    // The provider's id pairs a call with its result. A real credential in it is still marked, which
    // every later check refuses; a key that is one of Keiko's words leaves the id usable.
    id: redact(call.id, distinctiveSecrets(secrets)),
    name,
    arguments: redactUnknown(call.arguments, scrub) as Record<string, unknown>,
  };
}

interface RedactedResponse {
  readonly response: NormalizedResponse;
  readonly toolArgumentsRedacted: number;
}

function redactResponse(
  response: NormalizedResponse,
  secrets: readonly string[],
  catalog: GatewayToolCatalogBridge,
  policy: ContentRedactionPolicy,
  requiredReasoning: boolean,
): RedactedResponse {
  const exactContent = literalScrub(secrets);
  const offered = new Set(catalog.tools.map((tool) => tool.name));
  const { isExactContentTool } = catalog;
  const redacted: NormalizedResponse = {
    ...response,
    content: redactContent(response.content, policy, secrets),
    toolCalls: response.toolCalls.map((call) =>
      redactToolCall(call, secrets, exactContent, isExactContentTool, policy, offered),
    ),
    structuredOutput: redactRecord(response.structuredOutput, secrets, policy),
    ...(response.reasoning === undefined
      ? {}
      : {
          reasoning: requiredReasoning
            ? preserveRequiredReasoning(response.reasoning, secrets)
            : redactContent(response.reasoning, policy, secrets),
        }),
  };
  return { response: redacted, toolArgumentsRedacted: exactContent.changed };
}

/** Opaque provider continuation may pass the credential floor only byte for byte. */
function preserveRequiredReasoning(text: string, secrets: readonly string[]): string {
  // It goes back to the model byte for byte; a key that is an everyday word of Keiko's own
  // ("local") must not end the turn, a real key still does.
  if (redactContent(text, "preserve", distinctiveSecrets(secrets)) !== text)
    throw new ResponseRedactionError(
      "Required model continuation state failed the credential floor.",
      secrets,
    );
  return text;
}

function requiresReasoningState(request: GatewayCallRequest, config: ModelProviderConfig): boolean {
  return (
    request.reasoningDelivery === "forward" &&
    config.reasoningContinuation === "required-with-tools"
  );
}

function bindCatalogResponse(
  response: NormalizedResponse,
  secrets: readonly string[],
  catalog: GatewayToolCatalogBridge,
  options: {
    readonly reportedUsage: PartialStreamUsage | undefined;
    readonly policy: ContentRedactionPolicy;
    readonly requiredReasoning: boolean;
  },
  onToolArgumentsRedacted: (redactedStringCount: number, toolCallCount: number) => void,
): NormalizedResponse {
  const { reportedUsage, policy } = options;
  try {
    catalog.assertNativeTransport(response);
    const redacted = redactResponse(response, secrets, catalog, policy, options.requiredReasoning);
    if (redacted.toolArgumentsRedacted > 0) {
      onToolArgumentsRedacted(redacted.toolArgumentsRedacted, response.toolCalls.length);
    }
    return bindNormalizedToolCalls(redacted.response, catalog.bindCalls);
  } catch (error) {
    if (reportedUsage !== undefined) retainMeasuredCatalogFailureUsage(error, reportedUsage);
    if (error instanceof GatewayToolCatalogError)
      retainHandBack(error, () => handBackResponse(response, secrets, catalog, options));
    throw error;
  }
}

function normalizedOrHandedBack(
  normalize: () => NormalizedResponse,
  handBack: () => NormalizedResponse | undefined,
): NormalizedResponse {
  try {
    return normalize();
  } catch (error) {
    retainHandBack(error, handBack);
    throw error;
  }
}

/** The answer for a runtime that answers the model's mistaken calls itself, redacted as ever. */
function handBackResponse(
  response: NormalizedResponse,
  secrets: readonly string[],
  catalog: GatewayToolCatalogBridge,
  options: { readonly policy: ContentRedactionPolicy; readonly requiredReasoning: boolean },
): NormalizedResponse | undefined {
  const redacted = redactResponse(
    response,
    secrets,
    catalog,
    options.policy,
    options.requiredReasoning,
  ).response;
  const toolCalls = catalog.handBackCalls(redacted.toolCalls, secrets);
  return toolCalls === undefined ? undefined : { ...redacted, toolCalls };
}

function assertUsableAssistantResponse(
  response: NormalizedResponse,
  modelId: string,
  secrets: readonly string[],
  reportedUsage: PartialStreamUsage | undefined,
): void {
  if (response.content.trim().length > 0 || response.toolCalls.length > 0) {
    return;
  }
  // The budget ran out before any content: a reasoning model spent it on reasoning (#3591).
  if (response.finishReason === "length") {
    throw withAnswerUsage(
      new ProviderOutputExhaustedError(modelId, secrets),
      reportedUsage ?? partialUsageFromAnswer(response.usage),
    );
  }
  // The answer completed with nothing usable in it: the model's result, not a broken stream (#3610).
  // Whether reasoning preceded it decides if the gateway steers a repair for it (#3873, F23).
  throw withAnswerUsage(
    new ProviderEmptyAnswerError(modelId, secrets, carriedReasoning(response)),
    reportedUsage ?? partialUsageFromAnswer(response.usage),
  );
}

// The provider answered, and its usage is known: it rides on the error like a failed stream's
// partial usage, so a call that discards this answer for a steered repair can still count what the
// provider processed (#3873 review). Counts only.
function withAnswerUsage<E extends GatewayError>(error: E, usage: PartialStreamUsage): E {
  error.partialUsage = usage;
  return error;
}

// A provider error body is untrusted and may be megabytes long (the chat path caps it at 10 MB).
// Every pattern below reads only the head of it, where a window statement or a failure class sits,
// so a hostile body can never turn classification into a quadratic scan (PR #3678 audit).
const ERROR_SIGNAL_MAX_CHARS = 4_096;

function errorSignal(payload: unknown): string {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
  if (!isRecord(error)) {
    return "";
  }
  return [error.code, error.type, error.message]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.slice(0, ERROR_SIGNAL_MAX_CHARS))
    .join(" ")
    .slice(0, ERROR_SIGNAL_MAX_CHARS)
    .toLowerCase();
}

// vLLM (>= 0.11) rejects an output allocation larger than the whole window as
// "max_tokens=N cannot be greater than max_model_len=M"; Anthropic says "prompt is too long",
// llama.cpp "exceeds the available context size", TGI "`max_new_tokens` must be <= N" — each an
// overflow like any other, and each a form REPORTED_CONTEXT_WINDOW_PATTERNS reads the window from.
// llama.cpp names the class in `type` (`exceed_context_size_error`) and the window in `n_ctx`.
// A deadline can expire independently of prompt size, even on a client error. Require a
// context limit or an adjacent overflow verb before asking the caller to compact.
const CONTEXT_OVERFLOW_SIGNALS: readonly RegExp[] = [
  /context[_ -]?length[_ -]?exceeded|context window|maximum context/,
  /context[_ -](?:length|size|limit|tokens?)(?:\b|_)[^\n]{0,120}exceed|context[_ -]exceed/,
  /too many tokens|prompt (?:is )?too long|context overflow|greater than max_model_len/,
  /available context size|exceed_context_size|max_new_tokens`? must be <=/,
];

function isContextOverflow(status: number, payload: unknown): boolean {
  if (status !== 400 && status !== 413 && status !== 422) {
    return false;
  }
  const signal = errorSignal(payload);
  return CONTEXT_OVERFLOW_SIGNALS.some((pattern) => pattern.test(signal));
}

// How providers state the deployment's TOTAL window in an overflow answer, first match wins:
//   vLLM / OpenAI / Azure : "This model's maximum context length is 32768 tokens. ..."
//   vLLM >= 0.11          : "max_tokens=... cannot be greater than max_model_len=32768. ..."
//   Anthropic via LiteLLM : "prompt is too long: 250000 tokens > 200000 maximum"
//   TGI                   : "`inputs` tokens + `max_new_tokens` must be <= 8192. Given: ..."
//   llama.cpp server      : "... exceeds the available context size (n_ctx = 8192) ..."
// LiteLLM forwards the upstream text inside its own message, so the same patterns apply behind it.
// llama.cpp also states it as the numeric `n_ctx` field of the error object, which is read first.
const REPORTED_CONTEXT_WINDOW_PATTERNS: readonly RegExp[] = [
  /maximum context length is (\d{3,9}) tokens/,
  /max_model_len\s{0,8}=\s{0,8}(\d{3,9})/,
  /tokens? > (\d{3,9}) maximum/,
  /must be <= (\d{3,9})\. given/,
  /n_ctx\s{0,8}[=:]\s{0,8}(\d{3,9})/,
];
const MIN_REPORTED_CONTEXT_WINDOW = 512;
const MAX_REPORTED_CONTEXT_WINDOW = 100_000_000;

function plausibleContextWindow(tokens: number): number | undefined {
  return Number.isSafeInteger(tokens) &&
    tokens >= MIN_REPORTED_CONTEXT_WINDOW &&
    tokens <= MAX_REPORTED_CONTEXT_WINDOW
    ? tokens
    : undefined;
}

function structuredContextWindow(payload: unknown): number | undefined {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
  return isRecord(error) && typeof error.n_ctx === "number"
    ? plausibleContextWindow(error.n_ctx)
    : undefined;
}

/**
 * The total context window a provider stated in an overflow answer, or undefined when it named
 * none. Exported for the startup context-window probe (readiness-probe.ts), which reads the same
 * answer. Only a bounded integer leaves this function — never the provider's text.
 */
export function reportedContextWindowTokens(payload: unknown): number | undefined {
  const structured = structuredContextWindow(payload);
  if (structured !== undefined) return structured;
  const signal = errorSignal(payload);
  for (const pattern of REPORTED_CONTEXT_WINDOW_PATTERNS) {
    const tokens = plausibleContextWindow(Number(pattern.exec(signal)?.[1]));
    if (tokens !== undefined) return tokens;
  }
  return undefined;
}

function contextOverflowError(
  modelId: string,
  secrets: readonly string[],
  payload: unknown,
): ContextOverflowError {
  const error = new ContextOverflowError(
    `provider reported context overflow for '${modelId}'`,
    secrets,
  );
  const reported = reportedContextWindowTokens(payload);
  if (reported !== undefined) error.reportedContextWindowTokens = reported;
  return error;
}

const MODEL_REFUSAL_SIGNAL = /content[_ -]?filter|refus|safety|polic(?:y|ies)/;

function isModelRefusal(payload: unknown): boolean {
  return MODEL_REFUSAL_SIGNAL.test(errorSignal(payload));
}

// Only a client-side rejection can be the model or its filter refusing. A server failure, a
// timeout or a rate limit whose body happens to say "connection refused" or "policy" stays the
// retryable failure its status names (lab finding 2026-12-12).
function isProviderRefusal(status: number, payload: unknown): boolean {
  return (
    status >= 400 && status < 500 && status !== 408 && status !== 429 && isModelRefusal(payload)
  );
}

// Exported for readiness-probe.ts (#3641): the raw readiness/setup probe shares this exact
// detection with the production stream adapter's own compatibility retry below, so a strict
// OpenAI-compatible gateway that rejects the optional `stream_options` field is retried the same
// way in both places instead of being recorded as "streaming unsupported" by the probe alone.
function isOptionalStreamFieldRejection(payload: unknown): boolean {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
  if (!isRecord(error)) return false;
  const field = /stream[_ -]?options|include[_ -]?usage/;
  if (typeof error.param === "string" && field.test(error.param.toLowerCase())) return true;
  if (error.code === "unsupported_parameter" || error.type === "unsupported_parameter") return true;
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return (
    /(?:stream[_ -]?options|include[_ -]?usage).{0,48}(?:disabled|unsupported|not supported|not allowed|not permitted|unrecognized|unknown|invalid|prohibited|rejected)/.test(
      message,
    ) ||
    /(?:unsupported|unknown|unrecognized|invalid|prohibited|rejected).{0,48}(?:stream[_ -]?options|include[_ -]?usage)/.test(
      message,
    )
  );
}

function isNamedStreamFieldRejection(payload: unknown): boolean {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
  if (!isRecord(error) || !isOptionalStreamFieldRejection(payload)) return false;
  const field = /stream[_ -]?options|include[_ -]?usage/;
  return (
    (typeof error.param === "string" && field.test(error.param.toLowerCase())) ||
    (typeof error.message === "string" && field.test(error.message.toLowerCase()))
  );
}

function hasNonStreamErrorParameter(payload: unknown): boolean {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
  if (!isRecord(error)) return false;
  if (typeof error.param === "string" && isNonStreamField(error.param)) return true;
  return typeof error.message === "string" && namesDifferentUnsupportedField(error.message);
}

function isNonStreamField(field: string): boolean {
  const normalized = field.trim().toLowerCase();
  return (
    normalized.length > 0 &&
    !/^(?:stream[_ -]?options(?:\.[a-z][a-z0-9_]*)*|include[_ -]?usage)$/.test(normalized)
  );
}

function namesDifferentUnsupportedField(message: string): boolean {
  const patterns = [
    /\b([a-z][a-z0-9_]*)\s+(?:parameter|field)\s+(?:is\s+)?(?:unsupported|not supported|invalid|rejected)\b/g,
    /\b(?:unsupported|unknown|unrecognized|invalid|rejected)\s+(?:parameter|field)\s*:\s*[`"']?([a-z][a-z0-9_]*)/g,
    /\b(?:parameter|field)\s+[`"']([a-z][a-z0-9_]*)[`"']\s+(?:is\s+)?(?:unsupported|not supported|invalid|rejected)\b/g,
  ];
  return patterns.some((pattern) =>
    [...message.toLowerCase().matchAll(pattern)].some(
      (match) => match[1] !== undefined && isNonStreamField(match[1]),
    ),
  );
}

function isStructuredModelRefusal(payload: unknown): boolean {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
  if (!isRecord(error)) return false;
  return [error.code, error.type].some(
    (value) => typeof value === "string" && MODEL_REFUSAL_SIGNAL.test(value.toLowerCase()),
  );
}

function isContentRefusalMessage(payload: unknown): boolean {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
  if (!isRecord(error) || typeof error.message !== "string") return false;
  // A refusal can quote the request field without rejecting that field's shape.
  return /\bprompt\b|content[_ -]?filter|\bsafety\b|\brefus(?:al|ed|es|ing)\b/.test(
    error.message.toLowerCase(),
  );
}

function isStrictChatShapeRejection(status: number): boolean {
  return status === 400 || status === 422;
}

function shouldPreserveProviderRejection(status: number, payload: unknown): boolean {
  return (
    isContextOverflow(status, payload) ||
    hasNonStreamErrorParameter(payload) ||
    (isModelRefusal(payload) &&
      (isStructuredModelRefusal(payload) || isContentRefusalMessage(payload))) ||
    !isOptionalStreamFieldRejection(payload)
  );
}

function remainingCompatibilityBudgetMs(
  bounds: StreamReadBounds | undefined,
  startedAt: number,
  now: () => number,
  config: ModelProviderConfig,
  secrets: readonly string[],
): number {
  const budgetMs = (bounds?.budgetMs ?? config.timeoutMs) - Math.max(0, now() - startedAt);
  if (budgetMs <= 0)
    throw new TimeoutError(`provider retry budget expired for '${config.modelId}'`, secrets);
  return budgetMs;
}

function mapHttpError(
  response: Response,
  modelId: string,
  secrets: readonly string[],
  payload: unknown,
): never {
  const observed = retryAfterObservation(response);
  mapProviderFailure(
    response.status,
    observed.milliseconds,
    modelId,
    secrets,
    payload,
    false,
    observed.state,
  );
}

// One mapping for a provider failure, whether it arrived as the response's HTTP status or as an
// error frame inside a stream that had already started.
function mapProviderFailure(
  status: number,
  retryAfter: number | null,
  modelId: string,
  secrets: readonly string[],
  payload: unknown,
  streamed: boolean,
  retryAfterHeader?: RateLimitError["retryAfterHeader"],
): never {
  if (isContextOverflow(status, payload)) {
    throw contextOverflowError(modelId, secrets, payload);
  }
  if (isProviderRefusal(status, payload)) {
    throw new ModelRefusalError(`provider refused the request for '${modelId}'`, secrets);
  }
  if (status === 401 || status === 403) {
    throw new AuthenticationError(`provider rejected credentials for '${modelId}'`, secrets);
  }
  if (status === 429) {
    throw new RateLimitError(
      `provider rate limited '${modelId}'`,
      retryAfter,
      secrets,
      status,
      retryAfterHeader,
    );
  }
  const reported = streamed
    ? `reported status ${String(status)} mid-stream`
    : `returned HTTP ${String(status)}`;
  const failure = new ProviderError(
    `provider ${reported} for '${modelId}'`,
    status,
    secrets,
    retryAfter,
    retryAfterHeader,
  );
  noteReasoningRejection(failure, payload);
  throw failure;
}

// A failure the provider, or a proxy such as LiteLLM, writes into a stream it has already started:
// `data: {"error": {"message", "type", "param", "code"}}`, where LiteLLM's `code` is the upstream
// HTTP status as a string. It maps exactly like the same failure at the start of the response, so
// a rate limit mid-stream stays a retryable RateLimitError instead of reading as an empty answer.
function throwOnStreamedFailure(chunk: unknown, modelId: string, secrets: readonly string[]): void {
  if (!isRecord(chunk) || !isRecord(chunk.error)) return;
  mapProviderFailure(
    streamedFailureStatus(chunk, chunk.error),
    null,
    modelId,
    secrets,
    chunk,
    true,
  );
}

// What a failure frame without a status says, first match wins: the terminal failures before the
// rate limit, so an overflow, a rejected key or a malformed request is never retried as an upstream
// failure and generated again (PR #3452 review). OpenAI and Azure name a failure in `code`, `type`
// and `message`; only a proxy such as LiteLLM writes its HTTP status.
const STREAMED_FAILURE_SIGNALS: readonly (readonly [readonly RegExp[], number])[] = [
  [CONTEXT_OVERFLOW_SIGNALS, 400],
  [[/invalid[_ -]?api[_ -]?key|authentication/], 401],
  [[/permission/], 403],
  // A rate limit stays retryable even when its text names a "policy".
  [[/rate[_ -]?limit|too many requests/], 429],
  // A filter, safety or policy refusal names its class and is final; "connection refused" is no
  // refusal (Codex review 2026-12-12: a statusless policy rejection must not enter the retry loop).
  [
    [
      // Letter boundaries, not word boundaries: a structured code joins words with "_"
      // (`safety_violation`, `model_refusal`), which `\b` does not separate (CodeRabbit review).
      /content[_ -]?filter|(?<![a-z])safety(?![a-z])|(?<![a-z])refusal(?![a-z])/,
      /content[_ -]?policy|policy[_ -]?violation|violates?\b.{0,48}\bpolic(?:y|ies)\b|usage[_ -]?polic/,
    ],
    400,
  ],
  [[/invalid[_ -]?request/], 400],
];

// The status a failure frame reports: LiteLLM's `code` is the upstream HTTP status as a string. A
// frame without one is classified by what it says, and one that says nothing known reports an
// upstream failure (502).
function streamedFailureStatus(chunk: unknown, error: Record<string, unknown>): number {
  const code = typeof error.code === "number" ? error.code : Number(error.code);
  if (Number.isInteger(code) && code >= 400 && code <= 599) return code;
  const signal = errorSignal(chunk);
  return (
    STREAMED_FAILURE_SIGNALS.find(([patterns]) =>
      patterns.some((pattern) => pattern.test(signal)),
    )?.[1] ?? 502
  );
}

interface WireRequest {
  readonly request: ProviderGatewayRequest;
  /** How many sampling fields were left out because the deployment refused them before. */
  readonly omittedSampling: number;
  /** What became of the caller's reasoning preference, decided on the request as it came in. */
  readonly reasoningPreference: ReasoningPreferenceOutcome | undefined;
}

interface PreparedCall {
  readonly secrets: readonly string[];
  readonly start: number;
  readonly catalog: GatewayToolCatalogBridge;
  readonly toolRequest: GatewayCallRequest & Pick<ProviderGatewayRequest, "tools">;
}

interface LateSendShape {
  readonly omittedSampling: number;
  readonly config: ModelProviderConfig;
  readonly url: string;
  readonly stream: boolean;
  readonly includeUsage: boolean;
  readonly readBounds: ReturnType<typeof dispatchedReadBounds>;
  readonly reasoningPreference: ReasoningPreferenceOutcome | undefined;
}

interface LateSend {
  readonly body: () => string;
  /** Whether `error` is the caller's own refusal raised at the last preparation. */
  readonly refused: (error: unknown) => boolean;
  readonly reservation: () => ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>>;
  readonly markDispatched: () => void;
  readonly dispatched: () => boolean;
  readonly observeFailure: (() => void) | undefined;
}

function apiKeyHeaders(config: ModelProviderConfig): Record<string, string> {
  const headerName = config.apiKeyHeaderName ?? DEFAULT_API_KEY_HEADER_NAME;
  return { [headerName]: apiKeyHeaderValue(headerName, config.apiKey) };
}

function mapOutboundEgressError(
  error: unknown,
  secrets: readonly string[],
): GatewayEgressError | undefined {
  if (!(error instanceof OutboundHttpEgressError)) return undefined;
  return new GatewayEgressError(
    GATEWAY_EGRESS_CODES[error.code],
    GATEWAY_EGRESS_MESSAGES[error.code],
    secrets,
  );
}

type StreamTextChunk = Exclude<GatewayStreamChunk, { readonly type: "done" }>;

// Each publication lane owns its unresolved code/credential context until a complete block is safe.
interface StreamTextLanes {
  readonly reasoning: ReturnType<typeof createStreamingRedactor>;
  readonly content: ReturnType<typeof createStreamingRedactor>;
}

function* redactedLaneChunks(
  type: StreamTextChunk["type"],
  text: string,
  lane: ReturnType<typeof createStreamingRedactor>,
): Generator<StreamTextChunk> {
  const token = lane.push(text);
  if (token.length > 0) yield { type, token };
}

// The reasoning and the answer text one provider event carries, as redacted chunks: the reasoning
// first, since it led to the answer it arrived with.
function* textChunksOf(
  chunk: unknown,
  lanes: StreamTextLanes,
  acc: StreamAccumulator,
  report: StreamReport,
): Generator<StreamTextChunk> {
  const reasoning = reasoningFromChunk(chunk);
  if (reasoning !== undefined) {
    acc.reasoning += reasoning;
    recordReasoning(report, reasoning);
    yield* redactedLaneChunks("reasoning", reasoning, lanes.reasoning);
  }
  const content = deltaFromChunk(chunk);
  if (content !== undefined) {
    acc.content += content;
    yield* redactedLaneChunks("delta", content, lanes.content);
  }
}

// The attempt's running count of streamed characters, told to a caller that asked to hear it
// (`GatewayCallRequest.generationObserver`): counted before redaction holds text back, so the count
// follows the model, not the publication. Counts only.
function observeGeneration(
  request: GatewayCallRequest,
  chunk: unknown,
  acc: StreamAccumulator,
): void {
  const observer = request.generationObserver;
  if (observer === undefined) return;
  const added =
    (reasoningFromChunk(chunk)?.length ?? 0) +
    (deltaFromChunk(chunk)?.length ?? 0) +
    toolCallArgumentChars(chunk);
  if (added === 0) return;
  acc.generatedChars += added;
  observer(acc.generatedChars);
}

function toolCallArgumentChars(chunk: unknown): number {
  let chars = 0;
  for (const raw of toolCallDeltasFromChunk(chunk) ?? []) {
    if (isRecord(raw) && isRecord(raw.function) && typeof raw.function.arguments === "string")
      chars += raw.function.arguments.length;
  }
  return chars;
}

interface StreamAccumulator {
  // Characters the provider streamed in this attempt (answer, reasoning, tool-call arguments).
  generatedChars: number;
  content: string;
  // #3878: the raw reasoning, assembled like the content so the answer normalizes it once.
  reasoning: string;
  refusal: string;
  finishReason: FinishReason;
  sawFinishReason: boolean;
  // The provider's own usage record, kept as it came, so the streamed answer is normalized exactly
  // like a whole one.
  usage: Record<string, unknown> | undefined;
  readonly toolCalls: ToolCallAccumulator;
}

function newStreamAccumulator(): StreamAccumulator {
  return {
    generatedChars: 0,
    content: "",
    reasoning: "",
    refusal: "",
    finishReason: "stop",
    sawFinishReason: false,
    usage: undefined,
    toolCalls: new ToolCallAccumulator(),
  };
}

// A streamed refusal arrives as `delta.refusal` text; the answer is refused when any arrived.
function refusalFromChunk(chunk: unknown): string {
  const choice = firstStreamChoice(chunk);
  const delta = choice !== undefined && isRecord(choice.delta) ? choice.delta : undefined;
  return typeof delta?.refusal === "string" ? delta.refusal : "";
}

// The streamed answer in the shape of a whole chat completion, so it runs through exactly the
// normalization a buffered answer does: refusal, content filter, structured output and tool calls.
function streamedPayload(acc: StreamAccumulator): Record<string, unknown> {
  const toolCalls = rawToolCalls(acc.toolCalls);
  const message = {
    role: "assistant",
    content: acc.content,
    ...(acc.reasoning.length > 0 ? { reasoning_content: acc.reasoning } : {}),
    ...(acc.refusal.length > 0 ? { refusal: acc.refusal } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
  return {
    choices: [{ message, ...(acc.sawFinishReason ? { finish_reason: acc.finishReason } : {}) }],
    ...(acc.usage === undefined ? {} : { usage: acc.usage }),
  };
}

/** Readiness uses the production stream assembler, including fragmented calls and final usage. */
export async function readGatewayReadinessChatCompletionResponse(
  response: Response,
  maxResponseBytes: number,
): Promise<unknown> {
  if (answeredWholeBody(response)) return readJsonCapped(response, maxResponseBytes);
  const acc = newStreamAccumulator();
  const completion = { sawDone: false };
  for await (const chunk of readSseStream(response, maxResponseBytes, undefined, undefined, () => {
    completion.sawDone = true;
  })) {
    throwOnStreamedFailure(chunk, "readiness-probe", []);
    applyChunkMetadata(chunk, acc);
    acc.content += deltaFromChunk(chunk) ?? "";
    acc.reasoning += reasoningFromChunk(chunk) ?? "";
  }
  if (!completion.sawDone && !acc.sawFinishReason) {
    throw new ProviderError(
      "provider stream ended without a terminal frame",
      PROVIDER_EMPTY_ASSISTANT_STATUS,
      [],
    );
  }
  return streamedPayload(acc);
}

// An endpoint that answers a streamed request with the whole body at once (a proxy route that
// ignores `stream`) is read as the whole answer it is.
function answeredWholeBody(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
}

// The timing of one streamed read, for its outcome line: when its first data event came and the
// longest wait for one, on the log clock (never the injected clock, which usage latency uses).
interface StreamReport {
  readonly elapsed: () => number;
  dataEvents: number;
  firstDataMs: number | undefined;
  maxGapMs: number;
  lastDataMs: number;
  // #3878: the provider events that carried reasoning and its UTF-8 size; counts, never the text.
  reasoningEvents: number;
  reasoningBytes: number;
  // O-11: the usage the provider reported for this read, when it reported any.
  providerUsage: ProviderReportedUsage | undefined;
  // Tool-call fragments placed by array position (no numeric `index`) or dropped as unplaceable.
  toolCallFragmentsPositional: number;
  toolCallFragmentsDropped: number;
  readonly redaction: StreamRedactionReport;
}

interface StreamRedactionReport {
  streamCodeRegions: number;
  streamCodeDepthRefusals: number;
  streamCodeSizeRefusals: number;
  streamCodeSyntaxRefusals: number;
  redactionMaxPendingChars: number;
  redactionPendingChars: number;
  redactionPublishedBlocks: number;
}

function newStreamReport(): StreamReport {
  return {
    elapsed: logTimer(),
    dataEvents: 0,
    firstDataMs: undefined,
    maxGapMs: 0,
    lastDataMs: 0,
    reasoningEvents: 0,
    reasoningBytes: 0,
    providerUsage: undefined,
    toolCallFragmentsPositional: 0,
    toolCallFragmentsDropped: 0,
    redaction: {
      streamCodeRegions: 0,
      streamCodeDepthRefusals: 0,
      streamCodeSizeRefusals: 0,
      streamCodeSyntaxRefusals: 0,
      redactionMaxPendingChars: 0,
      redactionPendingChars: 0,
      redactionPublishedBlocks: 0,
    },
  };
}

const UTF8 = new TextEncoder();

function recordReasoning(report: StreamReport, reasoning: string): void {
  report.reasoningEvents += 1;
  report.reasoningBytes += UTF8.encode(reasoning).byteLength;
}

// A whole body answers in one event, so the reasoning it carries counts as one.
function recordWholeBodyReasoning(report: StreamReport, payload: unknown): void {
  const reasoning = reasoningOfChatPayload(payload);
  if (reasoning !== undefined) recordReasoning(report, reasoning);
}

function recordDataEvent(report: StreamReport): void {
  const now = report.elapsed();
  report.firstDataMs ??= now;
  report.maxGapMs = Math.max(report.maxGapMs, now - report.lastDataMs);
  report.lastDataMs = now;
  report.dataEvents += 1;
}

type StreamReadOutcome = "completed" | "whole-body" | "stalled" | "failed";

// Only the provider's own silence is a stall; a caller that stopped waiting proves nothing about it.
function streamReadOutcome(error: unknown): StreamReadOutcome {
  return error instanceof TimeoutError && !(error instanceof CallerDeadlineError)
    ? "stalled"
    : "failed";
}

// What one streamed read needs from its call.
interface StreamRead {
  readonly request: GatewayCallRequest;
  readonly config: ModelProviderConfig;
  readonly secrets: readonly string[];
  readonly signal: AbortSignal;
  readonly bounds: StreamReadBounds | undefined;
  readonly catalog: GatewayToolCatalogBridge;
  readonly start: number;
}

function streamReadFields(
  read: StreamRead,
  report: StreamReport,
  outcome: StreamReadOutcome,
): {
  readonly modelId: string;
  readonly outcome: StreamReadOutcome;
  readonly dataEvents: number;
  readonly firstDataMs?: number;
  readonly maxGapMs: number;
  readonly silenceMs: number;
  readonly readBudgetMs?: number;
  readonly reasoningEvents: number;
  readonly reasoningBytes: number;
  readonly providerCompletionTokens?: number;
  readonly providerReasoningTokens?: number;
  readonly toolCallFragmentsPositional: number;
  readonly toolCallFragmentsDropped: number;
  readonly codeRedactionRevision: number;
} & StreamRedactionReport {
  return {
    modelId: logModelId(read.config.modelId),
    outcome,
    dataEvents: report.dataEvents,
    ...(report.firstDataMs === undefined ? {} : { firstDataMs: report.firstDataMs }),
    maxGapMs: report.maxGapMs,
    silenceMs: read.bounds?.silenceMs ?? STREAM_IDLE_TIMEOUT_MS,
    ...(read.bounds === undefined ? {} : { readBudgetMs: read.bounds.budgetMs }),
    reasoningEvents: report.reasoningEvents,
    reasoningBytes: report.reasoningBytes,
    ...(report.providerUsage?.completionTokens === undefined
      ? {}
      : { providerCompletionTokens: report.providerUsage.completionTokens }),
    ...(report.providerUsage?.reasoningTokens === undefined
      ? {}
      : { providerReasoningTokens: report.providerUsage.reasoningTokens }),
    toolCallFragmentsPositional: report.toolCallFragmentsPositional,
    toolCallFragmentsDropped: report.toolCallFragmentsDropped,
    codeRedactionRevision: CODE_REDACTION_REVISION,
    ...report.redaction,
  };
}

// Records the finish-reason/usage/refusal/tool-call deltas carried on a streaming chunk onto the
// in-flight response accumulator, when present.
function applyChunkMetadata(
  chunk: unknown,
  acc: StreamAccumulator,
  counters?: ToolCallFragmentCounters,
): void {
  const finish = finishReasonFromChunk(chunk);
  if (finish !== undefined) {
    acc.finishReason = finish;
    acc.sawFinishReason = true;
  }
  if (isRecord(chunk) && isRecord(chunk.usage)) acc.usage = chunk.usage;
  acc.refusal += refusalFromChunk(chunk);
  applyToolCallDelta(acc.toolCalls, chunk, counters);
}

function observeStreamRedaction(report: StreamRedactionReport, lanes: StreamTextLanes): void {
  const observations = [lanes.reasoning.observe(), lanes.content.observe()];
  report.redactionMaxPendingChars = Math.max(...observations.map((lane) => lane.maxPendingChars));
  report.redactionPendingChars = observations.reduce((sum, lane) => sum + lane.pendingChars, 0);
  report.redactionPublishedBlocks = observations.reduce(
    (sum, lane) => sum + lane.publishedBlocks,
    0,
  );
}

// Only a successfully completed provider read may flush unresolved lane suffixes.
function* flushedLanes(lanes: StreamTextLanes): Generator<StreamTextChunk> {
  const reasoning = lanes.reasoning.finish();
  const content = lanes.content.finish();
  if (reasoning.length > 0) yield { type: "reasoning", token: reasoning };
  if (content.length > 0) yield { type: "delta", token: content };
}

function streamTextLanes(read: StreamRead, report: StreamReport): StreamTextLanes {
  const project = (text: string): string =>
    redactContent(text, contentPolicy(read.request), read.secrets, {
      onCodeProjection: (projection): void => {
        report.redaction.streamCodeRegions += projection.regions;
        report.redaction.streamCodeDepthRefusals += projection.depthRefusals;
        report.redaction.streamCodeSizeRefusals += projection.sizeRefusals;
        report.redaction.streamCodeSyntaxRefusals += projection.syntaxRefusals;
      },
    });
  const lanes: StreamTextLanes = {
    reasoning: createStreamingRedactor(
      requiresReasoningState(read.request, read.config)
        ? (text): string => preserveRequiredReasoning(text, read.secrets)
        : project,
      read.secrets,
    ),
    content: createStreamingRedactor(project, read.secrets, {
      releaseProse: contentPolicy(read.request) === "preserve",
    }),
  };
  return lanes;
}

export class OpenAiAdapter implements ProviderAdapter {
  readonly attemptAdmissionBoundary = "transport";
  private readonly now: () => number;
  private readonly catalogNow: () => number;
  private readonly log: ModelGatewayLogSink;

  constructor(private readonly deps: AdapterDeps) {
    this.now = deps.now ?? Date.now;
    this.catalogNow = deps.catalogNow ?? this.now;
    this.log = withCorrelationId(
      resolveLogSink(deps.log),
      deps.logContext?.correlationId ?? ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
    );
  }

  private toolCatalog(request: GatewayRequest): GatewayToolCatalogBridge {
    return createGatewayToolCatalogBridge(
      request,
      {
        offerNow: this.catalogNow,
        wallNow: this.catalogNow === this.now ? undefined : this.now,
      },
      this.log,
    );
  }

  // What both chat paths settle before anything is sent. The sends and the read share one tool
  // request: what a retry drops is remembered per request object.
  private preparedCall(request: GatewayCallRequest, config: ModelProviderConfig): PreparedCall {
    const secrets = [
      config.apiKey,
      config.baseUrl,
      ...(requiresReasoningState(request, config) ? (request.reasoningStateSecrets ?? []) : []),
    ];
    if (request.cancellationSignal?.aborted === true) {
      throw requestAbortError(
        request.cancellationSignal,
        config.modelId,
        secrets,
        "before dispatch",
      );
    }
    const start = this.now();
    const catalog = this.toolCatalog(request);
    const tools = catalog.tools.length === 0 ? undefined : catalog.tools;
    return { secrets, start, catalog, toolRequest: { ...request, tools } };
  }

  call = async (
    request: GatewayCallRequest,
    config: ModelProviderConfig,
  ): Promise<NormalizedResponse> => {
    const { secrets, start, catalog, toolRequest } = this.preparedCall(request, config);
    const dispatched = await this.dispatchWithReasoningFallback(toolRequest, config, () =>
      this.dispatchWithOutputTokenFallback(toolRequest, config, (field) =>
        this.dispatch(toolRequest, withOutputTokenField(config, field), secrets),
      ),
    );
    try {
      const { response } = dispatched;
      if (!response.ok) {
        const errorPayload = await this.readErrorBody(response, config, secrets, dispatched.signal);
        mapHttpError(response, config.modelId, secrets, errorPayload);
      }
      const payload = await this.readBody(response, config, secrets, dispatched.signal);
      // Before normalization: an answer that spent its budget reasoning is refused as empty, and
      // still shows that the model reasons.
      this.noteReasoningOf(toolRequest, config, payload);
      const answer = this.finishedResponse(payload, request, config, secrets, catalog, start);
      settleCallerAttempt(dispatched.reservation, answer.usage, true);
      return answer;
    } catch (error_) {
      settleFailedCallerAttempt(dispatched.reservation, error_, true);
      throw error_;
    } finally {
      dispatched.dispose();
    }
  };

  // Streaming chat path (Layer 1): yields redacted content-delta tokens as they arrive, then a
  // terminal `done` with the assembled, redacted, catalog-bound NormalizedResponse. Tool calls are
  // accumulated from `choices[0].delta.tool_calls` fragments across chunks and bound against the
  // advertised catalog only once fully assembled at `done` — never exposed mid-stream, and never
  // yielded unbound here if the catalog rejects them (catalog.bindCalls throws, so this generator
  // throws before yielding `done`; `toolCallHandBack.ts` says when the gateway still gives such an
  // answer to the coding runtime). With `bounds` it is the read of a buffered attempt
  // (ADR-0003): their silence and budget bound the read instead of one `timeoutMs`.
  callStream = async function* (
    this: OpenAiAdapter,
    request: GatewayCallRequest,
    config: ModelProviderConfig,
    bounds?: StreamReadBounds,
  ): AsyncGenerator<GatewayStreamChunk> {
    const { secrets, start, catalog, toolRequest } = this.preparedCall(request, config);
    const dispatched = await this.dispatchCompatibleStream(toolRequest, config, secrets, bounds);
    try {
      const { response } = dispatched;
      if (!response.ok) {
        const errorPayload = await this.readErrorBody(response, config, secrets, dispatched.signal);
        mapHttpError(response, config.modelId, secrets, errorPayload);
      }
      const read: StreamRead = {
        request: toolRequest,
        config,
        secrets,
        signal: dispatched.signal,
        bounds,
        catalog,
        start,
      };
      yield* this.admittedResponseChunks(dispatched, read);
    } catch (error_) {
      settleFailedCallerAttempt(dispatched.reservation, error_, true);
      throw error_;
    } finally {
      dispatched.dispose();
    }
  };

  private async *admittedResponseChunks(
    dispatched: DispatchedResponse,
    read: StreamRead,
  ): AsyncGenerator<GatewayStreamChunk> {
    const chunks = answeredWholeBody(dispatched.response)
      ? this.wholeBodyChunks(dispatched.response, read)
      : this.streamedChunks(dispatched.response, read);
    for await (const chunk of chunks) {
      if (chunk.type === "done")
        settleCallerAttempt(dispatched.reservation, chunk.response.usage, true);
      yield chunk;
    }
  }

  // Reads the SSE stream into `acc`, yielding redacted answer tokens as `delta` chunks and the
  // model's reasoning as `reasoning` chunks (#3878). A suffix that matches the start of a
  // configured secret is held until the next delta of its lane proves it safe or completes the
  // secret so redaction can match it. The wait for every data event is bounded (the read's silence
  // bound, or STREAM_IDLE_TIMEOUT_MS without bounds), and an error frame inside the stream ends it
  // with the failure it reports.
  private async *streamDeltas(
    response: Response,
    read: StreamRead,
    acc: StreamAccumulator,
    report: StreamReport,
  ): AsyncGenerator<StreamTextChunk> {
    const lanes = streamTextLanes(read, report);
    // Each attempt counts from 0, and says so before its first event: a caller that sums the
    // attempts of one call sees the boundary even when the retry's first count is not smaller.
    read.request.generationObserver?.(0);
    const silenceMs = read.bounds?.silenceMs ?? STREAM_IDLE_TIMEOUT_MS;
    const completion = { sawDone: false };
    try {
      const wireCap = streamWireByteCap(read.request.maxOutputTokens);
      for await (const chunk of readSseStream(response, wireCap, silenceMs, read.signal, () => {
        completion.sawDone = true;
      })) {
        recordDataEvent(report);
        throwOnStreamedFailure(chunk, read.config.modelId, read.secrets);
        yield* textChunksOf(chunk, lanes, acc, report);
        applyChunkMetadata(chunk, acc, report);
        observeGeneration(read.request, chunk, acc);
        report.providerUsage = providerReportedUsageOf(acc.usage) ?? report.providerUsage;
      }
      // An explicit provider refusal must retain its refusal class even if the stream then closes.
      if (!completion.sawDone && !acc.sawFinishReason && acc.refusal.length === 0) {
        throw new ProviderError(
          "provider stream ended without a terminal frame",
          PROVIDER_EMPTY_ASSISTANT_STATUS,
          read.secrets,
        );
      }
      yield* flushedLanes(lanes);
    } catch (error) {
      throw this.withPartialUsage(
        this.mapStreamError(error, read.config, read.secrets, read.signal),
        acc,
      );
    } finally {
      observeStreamRedaction(report.redaction, lanes);
    }
  }

  private async *streamedChunks(
    response: Response,
    read: StreamRead,
  ): AsyncGenerator<GatewayStreamChunk> {
    const acc = newStreamAccumulator();
    const report = newStreamReport();
    try {
      yield* this.streamDeltas(response, read, acc, report);
    } catch (error) {
      annotateProviderUsage(error, report.providerUsage);
      this.logStreamRead(read, report, streamReadOutcome(error), error);
      throw error;
    }
    const answer = this.settledAnswer(read, report, "completed", streamedPayload(acc));
    yield { type: "done", response: answer };
  }

  private async *wholeBodyChunks(
    response: Response,
    read: StreamRead,
  ): AsyncGenerator<GatewayStreamChunk> {
    const report = newStreamReport();
    let payload: unknown;
    try {
      payload = await this.readBody(response, read.config, read.secrets, read.signal);
    } catch (error) {
      this.logStreamRead(read, report, streamReadOutcome(error), error);
      throw error;
    }
    recordWholeBodyReasoning(report, payload);
    report.providerUsage = providerReportedUsageOf(isRecord(payload) ? payload.usage : undefined);
    const answer = this.settledAnswer(read, report, "whole-body", payload);
    if (answer.reasoning !== undefined) yield { type: "reasoning", token: answer.reasoning };
    if (answer.content.length > 0) yield { type: "delta", token: answer.content };
    yield { type: "done", response: answer };
  }

  // The answer a read settled on, logged as settled only once it is one: normalization can still
  // refuse it (a refusal, a content filter, an empty answer, a catalog bind failure), and a refused
  // answer is a failed read with its error kind, never a completed one (PR #3452 review).
  private settledAnswer(
    read: StreamRead,
    report: StreamReport,
    outcome: "completed" | "whole-body",
    payload: unknown,
  ): NormalizedResponse {
    this.noteReasoning(
      read.request,
      read.config,
      report.providerUsage?.reasoningTokens,
      report.reasoningBytes,
    );
    let answer: NormalizedResponse;
    try {
      answer = this.finishedResponse(
        payload,
        read.request,
        read.config,
        read.secrets,
        read.catalog,
        read.start,
      );
    } catch (error) {
      annotateProviderUsage(error, report.providerUsage);
      this.logStreamRead(read, report, streamReadOutcome(error), error);
      throw error;
    }
    this.logStreamRead(read, report, outcome);
    return answer;
  }

  // The one normalization every answer goes through, read whole or over the stream: refusal and
  // content filter, structured output, the usable-answer check, redaction and catalog binding.
  private finishedResponse(
    payload: unknown,
    request: GatewayCallRequest,
    config: ModelProviderConfig,
    secrets: readonly string[],
    catalog: GatewayToolCatalogBridge,
    start: number,
  ): NormalizedResponse {
    const reportedUsage = reportedPartialTokenUsage(
      isRecord(payload) ? payload.usage : undefined,
      0,
    );
    const seed = {
      requestId: this.deps.requestId,
      latencyMs: this.now() - start,
      costClass: this.deps.costClass,
    };
    const binding = {
      reportedUsage,
      policy: contentPolicy(request),
      requiredReasoning: requiresReasoningState(request, config),
    };
    const normalized = normalizedOrHandedBack(
      (): NormalizedResponse =>
        normalizeChatResponse(
          payload,
          config.modelId,
          seed,
          request.responseFormat?.type === "json_schema",
          secrets,
        ),
      // Arguments that are no JSON object: the runtime can answer that call as well.
      () =>
        handBackResponse(
          normalizeForHandBack(payload, config.modelId, seed, secrets),
          secrets,
          catalog,
          binding,
        ),
    );
    assertUsableAssistantResponse(normalized, config.modelId, secrets, reportedUsage);
    return bindCatalogResponse(
      normalized,
      secrets,
      catalog,
      binding,
      (redactedStringCount, toolCallCount) => {
        this.logToolArgumentsRedacted(config.modelId, redactedStringCount, toolCallCount);
      },
    );
  }

  // #4009: changeset-edit arguments lose only the configured provider secrets. When that happened
  // the tool received changed text, so the line names how many argument strings changed, at `warn`:
  // a scrubbed `oldString` cannot match its file. Counts only, never the arguments or the secret.
  private logToolArgumentsRedacted(
    modelId: string,
    redactedStringCount: number,
    toolCallCount: number,
  ): void {
    const correlationId = logCorrelationId(this.log);
    this.log.write(
      activityLogEvent(
        TOOL_ARGUMENTS_REDACTED_OPERATION,
        { level: "warn", ...(correlationId === undefined ? {} : { correlationId }) },
        { modelId: logModelId(modelId), toolCallCount, redactedStringCount },
      ),
    );
  }

  // One line per streamed read, body-free (ADR-0003): how it ended, how many data events it had,
  // when the first came, the longest wait for one and, for a read that did not settle, how long the
  // provider had been silent, against the bounds it ran under.
  private logStreamRead(
    read: StreamRead,
    report: StreamReport,
    outcome: StreamReadOutcome,
    error?: unknown,
  ): void {
    const settled = outcome === "completed" || outcome === "whole-body";
    if (settled && !logLevelEnabled(this.log, "info")) return;
    const durationMs = report.elapsed();
    const correlationId = logCorrelationId(this.log);
    this.log.write(
      activityLogEvent(
        CHAT_RESPONSE_STREAMED_OPERATION,
        {
          level: settled ? "info" : "warn",
          ...(correlationId === undefined ? {} : { correlationId }),
          durationMs,
          ...(error === undefined ? {} : { errorKind: activityLogErrorKind(error) }),
        },
        {
          ...streamReadFields(read, report, outcome),
          ...(settled ? {} : { silentForMs: durationMs - report.lastDataMs }),
          outputExhausted: error instanceof ProviderOutputExhaustedError,
          ...(error instanceof ProviderEmptyAnswerError && error.emptyAnswerEvidence !== undefined
            ? { emptyAnswerEvidence: error.emptyAnswerEvidence }
            : {}),
        },
      ),
    );
  }

  // Retain the usage the stream had already accumulated (counts only, never
  // content) so a mid-stream failure does not silently discard cost data.
  private withPartialUsage(
    mapped: Error,
    acc: Pick<StreamAccumulator, "content" | "usage">,
  ): Error {
    if (mapped instanceof GatewayError && mapped.partialUsage === undefined) {
      mapped.partialUsage = reportedPartialTokenUsage(acc.usage, acc.content.length) ?? {
        ...normalizedTokenUsage(acc.usage),
        streamedChars: acc.content.length,
      };
    }
    return mapped;
  }

  // A mid-stream failure keeps its gateway type (a failure frame the provider sent, a timeout, a
  // cancellation); an aborted request maps through its signal's reason; the transport-layer idle
  // marker maps onto the typed, secret-redacting TimeoutError, so retry and breaker see a timeout
  // rather than an anonymous transport fault; anything else is a TransportError.
  private mapStreamError(
    error: unknown,
    config: ModelProviderConfig,
    secrets: readonly string[],
    signal: AbortSignal,
  ): Error {
    if (error instanceof GatewayError) {
      return error;
    }
    if (signal.aborted) {
      return requestAbortError(signal, config.modelId, secrets, "while reading stream");
    }
    if (error instanceof SseIdleTimeoutError) {
      return new TimeoutError(
        `provider stream for '${config.modelId}' produced no data event for ${String(
          error.idleTimeoutMs,
        )}ms`,
        secrets,
      );
    }
    if (error instanceof GatewayResponseBodyValidationError) {
      return new ProviderResponseInvalidError(config.modelId, error.validation, secrets);
    }
    const egressError = mapOutboundEgressError(error, secrets);
    if (egressError !== undefined) {
      return egressError;
    }
    return new TransportError(`stream read failed for '${config.modelId}'`, secrets);
  }

  // Every HTTP request this adapter sends is one physical send, a compatibility re-dispatch and a
  // CA-bundle fallback included: each passes the caller's gate and message refresh at the
  // transport's last body preparation, after DNS and any proxy tunnel. A gate already held here
  // ends the attempt before the transport is entered, and one that closes later ends it at that
  // preparation, before any byte of it is written; the gateway waits and admits it again.
  private async dispatch(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
    secrets: readonly string[],
    stream = false,
    bounds?: StreamReadBounds,
    includeUsage = true,
  ): Promise<DispatchedResponse> {
    return await this.withSamplingFallback(
      request,
      config,
      secrets,
      bounds,
      (wire, current, currentBounds) =>
        this.sendHttp(wire, current, secrets, stream, currentBounds, includeUsage),
    );
  }

  // Every chat request passes here, whatever its shape. A deployment that refuses a sampling field
  // by name is asked again without that field, so a caller's `temperature: 0` never costs the whole
  // call on a model that only samples at its default. Each round drops one field that was sent, and
  // all rounds share the time budget of the first.
  private async withSamplingFallback(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
    secrets: readonly string[],
    bounds: StreamReadBounds | undefined,
    send: (
      wire: WireRequest,
      config: ModelProviderConfig,
      bounds: StreamReadBounds | undefined,
    ) => Promise<DispatchedResponse>,
  ): Promise<DispatchedResponse> {
    const startedAt = Date.now();
    if (request.sendGate?.held() === true) throw new SendHeldError();
    let wire = this.wireRequest(request, config);
    let answer = await send(wire, config, bounds);
    for (;;) {
      const refused = await this.refusedSamplingField(answer, wire.request, config, secrets);
      if (refused === undefined) return answer;
      answer.dispose();
      const url = chatCompletionsUrl(config);
      const scope = this.deps.compatibilityMemoScope ?? config;
      // Remembered at once: the deployment named the field itself, and a caller whose attempt grant
      // is used up by the refusal still gets its next call through.
      rememberBounded(
        samplingOmittedEndpoints,
        scope,
        samplingMemoKey(url, config, wire.request, refused),
      );
      this.logChatCompatibilityRetry(url, config, answer.response.status, refused);
      if (request.sendGate?.held() === true) throw new SendHeldError();
      wire = this.wireRequest(request, config);
      const remainingMs = remainingCompatibilityBudgetMs(
        bounds,
        startedAt,
        Date.now,
        config,
        secrets,
      );
      // Sequential by design: each retry depends on the refusal of the one before.
      answer = await (bounds === undefined // NOSONAR typescript:S9382
        ? send(wire, { ...config, timeoutMs: remainingMs }, undefined)
        : send(wire, config, { ...bounds, budgetMs: remainingMs }));
    }
  }

  // The request as this deployment gets it: without a reasoning preference or a sampling field it
  // refused before.
  private wireRequest(request: ProviderGatewayRequest, config: ModelProviderConfig): WireRequest {
    const url = chatCompletionsUrl(config);
    const current = this.withRememberedReasoningOmission(request, config, url);
    this.reasoningCall(request).carriedLevel =
      reasoningEffortField(current, config).reasoning_effort !== undefined;
    const reasoningPreference = this.reasoningPreferenceOutcome(request, config, url);
    const endpoints = samplingOmittedEndpoints.get(this.deps.compatibilityMemoScope ?? config);
    const omitted = sentSamplingFields(current).filter(
      (field) => endpoints?.has(samplingMemoKey(url, config, current, field)) === true,
    );
    if (omitted.length === 0) return { request: current, omittedSampling: 0, reasoningPreference };
    return {
      request: {
        ...current,
        ...(omitted.includes("temperature") ? { temperature: undefined } : {}),
        ...(omitted.includes("top_p") ? { topP: undefined } : {}),
      },
      omittedSampling: omitted.length,
      reasoningPreference,
    };
  }

  private async refusedSamplingField(
    answer: DispatchedResponse,
    sent: ProviderGatewayRequest,
    config: ModelProviderConfig,
    secrets: readonly string[],
  ): Promise<SamplingField | undefined> {
    const fields = sentSamplingFields(sent);
    if (fields.length === 0 || !isStrictChatShapeRejection(answer.response.status))
      return undefined;
    const payload = await this.rejectionPayload(answer, config, secrets);
    if (isContextOverflow(answer.response.status, payload)) return undefined;
    return fields.find((field) => rejectsSamplingField(payload, field));
  }

  // Reads a rejection a fallback decides on, leaving the answer readable for its caller. When the
  // read itself fails (a cancel or the deadline while the body stalls) nobody else holds the answer,
  // so it is settled here.
  private async rejectionPayload(
    answer: DispatchedResponse,
    config: ModelProviderConfig,
    secrets: readonly string[],
  ): Promise<unknown> {
    try {
      return await this.readErrorBody(answer.response.clone(), config, secrets, answer.signal);
    } catch (error) {
      answer.dispose();
      throw error;
    }
  }

  private async sendHttp(
    wire: WireRequest,
    config: ModelProviderConfig,
    secrets: readonly string[],
    stream: boolean,
    bounds: StreamReadBounds | undefined,
    includeUsage: boolean,
  ): Promise<DispatchedResponse> {
    const url = chatCompletionsUrl(config);
    const readBounds = dispatchedReadBounds(stream, bounds);
    const shape = { config, url, stream, includeUsage, readBounds };
    const { omittedSampling, reasoningPreference } = wire;
    const late = this.lateSend(wire.request, {
      ...shape,
      omittedSampling,
      reasoningPreference,
    });
    const deadline = requestDeadline(config.timeoutMs, readBounds, wire.request.cancellationSignal);
    try {
      const response = await gatewayFetch(url, {
        method: "POST",
        prepareHeaders: () =>
          new Headers({ "content-type": "application/json", ...apiKeyHeaders(config) }),
        prepareAttemptBody: late.body,
        onAttemptDispatch: late.markDispatched,
        signal: deadline.signal,
        fetchImpl: this.deps.fetchImpl,
        log: this.log,
        logContext: { correlationId: logCorrelationId(this.log) },
        ...(config.egress !== undefined ? { egress: config.egress } : {}),
      });
      deadline.responseStarted();
      const reservation = late.reservation();
      return {
        response,
        reservation,
        signal: deadline.signal,
        dispose: (): void => {
          try {
            settleCallerAttempt(reservation, undefined, true, response.ok ? "unknown" : "none");
          } finally {
            deadline.dispose();
          }
        },
      };
    } catch (error) {
      deadline.dispose();
      throw this.failedSend(error, late, config, deadline.signal, secrets);
    }
  }

  // A send the caller's policy stopped at its last preparation never left: it keeps its own error
  // (a held gate reruns the attempt; a refused refresh or grant fails it) and nothing was sent.
  private failedSend(
    error: unknown,
    late: LateSend,
    config: ModelProviderConfig,
    signal: AbortSignal,
    secrets: readonly string[],
  ): unknown {
    if (late.refused(error)) {
      settleFailedCallerAttempt(late.reservation(), error, late.dispatched());
      return error;
    }
    const failure = this.mapDispatchError(error, config, signal, secrets);
    late.observeFailure?.();
    settleFailedCallerAttempt(late.reservation(), failure, late.dispatched());
    return failure;
  }

  /**
   * One physical send's body, decided on the connected transport: the caller's gate and message
   * refresh, then its attempt grant sized from the prompt as it is sent. A failed TLS handshake
   * never prepares the body.
   */
  private lateSend(request: ProviderGatewayRequest, shape: LateSendShape): LateSend {
    let reservation: ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>>;
    let dispatchFields: ChatDispatchFields | undefined;
    let dispatched = false;
    const raised = new Set<unknown>();
    const prepare = (): string => {
      const current = physicalSendRequest(request);
      reservation ??= this.transportReservation(current, shape.config);
      const sent = callerAdmittedRequest(current, reservation);
      const body = JSON.stringify(
        shape.stream
          ? buildStreamBody(sent, shape.config, shape.includeUsage)
          : buildBody(sent, shape.config),
      );
      dispatchFields = logLevelEnabled(this.log, "info")
        ? chatDispatchFields(shape, sent, body)
        : undefined;
      return body;
    };
    return {
      body: (): string => {
        try {
          return prepare();
        } catch (error) {
          raised.add(error);
          throw error;
        }
      },
      refused: (error) => raised.has(error),
      reservation: () => reservation,
      markDispatched: (): void => {
        const fields = dispatchFields;
        dispatchFields = undefined;
        if (fields !== undefined) logChatDispatch(this.log, fields);
        dispatched = true;
      },
      dispatched: () => dispatched,
      observeFailure: request[observeTransportFailure],
    };
  }

  private transportReservation(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
  ): ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>> {
    const admit = request.attemptAdmission;
    const transportAdmit = request[transportAttemptAdmission];
    if (admit === undefined && transportAdmit === undefined) return undefined;
    const input = {
      promptTokens: countGatewayPromptTokens(request, undefined, {
        reasoningHistoryField: config.reasoningHistoryField,
      }),
      maxOutputTokens: dispatchedMaxOutputTokens(request, config) ?? 0,
    };
    const reservation =
      transportAdmit === undefined ? admit?.(input) : transportAdmit(input, request.messages);
    if (reservation === undefined)
      throw new CallerAttemptAdmissionError(
        "Caller synthesis attempt grant exhausted before HTTP dispatch",
      );
    return onceCallerReservation(reservation);
  }

  private async dispatchCompatibleStream(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
    secrets: readonly string[],
    bounds?: StreamReadBounds,
  ): Promise<DispatchedResponse> {
    const url = chatCompletionsUrl(config);
    const startedAt = Date.now();
    const memoScope = this.deps.compatibilityMemoScope ?? config;
    const context: ChatCompatibilityContext = {
      request,
      config,
      secrets,
      bounds,
      startedAt,
      memoScope,
      url,
    };
    const mode =
      callChatCompatibility.get(this.deps.compatibilityCallScope ?? request) ??
      chatCompatibilityMode(memoScope, url, this.now);
    if (mode === "whole-body") {
      return this.dispatchWithReasoningFallback(request, config, () =>
        this.dispatchWithOutputTokenFallback(request, config, (field) =>
          this.dispatch(request, withOutputTokenField(config, field), secrets, false, bounds),
        ),
      );
    }
    const includeUsage = mode !== "omit-usage";
    const first = await this.dispatchWithReasoningFallback(request, config, () =>
      this.dispatchWithOutputTokenFallback(request, config, (field) =>
        this.dispatch(
          request,
          withOutputTokenField(config, field),
          secrets,
          true,
          bounds,
          includeUsage,
        ),
      ),
    );
    if (first.response.ok || !isStrictChatShapeRejection(first.response.status)) return first;
    if (!includeUsage) return this.retryWithoutStreamingIfNamed(first, context);
    const retry = await this.retryWithoutUsage(first, context);
    if (retry.response.ok) {
      rememberChatCompatibility(memoScope, url, "omit-usage", this.now());
      return retry;
    }
    return this.retryWithoutStreamingIfNamed(retry, context);
  }

  private async retryWithoutUsage(
    failed: DispatchedResponse,
    context: ChatCompatibilityContext,
  ): Promise<DispatchedResponse> {
    const { request, config, secrets, url } = context;
    try {
      const payload = await this.readErrorBody(failed.response, config, secrets, failed.signal);
      if (shouldPreserveProviderRejection(failed.response.status, payload)) {
        mapHttpError(failed.response, config.modelId, secrets, payload);
      }
    } finally {
      failed.dispose();
    }
    this.logChatCompatibilityRetry(url, config, failed.response.status, "stream_options");
    callChatCompatibility.set(this.deps.compatibilityCallScope ?? request, "omit-usage");
    // A deployment can reject the output-token field only once the stream shape is accepted, so the
    // field fallback wraps every compatibility dispatch, not only the first (PR #3625 review).
    return this.dispatchWithOutputTokenFallback(request, config, (field) =>
      this.dispatchWithinBudget(context, { stream: true, includeUsage: false, field }),
    );
  }

  // One compatibility retry, bounded by what the original request's budget has left at the moment
  // it is sent.
  private dispatchWithinBudget(
    context: ChatCompatibilityContext,
    shape: {
      readonly stream: boolean;
      readonly includeUsage: boolean;
      readonly field: OutputTokenField | undefined;
    },
  ): Promise<DispatchedResponse> {
    const { request, config, secrets, bounds, startedAt } = context;
    const remainingMs = remainingCompatibilityBudgetMs(
      bounds,
      startedAt,
      Date.now,
      config,
      secrets,
    );
    const retryBounds = bounds === undefined ? undefined : { ...bounds, budgetMs: remainingMs };
    const retryConfig = bounds === undefined ? { ...config, timeoutMs: remainingMs } : config;
    return this.dispatch(
      request,
      withOutputTokenField(retryConfig, shape.field),
      secrets,
      shape.stream,
      retryBounds,
      shape.includeUsage,
    );
  }

  private async retryWithoutStreamingIfNamed(
    failed: DispatchedResponse,
    context: ChatCompatibilityContext,
  ): Promise<DispatchedResponse> {
    const { request, config, secrets, memoScope, url } = context;
    if (!isStrictChatShapeRejection(failed.response.status)) return failed;
    try {
      const payload = await this.readErrorBody(failed.response, config, secrets, failed.signal);
      if (
        shouldPreserveProviderRejection(failed.response.status, payload) ||
        !isNamedStreamFieldRejection(payload)
      ) {
        mapHttpError(failed.response, config.modelId, secrets, payload);
      }
    } finally {
      failed.dispose();
    }
    this.logChatCompatibilityRetry(url, config, failed.response.status, "stream");
    callChatCompatibility.set(this.deps.compatibilityCallScope ?? request, "whole-body");
    const retry = await this.dispatchWithOutputTokenFallback(request, config, (field) =>
      this.dispatchWithinBudget(context, { stream: false, includeUsage: true, field }),
    );
    if (retry.response.ok) rememberChatCompatibility(memoScope, url, "whole-body", this.now());
    return retry;
  }

  // The output-token field a request sends: an operator's explicit field, else the one this endpoint
  // turned out to accept (#3639), else the model-family default; none without an output bound.
  private outputTokenFieldFor(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
  ): OutputTokenField | undefined {
    if (request.maxOutputTokens === undefined) return undefined;
    const remembered = rememberedOutputTokenField(
      this.deps.compatibilityMemoScope ?? config,
      chatCompletionsUrl(config),
    );
    // The call's own correction wins over the endpoint memo: the deployment behind a remembered
    // field can have changed, and this call has just been told by name which field it refuses.
    return (
      config.outputTokenParameter ??
      callOutputTokenFields.get(this.deps.compatibilityCallScope ?? request) ??
      remembered ??
      sentOutputTokenField(request, config)
    );
  }

  // #3639: a deployment whose name hides its model family gets the wrong output-token field — a
  // GPT-5 deployment named "prod-chat" is sent max_tokens and rejects it. A strict-shape rejection
  // that says the field sent is unsupported is answered once with the other field; the endpoint
  // keeps that field only once it was accepted, so no other rejection can poison its later
  // requests. Any other rejection comes back unread, and an explicit outputTokenParameter wins.
  private async dispatchWithOutputTokenFallback(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
    send: OutputTokenSend,
  ): Promise<DispatchedResponse> {
    const field = this.outputTokenFieldFor(request, config);
    const first = await send(field);
    if (!this.mayRetryOutputTokenField(first, field, config)) return first;
    const secrets = [config.apiKey, config.baseUrl];
    const payload = await this.rejectionPayload(first, config, secrets);
    if (field === undefined || !rejectsOutputTokenField(payload, field)) return first;
    first.dispose();
    const url = chatCompletionsUrl(config);
    const other = OTHER_OUTPUT_TOKEN_FIELD[field];
    this.logChatCompatibilityRetry(url, config, first.response.status, field);
    // Recorded before the other field is sent (Codex review #9): the provider refused `field` by
    // name, so this logical call's next attempt starts from `other` even when the corrected request
    // resets before its headers or answers 503. Not remembered for the endpoint, so no other
    // rejection can poison later requests; that memo keeps only a field that was accepted.
    const callScope = this.deps.compatibilityCallScope ?? request;
    callOutputTokenFields.set(callScope, other);
    const retry = await send(other);
    if (retry.response.ok) {
      rememberOutputTokenField(this.deps.compatibilityMemoScope ?? config, url, other);
    } else if (!(await this.failedForAnotherReason(retry, other, config, secrets))) {
      // The provider refuses the other field by name as well: the call pins neither.
      callOutputTokenFields.delete(callScope);
    }
    return retry;
  }

  // A failed retry that does not reject the field it sent: a reasoning or stream-shape rejection,
  // or a failure of the provider itself (an overload, a gateway timeout).
  private async failedForAnotherReason(
    retry: DispatchedResponse,
    field: OutputTokenField,
    config: ModelProviderConfig,
    secrets: readonly string[],
  ): Promise<boolean> {
    if (!isStrictChatShapeRejection(retry.response.status)) return true;
    const payload = await this.rejectionPayload(retry, config, secrets);
    return !rejectsOutputTokenField(payload, field);
  }

  private withRememberedReasoningOmission(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
    url: string,
  ): ProviderGatewayRequest {
    const preference = request.reasoningPreference;
    if (preference === undefined) return request;
    const sent = this.mayPreferReasoning(request, preference, config, url);
    return sent ? request : { ...request, reasoningPreference: undefined };
  }

  private reasoningCall(request: ProviderGatewayRequest): ReasoningCallState {
    const callScope = this.deps.compatibilityCallScope ?? request;
    const state = reasoningCalls.get(callScope) ?? { carriedLevel: false };
    reasoningCalls.set(callScope, state);
    return state;
  }

  // Whether this deployment gets the request's reasoning preference: not after it rejected that
  // value, and "low" only where its capability lists that level or it was seen reasoning
  // (reasoningObservedEndpoints). A list can be wrong, so a listed level is dropped on a refusal too.
  // An "off" that was rejected leaves the field away, so a later answer to it counts as the model's
  // default; a "low" learned that way costs one rejected request where the deployment refuses it.
  private mayPreferReasoning(
    request: ProviderGatewayRequest,
    preference: ReasoningPreference,
    config: ModelProviderConfig,
    url: string,
  ): boolean {
    const state = this.reasoningCall(request);
    state.preference ??= this.decideReasoningPreference(preference, config, url);
    return state.preference === "sent";
  }

  private decideReasoningPreference(
    preference: ReasoningPreference,
    config: ModelProviderConfig,
    url: string,
  ): NonNullable<ReasoningCallState["preference"]> {
    const scope = this.deps.compatibilityMemoScope ?? config;
    if (reasoningOmitted(scope, reasoningMemoKey(url, config.modelId, preference))) {
      return "omitted";
    }
    const allowed =
      preference === "off" ||
      this.deps.declaredReasoningEfforts?.includes(preference) === true ||
      reasoningObserved(scope, reasoningEndpointKey(url, config.modelId));
    return allowed ? "sent" : "held-back";
  }

  // What the dispatch line says about the request's reasoning preference.
  private reasoningPreferenceOutcome(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
    url: string,
  ): ReasoningPreferenceOutcome | undefined {
    const preference = request.reasoningPreference;
    if (preference === undefined) return undefined;
    if (!sendsReasoningPreference(request, config)) return "overridden";
    this.mayPreferReasoning(request, preference, config, url);
    return this.reasoningCall(request).preference;
  }

  // The preference this request puts on the wire, decided before the call.
  private sentReasoningPreference(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
    url: string,
  ): ReasoningPreference | undefined {
    const preference = request.reasoningPreference;
    if (preference === undefined || !sendsReasoningPreference(request, config)) return undefined;
    return this.mayPreferReasoning(request, preference, config, url) ? preference : undefined;
  }

  // Notes a deployment whose whole answer body shows reasoning (#4844).
  private noteReasoningOf(
    request: GatewayCallRequest,
    config: ModelProviderConfig,
    payload: unknown,
  ): void {
    const reasoning = reasoningOfChatPayload(payload);
    const usage = providerReportedUsageOf(isRecord(payload) ? payload.usage : undefined);
    const bytes = reasoning === undefined ? 0 : UTF8.encode(reasoning).byteLength;
    this.noteReasoning(request, config, usage?.reasoningTokens, bytes);
  }

  // Notes a deployment that reasoned in a completed answer to a request that put no reasoning level on
  // the wire (#4844): only the model's own default counts, so an effort a caller chose (a Workbench
  // turn's "high" that switches a model's reasoning on) never makes "low" look like a reduction.
  private noteReasoning(
    request: GatewayCallRequest,
    config: ModelProviderConfig,
    reasoningTokens: number | undefined,
    reasoningBytes: number,
  ): void {
    // A "low" preference that was held back put no level on the wire, so a model only the learner
    // uses still shows its default.
    if (this.reasoningCall(request).carriedLevel) return;
    if (!answerShowsReasoning(reasoningTokens, reasoningBytes)) return;
    const scope = this.deps.compatibilityMemoScope ?? config;
    const key = reasoningEndpointKey(chatCompletionsUrl(config), config.modelId);
    if (!reasoningObserved(scope, key)) rememberBounded(reasoningObservedEndpoints, scope, key);
  }

  // A request that only PREFERRED no reasoning (reasoningPreference "off") is answered once without
  // `reasoning_effort` when the provider names it as unsupported. Whether THIS request sent the
  // field is decided before the call, so concurrent requests that were all rejected all retry. The
  // omission holds for the rest of the logical call; the deployment remembers it only once the
  // retry was accepted, and forgets it again when the retry is rejected for that very field.
  private async dispatchWithReasoningFallback(
    request: ProviderGatewayRequest,
    config: ModelProviderConfig,
    run: () => Promise<DispatchedResponse>,
  ): Promise<DispatchedResponse> {
    const url = chatCompletionsUrl(config);
    const scope = this.deps.compatibilityMemoScope ?? config;
    const sent = this.sentReasoningPreference(request, config, url);
    const first = await run();
    if (
      sent === undefined ||
      first.response.ok ||
      !isStrictChatShapeRejection(first.response.status)
    ) {
      return first;
    }
    const secrets = [config.apiKey, config.baseUrl];
    const payload = await this.rejectionPayload(first, config, secrets);
    if (isContextOverflow(first.response.status, payload)) return first;
    if (!rejectsReasoningEffortParameter(payload)) return first;
    const key = reasoningMemoKey(url, config.modelId, sent);
    first.dispose();
    this.logChatCompatibilityRetry(url, config, first.response.status, "reasoning_effort");
    this.reasoningCall(request).preference = "omitted";
    const retry = await run();
    if (retry.response.ok) rememberReasoningOmitted(scope, key);
    else await this.forgetIfRejectedAgain(retry, config, scope, key);
    return retry;
  }

  private async forgetIfRejectedAgain(
    retry: DispatchedResponse,
    config: ModelProviderConfig,
    scope: object,
    key: string,
  ): Promise<void> {
    if (!isStrictChatShapeRejection(retry.response.status)) return;
    const secrets = [config.apiKey, config.baseUrl];
    const payload = await this.rejectionPayload(retry, config, secrets);
    if (rejectsReasoningEffortParameter(payload)) forgetReasoningOmitted(scope, key);
  }

  private mayRetryOutputTokenField(
    first: DispatchedResponse,
    field: OutputTokenField | undefined,
    config: ModelProviderConfig,
  ): boolean {
    return (
      field !== undefined &&
      config.outputTokenParameter === undefined &&
      !first.response.ok &&
      isStrictChatShapeRejection(first.response.status)
    );
  }

  private logChatCompatibilityRetry(
    url: string,
    config: ModelProviderConfig,
    status: number,
    omittedField:
      "stream_options" | "stream" | "reasoning_effort" | OutputTokenField | SamplingField,
  ): void {
    this.log.write(
      activityLogEvent(
        CHAT_REQUEST_COMPATIBILITY_RETRY_OPERATION,
        { level: "warn", status, correlationId: logCorrelationId(this.log) },
        {
          endpointDigest: sha256Hex(logEndpointHost(url) ?? "invalid-endpoint"),
          modelId: logModelId(config.modelId),
          omittedField,
        },
      ),
    );
  }

  private mapDispatchError(
    error: unknown,
    config: ModelProviderConfig,
    signal: AbortSignal,
    secrets: readonly string[],
  ): Error {
    if (signal.aborted) {
      return requestAbortError(signal, config.modelId, secrets);
    }
    const egressError = mapOutboundEgressError(error, secrets);
    if (egressError !== undefined) {
      return egressError;
    }
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return new TimeoutError(`request for '${config.modelId}' timed out`, secrets);
    }
    return new TransportError(`transport failure contacting '${config.modelId}'`, secrets);
  }

  private async readBody(
    response: Response,
    config: ModelProviderConfig,
    secrets: readonly string[],
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      return await readJsonCapped(response);
    } catch (error) {
      if (signal.aborted) {
        throw requestAbortError(signal, config.modelId, secrets, "while reading body");
      }
      if (
        error instanceof GatewayResponseBodyValidationError &&
        error.validation === "size-exceeded"
      ) {
        throw new ProviderResponseInvalidError(config.modelId, error.validation, secrets);
      }
      throw new TransportError(`provider sent an unreadable body for '${config.modelId}'`, secrets);
    }
  }

  private async readErrorBody(
    response: Response,
    config: ModelProviderConfig,
    secrets: readonly string[],
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      return await readJsonCapped(response);
    } catch {
      if (signal.aborted) {
        throw requestAbortError(signal, config.modelId, secrets, "while reading error body");
      }
      return null;
    }
  }
}
