import { raceAbortDeadline, type AbortDeadlineOptions } from "./abort-race.js";
import type { IncomingMessage } from "node:http";
import {
  CallerDeadlineError,
  CancelledError,
  TimeoutError,
  TransportError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import {
  isConversationEligibleModel,
  listConfiguredCapabilities,
  requestGatewayReadinessChatCompletion,
  verifyEmbeddingCapability,
  selectConfiguredModel,
  toolCallingConfigurationFingerprint,
  type GatewayConfig,
  type EmbeddingCapabilityCheck,
  type ModelCapability,
  type ModelProviderConfig,
  type UsageMetadata,
} from "@oscharko-dev/keiko-model-gateway";
import {
  GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS,
  GATEWAY_SILENCE_FLOOR_MS,
} from "@oscharko-dev/keiko-model-gateway/internal/resilience";
import { readJsonCapped, readSseStream } from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  isInconclusiveReadinessProbe,
  PROBE_GATEWAY_BUSY_WARNING,
  PROBE_TIMED_OUT_WARNING,
  PROBE_UNREACHABLE_WARNING,
  PROBE_STOPPED_WARNING,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  GatewayReadinessOptions,
  GatewayReadinessProbeName,
  GatewayReadinessProbeResult,
  GatewayReadinessReport,
  GatewayReadinessRequest,
  GatewayReadinessSurface,
  GatewayToolCallingOutcome,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  activityLogEvent,
  defineActivityLogOperation,
  withActivityLogParentCorrelation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { gatewayVerificationFromProbeOutcome } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import { maxUtf8BytesForTokenBudget } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import {
  codingWorkbenchModelEligibility,
  electConversationDefault,
  isCodingWorkbenchReadinessCandidate,
  preferredConversationModelOrder,
  selectCodingWorkbenchReadinessCandidate,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { CODING_WORKBENCH_MINIMUM_CODING_CONTEXT_PROMPT_TOKENS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type {
  UiHandlerDeps,
  VerifiedModelCapabilityFields,
  VerifiedModelCapabilityObservation,
} from "./deps.js";
import {
  conversationReadinessAgeMs,
  currentConversationReadinessObservation,
  currentConversationReadinessPresentation,
  preferActivatedModels,
  currentConversationReady,
  currentGatewayConfig,
  recordExplicitModelUse,
} from "./deps.js";
import { newCorrelationId } from "./correlation.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticRecord,
} from "./diagnostics-log.js";
import {
  requestRerankerProbe,
  rerankerProbePassed,
  type RerankerProbeSelection,
} from "./gateway-reranker-probe.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { readBoundedRequestBody, RequestBodyTooLargeError } from "./bounded-request-body.js";
import {
  admittedGatewayProbeOutputLimit,
  gatewayProbeErrorEvidence,
  probeGatewayToolCallingVerdict,
  probeUsage,
  reserveGatewayProbeSpend,
  settleGatewayProbeSpend,
  transientGatewayStatus,
  type GatewayProbeSpendContext,
  type ToolCallingProbeVerdict,
} from "./gateway-tool-calling-probe.js";
import {
  reconcileGatewayContextWindowReadiness,
  reconcileGatewayToolCallingReadiness,
} from "./gateway-setup.js";
import { createRequestCancellation } from "./request-cancellation.js";
import { processServerLogSink } from "./process-log-sink.js";
import { createEmbeddingAdapter } from "./local-knowledge-grounded-qa.js";
import { normalizedEndpointFingerprint } from "./embedding-provider-identity.js";
import { currentRedactionSecrets } from "./redaction-secrets.js";
// #3557 review finding A: the one owning projection from a candidate model id to Activity Log
// evidence — reused here so a readiness line never carries a value that would fail
// `activityLogEvent`'s own opaque-id validation and silently drop the whole line.
import { modelIdEvidence } from "./observability/model-id-evidence.js";

const DEFAULT_PROBES: readonly GatewayReadinessProbeName[] = [
  "chat",
  "streaming",
  "tool_calling",
  "json_schema",
  "embedding",
];
const DEEP_PROBES: readonly GatewayReadinessProbeName[] = [
  "reranker",
  "reasoning",
  "image_input",
  "document_input",
  "long_context",
];
const ALL_PROBES = new Set<GatewayReadinessProbeName>([...DEFAULT_PROBES, ...DEEP_PROBES]);
const VERIFIED_CAPABILITY_PROBES = [
  ["streaming", "streaming"],
  ["toolCalling", "tool_calling"],
  ["structuredOutput", "json_schema"],
  ["reasoningOutput", "reasoning"],
  ["imageInput", "image_input"],
  ["documentInput", "document_input"],
  ["embedding", "embedding"],
  ["reranker", "reranker"],
] as const satisfies readonly (readonly [
  keyof GatewayReadinessReport["verifiedCapabilities"],
  GatewayReadinessProbeName,
])[];
const MAX_MODEL_ID_CHARS = 240;
const MAX_BODY_BYTES = 64_000;
const MAX_CONTEXT_TOKENS = 128_000;
const DEFAULT_LONG_CONTEXT_TOKENS = 32_000;
const EXTENDED_LONG_CONTEXT_TOKENS = 64_000;
const MAX_PROVIDER_RESPONSE_BYTES = 500_000;
const RED_PIXEL_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const MINI_PDF_DATA_URL =
  "data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMTQ0XSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA2MSA+PgpzdHJlYW0KQlQKL0YxIDE4IFRmCjUwIDgwIFRkCihLRUlLTyBQREYgUkVBRElORVNTIFBST0JFKSBUagpFVApzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCjAwMDAwMDAyNjIgMDAwMDAgbiAKMDAwMDAwMDM3MyAwMDAwMCBuIAp0cmFpbGVyCjw8IC9Sb290IDEgMCBSIC9TaXplIDYgPj4Kc3RhcnR4cmVmCjQ0MgolJUVPRgo=";

// The checked model, only ever as the digest `observability/model-id-evidence.ts` projects: a
// model id is operator-chosen text that no check proves body-free (#3557 review).
const GATEWAY_READINESS_MODEL_ID_FIELDS = {
  modelIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
} as const;

// #4351: how the two-step tool-calling check ended; present only when that probe ran.
const GATEWAY_READINESS_TOOL_OUTCOME_FIELDS = {
  toolCallingOutcome: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: [
      "called-unforced",
      "called-only-forced",
      "forced-refused",
      "no-call",
      "tools-refused",
      "inconclusive",
    ],
  },
} as const;

// #3591 (1.1.7): the bound each probe of a run actually ran under, so an operator can tell from
// the start line which deadline governed a probe that timed out or took minutes. The probes
// against the selected chat provider share one bound, which a floor may raise above the
// configured timeout (`probeProvider`); the long-context probe carries its own, higher floor; the
// embedding and reranker probes run against their own providers under the retrieval floor. Each
// field is present only when its probe is part of the run and its provider is configured.
const GATEWAY_READINESS_PROBE_TIMEOUT_FIELDS = {
  chatProbeTimeoutMs: { type: "integer", dataClass: "duration", required: false },
  longContextProbeTimeoutMs: { type: "integer", dataClass: "duration", required: false },
  embeddingProbeTimeoutMs: { type: "integer", dataClass: "duration", required: false },
  rerankerProbeTimeoutMs: { type: "integer", dataClass: "duration", required: false },
} as const;

export interface ProbeTimeoutEvidence {
  chatProbeTimeoutMs?: number;
  longContextProbeTimeoutMs?: number;
  embeddingProbeTimeoutMs?: number;
  rerankerProbeTimeoutMs?: number;
}

// #3578: why the Coding Workbench's own verification started an automatic run, and which policy
// asked for it. Both are present only on a run the Workbench verification started; an on-demand
// conversation probe carries neither. `never-proven` is a chat model nobody has concluded tool
// calling for, `proof-renewal` a model whose forced tool-call proof lapsed or was withdrawn, and
// `context-window` a model that needs only its window proven. `profile-read` is the Workbench
// opening its gateway profile; `startup` is the recognised-LiteLLM readiness at process start.
const WORKBENCH_PROBE_BASES = ["never-proven", "proof-renewal", "context-window"] as const;
const WORKBENCH_PROBE_TRIGGERS = ["profile-read", "startup"] as const;
// #4351: why a basic-chat check of one model started. Keiko sends an inference request only to a
// model a person uses: `startup` is the elected default, `fallback` the next model of the election
// order after the default failed definitively, `selection` a person's first explicit pick of a
// model without a current observation. Settings verification is its own operation.
const CONVERSATION_CHECK_REASONS = ["startup", "fallback", "selection"] as const;
type ConversationCheckReason = (typeof CONVERSATION_CHECK_REASONS)[number];
type WorkbenchProbeBasis = (typeof WORKBENCH_PROBE_BASES)[number];
type WorkbenchProbeTrigger = (typeof WORKBENCH_PROBE_TRIGGERS)[number];

/** What the Workbench's verification records about the automatic run it starts. */
interface WorkbenchRunEvidence {
  readonly basis: WorkbenchProbeBasis;
  readonly trigger: WorkbenchProbeTrigger;
  /** Why this proof started, for the scope line that is written when its request is sent. */
  readonly scopeReason: ConversationCheckReason;
}

const GATEWAY_READINESS_AUTOMATIC_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.readiness.automatic.started",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-readiness.logAutomaticReadinessStarted",
  fields: {
    ...GATEWAY_READINESS_MODEL_ID_FIELDS,
    ...GATEWAY_READINESS_PROBE_TIMEOUT_FIELDS,
    probeCount: { type: "integer", dataClass: "count", required: true },
    backgroundAttempt: { type: "integer", dataClass: "count", required: false },
    probeBasis: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: WORKBENCH_PROBE_BASES,
    },
    probeTrigger: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: WORKBENCH_PROBE_TRIGGERS,
    },
    checkReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: CONVERSATION_CHECK_REASONS,
    },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.readiness.automatic.started.line"],
  releaseImpact: "patch",
});

// #4351: Keiko lists every model a gateway offers through metadata requests, which is free, and
// loads only the models a person uses. One line per decision records how many models of the kind
// were listed, how many of them the decision checks, and why: the log alone then shows that an
// unselected model received no inference request.
const GATEWAY_READINESS_SCOPE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.readiness.scope",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-readiness.logReadinessScope",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CONVERSATION_CHECK_REASONS,
    },
    modelKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["chat", "embedding", "tool-calling"],
    },
    listedModelCount: { type: "integer", dataClass: "count", required: true },
    checkedModelCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.readiness.scope.line"],
  releaseImpact: "patch",
});

const GATEWAY_READINESS_AUTOMATIC_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.readiness.automatic.completed",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-readiness.logAutomaticReadinessCompleted",
  fields: {
    ...GATEWAY_READINESS_MODEL_ID_FIELDS,
    overallStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ready", "partial", "failed"],
    },
    probeCount: { type: "integer", dataClass: "count", required: true },
    // Tokens the long-context probe proved. Present only when that probe ran and passed; a stored
    // context window below it is raised to it by the same run, so the raise is reconstructable.
    verifiedContextTokens: { type: "integer", dataClass: "count", required: false },
    // #3591: probes that ended without a verdict (timed out, unreachable, or a transient gateway
    // status). They decide the short re-probe cooldown, so the decision is reconstructable.
    inconclusiveProbeCount: { type: "integer", dataClass: "count", required: false },
    ...GATEWAY_READINESS_TOOL_OUTCOME_FIELDS,
  },
  diagnosticWhen: [{ field: "overallStatus", values: ["partial", "failed"] }],
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.readiness.automatic.completed.line"],
  releaseImpact: "patch",
});

// #4115: a single-slot local model that is still busy with another generation lets the chat probe
// time out (or answers 429/503). That is no verdict on a model this configuration generation
// already proved ready, so the proof is kept and renewed instead of being replaced with not-ready,
// which hid the model from the Workbench picker while standalone OpenCode simply waited for it.
const GATEWAY_READINESS_BUSY_RETAINED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.readiness.busy-retained",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-readiness.retainBusyConversationReadiness",
  fields: {
    ...GATEWAY_READINESS_MODEL_ID_FIELDS,
    busySignal: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["probe-timeout", "gateway-overloaded"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.readiness.busy-retained.line"],
  releaseImpact: "patch",
});

// Where a person started an explicit activation (U-12): the route is the same, the surface is the
// one closed fact the log adds. Absent on the wire means the Settings > Models list.
const READINESS_WIRE_SURFACES: readonly GatewayReadinessSurface[] = ["coding-workbench", "chat"];
const READINESS_LOG_SURFACES = ["settings", "coding-workbench", "chat"] as const;
type ReadinessLogSurface = (typeof READINESS_LOG_SURFACES)[number];

// Readiness checks explicitly started in Settings use these operations. Configuration-owned
// startup chat checks and the Workbench's separate capability checks retain the automatic
// operations (`gateway.readiness.automatic.*`); conversation entry points start no probes.
const GATEWAY_READINESS_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.readiness.started",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-readiness.logReadinessStarted",
  fields: {
    ...GATEWAY_READINESS_MODEL_ID_FIELDS,
    trigger: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["settings"],
    },
    surface: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: READINESS_LOG_SURFACES,
    },
    ...GATEWAY_READINESS_PROBE_TIMEOUT_FIELDS,
    probeCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.readiness.started.line"],
  releaseImpact: "patch",
});

const GATEWAY_READINESS_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.readiness.completed",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-readiness.logReadinessCompleted",
  fields: {
    ...GATEWAY_READINESS_MODEL_ID_FIELDS,
    trigger: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["settings"],
    },
    surface: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: READINESS_LOG_SURFACES,
    },
    overallStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ready", "partial", "failed"],
    },
    probeCount: { type: "integer", dataClass: "count", required: true },
    inconclusiveProbeCount: { type: "integer", dataClass: "count", required: false },
    ...GATEWAY_READINESS_TOOL_OUTCOME_FIELDS,
    embeddingModelIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    embeddingDimensions: { type: "integer", dataClass: "count", required: false },
  },
  diagnosticWhen: [{ field: "overallStatus", values: ["partial", "failed"] }],
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.readiness.completed.line"],
  releaseImpact: "patch",
});

// A conversation request may join a configuration-owned startup check already running for its
// model, without starting or retrying a probe. Its timeline links to that check's evidence through
// the existing parent correlation (#3557, #3559).
const GATEWAY_READINESS_AUTOMATIC_JOINED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.readiness.automatic.joined",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-readiness.logAutomaticReadinessJoined",
  fields: {
    ...GATEWAY_READINESS_MODEL_ID_FIELDS,
    generation: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.readiness.automatic.joined.line"],
  releaseImpact: "patch",
});

const GATEWAY_READINESS_AUTOMATIC_WITHHELD_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.readiness.automatic.withheld",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-readiness.logAutomaticReadinessWithheld",
  fields: {
    ...GATEWAY_READINESS_MODEL_ID_FIELDS,
    reason: { type: "string", dataClass: "closed-enum", required: true, values: ["live-run"] },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.readiness.automatic.withheld.line"],
  releaseImpact: "patch",
});

/** Who started a non-automatic readiness check: the settings dialog. */
type GatewayReadinessTrigger = "settings";

type ProbeStatus = GatewayReadinessProbeResult["status"];

export type { GatewayToolCallingProbeStatus } from "./gateway-tool-calling-probe.js";

interface ParsedReadinessBody {
  readonly parsed: GatewayReadinessRequest;
}

interface ProviderRequestOptions {
  readonly stream?: boolean | undefined;
}

interface ProviderSelection {
  readonly config: GatewayConfig;
  readonly provider: ModelProviderConfig;
  readonly capability: ModelCapability | undefined;
}

