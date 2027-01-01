// OpenAI-compatible embeddings adapter. Builds on globalThis.fetch only (no SDK
// dependency), mirroring openai-adapter.ts. Surfaces only structural status
// information; the raw provider body never escapes this module.

import { classifyDispatchError, requestAbortKind } from "./caller-abort.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogEventEnvelope,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { apiKeyHeaderValue, trimTrailingSlash } from "./config.js";
import { dispatchGatewayPost, readJsonCapped } from "./http.js";
import {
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
import { GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS } from "./resilience.js";
import type { OutboundHttpEgressConfig, ProviderEndpointStyle } from "./types.js";

// The wire default for one embedding request, shared by the scalar path, the array path, the
// per-item fallback and the ladder budget. Named rather than repeated so the attempt line's
// `timeoutMs` cannot report a deadline the request is not actually running under.
const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000;

// #3591: the per-call floor a single outbound embedding HTTP request's deadline may never go
// below, regardless of a smaller configured value — a slow gateway is not a broken gateway.
// Deliberately NOT applied inside `ladderDeadlineMs` / `perItemTimeoutMs`: the scalar-fallback
// ladder's own bookkeeping deadline must stay driven by exactly what the caller configured
// (including an intentionally exhausted budget of 0), or the ladder could never expire.
function effectiveEmbeddingTimeoutMs(timeoutMs: number | undefined): number {
  return Math.max(timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS, GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS);
}

const EMBEDDING_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "embedding",
  owner: "keiko-model-gateway",
  causal: "none",
  releaseImpact: "patch",
} as const;

const ENDPOINT_DIGEST_FIELD = {
  type: "string",
  dataClass: "digest",
  required: true,
  maxLength: 64,
} as const;
const COUNT_FIELD = { type: "integer", dataClass: "count", required: true } as const;
const CLOSED_BOOLEAN_FIELD = {
  type: "boolean",
  dataClass: "closed-enum",
  required: true,
} as const;
const EMBEDDING_BATCH_FIELDS = {
  endpointDigest: ENDPOINT_DIGEST_FIELD,
  inputCount: COUNT_FIELD,
} as const;
const EMBEDDING_DISPATCH_FIELDS = {
  ...EMBEDDING_BATCH_FIELDS,
  modelId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
  bodyBytes: COUNT_FIELD,
  timeoutMs: { type: "number", dataClass: "duration", required: true },
  minimalShape: CLOSED_BOOLEAN_FIELD,
} as const;
const EMBEDDING_LADDER_PROGRESS_FIELDS = {
  endpointDigest: ENDPOINT_DIGEST_FIELD,
  total: COUNT_FIELD,
  completed: COUNT_FIELD,
} as const;

const EMBEDDING_REQUEST_DISPATCH_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.request.dispatch",
  emitter: "openai-embedding-adapter.logScalarDispatch",
  fields: {
    ...EMBEDDING_DISPATCH_FIELDS,
  },
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-request"],
  proofIds: ["embedding.request.dispatch.emitted-line"],
});

const EMBEDDING_REQUEST_FAILED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.request.failed",
  emitter: "openai-embedding-adapter.requestOpenAIEmbedding",
  fields: {
    endpointDigest: ENDPOINT_DIGEST_FIELD,
    minimalShape: CLOSED_BOOLEAN_FIELD,
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-request"],
  proofIds: ["embedding.request.failed.emitted-line"],
});

const EMBEDDING_REQUEST_MINIMAL_RETRY_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.request.minimal-shape-retry",
  emitter: "openai-embedding-adapter.handleScalarErrorResponse",
  fields: {
    endpointDigest: ENDPOINT_DIGEST_FIELD,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["strict-gateway-rejection"],
    },
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-request"],
  proofIds: ["embedding.request.minimal-shape-retry.emitted-line"],
});

const EMBEDDING_REQUEST_MINIMAL_FAILED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.request.minimal-shape-failed",
  emitter: "openai-embedding-adapter.requestMinimalShapeEmbedding",
  fields: {
    endpointDigest: ENDPOINT_DIGEST_FIELD,
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-request"],
  proofIds: ["embedding.request.minimal-shape-failed.emitted-line"],
});

const EMBEDDING_ENDPOINT_STRICT_MEMOIZED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.endpoint.strict-shape-memoized",
  emitter: "openai-embedding-adapter.strictShapeMemo",
  fields: {
    endpointDigest: ENDPOINT_DIGEST_FIELD,
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-compatibility"],
  proofIds: ["embedding.endpoint.strict-shape-memoized.emitted-line"],
});

const EMBEDDING_BATCH_DISPATCH_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.dispatch",
  emitter: "openai-embedding-adapter.logBatchDispatch",
  fields: {
    ...EMBEDDING_DISPATCH_FIELDS,
  },
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-batch"],
  proofIds: ["embedding.batch.dispatch.emitted-line"],
});

const EMBEDDING_BATCH_INVALID_RESPONSE_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.invalid-response",
  emitter: "openai-embedding-adapter.invalidBatchResponse",
  fields: {
    ...EMBEDDING_BATCH_FIELDS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "body-unreadable",
        "no-data-array",
        "item-count-mismatch",
        "malformed-item",
        "unfilled-slot",
      ],
    },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-batch"],
  proofIds: ["embedding.batch.invalid-response.emitted-line"],
});

const EMBEDDING_BATCH_DEGRADE_SKIPPED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.degrade-skipped",
  emitter: "openai-embedding-adapter.degradeToScalarAfterBatchFailure",
  fields: {
    ...EMBEDDING_BATCH_FIELDS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "failure-was-cancellation",
        "caller-aborted",
        "single-item-batch",
        "ladder-deadline-expired",
      ],
    },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-compatibility"],
  proofIds: ["embedding.batch.degrade-skipped.emitted-line"],
});

const EMBEDDING_BATCH_DEGRADING_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.degrading-to-scalar",
  emitter: "openai-embedding-adapter.degradeToScalarAfterBatchFailure",
  fields: {
    ...EMBEDDING_BATCH_FIELDS,
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-compatibility"],
  proofIds: ["embedding.batch.degrading-to-scalar.emitted-line"],
});

const EMBEDDING_BATCH_DEGRADE_INCONCLUSIVE_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.degrade-inconclusive",
  emitter: "openai-embedding-adapter.degradeToScalarAfterBatchFailure",
  fields: {
    ...EMBEDDING_BATCH_FIELDS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["scalar-probe-also-failed"],
    },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-compatibility"],
  proofIds: ["embedding.batch.degrade-inconclusive.emitted-line"],
});

const EMBEDDING_BATCH_DEGRADED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.degraded-to-scalar",
  emitter: "openai-embedding-adapter.degradeToScalarAfterBatchFailure",
  fields: {
    ...EMBEDDING_BATCH_FIELDS,
    memoized: CLOSED_BOOLEAN_FIELD,
    embedded: COUNT_FIELD,
  },
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-compatibility"],
  proofIds: ["embedding.batch.degraded-to-scalar.emitted-line"],
});

const EMBEDDING_BATCH_SCALAR_MEMO_HIT_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.scalar-memo-hit",
  emitter: "openai-embedding-adapter.requestOpenAIEmbeddingBatch",
  fields: {
    ...EMBEDDING_BATCH_FIELDS,
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-compatibility"],
  proofIds: ["embedding.batch.scalar-memo-hit.emitted-line"],
});

const EMBEDDING_BATCH_MINIMAL_RETRY_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.minimal-shape-retry",
  emitter: "openai-embedding-adapter.handleBatchErrorResponse",
  fields: {
    ...EMBEDDING_BATCH_FIELDS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["strict-gateway-rejection"],
    },
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-batch"],
  proofIds: ["embedding.batch.minimal-shape-retry.emitted-line"],
});