function error(code: string, message: string, status = 400): RouteResult {
  return { status, body: { error: { code, message } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProbeName(value: unknown): value is GatewayReadinessProbeName {
  return typeof value === "string" && ALL_PROBES.has(value as GatewayReadinessProbeName);
}

// Consolidated onto the shared bounded reader (#2902 w5-sse-counters) — the cap above is
// unchanged, only the ad hoc listener wiring is gone.
async function readJsonBody(
  req: IncomingMessage,
  correlationId?: string,
): Promise<ParsedReadinessBody | RouteResult> {
  let raw: string;
  try {
    raw = await readBoundedRequestBody(req, MAX_BODY_BYTES, undefined, correlationId);
  } catch (bodyError) {
    if (bodyError instanceof RequestBodyTooLargeError) {
      return error("PAYLOAD_TOO_LARGE", "Readiness request body exceeds the size limit.", 413);
    }
    return error("BAD_REQUEST", "The readiness request body could not be read.");
  }
  let parsed: unknown;
  try {
    parsed = raw.trim().length === 0 ? {} : JSON.parse(raw);
  } catch {
    return error("BAD_REQUEST", "The readiness request body must be valid JSON.");
  }
  if (!isRecord(parsed)) {
    return error("BAD_REQUEST", "The readiness request body must be a JSON object.");
  }
  return { parsed: parseReadinessRequest(parsed) };
}

function parseReadinessRequest(raw: Record<string, unknown>): GatewayReadinessRequest {
  const modelId =
    typeof raw.modelId === "string" && raw.modelId.trim().length > 0
      ? raw.modelId.trim().slice(0, MAX_MODEL_ID_CHARS)
      : undefined;
  return {
    ...(modelId !== undefined ? { modelId } : {}),
    ...(isRecord(raw.options) ? { options: parseReadinessOptions(raw.options) } : {}),
  };
}

function parseReadinessOptions(raw: Record<string, unknown>): GatewayReadinessOptions {
  const probes = Array.isArray(raw.probes) ? uniqueProbeNames(raw.probes) : undefined;
  const includeDeepProbes =
    typeof raw.includeDeepProbes === "boolean" ? raw.includeDeepProbes : undefined;
  const maxContextTokens =
    typeof raw.maxContextTokens === "number" && Number.isFinite(raw.maxContextTokens)
      ? Math.max(1, Math.min(MAX_CONTEXT_TOKENS, Math.trunc(raw.maxContextTokens)))
      : undefined;
  const purpose = raw.purpose === "coding-workbench-auto" ? raw.purpose : undefined;
  return {
    ...(probes !== undefined ? { probes } : {}),
    ...(includeDeepProbes !== undefined ? { includeDeepProbes } : {}),
    ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
    ...readinessSurfaceOption(raw.surface),
  };
}

// Only a closed value is accepted from the wire; anything else leaves the surface absent.
function readinessSurfaceOption(value: unknown): { readonly surface?: GatewayReadinessSurface } {
  const surface = READINESS_WIRE_SURFACES.find((candidate) => candidate === value);
  return surface === undefined ? {} : { surface };
}

function uniqueProbeNames(values: readonly unknown[]): readonly GatewayReadinessProbeName[] {
  const out: GatewayReadinessProbeName[] = [];
  for (const value of values) {
    if (isProbeName(value) && !out.includes(value)) {
      out.push(value);
    }
  }
  return out.length > 0 ? out : [...DEFAULT_PROBES];
}

// Every run proves basic chat first, except the Workbench's own verification of a model whose
// conversation readiness this configuration generation already holds: it sends only the probes it
// asked for, so a pick never adds a chat request (docs/feature-contracts.md).
function chatAlreadyProven(
  deps: UiHandlerDeps,
  modelId: string,
  options: GatewayReadinessOptions | undefined,
): boolean {
  if (options?.purpose !== "coding-workbench-auto") return false;
  const observed = deps.gatewayConfig?.verifiedCapability(modelId);
  return (
    observed?.fields.conversationReady === true &&
    observed.generation === deps.gatewayConfig?.generation()
  );
}

function requestedProbeNames(
  options: GatewayReadinessOptions | undefined,
  chatProven: boolean,
): readonly GatewayReadinessProbeName[] {
  const base = options?.probes ?? DEFAULT_PROBES;
  const names = new Set<GatewayReadinessProbeName>(chatProven ? base : ["chat", ...base]);
  if (options?.includeDeepProbes === true) {
    for (const probe of DEEP_PROBES) names.add(probe);
  }
  return Array.from(names);
}

function chooseProvider(
  config: GatewayConfig | undefined,
  requestedModelId: string | undefined,
  options: GatewayReadinessOptions | undefined,
): ProviderSelection | RouteResult {
  if (config === undefined || config.providers.length === 0) {
    return error("NO_MODEL", "Configure a gateway before running readiness checks.");
  }
  const firstProvider = config.providers[0];
  if (firstProvider === undefined) {
    return error("NO_MODEL", "Configure a gateway before running readiness checks.");
  }
  const capabilities = listConfiguredCapabilities(config);
  const modelId = selectReadinessModelId(
    capabilities,
    requestedModelId,
    options,
    firstProvider.modelId,
  );
  if (typeof modelId !== "string") return modelId;
  const provider = config.providers.find((candidate) => candidate.modelId === modelId);
  if (provider === undefined) {
    return error("NO_MODEL", "Select a configured chat model before running readiness checks.");
  }
  const capability = capabilities.find((candidate) => candidate.id === provider.modelId);
  if (capability !== undefined && !isConversationEligibleModel(capability)) {
    return error(
      "NO_MODEL",
      "Select a conversation-capable model before running readiness checks.",
    );
  }
  return { config, provider, capability };
}

function selectReadinessModelId(
  capabilities: readonly ModelCapability[],
  requestedModelId: string | undefined,
  options: GatewayReadinessOptions | undefined,
  fallbackModelId: string,
): string | RouteResult {
  if (options?.purpose !== "coding-workbench-auto") {
    return (
      requestedModelId ??
      capabilities.find((capability) => isConversationEligibleModel(capability))?.id ??
      fallbackModelId
    );
  }
  const candidate =
    requestedModelId === undefined
      ? selectCodingWorkbenchReadinessCandidate(capabilities)
      : capabilities.find((capability) => capability.id === requestedModelId);
  if (candidate === undefined || !isCodingWorkbenchReadinessCandidate(candidate)) {
    return error(
      "NO_MODEL",
      "Select a configured, workflow-eligible coding model before automatic verification.",
    );
  }
  return candidate.id;
}

function logAutomaticReadinessStarted(
  deps: UiHandlerDeps,
  correlationId: string,
  modelId: string,
  probeCount: number,
  timeouts: ProbeTimeoutEvidence,
  origin: {
    readonly backgroundAttempt?: number | undefined;
    readonly workbench?: WorkbenchRunEvidence | undefined;
    readonly checkReason?: ConversationCheckReason | undefined;
  } = {},
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_AUTOMATIC_STARTED_OPERATION,
      { correlationId },
      {
        ...modelIdEvidence(modelId),
        ...timeouts,
        probeCount,
        ...(origin.backgroundAttempt === undefined
          ? {}
          : { backgroundAttempt: origin.backgroundAttempt }),
        ...(origin.workbench === undefined
          ? {}
          : { probeBasis: origin.workbench.basis, probeTrigger: origin.workbench.trigger }),
        ...(origin.checkReason === undefined ? {} : { checkReason: origin.checkReason }),
      },
    ),
  );
}

// What the one-line readiness outcome operations below share: who owns them and how they project.
const READINESS_OUTCOME_OPERATION_IDENTITY = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "gateway",
  owner: "keiko-server",
} as const;
const READINESS_OUTCOME_OPERATION_SHAPE = {
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  releaseImpact: "patch",
} as const;

// The completeness and loss accounting that each one-line outcome operation below states.
const OUTCOME_LINE_ACCOUNTING = {
  completeness: { type: "string", dataClass: "completeness-state", required: true },
  loss: { type: "string", dataClass: "loss-state", required: true },
} as const;

// #4351: what a person's explicit pick of a model did, under the pick's own correlation id.
const SELECTION_CHECK_OUTCOMES = [
  "started",
  "joined",
  "already-answered",
  "cooldown",
  "unknown-model",
  "bad-request",
  "failed",
] as const;
type SelectionCheckOutcome = (typeof SELECTION_CHECK_OUTCOMES)[number];

const GATEWAY_READINESS_SELECTION_OPERATION = defineActivityLogOperation({
  ...READINESS_OUTCOME_OPERATION_IDENTITY,
  op: "gateway.readiness.selection",
  emitter: "gateway-readiness.logSelectionOutcome",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: SELECTION_CHECK_OUTCOMES,
    },
    ...OUTCOME_LINE_ACCOUNTING,
  },
  proofIds: ["gateway.readiness.selection.line"],
  ...READINESS_OUTCOME_OPERATION_SHAPE,
});

// Manual model activation (ADR-0171 D2, amended 2026-11-16): what a person's deactivation of a
// chat model did, under the request's own correlation id.
const DEACTIVATION_OUTCOMES = [
  "deactivated",
  "not-activated",
  "check-running",
  "unknown-model",
  "bad-request",
  "record-failed",
] as const;
type DeactivationOutcome = (typeof DEACTIVATION_OUTCOMES)[number];

const GATEWAY_READINESS_DEACTIVATION_OPERATION = defineActivityLogOperation({
  ...READINESS_OUTCOME_OPERATION_IDENTITY,
  op: "gateway.readiness.deactivation",
  emitter: "gateway-readiness.logDeactivationOutcome",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: DEACTIVATION_OUTCOMES,
    },
    ...OUTCOME_LINE_ACCOUNTING,
  },
  proofIds: ["gateway.readiness.deactivation.line"],
  ...READINESS_OUTCOME_OPERATION_SHAPE,
});

function logSelectionOutcome(
  deps: UiHandlerDeps,
  correlationId: string,
  outcome: SelectionCheckOutcome,
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_SELECTION_OPERATION,
      { correlationId },
      { outcome, completeness: "complete", loss: "none" },
    ),
  );
}

function logDeactivationOutcome(
  deps: UiHandlerDeps,
  correlationId: string,
  outcome: DeactivationOutcome,
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_DEACTIVATION_OPERATION,
      { correlationId },
      { outcome, completeness: "complete", loss: "none" },
    ),
  );
}

function logReadinessScope(
  deps: UiHandlerDeps,
  correlationId: string,
  scope: {
    readonly reason: ConversationCheckReason;
    readonly modelKind: "chat" | "embedding" | "tool-calling";
    readonly listedModelCount: number;
    readonly checkedModelCount: number;
  },
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_SCOPE_OPERATION,
      { correlationId },
      { ...scope, completeness: "complete", loss: "none" },
    ),
  );
}

// The bounds the run's probes are about to run under: `probeProvider` for the chat-provider
// probes, and the retrieval floor the embedding and rerank adapters apply to the configured
// timeout of their own providers (`openai-embedding-adapter.ts`, `rerank-adapter.ts`).
export function probeTimeoutEvidence(
  config: GatewayConfig,
  provider: ModelProviderConfig,
  names: readonly GatewayReadinessProbeName[],
  options: GatewayReadinessOptions | undefined,
): ProbeTimeoutEvidence {
  const evidence: ProbeTimeoutEvidence = {
    chatProbeTimeoutMs: probeProvider(provider, "chat", options).timeoutMs,
  };
  if (names.includes("long_context")) {
    evidence.longContextProbeTimeoutMs = probeProvider(provider, "long_context", options).timeoutMs;
  }
  const embedding = names.includes("embedding") ? chooseEmbeddingProvider(config) : undefined;
  if (embedding !== undefined) {
    evidence.embeddingProbeTimeoutMs = Math.max(
      embedding.timeoutMs,
      GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS,
    );
  }
  if (names.includes("reranker") && config.reranker !== undefined) {
    evidence.rerankerProbeTimeoutMs = Math.max(
      config.reranker.timeoutMs,
      GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS,
    );
  }
  return evidence;
}

function logAutomaticReadinessCompleted(
  deps: UiHandlerDeps,
  correlationId: string,
  report: GatewayReadinessReport,
): void {
  logAutomaticReadinessOutcome(deps, correlationId, report.modelId, {
    overallStatus: report.overallStatus,
    probeCount: report.probes.length,
    inconclusiveProbes: inconclusiveProbeCount(report),
    verifiedContextTokens: report.verifiedCapabilities.testedContextTokens,
    toolCallingOutcome: toolCallingOutcomeOf(report),
  });
}

function toolCallingOutcomeOf(
  report: GatewayReadinessReport,
): GatewayToolCallingOutcome | undefined {
  return report.probes.find((probe) => probe.name === "tool_calling")?.toolCallingOutcome;
}

function inconclusiveProbeCount(report: GatewayReadinessReport): number {
  return report.probes.filter(probeInconclusive).length;
}

function logAutomaticReadinessWithheld(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId: string,
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_AUTOMATIC_WITHHELD_OPERATION,
      { correlationId },
      { ...modelIdEvidence(modelId), reason: "live-run" },
    ),
  );
}

function logAutomaticReadinessJoined(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId: string,
  probeCorrelationId: string,
  generation: number,
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_AUTOMATIC_JOINED_OPERATION,
      {
        correlationId,
        ...(correlationId === probeCorrelationId
          ? {}
          : { parentCorrelationId: probeCorrelationId }),
      },
      {
        ...modelIdEvidence(modelId),
        generation,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

interface AutomaticReadinessOutcome {
  readonly overallStatus: GatewayReadinessReport["overallStatus"];
  readonly probeCount: number;
  readonly inconclusiveProbes: number;
  readonly verifiedContextTokens?: number | undefined;
  readonly toolCallingOutcome?: GatewayToolCallingOutcome | undefined;
}

function logAutomaticReadinessOutcome(
  deps: UiHandlerDeps,
  correlationId: string,
  modelId: string,
  outcome: AutomaticReadinessOutcome,
): void {
  const {
    overallStatus,
    probeCount,
    inconclusiveProbes,
    verifiedContextTokens,
    toolCallingOutcome,
  } = outcome;
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_AUTOMATIC_COMPLETED_OPERATION,
      { correlationId },
      {
        ...modelIdEvidence(modelId),
        overallStatus,
        probeCount,
        inconclusiveProbeCount: inconclusiveProbes,
        ...(verifiedContextTokens === undefined ? {} : { verifiedContextTokens }),
        ...(toolCallingOutcome === undefined ? {} : { toolCallingOutcome }),
      },
    ),
  );
}

function logReadinessStarted(
  deps: UiHandlerDeps,
  correlationId: string,
  trigger: GatewayReadinessTrigger,
  surface: ReadinessLogSurface,
  modelId: string,
  probeCount: number,
  timeouts: ProbeTimeoutEvidence,
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_STARTED_OPERATION,
      { correlationId },
      { ...modelIdEvidence(modelId), ...timeouts, trigger, surface, probeCount },
    ),
  );
}

function logReadinessCompleted(
  deps: UiHandlerDeps,
  correlationId: string,
  trigger: GatewayReadinessTrigger,
  surface: ReadinessLogSurface,
  report: GatewayReadinessReport,
  durationMs: number,
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_COMPLETED_OPERATION,
      { correlationId, durationMs },
      {
        ...modelIdEvidence(report.modelId),
        trigger,
        surface,
        overallStatus: report.overallStatus,
        probeCount: report.probes.length,
        inconclusiveProbeCount: inconclusiveProbeCount(report),
        ...toolCallingOutcomeEvidence(report),
        ...retrievalProbeEvidence(report),
      },
    ),
  );
}

function toolCallingOutcomeEvidence(report: GatewayReadinessReport): {
  readonly toolCallingOutcome?: GatewayToolCallingOutcome;
} {
  const toolCallingOutcome = toolCallingOutcomeOf(report);
  return toolCallingOutcome === undefined ? {} : { toolCallingOutcome };
}

function retrievalProbeEvidence(report: GatewayReadinessReport): {
  readonly embeddingModelIdDigest?: string;
  readonly embeddingDimensions?: number;
} {
  const modelId = report.probes.find((probe) => probe.name === "embedding")?.modelId;
  const dimensions = report.verifiedCapabilities.embeddingDimensions;
  return {
    ...(modelId === undefined
      ? {}
      : { embeddingModelIdDigest: modelIdEvidence(modelId).modelIdDigest }),
    ...(dimensions === undefined ? {} : { embeddingDimensions: dimensions }),
  };
}

// One run's start line: the Coding Workbench's automatic run keeps its own operation, and a run
// without a trigger is recorded by its configuration-owned initialization caller through the
// automatic operations, so nothing here may log it twice.
function logReadinessRunStarted(
  deps: UiHandlerDeps,
  run: ReadinessRunEvidence,
  selection: ProviderSelection,
  names: readonly GatewayReadinessProbeName[],
  options: GatewayReadinessOptions | undefined,
): void {
  const modelId = selection.provider.modelId;
  const timeouts = probeTimeoutEvidence(selection.config, selection.provider, names, options);
  if (run.automatic) {
    logAutomaticReadinessStarted(deps, run.correlationId, modelId, names.length, timeouts, {
      workbench: run.workbench,
    });
    // The provider is about to be called: only now is a tool-calling proof's scope line written.
    if (run.workbench !== undefined)
      logReadinessScope(deps, run.correlationId, {
        reason: run.workbench.scopeReason,
        modelKind: "tool-calling",
        listedModelCount: configuredChatModels(selection.config).length,
        checkedModelCount: 1,
      });
    return;
  }
  if (run.trigger === undefined) return;
  logReadinessStarted(
    deps,
    run.correlationId,
    run.trigger,
    run.surface,
    modelId,
    names.length,
    timeouts,
  );
}

// The legacy-named initialization helper records one configuration-owned startup chat check.
// Interactive requests never invoke it to start another check.
function logOnDemandProbeStarted(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
  correlationId: string,
  backgroundAttempt?: number,
  checkReason?: ConversationCheckReason,
): void {
  const selection = chooseProvider(holder.current(), modelId, ON_DEMAND_PROBE_OPTIONS);
  logAutomaticReadinessStarted(
    deps,
    correlationId,
    modelId,
    1,
    "status" in selection
      ? {}
      : probeTimeoutEvidence(
          selection.config,
          selection.provider,
          ["chat"],
          ON_DEMAND_PROBE_OPTIONS,
        ),
    { backgroundAttempt, checkReason },
  );
  const config = holder.current();
  if (checkReason !== undefined && config !== undefined)
    logReadinessScope(deps, correlationId, {
      reason: checkReason,
      modelKind: "chat",
      listedModelCount: configuredChatModels(config).length,
      checkedModelCount: 1,
    });
}

function logReadinessRunCompleted(
  deps: UiHandlerDeps,
  run: ReadinessRunEvidence,
  report: GatewayReadinessReport,
): void {
  if (run.automatic) {
    logAutomaticReadinessCompleted(deps, run.correlationId, report);
    return;
  }
  if (run.trigger === undefined) return;
  logReadinessCompleted(
    deps,
    run.correlationId,
    run.trigger,
    run.surface,
    report,
    Date.now() - run.startedAtMs,
  );
}

interface ReadinessRunEvidence {
  readonly correlationId: string;
  readonly automatic: boolean;
  readonly trigger: GatewayReadinessTrigger | undefined;
  readonly surface: ReadinessLogSurface;
  // Set only for a run the Workbench's own verification started (`runWorkbenchProbe`).
  readonly workbench: WorkbenchRunEvidence | undefined;
  readonly startedAtMs: number;
}

async function providerRequest(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
  body: Readonly<Record<string, unknown>>,
  options: ProviderRequestOptions = {},
): Promise<Response> {
  const spend = probeSpendContext(deps, config, provider, correlationId);
  const reservation = reserveGatewayProbeSpend(provider, spend);
  let response: Response;
  try {
    response = await requestGatewayReadinessChatCompletion({
      config,
      provider,
      body,
      ...(deps.gatewayReadinessFetch !== undefined
        ? { fetchImpl: deps.gatewayReadinessFetch }
        : {}),
      ...(deps.gatewayReadinessSignal === undefined ? {} : { signal: deps.gatewayReadinessSignal }),
      ...(options.stream === true ? { stream: true } : {}),
      ...admittedGatewayProbeOutputLimit(reservation, spend),
      maxResponseBytes: MAX_PROVIDER_RESPONSE_BYTES,
      // Every attempt and compatibility retry of this probe is recorded under its correlation.
      log: deps.activityLog ?? processServerLogSink(),
      correlationId,
      errorEvidence: gatewayProbeErrorEvidence,
    });
  } catch (error) {
    settleGatewayProbeSpend(reservation, undefined);
    throw error;
  }
  settleGatewayProbeSpend(
    reservation,
    await observedProbeUsage(response, spend, options.stream === true),
  );
  return response;
}

function probeSpendContext(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
): GatewayProbeSpendContext {
  return {
    env: deps.env,
    capability: providerCapability(config, provider),
    correlationId,
    redactionSecrets: currentRedactionSecrets(deps),
  };
}

async function observedProbeUsage(
  response: Response,
  spend: GatewayProbeSpendContext,
  streaming: boolean,
): Promise<UsageMetadata | undefined> {
  if (!response.ok || streaming) return undefined;
  try {
    return probeUsage(await readJsonCapped(response.clone(), MAX_PROVIDER_RESPONSE_BYTES), spend);
  } catch {
    return undefined;
  }
}

function providerCapability(
  config: GatewayConfig,
  provider: ModelProviderConfig,
): ModelCapability | undefined {
  return listConfiguredCapabilities(config).find(
    (capability) => capability.id === provider.modelId,
  );
}

// The embedding model the probe verifies is the one every binder binds — pod creation, full
// re-embed, repository semantic search and memory all take the preference
// `selectConfiguredModel({ kind: "embedding" })` applies (cheapest cost class first, the configured
// order breaking ties). A plain `find` took the first embedding LISTED, so a gateway with two
// engines was verified on a model nothing would ever use.
function chooseEmbeddingProvider(config: GatewayConfig): ModelProviderConfig | undefined {
  const modelId = selectConfiguredModel(config, { kind: "embedding" });
  return config.providers.find((provider) => provider.modelId === modelId);
}

async function probeEmbedding(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const provider = chooseEmbeddingProvider(config);
  if (provider === undefined) {
    return skipped("embedding", "No embedding-capable provider is configured.");
  }
  return {
    ...(await probeConfiguredEmbedding(deps, config, provider, correlationId)),
    modelId: provider.modelId,
  };
}

function embeddingCapabilityResult(
  outcome: EmbeddingCapabilityCheck,
  start: number,
): GatewayReadinessProbeResult {
  if (!outcome.ok)
    return result(
      "embedding",
      outcome.reason === "unsupported-model" ? "unsupported" : "failed",
      start,
      `Embedding endpoint could not be verified (${outcome.safeMessage}).`,
    );
  return result(
    "embedding",
    "passed",
    start,
    `Configured retrieval embedding endpoint returned ${outcome.identity.vectorDimensions.toString()} dimensions with L2 norm 1.0000 after Keiko normalization.`,
  );
}

function logEmbeddingScope(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  correlationId: string,
): void {
  logReadinessScope(deps, correlationId, {
    reason: "startup",
    modelKind: "embedding",
    listedModelCount: listConfiguredCapabilities(config).filter(
      (model) => model.kind === "embedding",
    ).length,
    checkedModelCount: 1,
  });
}

function reserveEmbeddingProbe(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
  automatic: boolean,
): (checked?: EmbeddingCapabilityCheck) => void {
  const reservation = reserveGatewayProbeSpend(
    provider,
    probeSpendContext(deps, config, provider, correlationId),
  );
  if (automatic) {
    logAutomaticReadinessStarted(
      deps,
      correlationId,
      provider.modelId,
      1,
      {
        embeddingProbeTimeoutMs: Math.max(provider.timeoutMs, GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS),
      },
      { backgroundAttempt: 1 },
    );
    // The line exists only because a request is about to be sent: a reused proof logs nothing.
    logEmbeddingScope(deps, config, correlationId);
  }
  return (checked) => {
    const inconclusive =
      checked === undefined || probeInconclusive(embeddingCapabilityResult(checked, Date.now()));
    let passed = false;
    try {
      settleGatewayProbeSpend(reservation, undefined);
      passed = checked?.ok === true;
    } finally {
      if (automatic)
        logAutomaticReadinessOutcome(deps, correlationId, provider.modelId, {
          overallStatus: passed ? "ready" : "failed",
          probeCount: 1,
          inconclusiveProbes: inconclusive ? 1 : 0,
        });
    }
  };
}

async function probeConfiguredEmbedding(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
  reuse: "connection" | "refresh" = "refresh",
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  try {
    const adapter = createEmbeddingAdapter(deps);
    if ("status" in adapter)
      return result("embedding", "failed", start, "Embedding is not configured.");
    const outcome = await verifyEmbeddingCapability(
      adapter,
      {
        modelId: provider.modelId,
        provider: `openai-compatible:${normalizedEndpointFingerprint(provider.baseUrl)}`,
        vectorMetric: "cosine",
        includeSpaceFingerprint: true,
        ...(deps.gatewayReadinessSignal === undefined
          ? {}
          : { signal: deps.gatewayReadinessSignal }),
        timeoutMs: provider.timeoutMs,
        logContext: { correlationId },
      },
      reuse,
      () => reserveEmbeddingProbe(deps, config, provider, correlationId, reuse === "connection"),
    );
    if (!outcome.ok && outcome.reason === "cancelled")
      return reportCancelledRetrievalProbe(deps, correlationId, "embedding", start);
    return embeddingCapabilityResult(outcome, start);
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "embedding",
      start,
      "Embedding endpoint could not be verified.",
      probeError,
    );
  }
}

/**
 * Warm the embedding connection in use once; passive browser reads only consume its proof. Every
 * other embedding alias stays listed and unchecked: the lazy first-use proof covers it when a
 * person's knowledge actually selects it (#4351).
 */
export async function initializeConfiguredEmbeddingReadiness(
  deps: UiHandlerDeps,
  parentCorrelationId?: string,
): Promise<void> {
  const config = currentGatewayConfig(deps);
  if (config === undefined) return;
  const provider = chooseEmbeddingProvider(config);
  if (provider === undefined) return;
  const observed = withReadinessParentCorrelation(deps, parentCorrelationId);
  await probeConfiguredEmbedding(observed, config, provider, newCorrelationId(), "connection");
}

// Maps one reranker selection onto its probe result. Extracted so `probeReranker` stays inside the
// 50-line ceiling now that its catch reports through the diagnostic sink.
function rerankerSelectionResult(
  selection: RerankerProbeSelection,
  start: number,
): GatewayReadinessProbeResult {
  if (selection.diagnostics.status !== "applied") {
    const kind = selection.diagnostics.failureKind ?? "transport";
    return result(
      "reranker",
      kind === "unsupported-model" || kind === "not-configured" ? "unsupported" : "failed",
      start,
      `Reranker endpoint could not be verified (${kind}).`,
    );
  }
  const passed = rerankerProbePassed(selection);
  return result(
    "reranker",
    passed ? "passed" : "unsupported",
    start,
    passed
      ? "Reranker distinguished the matching document in a two-item probe."
      : "Reranker answered, but its results did not distinguish the matching document.",
  );
}

// The config is threaded in from the readiness run's single `chooseProvider` snapshot rather than
// re-read live: probes execute concurrently, `currentGatewayConfig` is backed by a mutable closure
// the gateway-setup save route replaces, and one readiness report must describe one config
// generation across every probe in it.
async function probeReranker(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  if (config.reranker === undefined) {
    return skipped("reranker", "No reranker is configured.");
  }
  try {
    const selection = await requestRerankerProbe({
      deps,
      config,
      correlationId,
      fetchImpl: deps.gatewayReadinessFetch,
      signal: deps.gatewayReadinessSignal,
    });
    if (selection.diagnostics.failureKind === "cancelled")
      return reportCancelledRetrievalProbe(deps, correlationId, "reranker", start);
    return rerankerSelectionResult(selection, start);
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "reranker",
      start,
      "Reranker endpoint could not be verified.",
      probeError,
    );
  }
}

// The embedding and rerank ports answer with a closed outcome instead of throwing.
function reportCancelledRetrievalProbe(
  deps: UiHandlerDeps,
  correlationId: string,
  name: "embedding" | "reranker",
  start: number,
): GatewayReadinessProbeResult {
  return reportProbeFailure(
    deps,
    correlationId,
    name,
    start,
    "The readiness request was cancelled.",
    new CancelledError("Readiness request cancelled."),
  );
}

function result(
  name: GatewayReadinessProbeName,
  status: ProbeStatus,
  start: number,
  evidence: string,
  warning?: string,
  capabilityObservation?: boolean,
): GatewayReadinessProbeResult {
  return {
    name,
    status,
    latencyMs: Math.max(0, Date.now() - start),
    evidence,
    ...(warning !== undefined ? { warning } : {}),
    ...(capabilityObservation === undefined ? {} : { capabilityObservation }),
  };
}

function rejectedCapabilityResult(
  name: GatewayReadinessProbeName,
  status: ProbeStatus,
  start: number,
  evidence: string,
  warning?: string,
): GatewayReadinessProbeResult {
  return result(
    name,
    status,
    start,
    evidence,
    warning,
    status === "unsupported" ? false : undefined,
  );
}

function skipped(name: GatewayReadinessProbeName, evidence: string): GatewayReadinessProbeResult {
  return { name, status: "skipped", latencyMs: 0, evidence };
}

// #3591 (1.1.7): a probe the gateway never answered (timed out, aborted, unreachable) is
// INCONCLUSIVE — it proves nothing about the model and must not be held against it the way an
// answered failure is. The three warning sentences (timed out, unreachable, busy) are a closed
// vocabulary defined in keiko-contracts; the Workbench re-probe policy reads them back through
// `probeInconclusive`.
// The warnings and the predicate that reads them back live in keiko-contracts, shared with the
// browser's activation, so neither side can drift.
export { PROBE_GATEWAY_BUSY_WARNING };

function transientStatusWarning(response: Response): string | undefined {
  return transientGatewayStatus(response.status) ? PROBE_GATEWAY_BUSY_WARNING : undefined;
}

function inconclusiveProbeError(errorValue: unknown): string | undefined {
  if (errorValue instanceof TimeoutError) return PROBE_TIMED_OUT_WARNING;
  if (errorValue instanceof DOMException) {
    if (errorValue.name === "TimeoutError") return PROBE_TIMED_OUT_WARNING;
    if (errorValue.name === "AbortError") return PROBE_UNREACHABLE_WARNING;
  }
  if (errorValue instanceof TransportError || isFetchNetworkFailure(errorValue)) {
    return PROBE_UNREACHABLE_WARNING;
  }
  return undefined;
}

// Node's fetch reports a connection-level failure as `TypeError: fetch failed`; any other
// TypeError is a programming fault and must keep the ordinary (long) cooldown (#3591 review).
function isFetchNetworkFailure(errorValue: unknown): boolean {
  return errorValue instanceof TypeError && errorValue.message === "fetch failed";
}

/** The probe outwaited or was turned away by a busy provider; unreachable is not busy. */
function busySignal(
  warning: string | undefined,
): "probe-timeout" | "gateway-overloaded" | undefined {
  if (warning === PROBE_TIMED_OUT_WARNING) return "probe-timeout";
  if (warning === PROBE_GATEWAY_BUSY_WARNING) return "gateway-overloaded";
  return undefined;
}

export function probeInconclusive(probe: GatewayReadinessProbeResult): boolean {
  return isInconclusiveReadinessProbe(probe);
}

function providerWarning(errorValue: unknown): string {
  return (
    inconclusiveProbeError(errorValue) ??
    "The provider could not complete this probe. Chat configuration was not changed."
  );
}

function nativeProbeAbortReason(error: unknown): unknown {
  // Node's native HTTP transport wraps the signal reason in Error(ABORT_ERR), not DOMException.
  // Preserve that deadline/cancellation reason so a slow gateway does not refute readiness (#4038).
  if (
    error instanceof Error &&
    error.name === "AbortError" &&
    "code" in error &&
    error.code === "ABORT_ERR"
  ) {
    return error.cause instanceof DOMException
      ? error.cause
      : new DOMException("Gateway readiness probe cancelled.", "AbortError");
  }
  return error;
}

// Whether Keiko, not the gateway, ended this probe. The probe's own timer and a caller's deadline
// both fire a TimeoutError, so the reason is matched by identity: a later cancellation never hides a
// provider that really stayed silent.
function keikoEndedProbe(failure: unknown, signal: AbortSignal | undefined): boolean {
  if (failure instanceof CallerDeadlineError || failure instanceof CancelledError) return true;
  return (
    signal?.aborted === true &&
    (Object.is(failure, signal.reason) ||
      (failure instanceof Error && failure.name === "AbortError"))
  );
}

// Every probe's `catch` used to collapse an actionable cause — an auth rejection, a DNS/TLS failure,
// a missing model — into the same two operator-facing sentences, and nothing anywhere else recorded
// it. A readiness run is the product's ONLY live evidence about the gateway (F-01), so an
// unexplained failure here is the difference between "fix your API key" and "no idea". The probe
// result stays exactly as before (the browser learns nothing new); the CAUSE goes to the redacted
// operator sink keyed by the run's correlation id, with the failing probe named by `source`.
// Content-free: error class, machine code, gateway request id — never a probe body, an endpoint,
// or a credential.
function reportProbeFailure(
  deps: UiHandlerDeps,
  correlationId: string,
  name: GatewayReadinessProbeName,
  start: number,
  evidence: string,
  probeError: unknown,
): GatewayReadinessProbeResult {
  const cause = nativeProbeAbortReason(probeError);
  const stopped = keikoEndedProbe(cause, deps.gatewayReadinessSignal);
  const failure = stopped
    ? new DOMException("Gateway readiness probe cancelled.", "AbortError")
    : cause;
  const warning = stopped ? PROBE_STOPPED_WARNING : providerWarning(failure);
  const record = serverDiagnosticFromError({
    correlationId,
    operation: "gateway.readiness",
    source: `gateway-readiness.${name}`,
    error: failure,
    summary: "A gateway readiness probe could not be completed.",
    redact: (message): string => String(deps.redactor(message)),
  });
  // #4115: a probe that outwaited a busy provider is a warning, not a gateway error.
  emitServerDiagnostic(deps.diagnostics, probeFailureRecord(stopped, record, warning));
  return result(name, "failed", start, evidence, warning);
}

// A probe Keiko ended itself is a closed cancellation outcome, never an error that opens an incident.
function probeFailureRecord(
  stopped: boolean,
  record: ServerDiagnosticRecord,
  warning: string,
): ServerDiagnosticRecord {
  if (stopped) return { ...record, diagnosticOutcome: "request-cancelled" };
  return busySignal(warning) === undefined
    ? record
    : { ...record, diagnosticOutcome: "provider-busy" };
}

// #4115: an overload status turns the probe away like a timeout outwaits it, so it carries the same
// closed provider-busy warning diagnostic. Any other unsuccessful status writes none here.
function reportBusyStatus(
  deps: UiHandlerDeps,
  correlationId: string,
  name: GatewayReadinessProbeName,
  response: Response,
): void {
  if (busySignal(transientStatusWarning(response)) === undefined) return;
  emitServerDiagnostic(deps.diagnostics, {
    ...serverDiagnosticFromError({
      correlationId,
      operation: "gateway.readiness",
      source: `gateway-readiness.${name}`,
      error: new Error(unsuccessfulEvidence("Gateway", response)),
      summary: "A gateway readiness probe could not be completed.",
      redact: (message): string => String(deps.redactor(message)),
    }),
    diagnosticOutcome: "provider-busy",
  });
}

function unsupportedStatus(response: Response): boolean {
  return (
    response.status === 400 ||
    response.status === 404 ||
    response.status === 422 ||
    response.status === 501
  );
}

function unsuccessfulEvidence(label: string, response: Response): string {
  return `${label} endpoint returned HTTP ${response.status.toString()}.`;
}

function textFromContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function firstMessage(payload: unknown): Record<string, unknown> | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return undefined;
  const choices: readonly unknown[] = payload.choices;
  const choice = choices[0];
  if (!isRecord(choice) || !isRecord(choice.message)) return undefined;
  return choice.message;
}

function assistantText(payload: unknown): string {
  return textFromContent(firstMessage(payload)?.content);
}

function parseJsonObjectFromAssistant(payload: unknown): Record<string, unknown> | undefined {
  const text = assistantText(payload).trim();
  if (text.length === 0) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function reasoningDetectedInMessage(message: Record<string, unknown> | undefined): boolean {
  if (message === undefined) return false;
  const fields = ["reasoning", "reasoning_content", "reasoning_details"];
  return (
    fields.some((field) => message[field] !== undefined) ||
    /<think>[\s\S]*<\/think>/iu.test(textFromContent(message.content))
  );
}

function firstDelta(chunk: unknown): Record<string, unknown> | undefined {
  if (!isRecord(chunk) || !Array.isArray(chunk.choices)) return undefined;
  const choices: readonly unknown[] = chunk.choices;
  const choice = choices[0];
  return isRecord(choice) && isRecord(choice.delta) ? choice.delta : undefined;
}

function deltaContent(chunk: unknown): string {
  return textFromContent(firstDelta(chunk)?.content);
}

function readProviderJson(response: Response): Promise<unknown> {
  return readJsonCapped(response, MAX_PROVIDER_RESPONSE_BYTES);
}

async function probeChat(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  try {
    const response = await providerRequest(deps, config, provider, correlationId, {
      messages: [
        { role: "system", content: "You are checking whether a chat endpoint can answer." },
        { role: "user", content: "Reply with exactly: OK" },
      ],
    });
    if (!response.ok) {
      reportBusyStatus(deps, correlationId, "chat", response);
      return result(
        "chat",
        "failed",
        start,
        unsuccessfulEvidence("Basic chat", response),
        transientStatusWarning(response),
      );
    }
    // Mirror the production floor exactly (openai-adapter assertUsableAssistantResponse +
    // normalize textFromContent): the extracted assistant text must be non-empty, and
    // content-part arrays count like plain strings. A probe stricter OR looser than the
    // adapter turns readiness into a lie in one direction or the other.
    const payload = await readProviderJson(response);
    const passed = firstMessage(payload) !== undefined && assistantText(payload).trim().length > 0;
    return result(
      "chat",
      passed ? "passed" : "failed",
      start,
      passed
        ? "Working today: basic chat returned a valid assistant response."
        : "Basic chat did not return a valid assistant response.",
    );
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "chat",
      start,
      "Basic chat could not be verified.",
      probeError,
    );
  }
}

async function probeStreaming(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  try {
    const response = await providerRequest(
      deps,
      config,
      provider,
      correlationId,
      {
        messages: [
          { role: "system", content: "You are a minimal streaming readiness probe." },
          { role: "user", content: "Reply with exactly: stream-ok" },
        ],
      },
      { stream: true },
    );
    if (!response.ok) return rejectedStreamingResult(response, start);
    let text = "";
    for await (const chunk of readSseStream(response, MAX_PROVIDER_RESPONSE_BYTES)) {
      text += deltaContent(chunk);
    }
    const passed = text.toLowerCase().includes("stream-ok");
    return result(
      "streaming",
      passed ? "passed" : "unsupported",
      start,
      passed
        ? "Streaming produced content deltas."
        : "Streaming completed without the expected text delta.",
    );
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "streaming",
      start,
      "Streaming could not be verified.",
      probeError,
    );
  }
}

function rejectedStreamingResult(response: Response, start: number): GatewayReadinessProbeResult {
  const status = unsupportedStatus(response) ? "unsupported" : "failed";
  return rejectedCapabilityResult(
    "streaming",
    status,
    start,
    "Streaming was not accepted by the endpoint.",
  );
}

async function probeToolCalling(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  let failure: GatewayReadinessProbeResult | undefined;
  const reportFailure = (probeError: unknown): void => {
    failure = reportProbeFailure(
      deps,
      correlationId,
      "tool_calling",
      start,
      "Tool calling could not be verified.",
      probeError,
    );
  };
  const verdict = await probeGatewayToolCallingVerdict(
    config,
    provider,
    deps.gatewayReadinessFetch,
    reportFailure,
    probeSpendContext(deps, config, provider, correlationId),
    deps.gatewayReadinessSignal,
  ).catch((probeError: unknown): ToolCallingProbeVerdict => {
    reportFailure(probeError);
    return { status: "unverified", outcome: "inconclusive" };
  });
  if (failure !== undefined) return failure;
  return observedToolCallingResult(verdict, start, provider);
}

// What each closed outcome says to the person, and what they can do about it (#4351).
const TOOL_CALLING_EVIDENCE: Readonly<Record<GatewayToolCallingOutcome, string>> = {
  "called-unforced":
    "The model called the tool on its own, the way Keiko offers tools, with schema-valid arguments.",
  "called-only-forced":
    "The model called the tool only when the call was forced. Keiko offers tools without forcing one, so the model may not use them in Chat or the Coding Workbench.",
  "forced-refused":
    "The model did not call the tool on its own, and the provider refused the forced call (a thinking mode often does). This is not a verdict that the model cannot call tools, but Keiko cannot confirm it either, and tool turns need a confirmed check: turn the thinking mode off and verify again.",
  "no-call":
    "The model answered without calling the tool, also when the call was forced. It does not call tools through this endpoint; choose a model that supports tool calling.",
  "tools-refused":
    "The endpoint refused the request that offers a tool. Tool calling is not accepted by this endpoint or model.",
  inconclusive:
    "Tool calling could not be confirmed: the gateway timed out, was rate-limited or answered with an error, or the model did not complete the test steps. Verify again later.",
};