const EMBEDDING_BATCH_ARRAY_UNSUPPORTED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.batch.array-unsupported",
  emitter: "openai-embedding-adapter.degradeToScalarsForArrayRejectingEndpoint",
  fields: {
    ...EMBEDDING_BATCH_FIELDS,
    memoized: CLOSED_BOOLEAN_FIELD,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["minimal-array-rejected"],
    },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-batch"],
  proofIds: ["embedding.batch.array-unsupported.emitted-line"],
});

const EMBEDDING_LADDER_DEADLINE_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.scalar-ladder.deadline-expired",
  emitter: "openai-embedding-adapter.requestScalarFallbackBatch",
  fields: {
    ...EMBEDDING_LADDER_PROGRESS_FIELDS,
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-scalar-ladder"],
  proofIds: ["embedding.scalar-ladder.deadline-expired.emitted-line"],
});

const EMBEDDING_LADDER_ITEM_FAILED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.scalar-ladder.item-failed",
  emitter: "openai-embedding-adapter.requestScalarFallbackBatch",
  fields: {
    ...EMBEDDING_LADDER_PROGRESS_FIELDS,
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["embedding-scalar-ladder"],
  proofIds: ["embedding.scalar-ladder.item-failed.emitted-line"],
});

const EMBEDDING_LADDER_ITEM_COMPLETED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.scalar-ladder.item-completed",
  diagnosticWhen: [{ field: "truncated", values: [true] }],
  emitter: "openai-embedding-adapter.logLadderItem",
  fields: {
    endpointDigest: ENDPOINT_DIGEST_FIELD,
    index: COUNT_FIELD,
    total: COUNT_FIELD,
    inputChars: COUNT_FIELD,
    // Characters actually sent. Smaller than `inputChars` exactly when the item was shortened to
    // fit the endpoint's input limit, so a truncation is visible without reading any content.
    sentChars: COUNT_FIELD,
    truncated: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-scalar-ladder"],
  proofIds: ["embedding.scalar-ladder.item-completed.emitted-line"],
});

const EMBEDDING_LADDER_COMPLETED_OPERATION = defineActivityLogOperation({
  ...EMBEDDING_OPERATION_BASE,
  op: "embedding.scalar-ladder.completed",
  emitter: "openai-embedding-adapter.requestScalarFallbackBatch",
  fields: {
    ...EMBEDDING_LADDER_PROGRESS_FIELDS,
  },
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["embedding-scalar-ladder"],
  proofIds: ["embedding.scalar-ladder.completed.emitted-line"],
});

function embeddingEndpointDigest(endpoint: string): string {
  return sha256Hex(logEndpointHost(endpoint) ?? "invalid-endpoint");
}

// The sink every line in this module is written through, with the caller's correlation id bound
// to it (see `withCorrelationId`). Resolved from the request at each entry point rather than
// threaded as a parameter because the compatibility ladder re-enters itself — a batch degrades to
// the scalar path, which retries in the minimal shape — and each rung starts from the request it
// was handed. Binding the id here is what makes the whole ladder for ONE batch greppable as a
// single sequence while N other batches interleave with it in the same file.
function embeddingLog(request: {
  readonly log?: ModelGatewayLogSink | undefined;
  readonly logContext?: ModelGatewayLogContext | undefined;
}): ModelGatewayLogSink {
  return withCorrelationId(resolveLogSink(request.log), request.logContext?.correlationId);
}

// THE ATTEMPT LINE. Every other line on this path is written when a request RETURNS, so the
// six-minute wall the field incident actually presented as — "0 of 1 documents, 0 of 36 vectors",
// no error, no evidence — produces NOTHING to read: the one window an operator needs is the one
// window this module was silent for. These fields are what the first question of that
// investigation needs answered before any outcome exists: which endpoint, which model, how many
// items, how large the body, and the deadline the call is hanging against.
interface EmbeddingDispatchFields {
  readonly endpointDigest: string;
  readonly modelId: string;
  readonly inputCount: number;
  // UTF-8 BYTES on the wire, not `String.length`'s UTF-16 code units: an embedding body is mostly
  // document text, and for CJK or accented corpora the character count under-reports what is
  // actually sent by two to four times — which is the difference between a body comfortably under
  // a gateway's request-size limit and one that is not.
  readonly bodyBytes: number;
  readonly timeoutMs: number;
  readonly minimalShape: boolean;
}

function embeddingErrorKind(kind: OpenAIEmbeddingErrorKind): ActivityLogErrorKind {
  if (kind === "timeout") return "timeout";
  if (kind === "cancelled") return "cancelled";
  if (kind === "rate-limited") return "rate-limited";
  if (kind === "proxy-blocked-by-policy" || kind === "proxy-auth-required") {
    return "permission-denied";
  }
  if (kind === "wrong-header" || kind === "invalid-response") return "validation-failed";
  return "unavailable";
}

function embeddingEnvelope(
  log: ModelGatewayLogSink,
  level: "info" | "warn",
  status?: number,
  errorKind?: OpenAIEmbeddingErrorKind,
): ActivityLogEventEnvelope {
  const correlationId = logCorrelationId(log);
  return {
    level,
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(status === undefined ? {} : { status }),
    ...(errorKind === undefined ? {} : { errorKind: embeddingErrorKind(errorKind) }),
  };
}

type SettleEmbedding = (promptTokens: number | undefined, dispatched: boolean) => void;

interface EmbeddingAdmission {
  /** A local port. A compatibility retry or a scalar fallback is a new physical attempt. */
  readonly reserveAttempt?: ((count: number) => SettleEmbedding | undefined) | undefined;
}

export interface OpenAIEmbeddingRequest extends EmbeddingAdmission {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly apiKeyHeaderName?: string;
  readonly modelId: string;
  readonly input: string;
  readonly dimensions?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly egress?: OutboundHttpEgressConfig | undefined;
  // GEN-AI-GATEWAY-002 (RB-4): Azure deployment routing. When "azure-openai-deployment" the request
  // is dispatched to `{endpoint}/openai/deployments/{modelId}/embeddings?api-version=...` instead of
  // being silently misrouted to the OpenAI-compatible `{endpoint}/embeddings` path.
  readonly endpointStyle?: ProviderEndpointStyle | undefined;
  readonly apiVersion?: string | undefined;
  // Activity-log sink (ADR-0019: a local port, see `observability.ts`). Unset means no-op.
  readonly log?: ModelGatewayLogSink | undefined;
  // The enclosing operation's correlation id, stamped on every line this request produces —
  // including the transport lines, since the sink handed to `gatewayFetch` is already bound to it.
  // Unset keeps the previous behaviour exactly.
  readonly logContext?: ModelGatewayLogContext | undefined;
}

export interface OpenAIEmbeddingSuccess {
  readonly vector: Float32Array;
  readonly modelId: string;
  readonly modelRevision?: string;
}

// Array-batch embedding request (#189 GRD-004). OpenAI-compatible `/embeddings` accepts an
// array `input` and returns one `data[]` entry per item, each carrying its `index`. Batching
// collapses N per-chunk HTTPS round-trips (each re-paying TLS + retry backoff) into
// ceil(N / itemCap) calls — the dominant indexing-throughput win for large corpora. The
// scalar `requestOpenAIEmbedding` path is left untouched for the capability probe and the
// query-time single-embedding path.
export interface OpenAIEmbeddingBatchRequest extends EmbeddingAdmission {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly apiKeyHeaderName?: string;
  readonly modelId: string;
  readonly inputs: readonly string[];
  readonly dimensions?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly egress?: OutboundHttpEgressConfig | undefined;
  // GEN-AI-GATEWAY-002 (RB-4): Azure deployment routing (see OpenAIEmbeddingRequest).
  readonly endpointStyle?: ProviderEndpointStyle | undefined;
  readonly apiVersion?: string | undefined;
  // Activity-log sink (ADR-0019: a local port, see `observability.ts`). Unset means no-op.
  readonly log?: ModelGatewayLogSink | undefined;
  // The enclosing operation's correlation id (see OpenAIEmbeddingRequest). It is also handed to
  // every per-item request the scalar ladder issues, so a batch that degrades stays one traceable
  // sequence instead of N unattributable single-item calls.
  readonly logContext?: ModelGatewayLogContext | undefined;
}