function observedToolCallingResult(
  verdict: ToolCallingProbeVerdict,
  start: number,
  provider: ModelProviderConfig,
): GatewayReadinessProbeResult {
  const { status, outcome } = verdict;
  const evidence = TOOL_CALLING_EVIDENCE[outcome];
  if (status === "verified") {
    // Admitted either way: a model that called a tool only when forced is told its limit by the
    // closed outcome, which Settings words for the person.
    return { ...result("tool_calling", "passed", start, evidence), toolCallingOutcome: outcome };
  }
  if (status === "transient") {
    return {
      ...result("tool_calling", "failed", start, evidence, PROBE_GATEWAY_BUSY_WARNING),
      toolCallingOutcome: outcome,
    };
  }
  return {
    ...toolCallingResult(status === "unsupported" ? "unsupported" : "failed", start, provider),
    evidence,
    toolCallingOutcome: outcome,
  };
}

function toolCallingResult(
  status: ProbeStatus,
  start: number,
  provider: ModelProviderConfig,
): GatewayReadinessProbeResult {
  return rejectedCapabilityResult(
    "tool_calling",
    status,
    start,
    "Tool calling was not accepted by the endpoint.",
    qwenToolCallingWarning(provider),
  );
}

function qwenToolCallingWarning(provider: ModelProviderConfig): string | undefined {
  return provider.modelId.toLowerCase().includes("qwen3-coder")
    ? "For Qwen3-Coder on vLLM, ask the provider to enable auto tool choice and the qwen3_coder tool parser."
    : undefined;
}

async function probeJsonSchema(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  try {
    const response = await providerRequest(deps, config, provider, correlationId, jsonSchemaBody());
    if (!response.ok) {
      const status = unsupportedStatus(response) ? "unsupported" : "failed";
      return jsonSchemaResult(status, start);
    }
    return jsonSchemaPayloadResult(start, await readProviderJson(response));
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "json_schema",
      start,
      "Structured JSON output could not be verified.",
      probeError,
    );
  }
}

function jsonSchemaBody(): Readonly<Record<string, unknown>> {
  return {
    messages: [
      { role: "system", content: "Return only JSON matching the schema." },
      { role: "user", content: 'Return {"status":"json-ok"}.' },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "keiko_readiness_probe",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { status: { type: "string", enum: ["json-ok"] } },
          required: ["status"],
        },
      },
    },
  };
}

function jsonSchemaResult(status: ProbeStatus, start: number): GatewayReadinessProbeResult {
  return rejectedCapabilityResult(
    "json_schema",
    status,
    start,
    "JSON schema response_format was not accepted by the endpoint.",
  );
}

function jsonSchemaPayloadResult(start: number, payload: unknown): GatewayReadinessProbeResult {
  const json = parseJsonObjectFromAssistant(payload);
  const passed = json?.status === "json-ok";
  return result(
    "json_schema",
    passed ? "passed" : "unsupported",
    start,
    passed
      ? "Structured JSON output matched the expected schema."
      : "The endpoint answered, but did not produce schema-valid JSON.",
  );
}

async function probeReasoning(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  try {
    const response = await providerRequest(deps, config, provider, correlationId, {
      messages: [
        { role: "system", content: "Run a reasoning readiness probe. Do not reveal private data." },
        { role: "user", content: "/think\nWhat is 1 + 1? End with FINAL: 2." },
      ],
      reasoning_effort: "low",
    });
    if (!response.ok) {
      const status = unsupportedStatus(response) ? "unsupported" : "failed";
      return result(
        "reasoning",
        status,
        start,
        "Reasoning parameters were not accepted by the endpoint.",
        qwenReasoningWarning(provider),
      );
    }
    const payload = await readProviderJson(response);
    const detected = reasoningDetectedInMessage(firstMessage(payload));
    return result(
      "reasoning",
      detected ? "passed" : "unsupported",
      start,
      detected
        ? "Reasoning output was detected in provider fields or think tags."
        : "Reasoning output not verified on this deployment.",
      detected ? undefined : qwenReasoningWarning(provider),
    );
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "reasoning",
      start,
      "Reasoning output could not be verified.",
      probeError,
    );
  }
}

function qwenReasoningWarning(provider: ModelProviderConfig): string | undefined {
  return provider.modelId.toLowerCase().includes("qwen3-coder")
    ? "Reasoning output is not assumed from the model name; it must be confirmed by this deployment."
    : undefined;
}

async function probeImageInput(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  try {
    const response = await providerRequest(deps, config, provider, correlationId, {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What color is this one-pixel image? Answer one word." },
            { type: "image_url", image_url: { url: RED_PIXEL_PNG_DATA_URL } },
          ],
        },
      ],
    });
    if (!response.ok) {
      const status = unsupportedStatus(response) ? "unsupported" : "failed";
      return rejectedCapabilityResult(
        "image_input",
        status,
        start,
        "Image input was not accepted by the endpoint.",
      );
    }
    const passed = /\bred\b/iu.test(assistantText(await readProviderJson(response)));
    return result(
      "image_input",
      passed ? "passed" : "unsupported",
      start,
      passed
        ? "Mini image content was interpreted correctly."
        : "The endpoint accepted image input but did not identify the test image content.",
    );
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "image_input",
      start,
      "Image input could not be verified.",
      probeError,
    );
  }
}

async function probeDocumentInput(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  try {
    const response = await providerRequest(
      deps,
      config,
      provider,
      correlationId,
      documentInputBody(),
    );
    if (!response.ok) {
      const status = unsupportedStatus(response) ? "unsupported" : "failed";
      return documentInputResult(status, start);
    }
    return documentInputPayloadResult(start, await readProviderJson(response));
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "document_input",
      start,
      "Document input could not be verified.",
      probeError,
    );
  }
}

function documentInputBody(): Readonly<Record<string, unknown>> {
  return {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Read the attached PDF. Reply with the exact probe phrase." },
          {
            type: "file",
            file: {
              filename: "keiko-readiness.pdf",
              file_data: MINI_PDF_DATA_URL,
            },
          },
        ],
      },
    ],
  };
}

function documentInputResult(status: ProbeStatus, start: number): GatewayReadinessProbeResult {
  return rejectedCapabilityResult(
    "document_input",
    status,
    start,
    "PDF document input was not accepted by the endpoint.",
  );
}

function documentInputPayloadResult(start: number, payload: unknown): GatewayReadinessProbeResult {
  const passed = /keiko pdf readiness probe/iu.test(assistantText(payload));
  return result(
    "document_input",
    passed ? "passed" : "unsupported",
    start,
    passed
      ? "Mini PDF content was interpreted correctly."
      : "The endpoint accepted a document part but did not extract the test PDF content.",
  );
}

// Exported for regression coverage of KEIKO-0358: an unknown contextWindow (0) must not
// cause the deep long-context probe to silently cap at DEFAULT_LONG_CONTEXT_TOKENS.
export function longContextTokens(
  options: GatewayReadinessOptions | undefined,
  capability: ModelCapability | undefined,
): number {
  return Math.min(
    longContextWindowTokens(options, capability),
    declaredContextWindow(capability),
    capability?.maxInputTokens ?? Number.POSITIVE_INFINITY,
  );
}

function declaredContextWindow(capability: ModelCapability | undefined): number {
  const window = capability?.contextWindow ?? 0;
  return window > 0 && capability?.contextWindowAssumed !== true
    ? window
    : Number.POSITIVE_INFINITY;
}

function longContextWindowTokens(
  options: GatewayReadinessOptions | undefined,
  capability: ModelCapability | undefined,
): number {
  const contextWindow = capability?.contextWindow ?? 0;
  if (options?.maxContextTokens !== undefined) {
    const deploymentCeiling = declaredContextWindow(capability);
    return Math.min(options.maxContextTokens, deploymentCeiling, MAX_CONTEXT_TOKENS);
  }
  if (contextWindow >= EXTENDED_LONG_CONTEXT_TOKENS) return EXTENDED_LONG_CONTEXT_TOKENS;
  // KEIKO-0358: an unknown/not-yet-probed contextWindow (0) is not evidence the model is
  // short-context; capping such probes at 32k lets a genuinely long-context model look
  // healthy from the readiness lane and then run out of room in production. Assume the
  // extended budget for the 0 case; the caller intersects known total and input ceilings.
  if (contextWindow === 0) return EXTENDED_LONG_CONTEXT_TOKENS;
  return DEFAULT_LONG_CONTEXT_TOKENS;
}

function longContextBody(tokens: number): {
  readonly body: Readonly<Record<string, unknown>>;
  readonly sentinel: string;
} {
  const approximateChars = maxUtf8BytesForTokenBudget(tokens);
  const filler = "alpha beta gamma delta epsilon zeta eta theta\n".repeat(
    Math.max(1, Math.ceil(approximateChars / 46)),
  );
  const sentinel = "KEIKO_LONG_CONTEXT_SENTINEL";
  return {
    sentinel,
    body: {
      messages: [
        { role: "system", content: "Find the sentinel at the end of the user message." },
        {
          role: "user",
          content: `${filler.slice(0, approximateChars)}\n${sentinel}\nReply with exactly the sentinel.`,
        },
      ],
    },
  };
}

function longContextPayloadResult(
  start: number,
  tokens: number,
  sentinel: string,
  payload: unknown,
): GatewayReadinessProbeResult {
  const passed = assistantText(payload).includes(sentinel);
  return result(
    "long_context",
    passed ? "passed" : "unsupported",
    start,
    passed
      ? `${tokens.toString()} approximate tokens were accepted and the sentinel was recovered.`
      : "The endpoint answered, but did not recover the long-context sentinel.",
  );
}

async function probeLongContext(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  provider: ModelProviderConfig,
  capability: ModelCapability | undefined,
  options: GatewayReadinessOptions | undefined,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const start = Date.now();
  const tokens = longContextTokens(options, capability);
  const { body, sentinel } = longContextBody(tokens);
  try {
    const response = await providerRequest(deps, config, provider, correlationId, body);
    if (!response.ok) {
      const status = unsupportedStatus(response) ? "unsupported" : "failed";
      reportBusyStatus(deps, correlationId, "long_context", response);
      return result(
        "long_context",
        status,
        start,
        `${tokens.toString()} approximate tokens were not accepted.`,
        transientStatusWarning(response),
      );
    }
    return longContextPayloadResult(start, tokens, sentinel, await readProviderJson(response));
  } catch (probeError) {
    return reportProbeFailure(
      deps,
      correlationId,
      "long_context",
      start,
      "Long-context input could not be verified.",
      probeError,
    );
  }
}

// #3591 (1.1.7): the long-context probe carries 21k–32k prompt tokens and the Workbench's
// automatic probes run while an operator waits; at peak load the field customer's gateway needs
// minutes for that prefill. The setup default of 30 s is a guess for a chat turn, not a probe
// budget, and a probe that abandons a slow gateway proves nothing and used to lock the Workbench
// out for six hours. The floors below are lower bounds on the configured provider timeout.
export const LONG_CONTEXT_PROBE_TIMEOUT_FLOOR_MS = 300_000;
// Automatic readiness must tolerate the same initial silence as the interactive answer it gates.
export const WORKBENCH_PROBE_TIMEOUT_FLOOR_MS = GATEWAY_SILENCE_FLOOR_MS;
// A check a person started in Settings waits for the answer of a model that may still be loading
// (#4351): the conversational default of 120 s cut it off before a cold model had loaded, and a
// probe that abandons a slow gateway proves nothing. Only that DEFAULT is lifted, to the interactive
// silence floor: a timeout an operator set deliberately stays exactly as configured. The check is
// bounded, cancelled when the person leaves, recorded on the run's start line (`chatProbeTimeoutMs`)
// and announced as still running; it never applies to a conversation turn.
export const EXPLICIT_CHECK_TIMEOUT_FLOOR_MS = GATEWAY_SILENCE_FLOOR_MS;

function probeTimeoutFloorMs(
  name: GatewayReadinessProbeName,
  options: GatewayReadinessOptions | undefined,
  provider: ModelProviderConfig,
): number {
  if (name === "long_context") return LONG_CONTEXT_PROBE_TIMEOUT_FLOOR_MS;
  if (options?.purpose === "coding-workbench-auto" || options?.purpose === "on-demand") {
    return WORKBENCH_PROBE_TIMEOUT_FLOOR_MS;
  }
  // No purpose: the explicit check a person started. Only the conversational default is lifted; a
  // timeout the configuration names is an operator's choice whatever its value.
  return provider.timeoutConfigured === true ? 0 : EXPLICIT_CHECK_TIMEOUT_FLOOR_MS;
}

export function probeProvider(
  provider: ModelProviderConfig,
  name: GatewayReadinessProbeName,
  options: GatewayReadinessOptions | undefined,
): ModelProviderConfig {
  const floor = probeTimeoutFloorMs(name, options, provider);
  return provider.timeoutMs >= floor ? provider : { ...provider, timeoutMs: floor };
}

// The on-demand chat probe gates chat create/send for a model without a current observation. It
// runs with the same floor as the automatic Workbench probes: a probe that gives up on a slow
// gateway before it answers proves nothing and would refuse every chat until its cooldown ends
// (#3591 review). An operator-started settings check keeps the configured timeout.
const ON_DEMAND_PROBE_OPTIONS: GatewayReadinessOptions = { probes: [], purpose: "on-demand" };

async function runProbe(
  name: GatewayReadinessProbeName,
  deps: UiHandlerDeps,
  selection: ProviderSelection,
  options: GatewayReadinessOptions | undefined,
  correlationId: string,
): Promise<GatewayReadinessProbeResult> {
  const { config } = selection;
  const provider = probeProvider(selection.provider, name, options);
  if (name === "chat") return probeChat(deps, config, provider, correlationId);
  if (name === "streaming") return probeStreaming(deps, config, provider, correlationId);
  if (name === "tool_calling") return probeToolCalling(deps, config, provider, correlationId);
  if (name === "json_schema") return probeJsonSchema(deps, config, provider, correlationId);
  if (name === "embedding") return probeEmbedding(deps, config, correlationId);
  if (name === "reranker") return probeReranker(deps, config, correlationId);
  if (name === "reasoning") return probeReasoning(deps, config, provider, correlationId);
  if (name === "image_input") return probeImageInput(deps, config, provider, correlationId);
  if (name === "document_input") return probeDocumentInput(deps, config, provider, correlationId);
  return probeLongContext(deps, config, provider, selection.capability, options, correlationId);
}

function reportStatus(
  probes: readonly GatewayReadinessProbeResult[],
): GatewayReadinessReport["overallStatus"] {
  const chat = probes.find((probe) => probe.name === "chat");
  // Without a chat probe the run rests on a chat proof it did not repeat: it failed only when
  // nothing it asked for passed.
  const gate = chat === undefined ? probes.some((probe) => probe.status === "passed") : undefined;
  if (gate === false || (chat !== undefined && chat.status !== "passed")) return "failed";
  return probes.every((probe) => probe.status === "passed") ? "ready" : "partial";
}

// Digit/float quantifiers are bounded (S8786): both evidence strings are built from
// `.toString()`/`.toFixed(4)` on numeric probe results (see the `approximate tokens` and
// `dimensions with L2 norm` template literals above). Without a bound, an unanchored
// `\d+`/`[0-9.]+` that never reaches the expected trailing literal forces an O(n) backtrack retry
// at every one of the O(n) start positions in a long adversarial evidence string — quadratic in
// the input length.
//
// The norm capture's bound must cover more than "realistic" values, because `norm` is computed
// from an untrusted/hostile embedding provider's response (a `Float32Array` whose component
// magnitudes an adversarial or broken provider fully controls, up to ~3.4e38 each) — this is
// exactly the kind of external input this repo's trust model treats as hostile. `Number.toFixed`
// only switches to exponential notation at 1e21; below that threshold, the longest possible
// decimal string it can produce is 21 integer digits + "." + 4 fraction digits = 26 characters
// (e.g. "999999999999999999999.9999"). A bound of 20 truncates — rather than fails to match —
// any value in the 1e17..1e21 range, silently reporting a wrong (too-small) norm instead of a
// clean parse failure. 32 gives comfortable headroom over that 26-character mathematical ceiling
// while staying a small, finite bound for Sonar's static analysis. (Norms at/above 1e21 render in
// exponential notation, e.g. "1.2345e+21" — the `[0-9.]` class already stops at the non-digit "e"
// character before any bound is reached, matching the pre-existing, unbounded-original behavior
// for that extreme range unchanged; that is not a regression introduced by this bound.)
//
// Exported so the timing/equivalence regression can exercise the exact patterns used below rather
// than a hand-copied duplicate.
export const TESTED_CONTEXT_TOKENS_PATTERN = /(\d{1,15}) approximate tokens/u;
export const EMBEDDING_EVIDENCE_PATTERN =
  /returned (\d{1,15}) dimensions with L2 norm ([0-9.]{1,32})/u;