export type OpenAIEmbeddingBatchOutcome =
  // `value` is index-aligned to `inputs`: value[i] is the embedding for inputs[i].
  | { readonly ok: true; readonly value: readonly OpenAIEmbeddingSuccess[] }
  | {
      readonly ok: false;
      readonly kind: OpenAIEmbeddingErrorKind;
      readonly status?: number;
      // Scalar-ladder failures carry the COMPLETED PREFIX (index-aligned to inputs[0..n-1]) so
      // a retry can resume behind it instead of re-embedding from item zero. Without this, a
      // ladder-deadline expiry was classified transient and every retry re-ran an identical
      // doomed full-length trial, discarding all finished work each round — non-convergent
      // whenever inputCount x per-item latency exceeds the ladder cap.
      readonly partial?: readonly OpenAIEmbeddingSuccess[];
    };

export type OpenAIEmbeddingOutcome =
  | { readonly ok: true; readonly value: OpenAIEmbeddingSuccess }
  | { readonly ok: false; readonly kind: OpenAIEmbeddingErrorKind; readonly status?: number };

export type OpenAIEmbeddingErrorKind =
  | "wrong-header"
  | "rate-limited"
  | "unsupported-model"
  | "timeout"
  | "cancelled"
  | "transport"
  // The gateway ANSWERED — with an HTTP error status (carried in `status`). Deliberately
  // distinct from "transport" (no HTTP response at all): collapsing a 400/500 answer into
  // "not reachable" once misdirected a whole connectivity investigation.
  | "http-error"
  | "proxy-unreachable"
  | "proxy-auth-required"
  | "proxy-egress-failed"
  | "proxy-blocked-by-policy"
  | "tls-ca-failure"
  | "invalid-response";

interface ParsedEmbedding {
  readonly embedding: readonly number[];
  readonly model?: string;
  readonly modelRevision?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNumberArray(value: unknown): value is readonly number[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "number" && Number.isFinite(entry))
  );
}

function normalizedVector(values: readonly number[]): Float32Array {
  const vector = Float32Array.from(values);
  let squared = 0;
  for (const value of vector) {
    squared += value * value;
  }
  if (squared <= 0) return vector;
  const norm = Math.sqrt(squared);
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i];
    if (value !== undefined) vector[i] = value / norm;
  }
  return vector;
}

function extractFirstEmbedding(payload: Record<string, unknown>): readonly number[] | null {
  const data: unknown = payload.data;
  if (!Array.isArray(data) || data.length === 0) {
    return null;
  }
  const first: unknown = data[0];
  if (!isRecord(first)) {
    return null;
  }
  const embedding: unknown = first.embedding;
  if (!isNumberArray(embedding) || embedding.length === 0) {
    return null;
  }
  return embedding;
}

function parseEmbeddingShape(payload: unknown): ParsedEmbedding | null {
  if (!isRecord(payload)) {
    return null;
  }
  const embedding = extractFirstEmbedding(payload);
  if (embedding === null) {
    return null;
  }
  const model = typeof payload.model === "string" ? payload.model : undefined;
  const modelRevision =
    typeof payload.model_revision === "string" ? payload.model_revision : undefined;
  return {
    embedding,
    ...(model !== undefined ? { model } : {}),
    ...(modelRevision !== undefined ? { modelRevision } : {}),
  };
}

function joinUrl(request: {
  readonly endpoint: string;
  readonly modelId: string;
  readonly endpointStyle?: ProviderEndpointStyle | undefined;
  readonly apiVersion?: string | undefined;
}): string {
  const trimmed = trimTrailingSlash(request.endpoint);
  if (request.endpointStyle === "azure-openai-deployment") {
    return `${trimmed}/openai/deployments/${encodeURIComponent(
      request.modelId,
    )}/embeddings?api-version=${encodeURIComponent(request.apiVersion ?? "")}`;
  }
  return `${trimmed}/embeddings`;
}

function headerName(name: string | undefined): string {
  if (name === undefined || name.trim().length === 0) {
    return "authorization";
  }
  return name.toLowerCase();
}

function classifyStatus(status: number): OpenAIEmbeddingErrorKind | null {
  if (status === 401 || status === 403) return "wrong-header";
  if (status === 429) return "rate-limited";
  if (status === 404) return "unsupported-model";
  if (status >= 400) return "http-error";
  return null;
}

interface BuiltRequest extends EmbeddingAdmission {
  readonly inputCount: number;
  settle?: SettleEmbedding | undefined;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly signal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
}

function buildEmbeddingRequest(
  request: OpenAIEmbeddingRequest | OpenAIEmbeddingBatchRequest,
  input: string | readonly string[],
  minimalShape: boolean,
): BuiltRequest {
  const name = headerName(request.apiKeyHeaderName);
  // Reuse the shared Bearer-prefixing helper from config.ts so this transport handles the
  // same `bearer ` / `x-litellm-key` / `api-key` cases the chat adapter handles, including
  // already-prefixed inputs. #192 Copilot finding.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [name]: apiKeyHeaderValue(name, request.apiKey),
  };
  // minimalShape: strict OpenAI-compatible gateways (certain LiteLLM routes / TEI backends)
  // answer 400 to the unconditional `encoding_format`, which a plain curl never sends; the
  // float encoding is the OpenAI default anyway. `dimensions` is deliberately KEPT in the
  // minimal shape: it is only ever present when a capsule pinned it, and dropping it would
  // change the vector-space identity of the returned embeddings.
  const body = JSON.stringify({
    model: request.modelId,
    input,
    ...(minimalShape ? {} : { encoding_format: "float" }),
    ...(request.dimensions !== undefined ? { dimensions: request.dimensions } : {}),
  });
  const timeoutSignal = AbortSignal.timeout(effectiveEmbeddingTimeoutMs(request.timeoutMs));
  const signal =
    request.signal !== undefined ? AbortSignal.any([timeoutSignal, request.signal]) : timeoutSignal;
  return {
    reserveAttempt: request.reserveAttempt,
    inputCount: typeof input === "string" ? 1 : input.length,
    url: joinUrl(request),
    headers,
    body,
    signal,
    timeoutSignal,
    callerSignal: request.signal,
  };
}

function buildRequest(request: OpenAIEmbeddingRequest, minimalShape = false): BuiltRequest {
  return buildEmbeddingRequest(request, request.input, minimalShape);
}

// One attempt line for a SCALAR request, emitted before the socket work starts. Shared by the
// first-try path and the minimal-shape retry so neither can hang without leaving a record.
function logScalarDispatch(
  log: ModelGatewayLogSink,
  request: OpenAIEmbeddingRequest,
  built: BuiltRequest,
  minimalShape: boolean,
): void {
  if (!logLevelEnabled(log, "info")) return;
  const fields: EmbeddingDispatchFields = {
    endpointDigest: embeddingEndpointDigest(request.endpoint),
    modelId: logModelId(request.modelId),
    inputCount: 1,
    bodyBytes: Buffer.byteLength(built.body, "utf8"),
    timeoutMs: effectiveEmbeddingTimeoutMs(request.timeoutMs),
    minimalShape,
  };
  log.write(
    activityLogEvent(EMBEDDING_REQUEST_DISPATCH_OPERATION, embeddingEnvelope(log, "info"), fields),
  );
}

async function discardBody(response: Response): Promise<void> {
  try {
    await readJsonCapped(response);
  } catch {
    // ignore — body discarded intentionally
  }
}