function testedContextTokensFromProbes(
  probes: readonly GatewayReadinessProbeResult[],
): number | undefined {
  const longContext = probes.find(
    (probe) => probe.name === "long_context" && probe.status === "passed",
  );
  const tokenMatch = longContext?.evidence.match(TESTED_CONTEXT_TOKENS_PATTERN);
  if (tokenMatch === undefined || tokenMatch === null) return undefined;
  const tokens = Number.parseInt(tokenMatch[1] ?? "0", 10);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

function verifiedCapabilities(
  probes: readonly GatewayReadinessProbeResult[],
): GatewayReadinessReport["verifiedCapabilities"] {
  const passed = new Set(
    probes
      .filter((probe) => probe.status === "passed")
      .map((probe): GatewayReadinessProbeName => probe.name),
  );
  const testedContextTokens = testedContextTokensFromProbes(probes);
  const embedding = probes.find((probe) => probe.name === "embedding" && probe.status === "passed");
  const embeddingMatch = embedding?.evidence.match(EMBEDDING_EVIDENCE_PATTERN);
  const embeddingDimensions =
    embeddingMatch === undefined || embeddingMatch === null
      ? undefined
      : Number.parseInt(embeddingMatch[1] ?? "0", 10);
  const embeddingNorm =
    embeddingMatch === undefined || embeddingMatch === null
      ? undefined
      : Number.parseFloat(embeddingMatch[2] ?? "0");
  const verified = Object.fromEntries(
    VERIFIED_CAPABILITY_PROBES.map(([key, probe]) => [key, passed.has(probe) || undefined]),
  ) as Omit<
    GatewayReadinessReport["verifiedCapabilities"],
    "testedContextTokens" | "embeddingModelId" | "embeddingDimensions" | "embeddingNorm"
  >;
  return {
    ...verified,
    embeddingModelId: embedding?.modelId,
    embeddingDimensions,
    embeddingNorm,
    testedContextTokens,
  };
}

const CATEGORICAL_OBSERVATION_PROBES: ReadonlySet<GatewayReadinessProbeName> = new Set([
  "streaming",
  "tool_calling",
  "json_schema",
  "image_input",
  "document_input",
]);

function executedCategoricalFeatureProbe(probes: readonly GatewayReadinessProbeResult[]): boolean {
  return probes.some(
    (probe) => CATEGORICAL_OBSERVATION_PROBES.has(probe.name) && probe.status !== "skipped",
  );
}

function categoricalProbeValue(
  probes: readonly GatewayReadinessProbeResult[],
  name: GatewayReadinessProbeName,
): boolean | undefined {
  const probe = probes.find((candidate) => candidate.name === name);
  if (probe?.status === "passed") return true;
  if (probe?.status === "unsupported" && probe.capabilityObservation === false) return false;
  return undefined;
}

function verifiedCapabilityObservation(
  probes: readonly GatewayReadinessProbeResult[],
): VerifiedModelCapabilityFields {
  const values = [
    ["conversationReady", categoricalProbeValue(probes, "chat")],
    ["streaming", categoricalProbeValue(probes, "streaming")],
    ["toolCalling", categoricalProbeValue(probes, "tool_calling")],
    ["structuredOutput", categoricalProbeValue(probes, "json_schema")],
    ["supportsImageInput", categoricalProbeValue(probes, "image_input")],
    ["supportsDocumentInput", categoricalProbeValue(probes, "document_input")],
    ["contextWindow", testedContextTokensFromProbes(probes)],
  ] as const;
  return Object.fromEntries(
    values.filter(([, value]) => value !== undefined),
  ) as VerifiedModelCapabilityFields;
}

function recordReadinessObservation(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  observedGeneration: number | undefined,
  correlationId: string,
): void {
  if (retainBusyConversationReadiness(deps, report, observedGeneration, correlationId)) return;
  deps.gatewayConfig?.recordVerification(
    gatewayVerificationFromProbeOutcome(report.overallStatus),
    observedGeneration,
  );
  if (report.overallStatus === "failed") {
    // Only a failed basic chat discards what was proven about the model.
    if (report.probes.some((probe) => probe.name === "chat"))
      recordFailedReadinessObservation(deps, report, observedGeneration, correlationId);
    return;
  }
  const observed = verifiedCapabilityObservation(report.probes);
  if (Object.keys(observed).length === 0) return;
  const previous = deps.gatewayConfig?.verifiedCapability(report.modelId);
  recordPassedObservation(deps, report, observed, previous, observedGeneration, correlationId);
}

function recordPassedObservation(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  observed: VerifiedModelCapabilityFields,
  previous: VerifiedModelCapabilityObservation | undefined,
  observedGeneration: number | undefined,
  correlationId: string,
): void {
  const carried = carriedConversation(report, previous, observedGeneration);
  const observation = { ...carried?.fields, ...observed };
  // Chat-only means no categorical feature probe EXECUTED. Keying this on observation keys
  // let a run whose only feature probe FAILED (yielding no observation) masquerade as a
  // chat-only refresh and re-stamp stale previous fields with a fresh checkedAt — verified
  // evidence contradicted by the very run recording it.
  const chatOnlyRun = !executedCategoricalFeatureProbe(report.probes);
  const retained = retainedFeatureObservation(previous, chatOnlyRun, observedGeneration);
  const fields = retained === undefined ? observation : { ...retained.fields, ...observation };
  if (retained !== undefined) {
    deps.gatewayConfig?.recordVerifiedCapability(
      report.modelId,
      fields,
      retained.checkedAt,
      observedGeneration,
      // Only a run that sent basic chat may date its proof with this run.
      report.probes.some((probe) => probe.name === "chat") ? report.checkedAt : carried?.checkedAt,
      undefined,
      { correlationId },
    );
    return;
  }
  deps.gatewayConfig?.recordVerifiedCapability(
    report.modelId,
    fields,
    report.checkedAt,
    observedGeneration,
    carried?.checkedAt,
    undefined,
    { correlationId },
  );
}

// A run without a chat probe says nothing about chat: what is held about it at the time of recording
// stays, so a chat failure recorded while the probe ran is not undone.
function carriedConversation(
  report: GatewayReadinessReport,
  previous: VerifiedModelCapabilityObservation | undefined,
  generation: number | undefined,
): { readonly fields: VerifiedModelCapabilityFields; readonly checkedAt: string } | undefined {
  if (report.probes.some((probe) => probe.name === "chat")) return undefined;
  if (previous === undefined || previous.generation !== generation) return undefined;
  const { conversationReady } = previous.fields;
  if (conversationReady === undefined) return undefined;
  return {
    fields: { conversationReady },
    checkedAt: previous.conversationCheckedAt ?? previous.checkedAt,
  };
}

function retainedFeatureObservation(
  previous: VerifiedModelCapabilityObservation | undefined,
  chatOnly: boolean,
  generation: number | undefined,
): VerifiedModelCapabilityObservation | undefined {
  if (!chatOnly || previous === undefined || previous.generation !== generation) return undefined;
  return Object.keys(previous.fields).some((key) => key !== "conversationReady")
    ? previous
    : undefined;
}

/**
 * #4115: keeps and renews a same-generation basic-chat proof when the chat probe only outwaited a
 * busy provider (timeout) or was turned away by its overload status. Every other failure, an
 * unreachable provider, a model never proved ready and a replaced configuration keep the ordinary
 * not-ready recording.
 */
function retainBusyConversationReadiness(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  observedGeneration: number | undefined,
  correlationId: string,
): boolean {
  const chat = report.probes.find((probe) => probe.name === "chat");
  const signal = chat?.status === "failed" ? busySignal(chat.warning) : undefined;
  if (signal === undefined) return false;
  const previous = deps.gatewayConfig?.verifiedCapability(report.modelId);
  if (!renewableConversationProof(previous, observedGeneration)) return false;
  deps.gatewayConfig?.recordVerifiedCapability(
    report.modelId,
    previous.fields,
    previous.checkedAt,
    observedGeneration,
    report.checkedAt,
    undefined,
    { correlationId },
  );
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GATEWAY_READINESS_BUSY_RETAINED_OPERATION,
      { correlationId },
      { ...modelIdEvidence(report.modelId), busySignal: signal },
    ),
  );
  return true;
}

/**
 * #3907 AC3: an accepted coding answer updates the serving timestamp of an already-positive,
 * same-generation observation. It preserves checkedAt and never establishes readiness, repairs a
 * failed observation or crosses a configuration change. Elapsed age alone does not expire basic
 * readiness; this is serving evidence, not a TTL extension or permission to start another probe.
 */
export function renewConversationReadinessFromAnswer(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
  answeredConfig: GatewayConfig,
): "renewed" | "not-renewable" {
  const holder = deps.gatewayConfig;
  if (holder?.current() !== answeredConfig) return "not-renewable";
  const generation = holder.generation();
  const previous = holder.verifiedCapability(modelId);
  if (!renewableConversationProof(previous, generation)) return "not-renewable";
  holder.recordVerifiedCapability(
    modelId,
    previous.fields,
    previous.checkedAt,
    generation,
    new Date().toISOString(),
  );
  return "renewed";
}

// A same-generation success with a valid proof time. A future or malformed time is unknown and
// never renewable; an expired but valid proof is (#4115).
function renewableConversationProof(
  previous: VerifiedModelCapabilityObservation | undefined,
  observedGeneration: number | undefined,
): previous is VerifiedModelCapabilityObservation {
  if (previous === undefined || previous.generation !== observedGeneration) return false;
  return previous.fields.conversationReady === true && conversationReadinessAgeMs(previous) >= 0;
}

function recordFailedReadinessObservation(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  observedGeneration: number | undefined,
  correlationId: string,
): void {
  const chat = report.probes.find((probe) => probe.name === "chat");
  const failure =
    chat?.status === "failed" && busySignal(chat.warning) !== undefined ? "transient" : undefined;
  if (
    preserveUnexecutedCapabilityObservation(
      deps,
      report,
      observedGeneration,
      failure,
      correlationId,
    )
  )
    return;
  if (preserveVerifiedToolCallingObservation(deps, report, observedGeneration, correlationId))
    return;
  // A proven failure also removes the durable activation record (owner decision 2026-11-28).
  deps.gatewayConfig?.clearVerifiedCapability(report.modelId, observedGeneration, {
    cause: "invalidated",
    correlationId,
  });
  if (failure !== undefined)
    deps.gatewayConfig?.recordVerifiedCapability(
      report.modelId,
      { conversationReady: false },
      report.checkedAt,
      observedGeneration,
      undefined,
      undefined,
      { conversationReadinessFailure: failure, correlationId },
    );
}

function preserveUnexecutedCapabilityObservation(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  observedGeneration: number | undefined,
  conversationReadinessFailure: "transient" | undefined,
  correlationId: string,
): boolean {
  if (executedCategoricalFeatureProbe(report.probes)) return false;
  const previous = deps.gatewayConfig?.verifiedCapability(report.modelId);
  if (previous === undefined || previous.generation !== observedGeneration) return false;
  // A basic-chat outage does not contradict separately observed features. Keep their original
  // timestamp and fail conversation admission explicitly, without widening any capability.
  deps.gatewayConfig?.recordVerifiedCapability(
    report.modelId,
    { ...previous.fields, conversationReady: false },
    previous.checkedAt,
    observedGeneration,
    report.checkedAt,
    undefined,
    { conversationReadinessFailure, correlationId },
  );
  return true;
}

function preserveVerifiedToolCallingObservation(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  observedGeneration: number | undefined,
  correlationId: string,
): boolean {
  const toolCallingProbe = report.probes.find((probe) => probe.name === "tool_calling");
  if (toolCallingProbe?.status !== "skipped") return false;
  const previous = deps.gatewayConfig?.verifiedCapability(report.modelId);
  if (
    previous === undefined ||
    previous.generation !== observedGeneration ||
    previous.fields.toolCalling !== true
  ) {
    return false;
  }
  // A failed chat request proves that the deployment is not currently ready, but it says nothing
  // about a previous, configuration-bound tool-call proof. Preserve only that exact observation
  // with its original timestamp so an unrelated outage cannot erase uncontradicted evidence.
  deps.gatewayConfig?.recordVerifiedCapability(
    report.modelId,
    { toolCalling: true, conversationReady: categoricalProbeValue(report.probes, "chat") === true },
    previous.checkedAt,
    observedGeneration,
    report.checkedAt,
    undefined,
    { correlationId },
  );
  return true;
}

function reconcileToolCallingReadiness(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  observedGeneration: number | undefined,
  correlationId: string,
): void {
  if (!report.probes.some((probe) => probe.name === "tool_calling")) return;
  try {
    reconcileGatewayToolCallingReadiness(deps, report, observedGeneration, correlationId);
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "gateway.readiness",
        source: "gateway-readiness.capability-reconcile",
        error,
        summary: "Gateway tool-calling verification could not be persisted.",
        redact: (message): string => String(deps.redactor(message)),
      }),
    );
  }
}

function readinessRunEvidence(
  request: GatewayReadinessRequest,
  correlationId: string,
  trigger: GatewayReadinessTrigger | undefined,
  workbench: WorkbenchRunEvidence | undefined,
): ReadinessRunEvidence {
  return {
    correlationId,
    automatic: request.options?.purpose === "coding-workbench-auto",
    trigger,
    surface: request.options?.surface ?? "settings",
    workbench,
    startedAtMs: Date.now(),
  };
}

// Keiko ended a run itself (a live run outranks it, shutdown, a replaced configuration): the gateway
// did not fail, so no verdict about it is recorded and nothing is reconciled.
function recordReadinessVerdict(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  observedGeneration: number | undefined,
  correlationId: string,
): void {
  if (deps.gatewayReadinessSignal?.aborted === true) return;
  // F-01: this run is the product's only live evidence about the gateway. Record its outcome on the
  // config holder so the surfaces that used to infer readiness from configuration alone (the editor
  // AI-assist badge, the Coding Workbench source projection) report what was actually observed.
  // Content-free: one state word, no probe bodies, no endpoints, no credentials.
  recordReadinessObservation(deps, report, observedGeneration, correlationId);
  // Read BEFORE the tool-calling reconcile: persisting that conclusion bumps the generation, and
  // the context-window reconcile must tell "we just wrote it" from "the config was replaced".
  const probedCurrentConfig =
    observedGeneration === undefined || deps.gatewayConfig?.generation() === observedGeneration;
  reconcileToolCallingReadiness(deps, report, observedGeneration, correlationId);
  if (probedCurrentConfig) reconcileContextWindowReadiness(deps, report, correlationId);
}

// Basic chat gates every other probe of a run that asks for it. A run without it starts with the
// requested probes. A passing one proves the credential and the deployment, so a refusal beside it
// is the model's own, and an unanswered probe proves nothing either way. Only refusals with nothing
// passed do not say why: the basic check then tells a refused credential or a removed deployment
// from a missing capability before anything is recorded.
function refusedOutright(probes: readonly GatewayReadinessProbeResult[]): boolean {
  return (
    probes.every((probe) => probe.status !== "passed") &&
    !probes.every((probe) => probeInconclusive(probe))
  );
}

async function runRequestedProbes(
  deps: UiHandlerDeps,
  selection: ProviderSelection,
  names: readonly GatewayReadinessProbeName[],
  options: GatewayReadinessOptions | undefined,
  correlationId: string,
): Promise<GatewayReadinessProbeResult[]> {
  const run = (name: GatewayReadinessProbeName): Promise<GatewayReadinessProbeResult> =>
    runProbe(name, deps, selection, options, correlationId);
  const others = names.filter((candidate) => candidate !== "chat");
  const early = names.includes("chat") ? undefined : await Promise.all(others.map(run));
  if (early !== undefined && !refusedOutright(early)) return early;
  const chat = await run("chat");
  if (chat.status !== "passed") {
    // What was sent already is no verdict on the model while basic chat fails.
    const reason =
      early === undefined
        ? "Skipped because basic chat was not verified."
        : "Not judged because basic chat was not verified.";
    return [chat, ...others.map((name) => skipped(name, reason))];
  }
  return [chat, ...(early ?? (await Promise.all(others.map(run))))];
}

export async function runGatewayReadiness(
  request: GatewayReadinessRequest,
  deps: UiHandlerDeps,
  // RB-6: the request-scoped correlation id, so every probe diagnostic from ONE readiness run shares
  // one id. A caller without a request context (a scheduled/CLI run) gets a freshly minted id rather
  // than an id-less record.
  requestCorrelationId?: string,
  // Who started the run. Without one, the caller records the run's lifecycle itself.
  trigger?: GatewayReadinessTrigger,
  // Why the Workbench's verification started this automatic run (#3578).
  workbench?: WorkbenchRunEvidence,
): Promise<GatewayReadinessReport | RouteResult> {
  const selection = chooseProvider(currentGatewayConfig(deps), request.modelId, request.options);
  if ("status" in selection) return selection;
  // Capture the config generation BEFORE the async probes: the verdict describes this
  // configuration, and the holder drops it if the config was replaced mid-probe (#2847 review).
  const observedGeneration = deps.gatewayConfig?.generation();
  const correlationId = requestCorrelationId ?? newCorrelationId();
  const chatProven = chatAlreadyProven(deps, selection.provider.modelId, request.options);
  const names = requestedProbeNames(request.options, chatProven);
  const run = readinessRunEvidence(request, correlationId, trigger, workbench);
  logReadinessRunStarted(deps, run, selection, names, request.options);
  const probes = await runRequestedProbes(deps, selection, names, request.options, correlationId);
  const chat = probes.find((probe) => probe.name === "chat");
  const report: GatewayReadinessReport = {
    modelId: selection.provider.modelId,
    checkedAt: new Date().toISOString(),
    overallStatus: reportStatus(probes),
    probes,
    verifiedCapabilities: verifiedCapabilities(probes),
  };
  // A person's own verification of the model, answered: it counts as use (#4351).
  if (trigger === "settings" && request.options?.purpose === undefined && chat?.status === "passed")
    recordExplicitModelUse(deps, selection.provider.modelId, observedGeneration);
  recordReadinessVerdict(
    deps,
    report,
    providerConclusionGeneration(deps, selection.provider, report, observedGeneration),
    correlationId,
  );
  logReadinessRunCompleted(deps, run, report);
  return report;
}

// The connection a run probed is the provider it selected when it started. Only a basic-chat check
// describes that connection alone; a feature proof also rests on the configured capability, which a
// replacement may have changed, so it keeps the generation it started in.
function providerConclusionGeneration(
  deps: UiHandlerDeps,
  provider: ModelProviderConfig,
  report: GatewayReadinessReport,
  observedGeneration: number | undefined,
): number | undefined {
  if (report.probes.some((probe) => probe.name !== "chat")) return observedGeneration;
  return conclusionGeneration(
    deps.gatewayConfig,
    provider.modelId,
    observedGeneration,
    JSON.stringify(provider),
  );
}

function reconcileContextWindowReadiness(
  deps: UiHandlerDeps,
  report: GatewayReadinessReport,
  correlationId: string,
): void {
  try {
    reconcileGatewayContextWindowReadiness(
      deps,
      report,
      deps.gatewayConfig?.generation(),
      correlationId,
    );
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "gateway.readiness",
        source: "gateway-readiness.context-window-reconcile",
        error,
        summary: "The verified gateway context window could not be persisted.",
        redact: (message): string => String(deps.redactor(message)),
      }),
    );
  }
}

// ─── What the Coding Workbench needs, determined by Keiko itself ──────────────────────────────
// Owner decision for 1.1.1, narrowed on 2026-11-19 (ADR-0171 D2): the operator copies no value, and
// what Keiko can determine itself it determines itself, once a person asks for it.
//   - A gateway that declares no token limits leaves the 4,096 setup placeholder in place, and
//     the Workbench needs 32,000: the long-context probe proves the window.
//   - The forced tool-call proof expires after 24 h: the tool-calling probe renews it.
//   - A chat model nobody has proven tool calling for (#3578) has no proof at all: the same probe
//     asks for the first one, whatever gateway serves it.
// `runGatewayReadiness` persists both conclusions. This runs when a person's pick, Start or "Check
// tool calling" reads the profile with `check=1`; an opening window, a timer or a passive read
// starts nothing. It is open to every activated chat model that claims tool calling — including one
// whose proof the config loader demoted to `toolCalling: false` after it aged out, which is every
// such model after a restart the day after setup (`codingWorkbenchModelEligibility`) — and to every
// one that was never proven. The caller waits for the model it asked about, so the profile it reads
// already reflects the result. It is BOUNDED: one attempt per deployment identity within the
// six-hour cooldown, so a model that really is short-context, or a gateway that is down, is not
// probed on every request — and a model whose probe refuted tool calling, or that is no chat
// model, is never probed from here.
const WORKBENCH_REPROBE_COOLDOWN_MS = 6 * 60 * 60 * 1_000;
// #3591 (1.1.7): a check that ended without a verdict (no answer, a refused request) is not a
// refusal. It used to hold the six-hour cooldown, so one slow answer at peak load locked the
// Workbench out with no operator remedy but a restart. An inconclusive run is checked again when
// someone asks (`check=1`), never by a passive read or a timer (customer 1.3.4); this much quiet
// only absorbs a burst of such requests.
export const WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS = 60_000;
type WorkbenchProbeOutcome = "proven" | "refuted" | "inconclusive" | "stale";
interface WorkbenchProbeEntry {
  readonly promise: Promise<void>;
  readonly perform: () => Promise<void>;
  readonly holder: UiHandlerDeps["gatewayConfig"];
  readonly cancelQueued: () => void;
  readonly withhold: () => boolean;
  /** Ends the probe a live run outranks while it is in flight; false when it is not eligible. */
  readonly abortForLiveRun: () => boolean;
  /** Set once a live run ended this probe in flight; its conclusion is then discarded. */
  withheldInFlight: boolean;
  prioritized: boolean;
  running: boolean;
  at: number;
  cooldownMs: number;
  settled: boolean;
  outcome?: WorkbenchProbeOutcome;
}
const workbenchProbes = new Map<string, WorkbenchProbeEntry>();
// ONE run at a time. Persisting a conclusion bumps the configuration generation, and a readiness
// run that started under the previous generation has its conclusion discarded as stale: probing
// six models at once would store the first to finish and silently drop the other five. A queue
// lets every run start on the generation the one before it left behind.
let workbenchProbeQueue: Promise<void> = Promise.resolve();
let workbenchProbeQueueRunning = false;