async function dispatch(
  built: BuiltRequest,
  fetchImpl: typeof fetch | undefined,
  egress: OutboundHttpEgressConfig | undefined,
  log: ModelGatewayLogSink,
): Promise<Response | OpenAIEmbeddingErrorKind> {
  const classify = (error: unknown): OpenAIEmbeddingErrorKind =>
    classifyDispatchError(error, built.signal, built.callerSignal);
  const transport = { fetchImpl, egress, log };
  if (built.reserveAttempt === undefined) return dispatchGatewayPost(built, transport, classify);
  let dispatched = false;
  let admissionError: Error | undefined;
  const prepareHeaders = (): Headers => {
    const headers = new Headers(built.headers);
    try {
      // A transport fallback can prepare another send after a failed connection.
      built.settle?.(undefined, dispatched);
      dispatched = false;
      built.settle = built.reserveAttempt?.(built.inputCount);
      return headers;
    } catch (error) {
      admissionError = error instanceof Error ? error : new Error("embedding admission failed");
      throw error;
    }
  };
  const onAttemptDispatch = (): void => {
    dispatched = true;
  };
  const result = await dispatchGatewayPost(
    built,
    { ...transport, prepareHeaders, onAttemptDispatch },
    classify,
  );
  if (admissionError !== undefined) throw admissionError;
  if (typeof result === "string" || !result.ok) built.settle?.(undefined, dispatched);
  return result;
}

function measuredPromptTokens(payload: unknown): number | undefined {
  if (!isRecord(payload) || !isRecord(payload.usage)) return undefined;
  const tokens = payload.usage.prompt_tokens;
  return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0
    ? tokens
    : undefined;
}

async function decodeSuccess(
  response: Response,
  request: OpenAIEmbeddingRequest,
  built: BuiltRequest,
  minimalShape: boolean,
): Promise<OpenAIEmbeddingOutcome> {
  let payload: unknown;
  try {
    payload = await readJsonCapped(response);
  } catch {
    built.settle?.(undefined, true);
    const kind = requestAbortKind(built);
    if (kind === undefined) return { ok: false, kind: "invalid-response" };
    const log = embeddingLog(request);
    log.write(
      activityLogEvent(
        EMBEDDING_REQUEST_FAILED_OPERATION,
        embeddingEnvelope(log, "warn", undefined, kind),
        { endpointDigest: embeddingEndpointDigest(request.endpoint), minimalShape },
      ),
    );
    return { ok: false, kind };
  }
  built.settle?.(measuredPromptTokens(payload), true);
  const shape = parseEmbeddingShape(payload);
  if (shape === null) {
    return { ok: false, kind: "invalid-response" };
  }
  const vector = normalizedVector(shape.embedding);
  const modelId = shape.model ?? request.modelId;
  const value: OpenAIEmbeddingSuccess =
    shape.modelRevision !== undefined
      ? { vector, modelId, modelRevision: shape.modelRevision }
      : { vector, modelId };
  return { ok: true, value };
}

export async function requestOpenAIEmbedding(
  request: OpenAIEmbeddingRequest,
): Promise<OpenAIEmbeddingOutcome> {
  const log = embeddingLog(request);
  const endpointDigest = embeddingEndpointDigest(request.endpoint);
  // Captured for the log field only; the post-await check below deliberately stays a LIVE read of
  // the memo, exactly as before, so a concurrent call that learned the endpoint is strict is seen.
  const minimalShape = strictShapeModels.has(embeddingModelKey(request));
  const built = buildRequest(request, minimalShape);
  logScalarDispatch(log, request, built, minimalShape);
  const dispatched = await dispatch(built, request.fetchImpl, request.egress, log);
  if (typeof dispatched === "string") {
    log.write(
      activityLogEvent(
        EMBEDDING_REQUEST_FAILED_OPERATION,
        embeddingEnvelope(log, "warn", undefined, dispatched),
        { endpointDigest, minimalShape },
      ),
    );
    return { ok: false, kind: dispatched };
  }
  if (!dispatched.ok) {
    return await handleScalarErrorResponse(request, dispatched, log, minimalShape);
  }
  return decodeSuccess(dispatched, request, built, minimalShape);
}

// The error-status rungs of the scalar ladder, split out of `requestOpenAIEmbedding` so both
// halves stay inside the function-length budget with their decision lines attached — the same
// shape `handleBatchErrorResponse` already gives the array path.
async function handleScalarErrorResponse(
  request: OpenAIEmbeddingRequest,
  dispatched: Response,
  log: ModelGatewayLogSink,
  minimalShape: boolean,
): Promise<OpenAIEmbeddingOutcome> {
  const endpointDigest = embeddingEndpointDigest(request.endpoint);
  await discardBody(dispatched);
  // A LIVE read of the memo, exactly as before: a concurrent call that learned this endpoint is
  // strict while we were awaiting must be seen here.
  if (
    isStrictGatewayRejection(dispatched.status) &&
    !strictShapeModels.has(embeddingModelKey(request))
  ) {
    log.write(
      activityLogEvent(
        // A step of the compatibility ladder, not a failure: the rung that ends it reports its own outcome.
        EMBEDDING_REQUEST_MINIMAL_RETRY_OPERATION,
        embeddingEnvelope(log, "info", dispatched.status),
        { endpointDigest, reason: "strict-gateway-rejection" },
      ),
    );
    return await requestMinimalShapeEmbedding(request);
  }
  const kind = classifyStatus(dispatched.status) ?? "transport";
  log.write(
    activityLogEvent(
      EMBEDDING_REQUEST_FAILED_OPERATION,
      embeddingEnvelope(log, "warn", dispatched.status, kind),
      { endpointDigest, minimalShape },
    ),
  );
  return { ok: false, kind, status: dispatched.status };
}

// A validation-shaped rejection (400/422) of a request that carried our optional extras: the
// endpoint ANSWERED, so this is not transport flakiness — retry exactly once in the minimal
// wire shape a plain curl would send. 401/403/404/429/5xx keep their existing semantics.
function isStrictGatewayRejection(status: number): boolean {
  return status === 400 || status === 422;
}

// Once a minimal retry SUCCEEDS after a strict rejection, strictness for that endpoint and model is
// remembered so subsequent requests skip the doomed extras round trip — Knowledge Pod
// indexing drives many batches, and re-discovering strictness per call would roughly
// triple the request count against a strict gateway. The ladder itself stays in place as
// the safety net; the memo only changes which rung is tried FIRST.
const strictShapeModels = new Set<string>();
const arrayRejectingModels = new Set<string>();

export function resetStrictGatewayMemoForTests(): void {
  strictShapeModels.clear();
  arrayRejectingModels.clear();
  inputCharCaps.clear();
}

// ─── Input-size limit of the endpoint (customer report on 1.1.0) ─────────────────────────────
// Encoder embedding models such as multilingual-e5-large hard-limit one input to 512 REAL tokens
// of their own tokenizer. Chunks are cut to 512 ESTIMATED tokens, so dense text (German compounds,
// tables) lands over the limit, the gateway rejects that one item, the scalar ladder failed the
// whole batch, and a Knowledge Pod persisted zero vectors. The limit is not discoverable up
// front, so it is learned from the rejection: halve the item until the endpoint accepts it, then
// remember the accepted length per endpoint and model and shorten later inputs before sending.
// A shortened item is embedded from its leading text — what a serving stack's own auto-truncate
// does — and every shortening is visible in the log as `sentChars < inputChars`.
const MIN_TRUNCATED_INPUT_CHARS = 256;
const MAX_INPUT_TRUNCATIONS = 3;
const INPUT_SIZE_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 413, 422, 500]);
const inputCharCaps = new Map<string, number>();

function embeddingModelKey(request: {
  readonly endpoint: string;
  readonly modelId: string;
}): string {
  return JSON.stringify([request.endpoint, request.modelId]);
}

// Never cut between the two halves of a surrogate pair: a lone surrogate is not valid text.
function truncateInput(input: string, maxChars: number): string {
  if (input.length <= maxChars) return input;
  // A code point above U+FFFF at the last kept index is the HIGH half of a pair the cut would split.
  const splitsPair = (input.codePointAt(maxChars - 1) ?? 0) > 0xffff;
  return input.slice(0, splitsPair ? maxChars - 1 : maxChars);
}

function capInput(request: OpenAIEmbeddingBatchRequest, input: string): string {
  const cap = inputCharCaps.get(embeddingModelKey(request));
  return cap === undefined ? input : truncateInput(input, cap);
}

function isInputSizeRejection(
  failure: { readonly kind: OpenAIEmbeddingErrorKind; readonly status?: number },
  sentChars: number,
): boolean {
  return (
    failure.kind === "http-error" &&
    failure.status !== undefined &&
    INPUT_SIZE_REJECTION_STATUSES.has(failure.status) &&
    sentChars > MIN_TRUNCATED_INPUT_CHARS
  );
}

function rememberInputCap(request: OpenAIEmbeddingBatchRequest, acceptedChars: number): void {
  inputCharCaps.set(embeddingModelKey(request), acceptedChars);
  // The array was most likely rejected for this same oversized item, not for its shape: let the
  // next batch try the array again, now that its inputs are shortened before sending.
  arrayRejectingModels.delete(embeddingModelKey(request));
}

async function requestMinimalShapeEmbedding(
  request: OpenAIEmbeddingRequest,
): Promise<OpenAIEmbeddingOutcome> {
  const log = embeddingLog(request);
  const endpointDigest = embeddingEndpointDigest(request.endpoint);
  const built = buildRequest(request, true);
  logScalarDispatch(log, request, built, true);
  const dispatched = await dispatch(built, request.fetchImpl, request.egress, log);
  if (typeof dispatched === "string") {
    log.write(
      activityLogEvent(
        EMBEDDING_REQUEST_MINIMAL_FAILED_OPERATION,
        embeddingEnvelope(log, "warn", undefined, dispatched),
        { endpointDigest },
      ),
    );
    return { ok: false, kind: dispatched };
  }
  if (!dispatched.ok) {
    // kind and status come from the SAME response: a synthetic pair (retry kind + original
    // status) would surface a contradiction in operator-visible readiness diagnostics.
    const kind = classifyStatus(dispatched.status) ?? "transport";
    await discardBody(dispatched);
    log.write(
      activityLogEvent(
        EMBEDDING_REQUEST_MINIMAL_FAILED_OPERATION,
        embeddingEnvelope(log, "warn", dispatched.status, kind),
        { endpointDigest },
      ),
    );
    return { ok: false, kind, status: dispatched.status };
  }
  // Process-lifetime memo: from here on every request for this model here skips the extras rung.
  strictShapeModels.add(embeddingModelKey(request));
  log.write(
    activityLogEvent(EMBEDDING_ENDPOINT_STRICT_MEMOIZED_OPERATION, embeddingEnvelope(log, "info"), {
      endpointDigest,
    }),
  );
  return decodeSuccess(dispatched, request, built, true);
}

// ─── Array-batch transport (#189 GRD-004) ────────────────────────────────────
function buildBatchRequest(
  request: OpenAIEmbeddingBatchRequest,
  minimalShape = false,
): BuiltRequest {
  return buildEmbeddingRequest(request, request.inputs, minimalShape);
}

// Attempt line for an ARRAY request. This is the call the 0.3.13 incident hung inside: 36 inputs,
// one request, nineteen seconds, no vectors and nothing written until it returned.
function logBatchDispatch(
  log: ModelGatewayLogSink,
  request: OpenAIEmbeddingBatchRequest,
  built: BuiltRequest,
  minimalShape: boolean,
): void {
  if (!logLevelEnabled(log, "info")) return;
  const fields: EmbeddingDispatchFields = {
    endpointDigest: embeddingEndpointDigest(request.endpoint),
    modelId: logModelId(request.modelId),
    inputCount: request.inputs.length,
    bodyBytes: Buffer.byteLength(built.body, "utf8"),
    timeoutMs: effectiveEmbeddingTimeoutMs(request.timeoutMs),
    minimalShape,
  };
  log.write(
    activityLogEvent(EMBEDDING_BATCH_DISPATCH_OPERATION, embeddingEnvelope(log, "info"), fields),
  );
}

interface BatchItemContext {
  readonly count: number;
  readonly topModel: string | undefined;
  readonly topRevision: string | undefined;
  readonly requestModelId: string;
}

// Resolve the slot index for one `data[]` entry, or -1 if its index is missing, non-integer,
// out of range, or already filled (duplicate).
function batchSlotIndex(
  item: Record<string, unknown>,
  count: number,
  slots: readonly (OpenAIEmbeddingSuccess | undefined)[],
): number {
  const index = typeof item.index === "number" ? item.index : -1;
  if (!Number.isInteger(index) || index < 0 || index >= count) return -1;
  return slots[index] === undefined ? index : -1;
}

function buildBatchSuccess(
  item: Record<string, unknown>,
  embedding: readonly number[],
  ctx: BatchItemContext,
): OpenAIEmbeddingSuccess {
  const modelId =
    (typeof item.model === "string" ? item.model : undefined) ?? ctx.topModel ?? ctx.requestModelId;
  return {
    vector: normalizedVector(embedding),
    modelId,
    ...(ctx.topRevision !== undefined ? { modelRevision: ctx.topRevision } : {}),
  };
}

// Validate one `data[]` entry and place it at its declared `index`. Returns false on any
// malformed/duplicate/out-of-range item so the caller can fail the whole batch.
function placeBatchItem(
  item: unknown,
  ctx: BatchItemContext,
  slots: (OpenAIEmbeddingSuccess | undefined)[],
): boolean {
  if (!isRecord(item)) return false;
  const index = batchSlotIndex(item, ctx.count, slots);
  if (index < 0) return false;
  const embedding: unknown = item.embedding;
  if (!isNumberArray(embedding) || embedding.length === 0) return false;
  slots[index] = buildBatchSuccess(item, embedding, ctx);
  return true;
}

function buildBatchContext(
  payload: Record<string, unknown>,
  request: OpenAIEmbeddingBatchRequest,
): BatchItemContext {
  return {
    count: request.inputs.length,
    topModel: typeof payload.model === "string" ? payload.model : undefined,
    topRevision: typeof payload.model_revision === "string" ? payload.model_revision : undefined,
    requestModelId: request.modelId,
  };
}

// "invalid-response" is returned from five structurally different rejections and the caller
// cannot tell them apart — a truncated body, a provider that ignored the array, and a duplicate
// `index` are three different bugs with three different owners. The reason label is the only
// place that distinction survives; the body itself is never read into the line.
function invalidBatchResponse(
  log: ModelGatewayLogSink,
  request: OpenAIEmbeddingBatchRequest,
  reason:
    | "body-unreadable"
    | "no-data-array"
    | "item-count-mismatch"
    | "malformed-item"
    | "unfilled-slot",
  kind: "invalid-response" | "timeout" = "invalid-response",
): OpenAIEmbeddingBatchOutcome {
  log.write(
    activityLogEvent(
      EMBEDDING_BATCH_INVALID_RESPONSE_OPERATION,
      embeddingEnvelope(log, "warn", undefined, kind),
      {
        endpointDigest: embeddingEndpointDigest(request.endpoint),
        reason,
        inputCount: request.inputs.length,
      },
    ),
  );
  return { ok: false, kind };
}

async function decodeBatchSuccess(
  response: Response,
  request: OpenAIEmbeddingBatchRequest,
  built: BuiltRequest,
  deadlineAt: number,
): Promise<OpenAIEmbeddingBatchOutcome> {
  const log = embeddingLog(request);
  let payload: unknown;
  try {
    payload = await readJsonCapped(response);
  } catch {
    built.settle?.(undefined, true);
    const kind = requestAbortKind(built);
    if (kind === "cancelled")
      return degradeToScalarAfterBatchFailure(request, deadlineAt, { ok: false, kind });
    return invalidBatchResponse(log, request, "body-unreadable", kind);
  }
  built.settle?.(measuredPromptTokens(payload), true);
  return decodeBatchItems(log, request, payload);
}