export function resetCodingWorkbenchContextWindowProbesForTests(): void {
  workbenchProbes.clear();
  workbenchProbeQueue = Promise.resolve();
  workbenchProbeQueueRunning = false;
}

/** Resolves once every automatic Workbench probe queued so far has finished. Test seam. */
export function codingWorkbenchProbesSettledForTests(): Promise<void> {
  return workbenchProbeQueue;
}

/** What the Workbench's verification asks of one model, and why. */
interface WorkbenchProbeNeed {
  readonly basis: WorkbenchProbeBasis;
  readonly probes: readonly GatewayReadinessProbeName[];
}

/**
 * Why a chat model whose tool calling nobody refuted needs a forced tool-call proof, or undefined
 * when it does not: it has none yet (`never-proven`, which includes a probe that never concluded),
 * or the one it had lapsed or was withdrawn (`proof-renewal`).
 */
function toolCallingProofBasis(
  capability: ModelCapability,
): "never-proven" | "proof-renewal" | undefined {
  const eligibility = codingWorkbenchModelEligibility(capability);
  if (eligibility === "eligible") return undefined;
  return eligibility === "tool-calling-unverified" ? "proof-renewal" : "never-proven";
}

// One rule for every gateway and every entry point (#3578). A model that is no chat model is never
// probed, and a proof the probe refuted (`unsupported`) is a verdict, not a gap.
function workbenchProbesNeeded(capability: ModelCapability): WorkbenchProbeNeed | undefined {
  if (
    !isCodingWorkbenchReadinessCandidate(capability) ||
    capability.toolCallingVerification?.status === "unsupported"
  )
    return undefined;
  const proof = toolCallingProofBasis(capability);
  const probes: readonly GatewayReadinessProbeName[] = [
    ...(proof === undefined ? [] : (["tool_calling"] as const)),
    ...workbenchContextProbes(capability),
  ];
  return probes.length === 0 ? undefined : { basis: proof ?? "context-window", probes };
}

function workbenchContextProbes(capability: ModelCapability): readonly GatewayReadinessProbeName[] {
  const minimum = CODING_WORKBENCH_MINIMUM_CODING_CONTEXT_PROMPT_TOKENS;
  const canProveMinimum =
    Math.min(
      declaredContextWindow(capability),
      capability.maxInputTokens ?? Number.POSITIVE_INFINITY,
    ) >= minimum;
  const shortWindow = canProveMinimum && capability.contextWindow < minimum;
  return shortWindow ? ["long_context"] : [];
}

// The chat model the product uses now: the election the Chat default makes, with the same
// observations, preferring a model a person activated in Settings > Models (ADR-0171 D2).
function inUseConversationModelId(deps: UiHandlerDeps, config: GatewayConfig): string | undefined {
  return electConversationDefault(
    preferActivatedModels(deps, configuredChatModels(config)),
    (model) => currentConversationReadinessPresentation(deps, model.id),
  )?.id;
}

interface WorkbenchProbeTarget extends WorkbenchProbeNeed {
  readonly modelId: string;
  /** Proof of the activated model in use, or a person's pick; absent means the trigger decides. */
  readonly scopeReason?: ConversationCheckReason;
}

function workbenchProbeTargets(config: GatewayConfig): readonly WorkbenchProbeTarget[] {
  return listConfiguredCapabilities(config).flatMap((capability): WorkbenchProbeTarget[] => {
    const need = workbenchProbesNeeded(capability);
    return need === undefined ? [] : [{ modelId: capability.id, ...need }];
  });
}

// Keyed by the deployment's identity, not the configuration generation: every conclusion this
// persists bumps the generation, which would otherwise lift the cooldown of every other model and
// repeat the startup check of every model that did not answer (customer 1.3.4).
// The configured timeout is part of the key (#3591): an operator who raises it after a timed-out
// probe has changed what the probe can prove and gets a fresh attempt at once.
function deploymentProbeKey(config: GatewayConfig, modelId: string): string {
  const provider = config.providers.find((candidate) => candidate.modelId === modelId);
  return provider === undefined
    ? modelId
    : `${toolCallingConfigurationFingerprint(provider)}:${String(provider.timeoutMs)}`;
}

/**
 * Whether the Workbench's automatic verification of this model is running right now: queued or in
 * flight. A check that ended without a verdict is settled: nothing runs until someone asks again, so
 * the Workbench never shows a check that is not happening (customer 1.3.4).
 */
export function isCodingWorkbenchProbePending(config: GatewayConfig, modelId: string): boolean {
  const model = listConfiguredCapabilities(config).find((candidate) => candidate.id === modelId);
  if (model === undefined || model.toolCallingVerification?.status === "unsupported") return false;
  const entry = workbenchProbes.get(deploymentProbeKey(config, modelId));
  return entry !== undefined && !entry.settled;
}

/**
 * Whether the server is renewing this chat model's tool-call proof right now (#3905): the proof
 * lapsed or was withdrawn, so the model still claims tool calling and awaits a new probe, and the
 * automatic Workbench verification of it is open. This is what the models wire reports as
 * `toolCallingRenewalPending`, so a browser can keep a human choice pending instead of replacing it.
 * It is false for a model the server never renews (no LiteLLM token counter), a refuted or never
 * concluded proof, a model nobody proved yet, and a model that is already eligible.
 */
export function isToolCallingRenewalPending(config: GatewayConfig, modelId: string): boolean {
  const model = listConfiguredCapabilities(config).find((candidate) => candidate.id === modelId);
  const provider = config.providers.find((candidate) => candidate.modelId === modelId);
  return (
    model !== undefined &&
    provider?.tokenCounter === "litellm" &&
    codingWorkbenchModelEligibility(model) === "tool-calling-unverified" &&
    isCodingWorkbenchProbePending(config, modelId)
  );
}

function workbenchProbeOutcome(
  report: Awaited<ReturnType<typeof runGatewayReadiness>>,
  target: WorkbenchProbeTarget,
): WorkbenchProbeOutcome {
  if ("status" in report) return "inconclusive";
  const results = target.probes.map((name) => report.probes.find((probe) => probe.name === name));
  if (results.every((probe) => probe?.status === "passed")) return "proven";
  const tool = results.find((probe) => probe?.name === "tool_calling");
  if (tool !== undefined && tool.status !== "passed") {
    // Only a stored verdict refutes. A check that ended without one (a refused credential, a
    // refused forced call) can be asked again, or "Check tool calling" would do nothing for hours.
    return tool.status === "unsupported" && tool.capabilityObservation === false
      ? "refuted"
      : "inconclusive";
  }
  // Where chat was asked, a target probe is skipped when it fails: a gateway that never answered
  // has not refuted anything either.
  if (report.probes.some(probeInconclusive)) return "inconclusive";
  return results.includes(undefined) ? "inconclusive" : "refuted";
}

function workbenchScopeReason(
  target: WorkbenchProbeTarget,
  trigger: WorkbenchProbeTrigger,
): ConversationCheckReason {
  return target.scopeReason ?? (trigger === "startup" ? "startup" : "selection");
}

// Proven, yet not stored: the configuration changed under the run and the conclusion was discarded
// as stale. Lift the cooldown so the next read proves it again instead of leaving the model unusable
// for hours.
function staleAfterProof(
  deps: UiHandlerDeps,
  target: WorkbenchProbeTarget,
  generation: number | undefined,
): boolean {
  const config = deps.gatewayConfig?.current();
  const stillNeeded =
    config !== undefined &&
    workbenchProbeTargets(config).some((pending) => pending.modelId === target.modelId);
  return stillNeeded && deps.gatewayConfig?.generation() !== generation;
}

async function runWorkbenchProbe(
  deps: UiHandlerDeps,
  target: WorkbenchProbeTarget,
  correlationId: string,
  trigger: WorkbenchProbeTrigger,
): Promise<WorkbenchProbeOutcome> {
  const generation = deps.gatewayConfig?.generation();
  try {
    // A proof that runs is a proof that sends: the scope line is written here, never for a queued,
    // joined, settled or withheld one.
    const report = await runGatewayReadiness(
      {
        modelId: target.modelId,
        options: { probes: target.probes, purpose: "coding-workbench-auto" },
      },
      deps,
      correlationId,
      undefined,
      {
        basis: target.basis,
        trigger,
        scopeReason: workbenchScopeReason(target, trigger),
      },
    );
    const outcome = workbenchProbeOutcome(report, target);
    return outcome === "proven" && staleAfterProof(deps, target, generation) ? "stale" : outcome;
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "gateway.readiness",
        source: "gateway-readiness.workbench-probe",
        error,
        summary: "A gateway readiness probe could not be completed.",
        redact: (message): string => String(deps.redactor(message)),
      }),
    );
    return "inconclusive";
  }
}

interface WorkbenchProbeRequest {
  readonly prioritized?: boolean;
  /** Someone asked: a check that ended without a verdict may run again. */
  readonly retryUnanswered?: boolean;
}

/** Remaining wait for an explicit Workbench retry, in the same scope as admission. */
export function workbenchToolRetryAfterMs(
  config: GatewayConfig,
  modelId: string,
): number | undefined {
  const entry = workbenchProbes.get(deploymentProbeKey(config, modelId));
  if (entry?.outcome !== "inconclusive") return undefined;
  const remaining = workbenchProbeWaitMs(entry);
  return remaining > 0 ? remaining : undefined;
}

function workbenchProbeWaitMs(entry: WorkbenchProbeEntry): number {
  return entry.cooldownMs - (Date.now() - entry.at);
}

// A passive read runs a model's first probe, a stale one and a verdict past its cooldown; only a
// request that asks retries a check that ended without a verdict.
function workbenchProbeDue(entry: WorkbenchProbeEntry, retryUnanswered: boolean): boolean {
  if (!entry.settled) return false;
  if (entry.outcome === "stale") return true;
  if (entry.outcome === "inconclusive" && !retryUnanswered) return false;
  return workbenchProbeWaitMs(entry) <= 0;
}

function enqueueWorkbenchProbe(
  deps: UiHandlerDeps,
  config: GatewayConfig,
  target: WorkbenchProbeTarget,
  correlationId: string,
  trigger: WorkbenchProbeTrigger,
  request: WorkbenchProbeRequest = {},
): Promise<void> {
  const prioritized = request.prioritized ?? false;
  const key = deploymentProbeKey(config, target.modelId);
  const known = workbenchProbes.get(key);
  if (known !== undefined && !workbenchProbeDue(known, request.retryUnanswered ?? false)) {
    known.prioritized ||= prioritized;
    return known.promise;
  }
  const entry = createWorkbenchProbeEntry(deps, target, correlationId, trigger, prioritized, key);
  workbenchProbes.set(key, entry);
  startWorkbenchProbeQueue();
  return entry.promise;
}

// A live run needs the gateway, which may serve one model at a time. A proof of a model nobody chose
// gives way and leaves no verdict, so the next read after the run proves it.
function withholdForLiveRun(
  deps: UiHandlerDeps,
  entry: WorkbenchProbeEntry,
  key: string,
  modelId: string,
  correlationId: string,
): boolean {
  if (entry.prioritized) return false;
  const live = deps.hasLiveCodingRun?.() ?? deps.codingRuntimeOrchestrator?.hasLiveRun();
  if (live !== true) return false;
  workbenchProbes.delete(key);
  entry.cancelQueued();
  logAutomaticReadinessWithheld(deps, modelId, correlationId);
  return true;
}

// A run starting while a probe of a model nobody chose is already in flight: the probe may hold the
// gateway's single slot for minutes (a cold load), so it ends now instead of after its own bound.
// Its conclusion is discarded (the run is the reason, not the gateway), the entry is dropped so the
// next read proves the model again, and the same closed withheld line records why.
export function withholdRunningWorkbenchProbesForLiveRun(deps: UiHandlerDeps): number {
  // A snapshot, taken before any abort: an abort runs its listeners at once, and a listener that
  // settles a probe or starts another one changes the map that is being walked.
  const held = [...workbenchProbes.values()].filter((entry) => entry.holder === deps.gatewayConfig);
  let aborted = 0;
  for (const entry of held) {
    if (entry.abortForLiveRun()) aborted += 1;
  }
  return aborted;
}

// The probe's dependencies with its own in-flight signal joined to the conversation queue's.
function workbenchProbeDeps(deps: UiHandlerDeps, inFlight: AbortSignal): UiHandlerDeps {
  const queueSignal =
    deps.gatewayConfig === undefined
      ? undefined
      : conversationQueue(deps.gatewayConfig).controller.signal;
  return cancellableConversationProbeDeps(
    deps,
    queueSignal === undefined ? inFlight : AbortSignal.any([queueSignal, inFlight]),
  );
}

// The settled end of a probe a live run ended in flight: no outcome, no cooldown, entry dropped.
function dropWithheldProbe(
  deps: UiHandlerDeps,
  entry: WorkbenchProbeEntry,
  key: string,
  modelId: string,
  correlationId: string,
): void {
  if (workbenchProbes.get(key) === entry) workbenchProbes.delete(key);
  entry.settled = true;
  logAutomaticReadinessWithheld(deps, modelId, correlationId);
}

function abortProbeForLiveRun(entry: WorkbenchProbeEntry, inFlight: AbortController): boolean {
  if (!entry.running || entry.settled || entry.prioritized || entry.withheldInFlight) return false;
  entry.withheldInFlight = true;
  inFlight.abort();
  return true;
}

function settleWorkbenchProbe(entry: WorkbenchProbeEntry, outcome: WorkbenchProbeOutcome): void {
  entry.settled = true;
  entry.outcome = outcome;
  entry.at = Date.now();
  entry.cooldownMs = workbenchProbeCooldownMs(outcome);
}

function createWorkbenchProbeEntry(
  deps: UiHandlerDeps,
  target: WorkbenchProbeTarget,
  correlationId: string,
  trigger: WorkbenchProbeTrigger,
  prioritized: boolean,
  key: string,
): WorkbenchProbeEntry {
  const inFlight = new AbortController();
  let finish: () => void = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const entry: WorkbenchProbeEntry = {
    promise,
    holder: deps.gatewayConfig,
    cancelQueued: (): void => {
      if (entry.running || entry.settled) return;
      entry.settled = true;
      finish();
    },
    withhold: (): boolean => withholdForLiveRun(deps, entry, key, target.modelId, correlationId),
    abortForLiveRun: (): boolean => abortProbeForLiveRun(entry, inFlight),
    perform: async (): Promise<void> => {
      const outcome = await runWorkbenchProbe(
        workbenchProbeDeps(deps, inFlight.signal),
        target,
        correlationId,
        trigger,
      );
      if (entry.withheldInFlight)
        dropWithheldProbe(deps, entry, key, target.modelId, correlationId);
      else settleWorkbenchProbe(entry, outcome);
      finish();
      if (!entry.withheldInFlight && outcome === "stale")
        requeueStaleWorkbenchProbe(deps, target.modelId, correlationId, trigger);
    },
    withheldInFlight: false,
    prioritized,
    running: false,
    at: Date.now(),
    cooldownMs: WORKBENCH_REPROBE_COOLDOWN_MS,
    settled: false,
  };
  return entry;
}

// The configuration changed under a proof that succeeded: that change is the reason to prove the
// model again, at once and once, never a timer.
function requeueStaleWorkbenchProbe(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId: string,
  trigger: WorkbenchProbeTrigger,
): void {
  const config = deps.gatewayConfig?.current();
  const target =
    config === undefined
      ? undefined
      : workbenchProbeTargets(config).find((candidate) => candidate.modelId === modelId);
  if (config === undefined || target === undefined) return;
  if (!currentConversationReady(deps, modelId)) return;
  void enqueueWorkbenchProbe(deps, config, target, correlationId, trigger);
}

function workbenchProbeCooldownMs(outcome: WorkbenchProbeOutcome): number {
  if (outcome === "stale") return 0;
  if (outcome === "inconclusive") return WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS;
  return WORKBENCH_REPROBE_COOLDOWN_MS;
}

function nextWorkbenchProbe(): WorkbenchProbeEntry | undefined {
  const pending = [...workbenchProbes.values()].filter((entry) => !entry.settled && !entry.running);
  return pending.find((entry) => entry.prioritized) ?? pending[0];
}

function startWorkbenchProbeQueue(): void {
  if (workbenchProbeQueueRunning) return;
  workbenchProbeQueueRunning = true;
  workbenchProbeQueue = drainWorkbenchProbeQueue().finally(() => {
    workbenchProbeQueueRunning = false;
    if (nextWorkbenchProbe() !== undefined) startWorkbenchProbeQueue();
  });
}

async function drainWorkbenchProbeQueue(): Promise<void> {
  await Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    performNextWorkbenchProbe(resolve, reject);
  });
}

function performNextWorkbenchProbe(resolve: () => void, reject: (error: unknown) => void): void {
  const entry = nextWorkbenchProbe();
  if (entry === undefined) {
    resolve();
    return;
  }
  if (entry.withhold()) {
    performNextWorkbenchProbe(resolve, reject);
    return;
  }
  entry.running = true;
  void entry
    .perform()
    .then(() => {
      performNextWorkbenchProbe(resolve, reject);
    })
    .catch(reject);
}

/**
 * A passive read of the Workbench profile joins the tool-calling proof of this model when one is
 * running and starts nothing: a window opening or a restored selection never initiates provider
 * work (#4351). The answer it then reports is the model's current state.
 */
export function joinRunningWorkbenchProof(
  deps: UiHandlerDeps,
  modelId: string | undefined,
): Promise<void> {
  const config = deps.gatewayConfig?.current();
  if (config === undefined || modelId === undefined) return Promise.resolve();
  const known = workbenchProbes.get(deploymentProbeKey(config, modelId));
  return known !== undefined && !known.settled ? known.promise : Promise.resolve();
}

export async function ensureCodingWorkbenchContextWindows(
  deps: UiHandlerDeps,
  electedModelId: string | undefined,
  correlationId?: string,
  retryUnanswered = false,
): Promise<void> {
  const config = deps.gatewayConfig?.current();
  if (config === undefined) return;
  // Only the model the Workbench would elect, or a person just picked, is proven (#4351), and only
  // once the person activated it in Settings > Models (2026-11-16): a model nobody activated in this
  // process receives no request from the Workbench.
  const subject = electedModelId ?? inUseConversationModelId(deps, config);
  if (subject === undefined || !currentConversationReady(deps, subject)) return;
  const target = workbenchProbeTargets(config).find((candidate) => candidate.modelId === subject);
  if (target === undefined) return;
  const id = correlationId ?? newCorrelationId();
  await enqueueWorkbenchProbe(
    deps,
    config,
    { ...target, scopeReason: "selection" },
    id,
    "profile-read",
    {
      prioritized: true,
      retryUnanswered,
    },
  );
}