function decodeBatchItems(
  log: ModelGatewayLogSink,
  request: OpenAIEmbeddingBatchRequest,
  payload: unknown,
): OpenAIEmbeddingBatchOutcome {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    return invalidBatchResponse(log, request, "no-data-array");
  }
  const ctx = buildBatchContext(payload, request);
  if (payload.data.length !== ctx.count) {
    return invalidBatchResponse(log, request, "item-count-mismatch");
  }
  // Place each item at its declared `index` so the result is strictly aligned to `inputs`
  // regardless of provider ordering. Any missing/duplicate/out-of-range index → invalid.
  const slots = new Array<OpenAIEmbeddingSuccess | undefined>(ctx.count);
  for (const item of payload.data) {
    if (!placeBatchItem(item, ctx, slots)) {
      return invalidBatchResponse(log, request, "malformed-item");
    }
  }
  const value: OpenAIEmbeddingSuccess[] = [];
  for (const slot of slots) {
    if (slot === undefined) return invalidBatchResponse(log, request, "unfilled-slot");
    value.push(slot);
  }
  return { ok: true, value };
}

// A batch failure that is NOT a clean shape rejection is not proof the gateway is down.
// Field incident (0.3.13, self-hosted LiteLLM): the route answered ONE input in 0.2s and the
// SAME 36 inputs as an array with HTTP 500 after 19s. Degrading only on 400/422 left the
// batcher retrying the identical doomed array — every attempt paid the full 19s, wrote zero
// vectors, and surfaced no error, which is indistinguishable from a hang. One scalar attempt
// decides it: if the items embed one at a time, the ARRAY SHAPE is what this gateway cannot
// serve, and the endpoint is remembered exactly like an explicitly rejecting one. If the
// scalar attempt fails too, the gateway really is unavailable and the ORIGINAL failure is
// returned unchanged — a genuine outage is never dressed up as a shape problem.
// Why the scalar probe was NOT attempted. A caller-cancelled batch must not fire N more
// requests, a single-item batch has no array shape to blame, and an exhausted budget has no room
// left to probe. The signal is checked in ADDITION to the kind: a cancellation that lands after
// the gateway already answered — while the failed body is being drained — never reaches the
// error classifier, so the failure still reads "http-error" while the caller is long gone.
function degradeSkipReason(
  request: OpenAIEmbeddingBatchRequest,
  failure: Extract<OpenAIEmbeddingBatchOutcome, { readonly ok: false }>,
  deadlineAt: number,
):
  | "failure-was-cancellation"
  | "caller-aborted"
  | "single-item-batch"
  | "ladder-deadline-expired"
  | undefined {
  if (failure.kind === "cancelled") return "failure-was-cancellation";
  if (request.signal?.aborted === true) return "caller-aborted";
  // A lone item gains nothing from a scalar re-send — unless it was rejected for its SIZE, which
  // only the scalar ladder can repair by shortening it.
  const loneInputChars = request.inputs[0]?.length ?? 0;
  if (request.inputs.length <= 1 && !isInputSizeRejection(failure, loneInputChars)) {
    return "single-item-batch";
  }
  if (Date.now() >= deadlineAt) return "ladder-deadline-expired";
  return undefined;
}

function embeddedCount(outcome: OpenAIEmbeddingBatchOutcome): number {
  return outcome.ok ? outcome.value.length : (outcome.partial ?? []).length;
}

async function degradeToScalarAfterBatchFailure(
  request: OpenAIEmbeddingBatchRequest,
  deadlineAt: number,
  failure: Extract<OpenAIEmbeddingBatchOutcome, { readonly ok: false }>,
): Promise<OpenAIEmbeddingBatchOutcome> {
  const log = embeddingLog(request);
  const endpointDigest = embeddingEndpointDigest(request.endpoint);
  const inputCount = request.inputs.length;
  const skipReason = degradeSkipReason(request, failure, deadlineAt);
  if (skipReason !== undefined) {
    log.write(
      activityLogEvent(
        EMBEDDING_BATCH_DEGRADE_SKIPPED_OPERATION,
        embeddingEnvelope(log, "warn", failure.status, failure.kind),
        { endpointDigest, inputCount, reason: skipReason },
      ),
    );
    return failure;
  }
  log.write(
    activityLogEvent(
      EMBEDDING_BATCH_DEGRADING_OPERATION,
      embeddingEnvelope(log, "warn", failure.status, failure.kind),
      { endpointDigest, inputCount },
    ),
  );
  const capBefore = inputCharCaps.get(embeddingModelKey(request));
  const scalar = await requestScalarFallbackBatch(request, deadlineAt);
  // Partial progress is the same evidence as full success: items DID embed one at a time, so
  // the array shape is the problem. Returning the scalar outcome also keeps the completed
  // prefix the batcher resumes behind.
  if (!scalar.ok && embeddedCount(scalar) === 0) {
    log.write(
      activityLogEvent(
        EMBEDDING_BATCH_DEGRADE_INCONCLUSIVE_OPERATION,
        embeddingEnvelope(log, "warn", failure.status, failure.kind),
        { endpointDigest, inputCount, reason: "scalar-probe-also-failed" },
      ),
    );
    return failure;
  }
  // A THROTTLED batch is the one failure that says nothing about the shape: "try again later"
  // is not "arrays are unsupported", and a large request can trip a limit the same request
  // clears a minute later. Memoizing it would turn a passing rate limit into a
  // process-lifetime degradation, so this batch is served item by item and the next one is
  // free to try the array again.
  // Nor does a batch whose ladder had to SHORTEN an item: the array failed for that item's size,
  // and the next batch sends shortened inputs.
  const learnedInputCap = inputCharCaps.get(embeddingModelKey(request)) !== capBefore;
  const memoized = failure.kind !== "rate-limited" && !learnedInputCap;
  if (memoized) arrayRejectingModels.add(embeddingModelKey(request));
  log.write(
    activityLogEvent(
      EMBEDDING_BATCH_DEGRADED_OPERATION,
      embeddingEnvelope(log, "warn", failure.status, failure.kind),
      { endpointDigest, inputCount, memoized, embedded: embeddedCount(scalar) },
    ),
  );
  return scalar;
}

export async function requestOpenAIEmbeddingBatch(
  request: OpenAIEmbeddingBatchRequest,
): Promise<OpenAIEmbeddingBatchOutcome> {
  if (request.inputs.length === 0) {
    return { ok: true, value: [] };
  }
  const capped: CappedEmbeddingBatchRequest = {
    ...request,
    inputs: request.inputs.map((input) => capInput(request, input)),
    originalInputChars: request.inputs.map((input) => input.length),
  };
  return await requestCappedEmbeddingBatch(capped);
}

// The batch as it travels down the ladder: inputs already shortened to a learned cap, with the
// caller's original lengths kept beside them so the progress line can still show a shortening.
interface CappedEmbeddingBatchRequest extends OpenAIEmbeddingBatchRequest {
  readonly originalInputChars: readonly number[];
}

function originalInputChars(
  request: OpenAIEmbeddingBatchRequest,
  index: number,
  sent: string,
): number {
  if (!("originalInputChars" in request) || !Array.isArray(request.originalInputChars)) {
    return sent.length;
  }
  const original: unknown = request.originalInputChars[index];
  return typeof original === "number" ? original : sent.length;
}

async function requestCappedEmbeddingBatch(
  request: OpenAIEmbeddingBatchRequest,
): Promise<OpenAIEmbeddingBatchOutcome> {
  // One absolute deadline bounds the COMPLETE compatibility ladder — but it must scale with
  // the work: the scalar fallback serves ONE item per request, so a flat per-batch budget
  // (the field incident: 30s for a whole batch against a CPU-served gateway) expires
  // mid-batch, the batcher classifies the timeout as transient, retries DISCARD the partial
  // progress, and indexing spins for hours without an error. Per item the budget stays the
  // request timeout; the sum is capped at 15 minutes as the runaway backstop.
  const log = embeddingLog(request);
  const endpointDigest = embeddingEndpointDigest(request.endpoint);
  const inputCount = request.inputs.length;
  const deadlineAt = Date.now() + ladderDeadlineMs(inputCount, request.timeoutMs);
  if (arrayRejectingModels.has(embeddingModelKey(request))) {
    // The memo means this process already proved the array shape unusable here: every batch from
    // now on costs N round-trips instead of one, which is the throughput cliff an operator
    // chasing "indexing got slow after a restart" needs to see named.
    log.write(
      activityLogEvent(EMBEDDING_BATCH_SCALAR_MEMO_HIT_OPERATION, embeddingEnvelope(log, "info"), {
        endpointDigest,
        inputCount,
      }),
    );
    return await requestScalarFallbackBatch(request, deadlineAt);
  }
  const minimalShape = strictShapeModels.has(embeddingModelKey(request));
  const built = buildBatchRequest(request, minimalShape);
  logBatchDispatch(log, request, built, minimalShape);
  const dispatched = await dispatch(built, request.fetchImpl, request.egress, log);
  if (typeof dispatched === "string") {
    return await degradeToScalarAfterBatchFailure(request, deadlineAt, {
      ok: false,
      kind: dispatched,
    });
  }
  if (!dispatched.ok) {
    return await handleBatchErrorResponse(request, deadlineAt, dispatched, log);
  }
  return decodeBatchSuccess(dispatched, request, built, deadlineAt);
}

// The error-status rungs of the batch ladder, split out of `requestOpenAIEmbeddingBatch` so both
// halves stay inside the complexity budget with their decision lines attached.
async function handleBatchErrorResponse(
  request: OpenAIEmbeddingBatchRequest,
  deadlineAt: number,
  dispatched: Response,
  log: ModelGatewayLogSink,
): Promise<OpenAIEmbeddingBatchOutcome> {
  await discardBody(dispatched);
  const endpointDigest = embeddingEndpointDigest(request.endpoint);
  const inputCount = request.inputs.length;
  const strictRejection = isStrictGatewayRejection(dispatched.status);
  if (strictRejection && !strictShapeModels.has(embeddingModelKey(request))) {
    log.write(
      activityLogEvent(
        // A step of the compatibility ladder, not a failure: the rung that ends it reports its own outcome.
        EMBEDDING_BATCH_MINIMAL_RETRY_OPERATION,
        embeddingEnvelope(log, "info", dispatched.status),
        { endpointDigest, inputCount, reason: "strict-gateway-rejection" },
      ),
    );
    return await requestMinimalShapeEmbeddingBatch(request, deadlineAt);
  }
  if (strictRejection) {
    // Known strict-shape endpoint that STILL rejects the minimal array: the array shape
    // itself is unsupported — degrade to scalars and remember.
    return await degradeToScalarsForArrayRejectingEndpoint(
      request,
      deadlineAt,
      dispatched.status,
      log,
    );
  }
  const kind = classifyStatus(dispatched.status) ?? "transport";
  return await degradeToScalarAfterBatchFailure(request, deadlineAt, {
    ok: false,
    kind,
    status: dispatched.status,
  });
}

// Batch compat ladder for strict gateways: first the same array request without the optional
// extras; if the endpoint rejects the ARRAY shape itself, degrade to per-item scalar requests
// (each of which carries its own minimal-shape retry). The first failing item fails the batch.
async function requestMinimalShapeEmbeddingBatch(
  request: OpenAIEmbeddingBatchRequest,
  deadlineAt: number,
): Promise<OpenAIEmbeddingBatchOutcome> {
  const log = embeddingLog(request);
  const endpointDigest = embeddingEndpointDigest(request.endpoint);
  const built = buildBatchRequest(request, true);
  logBatchDispatch(log, request, built, true);
  const dispatched = await dispatch(built, request.fetchImpl, request.egress, log);
  if (typeof dispatched === "string") {
    return await degradeToScalarAfterBatchFailure(request, deadlineAt, {
      ok: false,
      kind: dispatched,
    });
  }
  if (dispatched.ok) {
    strictShapeModels.add(embeddingModelKey(request));
    log.write(
      activityLogEvent(
        EMBEDDING_ENDPOINT_STRICT_MEMOIZED_OPERATION,
        embeddingEnvelope(log, "info"),
        { endpointDigest },
      ),
    );
    return decodeBatchSuccess(dispatched, request, built, deadlineAt);
  }
  await discardBody(dispatched);
  if (!isStrictGatewayRejection(dispatched.status)) {
    // kind and status come from the SAME response (see the scalar helper). This is the rung
    // the field incident actually lands on: the gateway rejects the extras with 400, then
    // answers the minimal ARRAY with 500 — so the scalar probe has to happen here too.
    const kind = classifyStatus(dispatched.status) ?? "transport";
    return await degradeToScalarAfterBatchFailure(request, deadlineAt, {
      ok: false,
      kind,
      status: dispatched.status,
    });
  }
  return await degradeToScalarsForArrayRejectingEndpoint(
    request,
    deadlineAt,
    dispatched.status,
    log,
  );
}

// The single place that records "this model here rejects the ARRAY shape itself". Both strict
// rejection paths — the already-memoized strict model and the minimal-shape retry that is
// rejected in turn — reach the identical decision, and a fail-safe rule kept in two copies drifts:
// a change to the memo key, the reason label, or the event fields would otherwise have to be
// applied twice for the two paths to keep reporting the same decision the same way.
async function degradeToScalarsForArrayRejectingEndpoint(
  request: OpenAIEmbeddingBatchRequest,
  deadlineAt: number,
  status: number,
  log: ModelGatewayLogSink,
): Promise<OpenAIEmbeddingBatchOutcome> {
  arrayRejectingModels.add(embeddingModelKey(request));
  log.write(
    activityLogEvent(
      EMBEDDING_BATCH_ARRAY_UNSUPPORTED_OPERATION,
      embeddingEnvelope(log, "warn", status),
      {
        endpointDigest: embeddingEndpointDigest(request.endpoint),
        inputCount: request.inputs.length,
        memoized: true,
        reason: "minimal-array-rejected",
      },
    ),
  );
  return await requestScalarFallbackBatch(request, deadlineAt);
}

function perItemTimeoutMs(request: OpenAIEmbeddingBatchRequest): number {
  return request.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
}

// The routing fields decide the URL itself: an azure-openai-deployment request resolves to
// /openai/deployments/<id>/embeddings?api-version=…. Dropping them on the scalar fallback sent
// every probe to the plain /embeddings path — a DIFFERENT endpoint than the array attempt just
// used, so the probe could only ever fail and report a false outage.
function deploymentRouting(
  request: OpenAIEmbeddingBatchRequest,
): Partial<Pick<OpenAIEmbeddingRequest, "endpointStyle" | "apiVersion">> {
  return {
    ...(request.endpointStyle !== undefined ? { endpointStyle: request.endpointStyle } : {}),
    ...(request.apiVersion !== undefined ? { apiVersion: request.apiVersion } : {}),
  };
}

// The complete-ladder budget scales with the WORK: the scalar fallback serves one item per
// request, so a flat per-batch budget expires mid-batch on slow strict gateways, the batcher
// retries the transient timeout, and every retry discards the partial progress — indexing
// spins for hours without an error (customer field incident, 0.3.11). Capped at 15 minutes
// as the runaway backstop. Exported for the budget-math pin.
export function ladderDeadlineMs(inputCount: number, timeoutMs: number | undefined): number {
  return Math.min((timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS) * Math.max(1, inputCount), 900_000);
}

// A mid-ladder failure keeps the completed prefix (see OpenAIEmbeddingBatchOutcome.partial):
// the batcher resumes behind it on retry instead of re-paying every finished embedding.
function scalarLadderFailure(
  failure: {
    readonly ok: false;
    readonly kind: OpenAIEmbeddingErrorKind;
    readonly status?: number;
  },
  completed: readonly OpenAIEmbeddingSuccess[],
): OpenAIEmbeddingBatchOutcome {
  return completed.length === 0 ? failure : { ...failure, partial: completed };
}