// Fresh-install gap (customer field incident, 0.3.10): a configured gateway carries NO
// readiness observation until someone runs the settings probe, so every chat create/send was
// rejected as "not ready" until the user manually verified each model in the settings dialog.
// When a conversation guard finds no CURRENT-GENERATION observation for the model, verify on
// demand with the minimal chat probe. The admission stays honest — the probe must actually
// pass. Concurrent callers share one in-flight probe per model.
//
// `correlationId` is the FIRST caller's: the one the probe's `gateway.readiness.automatic.started`/
// `.completed` lines carry. Every LATER caller that joins it instead of starting its own logs a
// `gateway.readiness.automatic.joined` line under its OWN correlation id, with the probe's as its
// parent (#3557, #3559), so a joiner's timeline can still reconstruct the check it awaited.
interface OnDemandReadinessProbe {
  readonly promise: Promise<void>;
  readonly correlationId: string;
}

// The connection each running basic-chat check answers for, keyed like its in-flight entry, from
// the moment it starts to run until it ends. A queued check a replacement skipped never runs, so it
// never appears here.
const runningConnectionsByConfig = new WeakMap<
  NonNullable<UiHandlerDeps["gatewayConfig"]>,
  Map<string, string>
>();

function runningConnectionsFor(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
): Map<string, string> {
  let running = runningConnectionsByConfig.get(holder);
  if (running === undefined) {
    running = new Map();
    runningConnectionsByConfig.set(holder, running);
  }
  return running;
}

const readinessProbesByConfig = new WeakMap<
  NonNullable<UiHandlerDeps["gatewayConfig"]>,
  Map<string, OnDemandReadinessProbe>
>();

function readinessProbesFor(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
): Map<string, OnDemandReadinessProbe> {
  let probes = readinessProbesByConfig.get(holder);
  if (probes === undefined) {
    probes = new Map();
    readinessProbesByConfig.set(holder, probes);
  }
  return probes;
}

interface ConversationInitializationQueue {
  active: number;
  disposed: boolean;
  readonly controller: AbortController;
  readonly pending: (() => Promise<void>)[];
  // The deployment each model's latest check ran against, recorded when it starts to run (a probe
  // a replacement skipped never ran). It survives a generation change, because a proof another
  // model's check persisted bumps the generation without changing this model.
  readonly startupChecked: Map<string, string>;
  // The latest startup walk owns the election order; a newer one retires it (#4351).
  startupWalk: number;
  startupWalkPromise: Promise<void> | undefined;
  // Models whose latest check ended without a verdict (a timeout, a busy or unreachable gateway).
  // That is no refusal of the model, so the startup walk never moves on to another model for it.
  readonly inconclusive: Set<string>;
}
const conversationQueues = new WeakMap<
  NonNullable<UiHandlerDeps["gatewayConfig"]>,
  ConversationInitializationQueue
>();

function conversationQueue(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
): ConversationInitializationQueue {
  let queue = conversationQueues.get(holder);
  if (queue === undefined) {
    queue = {
      active: 0,
      disposed: false,
      controller: new AbortController(),
      pending: [],
      startupChecked: new Map(),
      startupWalk: 0,
      startupWalkPromise: undefined,
      inconclusive: new Set(),
    };
    conversationQueues.set(holder, queue);
  }
  return queue;
}

function drainConversationQueue(queue: ConversationInitializationQueue): void {
  while (queue.active < 2 && queue.pending.length > 0) {
    const run = queue.pending.shift();
    if (run === undefined) return;
    queue.active++;
    void run().finally(() => {
      queue.active--;
      drainConversationQueue(queue);
    });
  }
}

function enqueueConversationProbe(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
  correlationId: string,
  backgroundAttempt?: number,
  checkReason?: ConversationCheckReason,
): Promise<void> {
  const generation = holder.generation();
  const queue = conversationQueue(holder);
  return new Promise<void>((resolve, reject) => {
    queue.pending.push(async (): Promise<void> => {
      try {
        if (
          !queue.disposed &&
          holder.generation() === generation &&
          holder.current()?.providers.some((provider) => provider.modelId === modelId) === true
        )
          await runOnDemandReadinessProbe(
            cancellableConversationProbeDeps(deps, queue.controller.signal),
            holder,
            modelId,
            correlationId,
            backgroundAttempt,
            checkReason,
          );
        resolve();
      } catch (error) {
        emitServerDiagnostic(
          deps.diagnostics,
          serverDiagnosticFromError({
            correlationId,
            operation: "gateway.readiness",
            source: "gateway-readiness.queue",
            error,
            summary: "A gateway readiness probe could not be completed.",
            redact: (message): string => String(deps.redactor(message)),
          }),
        );
        reject(error instanceof Error ? error : new TypeError("Readiness initialization failed"));
      }
    });
    drainConversationQueue(queue);
  });
}

export function cancellableConversationProbeDeps(
  deps: UiHandlerDeps,
  signal: AbortSignal,
): UiHandlerDeps {
  const previous = deps.gatewayReadinessSignal;
  return {
    ...deps,
    gatewayReadinessSignal: previous === undefined ? signal : AbortSignal.any([previous, signal]),
  };
}

/** Stop graph-owned probes and wait for their final evidence before the Activity Log is sealed. */
export async function stopConfiguredConversationReadiness(deps: UiHandlerDeps): Promise<void> {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return;
  const queue = conversationQueue(holder);
  queue.disposed = true;
  queue.controller.abort();
  const workbench = [...workbenchProbes.values()].filter((entry) => entry.holder === holder);
  for (const entry of workbench) entry.cancelQueued();
  drainConversationQueue(queue);
  // Each probe reports its own failure; this barrier keeps those reports ahead of shutdown sealing.
  await Promise.allSettled([
    ...[...readinessProbesFor(holder).values()].map((probe) => probe.promise),
    ...workbench.map((entry) => entry.promise),
  ]);
}

export function withReadinessParentCorrelation(
  deps: UiHandlerDeps,
  parentCorrelationId: string | undefined,
): UiHandlerDeps {
  if (parentCorrelationId === undefined) return deps;
  const sink = deps.activityLog ?? processServerLogSink();
  return {
    ...deps,
    activityLog: {
      write: (event): void => {
        sink.write(withActivityLogParentCorrelation(event, parentCorrelationId));
      },
    },
  };
}

// Startup checks each configured connection once. Requests consume this process-local result;
// only configuration replacement or explicit Settings verification can initiate another check.
function checkConversationModelOnce(
  deps: UiHandlerDeps,
  modelId: string,
  generation: number,
  parentCorrelationId: string | undefined,
  checkReason: ConversationCheckReason,
): Promise<void> | undefined {
  const holder = deps.gatewayConfig;
  if (holder?.generation() !== generation || conversationQueue(holder).disposed) return undefined;
  const causalParent = parentCorrelationId ?? holder.initializationCorrelationId;
  const probeCorrelationId = newCorrelationId();
  const observedDeps = withReadinessParentCorrelation(deps, causalParent);
  return ensureOnDemandConversationReadiness(
    observedDeps,
    modelId,
    probeCorrelationId,
    1,
    checkReason,
  ).catch((error: unknown) => {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: probeCorrelationId,
        parentCorrelationId: causalParent,
        operation: "gateway.readiness",
        source: "gateway-readiness.initialization",
        error,
        summary: "A gateway readiness probe could not be completed.",
        redact: (message): string => String(deps.redactor(message)),
      }),
    );
  });
}

/** Whether a basic-chat check of this model is running now, in the current generation. */
export function isConversationReadinessCheckRunning(deps: UiHandlerDeps, modelId: string): boolean {
  const holder = deps.gatewayConfig;
  return (
    holder !== undefined &&
    readinessProbesFor(holder).has(`${String(holder.generation())}:${modelId}`)
  );
}

/** Observe only checks that initialization already owns; this never starts a provider call. */
export function pendingConversationReadiness(deps: UiHandlerDeps): readonly Promise<void>[] {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return [];
  const prefix = `${String(holder.generation())}:`;
  return [...readinessProbesFor(holder)]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, probe]) => probe.promise);
}

/** A passive metadata reader joins the existing checks, including a replacement generation. */
export async function awaitPendingConversationReadiness(
  deps: UiHandlerDeps,
  bounds: AbortDeadlineOptions,
): Promise<void> {
  let generation: number | undefined;
  do {
    generation = deps.gatewayConfig?.generation();
    await /* NOSONAR typescript:S9382 -- rejoin after current readiness settles. */ raceAbortDeadline(
      () => Promise.allSettled(pendingConversationReadiness(deps)),
      bounds,
    );
  } while (generation !== deps.gatewayConfig?.generation());
}

// A model this configuration generation has not answered for yet (ready or not) is checked once
// per deployment: a generation that only persisted another model's proof repeats no check.
// Explicit verification can retry a failed model; passive page loads and model reads do not.
// Returns the check that is running for the model after this call (a started or a joined one), or
// `undefined` when nothing runs because the model was already answered or checked.
function initializeConversationModel(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  config: GatewayConfig,
  modelId: string,
  correlationId: string | undefined,
  recheck: boolean,
  checkReason: ConversationCheckReason,
): Promise<void> | undefined {
  const generation = holder.generation();
  const key = `${String(generation)}:${modelId}`;
  const running = readinessProbesFor(holder).get(key);
  if (running !== undefined) return running.promise;
  const answer = answerThisGeneration(holder, modelId);
  if (recheck ? answer === true : answer !== undefined) return undefined;
  if (!recheck) {
    const settled = unchangedConnectionOutcome(deps, holder, config, modelId, correlationId);
    if (settled !== "none") return settled;
  }
  const check = checkConversationModelOnce(deps, modelId, generation, correlationId, checkReason);
  return check === undefined ? undefined : (readinessProbesFor(holder).get(key)?.promise ?? check);
}

// A check that already answers for this exact connection is joined, or leaves nothing to start:
// `undefined` means the connection was checked before, `"none"` that no earlier check applies.
function unchangedConnectionOutcome(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  config: GatewayConfig,
  modelId: string,
  correlationId: string | undefined,
): Promise<void> | undefined | "none" {
  if (joinUnchangedConnectionCheck(deps, holder, config, modelId, correlationId))
    return readinessProbesFor(holder).get(`${String(holder.generation())}:${modelId}`)?.promise;
  return conversationQueue(holder).startupChecked.get(modelId) ===
    conversationConnectionKey(config, modelId)
    ? undefined
    : "none";
}

// The one place a decision to check a chat model is made and recorded (#4351): it starts or joins the
// model's check and, only when it starts a new one, records how many models were listed, how many
// the decision checks and why.
function startConversationCheck(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  config: GatewayConfig,
  modelId: string,
  correlationId: string | undefined,
  recheck: boolean,
  reason: ConversationCheckReason,
): Promise<void> | undefined {
  return initializeConversationModel(deps, holder, config, modelId, correlationId, recheck, reason);
}

/**
 * A replacement that kept this model's connection (startup discovery adding another model) leaves
 * its running check valid: it answers for this exact connection, and its conclusion lands in the
 * current generation (`conclusionGeneration`). The current generation joins that check instead of
 * seeing none, so a first turn waits for it rather than being refused, and no second probe starts.
 */
function joinUnchangedConnectionCheck(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  config: GatewayConfig,
  modelId: string,
  correlationId: string | undefined,
): boolean {
  const generation = holder.generation();
  const probes = readinessProbesFor(holder);
  const connection = conversationConnectionKey(config, modelId);
  const connections = runningConnectionsFor(holder);
  const running = [...probes].find(
    ([key]) =>
      key.slice(key.indexOf(":") + 1) === modelId &&
      key !== `${String(generation)}:${modelId}` &&
      connections.get(key) === connection,
  )?.[1];
  if (running === undefined) return false;
  const key = `${String(generation)}:${modelId}`;
  const joined: OnDemandReadinessProbe = { ...running };
  probes.set(key, joined);
  // The owner of the check reports its failure; this only ends the join either way.
  const release = (): void => {
    if (probes.get(key) === joined) probes.delete(key);
  };
  void running.promise.then(release, release);
  const joining = correlationId ?? newCorrelationId();
  logAutomaticReadinessJoined(deps, modelId, joining, running.correlationId, generation);
  return true;
}

/**
 * The generation a check's conclusion belongs to: the current one when the check started in it, or
 * when the connection it checked is still the current connection and the current generation holds
 * no basic-chat answer yet (a carried-over feature proof alone is none); that is the rule a replacement applies to an observation already recorded
 * (deps.ts `replaceRuntimeCatalog`). Otherwise the generation it started in, whose conclusion the
 * holder discards, so a late answer never overwrites a newer one (an explicit verification).
 */
function conclusionGeneration(
  holder: UiHandlerDeps["gatewayConfig"],
  modelId: string,
  observedGeneration: number | undefined,
  checkedConnection: string,
): number | undefined {
  if (holder === undefined || observedGeneration === undefined) return observedGeneration;
  const current = holder.generation();
  if (current === observedGeneration) return observedGeneration;
  const config = holder.current();
  const unchanged =
    config !== undefined && conversationConnectionKey(config, modelId) === checkedConnection;
  return unchanged && answerThisGeneration(holder, modelId) === undefined
    ? current
    : observedGeneration;
}

// Everything a chat check depends on: the provider's connection, credential included. Measured
// capability (a persisted proof) lives beside it and changes nothing here. Compared for equality in
// this process only and never logged, so the serialized entry is kept as is: a fast digest of a
// credential would add no protection.
function conversationConnectionKey(config: GatewayConfig, modelId: string): string {
  const provider = config.providers.find((candidate) => candidate.modelId === modelId);
  return provider === undefined ? modelId : JSON.stringify(provider);
}

function answerThisGeneration(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
): boolean | undefined {
  const observation = holder.verifiedCapability(modelId);
  return observation?.generation === holder.generation()
    ? observation.fields.conversationReady
    : undefined;
}

function configuredChatModels(config: GatewayConfig): readonly ModelCapability[] {
  return preferredConversationModelOrder(
    listConfiguredCapabilities(config).filter((model) => model.kind === "chat"),
  );
}

/**
 * Startup checks the chat model in use, never the catalog (#4351). Listing a gateway's models costs
 * nothing, but a check sends a real request and makes the gateway load the model, which on a shared
 * gateway evicts a model somebody else is using. The elected default is checked; only when that
 * check ends with a definitive refusal does the walk take the next model of the election order, one
 * at a time, and it stops at the first model that is ready. A check that ended without a verdict
 * (a timeout, a busy or unreachable gateway) is no refusal and moves nothing on. `recheck` is
 * reserved for explicit verification of models that are not ready; a browser reload never sets it.
 */
export function initializeConfiguredConversationReadiness(
  deps: UiHandlerDeps,
  correlationId?: string,
  recheck = false,
): void {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return;
  const queue = conversationQueue(holder);
  if (queue.disposed) return;
  queue.startupWalk += 1;
  const walk = runStartupConversationWalk(deps, holder, correlationId, recheck, queue.startupWalk);
  queue.startupWalkPromise = walk;
  void walk.finally(() => {
    if (queue.startupWalkPromise === walk) queue.startupWalkPromise = undefined;
  });
}

/** Settles when the startup walk of the current configuration has concluded. Starts no check. */
export async function settleStartupConversationReadiness(deps: UiHandlerDeps): Promise<void> {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return;
  let walk: Promise<void> | undefined;
  do {
    walk = conversationQueue(holder).startupWalkPromise;
    await /* NOSONAR typescript:S9382 -- rejoin a walk a newer start replaced. */ walk;
  } while (walk !== conversationQueue(holder).startupWalkPromise);
}

/**
 * A person's first explicit pick of a chat model that has no current observation starts exactly one
 * check of that one model (#4351). Selection is a deliberate human action: it is the only request
 * path besides startup and Settings that may start provider work, and it runs through the same
 * single-model queue, cooldown and generation binding as every other check. A model this
 * deployment already answered for, ready or refused, starts nothing: a refused model stays refused
 * until an explicit verification, and a check already running is joined, not repeated.
 */
export async function checkSelectedConversationModel(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId?: string,
): Promise<void> {
  await startSelectedConversationCheck(deps, modelId, correlationId).settled;
}

interface SelectionCheck {
  readonly outcome: Exclude<SelectionCheckOutcome, "bad-request" | "failed">;
  /** Settles when the check ended; never rejects, a failure is reported with the correlation id. */
  readonly settled: Promise<void>;
}

function selectionNeedsRecheck(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
): boolean {
  return (
    conversationQueue(holder).inconclusive.has(modelId) ||
    (currentConversationReadinessObservation(deps, modelId) === false &&
      currentConversationReadinessPresentation(deps, modelId) === undefined)
  );
}

/**
 * The start of a person's pick, with its outcome (`started`, `joined`, `already-answered`,
 * `unknown-model`) recorded under the pick's correlation id. A model whose latest check ended
 * without a verdict is checked again, bounded by the existing not-ready cooldown; a definitive
 * refusal stays refused until explicit verification.
 */
export function startSelectedConversationCheck(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId?: string,
): SelectionCheck {
  const id = correlationId ?? newCorrelationId();
  const holder = deps.gatewayConfig;
  const config = currentGatewayConfig(deps);
  const settled = (outcome: SelectionCheck["outcome"], work?: Promise<void>): SelectionCheck => {
    logSelectionOutcome(deps, id, outcome);
    return { outcome, settled: settleSelectionCheck(deps, id, work) };
  };
  if (holder === undefined || config === undefined || conversationQueue(holder).disposed)
    return settled("unknown-model");
  if (!configuredChatModels(config).some((model) => model.id === modelId))
    return settled("unknown-model");
  const key = `${String(holder.generation())}:${modelId}`;
  const joined = readinessProbesFor(holder).has(key);
  const recheck = selectionNeedsRecheck(deps, holder, modelId);
  const check = startConversationCheck(deps, holder, config, modelId, id, recheck, "selection");
  if (check === undefined) return settled("already-answered");
  // A check was due but the existing not-ready cooldown withheld it: nothing was sent.
  if (!joined && !readinessProbesFor(holder).has(key)) return settled("cooldown");
  return settled(joined ? "joined" : "started", check);
}

function settleSelectionCheck(
  deps: UiHandlerDeps,
  correlationId: string,
  work: Promise<void> | undefined,
): Promise<void> {
  if (work === undefined) return Promise.resolve();
  return work.catch((error: unknown): void => {
    logSelectionOutcome(deps, correlationId, "failed");
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "gateway.readiness",
        source: "gateway-readiness.selection",
        error,
        summary: "A gateway readiness probe could not be completed.",
        redact: (message): string => String(deps.redactor(message)),
      }),
    );
  });
}

async function runStartupConversationWalk(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  correlationId: string | undefined,
  recheck: boolean,
  walk: number,
): Promise<void> {
  const visited = new Set<string>();
  try {
    // One model at a time is the point of the walk: the next check starts only after a definitive refusal.
    while (
      await /* NOSONAR typescript:S9382 -- sequential by design (#4351). */ advanceStartupWalk(
        deps,
        holder,
        correlationId,
        recheck,
        walk,
        visited,
      )
    ) {
      // One election step per iteration; the step decides whether the walk goes on.
    }
  } catch (error) {
    reportStartupWalkFailure(deps, correlationId, error);
  }
}

// One step of the walk: returns whether it may continue with the next model of the election order.
async function advanceStartupWalk(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  correlationId: string | undefined,
  recheck: boolean,
  walk: number,
  visited: Set<string>,
): Promise<boolean> {
  const config = currentGatewayConfig(deps);
  const queue = conversationQueue(holder);
  if (queue.disposed || queue.startupWalk !== walk || config === undefined) return false;
  const step = nextStartupWalkStep(holder, config, visited, recheck);
  if (step.kind === "stop") return false;
  if (step.kind === "skip") {
    visited.add(step.modelId);
    return true;
  }
  const check = startConversationCheck(
    deps,
    holder,
    config,
    step.modelId,
    correlationId,
    recheck,
    visited.size === 0 ? "startup" : "fallback",
  );
  if (check === undefined) return false;
  await check;
  if (!refusedDefinitively(holder, step.modelId)) return false;
  visited.add(step.modelId);
  return true;
}

type StartupWalkStep =
  | { readonly kind: "check"; readonly modelId: string }
  | { readonly kind: "skip"; readonly modelId: string }
  | { readonly kind: "stop" };

// The election order decides; a model this generation already proved ready ends the walk, a model
// it already refused definitively is passed over without a request, and a model whose latest check
// ended without a verdict ends the walk too, because that says nothing against it.
function nextStartupWalkStep(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  config: GatewayConfig,
  visited: ReadonlySet<string>,
  recheck: boolean,
): StartupWalkStep {
  // A model whose latest check gave no verdict (or whose credential was refused) holds the walk:
  // the election would otherwise step past it to a model nobody has checked.
  if (
    configuredChatModels(config).some(
      (model) =>
        !visited.has(model.id) &&
        answerThisGeneration(holder, model.id) === false &&
        conversationQueue(holder).inconclusive.has(model.id),
    ) &&
    !recheck
  )
    return { kind: "stop" };
  // The election Chat makes for its default (`electConversationDefault`), over the models the walk
  // has not passed yet, with this generation's tri-state answers.
  const candidate = electConversationDefault(
    configuredChatModels(config).filter((model) => !visited.has(model.id)),
    (model) => answerThisGeneration(holder, model.id),
  );
  if (candidate === undefined) return { kind: "stop" };
  const answer = answerThisGeneration(holder, candidate.id);
  if (answer === true && !recheck) return { kind: "stop" };
  if (answer === false && !recheck) return { kind: "skip", modelId: candidate.id };
  return { kind: "check", modelId: candidate.id };
}

// The walk moves on only after a definitive refusal of the model it just checked: never after a
// ready model, an unanswered check or a check that ended without a verdict.
function refusedDefinitively(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
): boolean {
  return (
    answerThisGeneration(holder, modelId) === false &&
    !conversationQueue(holder).inconclusive.has(modelId)
  );
}

function reportStartupWalkFailure(
  deps: UiHandlerDeps,
  parentCorrelationId: string | undefined,
  error: unknown,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: newCorrelationId(),
      ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
      operation: "gateway.readiness",
      source: "gateway-readiness.startup-walk",
      error,
      summary: "A gateway readiness probe could not be completed.",
      redact: (message): string => String(deps.redactor(message)),
    }),
  );
}

/**
 * Requests may join configuration-owned initialization, but never start a readiness check.
 * The same current-generation result applies to every turn until explicit verification or
 * a changed connection replaces it. Actual provider failures surface from the user's call.
 */
export async function awaitInitializedConversationReadiness(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId?: string,
): Promise<void> {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return;
  await awaitConversationRequestReadiness(deps, holder, modelId, correlationId);
}

async function awaitConversationRequestReadiness(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
  correlationId: string | undefined,
): Promise<void> {
  if (currentConversationReady(deps, modelId)) return;
  const probe = readinessProbesFor(holder).get(`${String(holder.generation())}:${modelId}`);
  if (probe === undefined) return;
  logAutomaticReadinessJoined(
    deps,
    modelId,
    correlationId ?? newCorrelationId(),
    probe.correlationId,
    holder.generation(),
  );
  await settledWithinBudget(probe.promise, CONVERSATION_ADMISSION_WAIT_MS);
}

// Bound repeated explicit/initialization checks after a failed observation. Conversation
// requests and passive reads only consume the recorded result, regardless of this interval.
export const NOT_READY_REPROBE_COOLDOWN_MS = 30_000;

// Age of the current-generation EXPLICIT failed chat observation of a model, `NaN` when its
// timestamp is malformed, `undefined` when there is no such observation. Only an explicit failed
// chat probe earns a cooldown. An observation without a conversationReady field (e.g. a capability
// record carrying other probe fields) is unknown readiness, and unknown must probe immediately —
// never sit out a 30-second admission block (review finding on #3220).
function notReadyObservationAgeMs(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
): number | undefined {
  const observation = holder.verifiedCapability(modelId);
  if (observation?.generation !== holder.generation()) return undefined;
  if (observation.fields.conversationReady !== false) return undefined;
  return conversationReadinessAgeMs(observation);
}

function withinNotReadyCooldown(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
): boolean {
  const ageMs = notReadyObservationAgeMs(holder, modelId);
  // Malformed AND future timestamps fail open toward probing — never toward a pin: NaN and
  // negative ages both miss the [0, cooldown) window.
  return ageMs !== undefined && ageMs >= 0 && ageMs < NOT_READY_REPROBE_COOLDOWN_MS;
}

function conversationProbeDue(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
): boolean {
  if (holder.current()?.providers.some((provider) => provider.modelId === modelId) !== true)
    return false;
  return !currentConversationReady(deps, modelId);
}

// The initialization or explicit verification owner supplies the correlation; joining consumers
// link their own request timeline to this probe instead of creating provider traffic.
export async function ensureOnDemandConversationReadiness(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId?: string,
  backgroundAttempt?: number,
  checkReason?: ConversationCheckReason,
): Promise<void> {
  const holder = deps.gatewayConfig;
  if (holder === undefined || modelId.length === 0) return;
  if (!conversationProbeDue(deps, holder, modelId)) return;
  if (withinNotReadyCooldown(holder, modelId)) return;
  // The in-flight key carries the generation: a config replaced mid-probe must not hand the
  // NEW generation's caller the OLD generation's discarded report.
  const key = `${String(holder.generation())}:${modelId}`;
  const onDemandReadinessProbes = readinessProbesFor(holder);
  const inFlight = onDemandReadinessProbes.get(key);
  if (inFlight !== undefined) {
    logAutomaticReadinessJoined(
      deps,
      modelId,
      correlationId ?? newCorrelationId(),
      inFlight.correlationId,
      holder.generation(),
    );
    await inFlight.promise;
    return;
  }
  const probeCorrelationId = correlationId ?? newCorrelationId();
  const probe = enqueueConversationProbe(
    deps,
    holder,
    modelId,
    probeCorrelationId,
    backgroundAttempt,
    checkReason,
  ).finally(() => {
    onDemandReadinessProbes.delete(key);
  });
  onDemandReadinessProbes.set(key, { promise: probe, correlationId: probeCorrelationId });
  await probe;
}

interface OnDemandProbeOutcome {
  readonly overallStatus: GatewayReadinessReport["overallStatus"];
  readonly inconclusiveProbes: number;
  /** The gateway refused the credential (HTTP 401/403): a verdict on the connection, not the model. */
  readonly credentialRefused?: boolean;
}

// The basic-chat probe words an unsuccessful status as `unsuccessfulEvidence` does. A refused
// credential is the gateway's answer to every model behind it, so a walk over the catalog stops
// at the first one instead of sweeping it.
const CREDENTIAL_REFUSED_EVIDENCE = /endpoint returned HTTP (?:401|403)\./u;
export function chatCredentialRefused(report: GatewayReadinessReport): boolean {
  return report.probes.some(
    (probe) =>
      probe.name === "chat" &&
      probe.status === "failed" &&
      CREDENTIAL_REFUSED_EVIDENCE.test(probe.evidence),
  );
}

// Runs the one chat probe and records its completed line whatever happens: a failure lands as a
// redacted operator diagnostic with the correlation id, never silently, and the route still
// answers with the honest unready result.
async function observeOnDemandProbe(
  deps: UiHandlerDeps,
  modelId: string,
  probeCorrelationId: string,
): Promise<void> {
  let outcome: OnDemandProbeOutcome = { overallStatus: "failed", inconclusiveProbes: 0 };
  try {
    const report = await runGatewayReadiness(
      { modelId, options: ON_DEMAND_PROBE_OPTIONS },
      deps,
      probeCorrelationId,
    );
    if (!("status" in report)) {
      outcome = {
        overallStatus: report.overallStatus,
        inconclusiveProbes: inconclusiveProbeCount(report),
        credentialRefused: chatCredentialRefused(report),
      };
    }
  } catch (error) {
    outcome = { overallStatus: "failed", inconclusiveProbes: 1 };
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: probeCorrelationId,
        operation: "gateway.readiness",
        source: "gateway-readiness.on-demand",
        error,
        summary: "A gateway readiness probe could not be completed.",
        redact: (message): string => String(deps.redactor(message)),
      }),
    );
  } finally {
    recordConversationCheckVerdict(deps, modelId, outcome);
    logAutomaticReadinessOutcome(deps, probeCorrelationId, modelId, {
      overallStatus: outcome.overallStatus,
      probeCount: 1,
      inconclusiveProbes: outcome.inconclusiveProbes,
    });
  }
}

// Models whose latest check gave the walk no reason to move on: no verdict (a timeout, a busy or
// unreachable gateway) or a refused credential. A later explicit pick or Send may check them again,
// and an explicit Settings verification that answers definitively clears the entry.
function recordConversationCheckVerdict(
  deps: UiHandlerDeps,
  modelId: string,
  outcome: OnDemandProbeOutcome,
): void {
  if (deps.gatewayConfig === undefined) return;
  const { inconclusive } = conversationQueue(deps.gatewayConfig);
  const noVerdict = outcome.overallStatus !== "ready" && outcome.inconclusiveProbes > 0;
  if (noVerdict || outcome.credentialRefused === true) inconclusive.add(modelId);
  else inconclusive.delete(modelId);
}

async function runOnDemandReadinessProbe(
  deps: UiHandlerDeps,
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
  modelId: string,
  correlationId?: string,
  backgroundAttempt?: number,
  checkReason?: ConversationCheckReason,
): Promise<void> {
  const generation = holder.generation();
  const probeCorrelationId = correlationId ?? newCorrelationId();
  const config = holder.current();
  const connection = config === undefined ? undefined : conversationConnectionKey(config, modelId);
  const runningKey = `${String(generation)}:${modelId}`;
  if (connection !== undefined) {
    conversationQueue(holder).startupChecked.set(modelId, connection);
    runningConnectionsFor(holder).set(runningKey, connection);
  }
  logOnDemandProbeStarted(
    deps,
    holder,
    modelId,
    probeCorrelationId,
    backgroundAttempt,
    checkReason,
  );
  try {
    await observeOnDemandProbe(deps, modelId, probeCorrelationId);
  } finally {
    runningConnectionsFor(holder).delete(runningKey);
  }
  // A failed startup report may clear the capability entry. Persist an explicit not-ready
  // observation in the generation the conclusion belongs to, so later admission remains an honest
  // refusal without a request-time retry; explicit Settings verification can replace it.
  const concluded =
    connection === undefined
      ? generation
      : conclusionGeneration(holder, modelId, generation, connection);
  if (
    holder.generation() === concluded &&
    holder.verifiedCapability(modelId)?.generation !== concluded
  ) {
    holder.recordVerifiedCapability(
      modelId,
      { conversationReady: false },
      new Date().toISOString(),
      concluded,
    );
  }
}

// Keep the shared startup check alive when a conversation request stops waiting for it (#4038).
export const CONVERSATION_ADMISSION_WAIT_MS = GATEWAY_SILENCE_FLOOR_MS;

async function settledWithinBudget(probe: Promise<void>, budgetMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, budgetMs);
  });
  try {
    return await Promise.race([probe.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

// The selection and deactivation routes both take one `{ modelId }` body under the request's own
// correlation id; a malformed body or a missing model id is reported once through `onBadRequest`.
async function readModelRequest(
  ctx: RouteContext,
  onBadRequest: (correlationId: string) => void,
): Promise<RouteResult | { readonly correlationId: string; readonly modelId: string }> {
  const correlationId = ctx.correlationId ?? newCorrelationId();
  const body = await readJsonBody(ctx.req, correlationId);
  if ("status" in body) {
    onBadRequest(correlationId);
    return body;
  }
  const modelId = body.parsed.modelId;
  if (modelId === undefined) {
    onBadRequest(correlationId);
    return error("BAD_REQUEST", "A model id is required.");
  }
  return { correlationId, modelId };
}

/**
 * A person's explicit pick of a chat model (`POST /api/gateway/readiness/selection`, #4351): starts
 * the one check of that model when it has no current observation and answers at once with what the
 * server knows, so the picker can show that the model is being checked. The result arrives through
 * the models read, which already joins a running check. A pick of a model the deployment already
 * answered for starts nothing.
 */
export async function handleGatewaySelectionCheck(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const request = await readModelRequest(ctx, (correlationId) => {
    logSelectionOutcome(deps, correlationId, "bad-request");
  });
  if ("status" in request) return request;
  const { correlationId, modelId } = request;
  // The returned check settles on its own and reports a failure under this correlation id. The
  // outcome says why nothing may be running: already answered, or withheld by the cooldown.
  const { outcome } = startSelectedConversationCheck(deps, modelId, correlationId);
  return { status: 200, body: { modelId, state: selectionCheckState(deps, modelId), outcome } };
}

/**
 * A person takes an activated chat model out of use again (ADR-0171 D2, amended 2026-11-16).
 * Deactivation forgets the process-local observation of the current configuration generation, so
 * Chat no longer offers or elects the model and a send or coding start is refused until the model
 * is activated again. It sends nothing to the provider. A check of the model that is still running
 * is not interrupted: the request is refused, so its later result cannot reactivate the model.
 */
export async function handleGatewayDeactivation(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const request = await readModelRequest(ctx, (correlationId) => {
    logDeactivationOutcome(deps, correlationId, "bad-request");
  });
  if ("status" in request) return request;
  const { correlationId, modelId } = request;
  const outcome = deactivateConversationModel(deps, modelId, correlationId);
  logDeactivationOutcome(deps, correlationId, outcome);
  if (outcome === "unknown-model")
    return error("NOT_FOUND", "The model is not a configured chat model.", 404);
  if (outcome === "check-running")
    return error("CONFLICT", "The model's readiness check is still running.", 409);
  if (outcome === "record-failed")
    return error(
      "RECORD_FAILED",
      "The model is deactivated, but Keiko could not update its record of activated models. Try again.",
      500,
    );
  return { status: 200, body: { modelId, outcome } };
}

function deactivateConversationModel(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId: string,
): DeactivationOutcome {
  const holder = deps.gatewayConfig;
  const config = currentGatewayConfig(deps);
  if (holder === undefined || config === undefined) return "unknown-model";
  if (!configuredChatModels(config).some((model) => model.id === modelId)) return "unknown-model";
  if (isCheckPendingInAnyGeneration(deps, modelId)) return "check-running";
  const activated = currentConversationReady(deps, modelId);
  // The durable record of the activation goes with it (owner decision 2026-11-28). A removal the
  // record could not take is never reported as done: it would come back at the next start. The
  // repeat of a deactivation retries the record even though the model is already inactive.
  if (activated)
    holder.clearVerifiedCapability(modelId, holder.generation(), {
      cause: "deactivated",
      correlationId,
    });
  if (holder.settleActivationRecord?.("deactivated", correlationId, modelId) === false)
    return "record-failed";
  return activated ? "deactivated" : "not-activated";
}

function selectionCheckState(
  deps: UiHandlerDeps,
  modelId: string,
): "checking" | "ready" | "not-ready" | "unchecked" {
  if (isConversationReadinessCheckRunning(deps, modelId)) return "checking";
  const observation = currentConversationReadinessObservation(deps, modelId);
  if (observation === undefined) return "unchecked";
  return observation ? "ready" : "not-ready";
}

export async function handleGatewayReadiness(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const body = await readJsonBody(ctx.req, ctx.correlationId);
  if ("status" in body) return body;
  // A check a person started may run for minutes while a slow model loads (#4351), so it ends when
  // the person leaves: closing the request cancels it. An in-process caller without a live response
  // has nothing to cancel it and keeps the signal it brought.
  const cancellation =
    typeof ctx.res.once === "function" && deps.gatewayReadinessSignal === undefined
      ? createRequestCancellation(ctx, "gateway readiness check cancelled")
      : undefined;
  try {
    return await settleExplicitReadiness(
      body.parsed,
      cancellation === undefined ? deps : { ...deps, gatewayReadinessSignal: cancellation.signal },
      ctx.correlationId,
    );
  } finally {
    cancellation?.dispose();
  }
}

// The checks a person started in Settings > Models, per configuration generation and model. They
// run outside the initialization queue; a deactivation must still see them, or a check that ends
// after the deactivation would activate the model again without anybody asking for it.
const explicitChecksByConfig = new WeakMap<
  NonNullable<UiHandlerDeps["gatewayConfig"]>,
  Map<string, number>
>();

function explicitChecksFor(
  holder: NonNullable<UiHandlerDeps["gatewayConfig"]>,
): Map<string, number> {
  let checks = explicitChecksByConfig.get(holder);
  if (checks === undefined) {
    checks = new Map();
    explicitChecksByConfig.set(holder, checks);
  }
  return checks;
}

function effectiveReadinessModelId(
  parsed: GatewayReadinessRequest,
  deps: UiHandlerDeps,
): string | undefined {
  const selection = chooseProvider(currentGatewayConfig(deps), parsed.modelId, parsed.options);
  return "status" in selection ? parsed.modelId : selection.provider.modelId;
}

async function trackExplicitCheck<T>(
  deps: UiHandlerDeps,
  modelId: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const holder = deps.gatewayConfig;
  if (holder === undefined || modelId === undefined) return run();
  const checks = explicitChecksFor(holder);
  const key = `${String(holder.generation())}:${modelId}`;
  checks.set(key, (checks.get(key) ?? 0) + 1);
  try {
    return await run();
  } finally {
    const left = (checks.get(key) ?? 1) - 1;
    if (left > 0) checks.set(key, left);
    else checks.delete(key);
  }
}

// A check that started in an earlier configuration generation can still be adopted by a later one
// whose connection did not change, so a deactivation must wait for it too.
function isCheckPendingInAnyGeneration(deps: UiHandlerDeps, modelId: string): boolean {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return false;
  const ofModel = (key: string): boolean => key.slice(key.indexOf(":") + 1) === modelId;
  return (
    [...readinessProbesFor(holder).keys()].some(ofModel) ||
    [...explicitChecksFor(holder).keys()].some(ofModel)
  );
}

async function settleExplicitReadiness(
  parsed: GatewayReadinessRequest,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): Promise<RouteResult> {
  // A request without a model id checks the default chat model: track the model the run will
  // really check, so a deactivation cannot be undone by its verdict.
  const report = await trackExplicitCheck(deps, effectiveReadinessModelId(parsed, deps), () =>
    runGatewayReadiness(parsed, deps, correlationId, "settings"),
  );
  if ("status" in report) return report;
  // An explicit verification that answered definitively ends the walk's pause on that model.
  recordConversationCheckVerdict(deps, report.modelId, {
    overallStatus: report.overallStatus,
    inconclusiveProbes: report.probes.filter(
      (probe) => probe.name === "chat" && probeInconclusive(probe),
    ).length,
    credentialRefused: chatCredentialRefused(report),
  });
  return { status: 200, body: report };
}