function ladderStopFields(
  request: OpenAIEmbeddingBatchRequest,
  completed: number,
): { readonly endpointDigest: string; readonly total: number; readonly completed: number } {
  return {
    endpointDigest: embeddingEndpointDigest(request.endpoint),
    total: request.inputs.length,
    completed,
  };
}

function logLadderDeadline(
  log: ModelGatewayLogSink,
  request: OpenAIEmbeddingBatchRequest,
  completed: number,
): void {
  log.write(
    activityLogEvent(
      EMBEDDING_LADDER_DEADLINE_OPERATION,
      embeddingEnvelope(log, "warn", undefined, "timeout"),
      ladderStopFields(request, completed),
    ),
  );
}

function logLadderItemFailed(
  log: ModelGatewayLogSink,
  request: OpenAIEmbeddingBatchRequest,
  completed: number,
  outcome: { readonly kind: OpenAIEmbeddingErrorKind; readonly status?: number },
): void {
  log.write(
    activityLogEvent(
      EMBEDDING_LADDER_ITEM_FAILED_OPERATION,
      embeddingEnvelope(log, "warn", outcome.status, outcome.kind),
      ladderStopFields(request, completed),
    ),
  );
}

// The per-item request the ladder issues, extracted so the loop below stays readable and within
// the function-length budget. Present-only spreads throughout: `exactOptionalPropertyTypes` makes
// an explicit `undefined` a different thing from an absent property, and several of these fields
// (endpointStyle, dimensions) change the URL or the vector space when present.
function scalarLadderRequest(
  request: OpenAIEmbeddingBatchRequest,
  input: string,
  timeoutMs: number,
): OpenAIEmbeddingRequest {
  return {
    endpoint: request.endpoint,
    apiKey: request.apiKey,
    ...(request.apiKeyHeaderName !== undefined
      ? { apiKeyHeaderName: request.apiKeyHeaderName }
      : {}),
    modelId: request.modelId,
    input,
    reserveAttempt: request.reserveAttempt,
    ...(request.log !== undefined ? { log: request.log } : {}),
    // The batch's correlation id rides down to every per-item request: without it the ladder's N
    // scalar calls read as unrelated traffic next to the batch line that spawned them.
    ...(request.logContext !== undefined ? { logContext: request.logContext } : {}),
    ...deploymentRouting(request),
    ...(request.dimensions !== undefined ? { dimensions: request.dimensions } : {}),
    ...(request.signal !== undefined ? { signal: request.signal } : {}),
    timeoutMs,
    ...(request.fetchImpl !== undefined ? { fetchImpl: request.fetchImpl } : {}),
    ...(request.egress !== undefined ? { egress: request.egress } : {}),
  };
}

// PROGRESS, not just outcomes. Before this line the ladder wrote only when it STOPPED, so the
// slowest and most incident-prone path in the package — N sequential round-trips against a gateway
// that has already proven degraded — produced N items' worth of silence, and an operator watching
// "0 of 36 vectors" could not tell a ladder crawling at 9s per item from one wedged on item 3.
//
// Per item is the right granularity precisely BECAUSE this path only runs when a gateway is
// already degraded: the volume is bounded by the batch size, it is emitted at most once per
// network round-trip (so it can never outpace the work it describes), and the alternative —
// summarising at the end — reports the stall only once it is over. `inputChars` is a COUNT of the
// item's characters; the item itself is never read into the line.
function logLadderItem(
  log: ModelGatewayLogSink,
  request: OpenAIEmbeddingBatchRequest,
  item: { readonly index: number; readonly inputChars: number; readonly sentChars: number },
  durationMs: number,
): void {
  if (!logLevelEnabled(log, "info")) return;
  log.write(
    activityLogEvent(
      EMBEDDING_LADDER_ITEM_COMPLETED_OPERATION,
      { ...embeddingEnvelope(log, "info"), durationMs },
      {
        endpointDigest: embeddingEndpointDigest(request.endpoint),
        index: item.index,
        total: request.inputs.length,
        inputChars: item.inputChars,
        sentChars: item.sentChars,
        ...(item.sentChars < item.inputChars ? { truncated: true } : {}),
      },
    ),
  );
}

// One ladder item, shortened until the endpoint accepts it (see the input-size block above).
async function requestScalarWithinInputLimit(
  request: OpenAIEmbeddingBatchRequest,
  input: string,
  deadlineAt: number,
): Promise<{ readonly outcome: OpenAIEmbeddingOutcome; readonly sentChars: number }> {
  const send = (text: string): Promise<OpenAIEmbeddingOutcome> =>
    requestOpenAIEmbedding(
      scalarLadderRequest(
        request,
        text,
        Math.max(1, Math.min(deadlineAt - Date.now(), perItemTimeoutMs(request))),
      ),
    );
  const full = capInput(request, input);
  let text = full;
  let outcome = await send(text);
  for (let attempt = 0; attempt < MAX_INPUT_TRUNCATIONS; attempt += 1) {
    if (outcome.ok || !isInputSizeRejection(outcome, text.length)) break;
    if (deadlineAt - Date.now() <= 0) break;
    text = truncateInput(text, Math.max(MIN_TRUNCATED_INPUT_CHARS, Math.floor(text.length / 2)));
    outcome = await send(text); // NOSONAR typescript:S9382 -- each attempt shortens the text the previous one was refused for
  }
  if (!outcome.ok || text.length === full.length) return { outcome, sentChars: text.length };
  return await confirmInputSizeLimit(request, { full, shortened: text, outcome }, send, deadlineAt);
}

// A status alone is not proof of a size rejection: a passing 500 rejects a long input and then
// accepts the shortened one only because the outage ended. So the FULL input is sent once more
// after a shortened success. Accepted now: the failure was transient — its vector is returned,
// nothing is shortened and no cap is learned. Rejected again: the size is the cause, and only then
// is the accepted length remembered. Out of time to confirm: the shortened vector carries this
// item, but an unconfirmed length is never remembered.
async function confirmInputSizeLimit(
  request: OpenAIEmbeddingBatchRequest,
  attempt: {
    readonly full: string;
    readonly shortened: string;
    readonly outcome: OpenAIEmbeddingOutcome;
  },
  send: (text: string) => Promise<OpenAIEmbeddingOutcome>,
  deadlineAt: number,
): Promise<{ readonly outcome: OpenAIEmbeddingOutcome; readonly sentChars: number }> {
  const shortened = { outcome: attempt.outcome, sentChars: attempt.shortened.length };
  if (deadlineAt - Date.now() <= 0) return shortened;
  const confirmation = await send(attempt.full);
  if (confirmation.ok) return { outcome: confirmation, sentChars: attempt.full.length };
  if (isInputSizeRejection(confirmation, attempt.full.length)) {
    rememberInputCap(request, attempt.shortened.length);
  }
  return shortened;
}

async function requestScalarFallbackBatch(
  request: OpenAIEmbeddingBatchRequest,
  deadlineAt: number,
): Promise<OpenAIEmbeddingBatchOutcome> {
  const log = embeddingLog(request);
  const value: OpenAIEmbeddingSuccess[] = [];
  for (const input of request.inputs) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      logLadderDeadline(log, request, value.length);
      return scalarLadderFailure({ ok: false, kind: "timeout" }, value);
    }
    const index = value.length;
    const itemElapsed = logTimer();
    const { outcome, sentChars } = await requestScalarWithinInputLimit(request, input, deadlineAt);
    if (!outcome.ok) {
      logLadderItemFailed(log, request, value.length, outcome);
      return scalarLadderFailure(outcome, value);
    }
    value.push(outcome.value);
    const inputChars = originalInputChars(request, index, input);
    logLadderItem(log, request, { index, inputChars, sentChars }, itemElapsed());
  }
  log.write(
    activityLogEvent(
      EMBEDDING_LADDER_COMPLETED_OPERATION,
      embeddingEnvelope(log, "info"),
      ladderStopFields(request, value.length),
    ),
  );
  return { ok: true, value };
}
