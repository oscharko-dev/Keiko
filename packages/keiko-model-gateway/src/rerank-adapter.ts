// LiteLLM/Cohere-compatible rerank adapter. This is a low-level transport seam like
// openai-embedding-adapter.ts: callers pass the already-resolved credential-tier endpoint and get
// structural outcomes only. Raw provider payloads never escape this module.

import { apiKeyHeaderValue, trimTrailingSlash } from "./config.js";
import {
  gatewayFetch,
  type GatewayFetchOptions,
  OutboundHttpEgressError,
  readJsonCapped,
  type OutboundHttpEgressErrorCode,
} from "./http.js";
import { GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS } from "./resilience.js";
import type { OutboundHttpEgressConfig, RerankApiDialect } from "./types.js";

export interface RerankRequest {
  readonly modelId: string;
  readonly query: string;
  readonly documents: readonly string[];
  readonly topN: number;
  readonly signal?: AbortSignal;
}

export interface LiteLLMRerankRequest extends RerankRequest {
  readonly endpoint: string;
  // Absent means `cohere`, the shape every client spoke before #4821.
  readonly api?: RerankApiDialect | undefined;
  readonly apiKey: string;
  readonly apiKeyHeaderName?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly egress?: OutboundHttpEgressConfig | undefined;
  /** Local admission checked immediately before every physical rerank send, including batches. */
  readonly assertEvidenceCurrent?: (() => void) | undefined;
  // Activity-log port (ADR-0019) for the transport's failure and TLS-trust lines. Required, as on
  // the transport itself, so no caller can lose them unnoticed.
  readonly log: GatewayFetchOptions["log"];
  // The enclosing operation's correlation id; every line this call writes carries it.
  readonly logContext: GatewayFetchOptions["logContext"];
}

export interface RerankResult {
  readonly index: number;
  readonly relevanceScore?: number | undefined;
}

export interface RerankSuccess {
  readonly modelId: string;
  readonly results: readonly RerankResult[];
}

export type RerankErrorKind =
  | "disabled"
  | "not-configured"
  | "wrong-header"
  | "rate-limited"
  | "unsupported-model"
  | "timeout"
  | "cancelled"
  | "transport"
  | "proxy-unreachable"
  | "proxy-auth-required"
  | "proxy-egress-failed"
  | "proxy-blocked-by-policy"
  | "tls-ca-failure"
  | "invalid-response";

export type RerankOutcome =
  | { readonly ok: true; readonly value: RerankSuccess }
  | { readonly ok: false; readonly kind: RerankErrorKind };

const OUTBOUND_RERANK_KINDS: Record<OutboundHttpEgressErrorCode, RerankErrorKind> = {
  PROXY_UNREACHABLE: "proxy-unreachable",
  PROXY_AUTH_REQUIRED: "proxy-auth-required",
  PROXY_EGRESS_FAILED: "proxy-egress-failed",
  PROXY_BLOCKED_BY_POLICY: "proxy-blocked-by-policy",
  TLS_CA_FAILURE: "tls-ca-failure",
};

interface BuiltRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly signal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerName(name: string | undefined): string {
  if (name === undefined || name.trim().length === 0) {
    return "authorization";
  }
  return name.toLowerCase();
}

function joinUrl(endpoint: string): string {
  const trimmed = trimTrailingSlash(endpoint);
  return `${trimmed}/rerank`;
}

function rerankBody(request: LiteLLMRerankRequest): Record<string, unknown> {
  if (request.api === "tei") {
    // TEI serves one model per endpoint and returns every text ranked; `topN` is applied by the
    // caller's selection, exactly as for a provider that returns more than `top_n`.
    // `truncate` cuts an over-long passage to the model's window instead of failing the batch.
    return { query: request.query, texts: request.documents, truncate: true };
  }
  return {
    model: request.modelId,
    query: request.query,
    documents: request.documents,
    top_n: request.topN,
  };
}

function buildRequest(request: LiteLLMRerankRequest): BuiltRequest {
  const name = headerName(request.apiKeyHeaderName);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [name]: apiKeyHeaderValue(name, request.apiKey),
  };
  const body = JSON.stringify(rerankBody(request));
  // #3591: per-call floor — a slow gateway's rerank call is not a broken one, so the actual
  // outbound deadline never goes below this regardless of a smaller configured value.
  const timeoutSignal = AbortSignal.timeout(
    Math.max(request.timeoutMs ?? 30_000, GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS),
  );
  const signal =
    request.signal !== undefined ? AbortSignal.any([timeoutSignal, request.signal]) : timeoutSignal;
  return {
    url: joinUrl(request.endpoint),
    headers,
    body,
    signal,
    timeoutSignal,
    callerSignal: request.signal,
  };
}

function classifyStatus(status: number): RerankErrorKind | null {
  if (status === 401 || status === 403) return "wrong-header";
  if (status === 429) return "rate-limited";
  if (status === 404) return "unsupported-model";
  if (status >= 400) return "transport";
  return null;
}

function classifyDispatchError(
  error: unknown,
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): RerankErrorKind {
  if (callerSignal?.aborted === true) return "cancelled";
  if (error instanceof OutboundHttpEgressError) return OUTBOUND_RERANK_KINDS[error.code];
  if (timeoutSignal.aborted) return "timeout";
  if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
  return "transport";
}

async function discardBody(response: Response): Promise<void> {
  try {
    await readJsonCapped(response);
  } catch {
    // ignore — body discarded intentionally
  }
}

function rerankWireBody(
  built: BuiltRequest,
  assertEvidenceCurrent: (() => void) | undefined,
): Pick<GatewayFetchOptions, "headers" | "body" | "prepareHeaders" | "prepareAttemptBody"> {
  if (assertEvidenceCurrent === undefined) return { headers: built.headers, body: built.body };
  return {
    prepareHeaders: (): Headers => new Headers(built.headers),
    prepareAttemptBody: (): string => {
      assertEvidenceCurrent();
      return built.body;
    },
  };
}

async function dispatch(
  built: BuiltRequest,
  request: LiteLLMRerankRequest,
): Promise<Response | RerankErrorKind> {
  const { fetchImpl, egress, log, logContext } = request;
  try {
    return await gatewayFetch(built.url, {
      method: "POST",
      ...rerankWireBody(built, request.assertEvidenceCurrent),
      signal: built.signal,
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      ...(egress !== undefined ? { egress } : {}),
      log,
      logContext,
    });
  } catch (error) {
    return classifyDispatchError(error, built.timeoutSignal, built.callerSignal);
  }
}

function scoreFrom(item: Record<string, unknown>): number | undefined {
  // An explicitly malformed preferred field fails validation, even when a lower-priority alias
  // also appears. The aliases are fallbacks for providers that omit the preferred field.
  const field = ["relevance_score", "relevanceScore", "score"].find((key) =>
    Object.hasOwn(item, key),
  );
  const raw = field === undefined ? undefined : item[field];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function documentTextFrom(item: Record<string, unknown>): string | undefined {
  if (typeof item.document === "string") return item.document;
  if (isRecord(item.document) && typeof item.document.text === "string") {
    return item.document.text;
  }
  return typeof item.text === "string" ? item.text : undefined;
}

function uniqueDocumentIndex(text: string, documents: readonly string[]): number {
  let match = -1;
  for (let i = 0; i < documents.length; i += 1) {
    if (documents[i] !== text) continue;
    if (match >= 0) return -1;
    match = i;
  }
  return match;
}

function indexFrom(item: Record<string, unknown>, documents: readonly string[]): number {
  const rawIndex = item.index ?? item.document_index;
  if (typeof rawIndex === "number" && Number.isInteger(rawIndex)) return rawIndex;
  const text = documentTextFrom(item);
  return text === undefined ? -1 : uniqueDocumentIndex(text, documents);
}

function resultFrom(item: unknown, documents: readonly string[]): RerankResult | null {
  if (!isRecord(item)) return null;
  const index = indexFrom(item, documents);
  if (index < 0 || index >= documents.length) return null;
  const relevanceScore = scoreFrom(item);
  return relevanceScore === undefined ? null : { index, relevanceScore };
}

function parseResultArray(payload: Record<string, unknown>): readonly unknown[] | null {
  const results = payload.results ?? payload.data;
  return Array.isArray(results) ? results : null;
}

function resultArrayOf(
  payload: unknown,
  api: RerankApiDialect | undefined,
): readonly unknown[] | null {
  if (api === "tei") return Array.isArray(payload) ? payload : null;
  return isRecord(payload) ? parseResultArray(payload) : null;
}

function parseRerankResults(
  payload: unknown,
  documents: readonly string[],
  api: RerankApiDialect | undefined,
): readonly RerankResult[] | null {
  const rawResults = resultArrayOf(payload, api);
  if (rawResults === null) return null;
  const used = new Set<number>();
  const parsed: RerankResult[] = [];
  for (const raw of rawResults) {
    const result =
      api === "tei" ? teiBatchResult(raw, documents.length) : resultFrom(raw, documents);
    if (result === null || used.has(result.index)) return null;
    used.add(result.index);
    parsed.push(result);
  }
  // TEI scores every text it was sent; a shorter answer would silently drop passages from the merge.
  if (api === "tei" && parsed.length !== documents.length) return null;
  return parsed;
}

// A proxy that gave up waiting (408, 504) did not get an answer out of the reranker.
function classifyRefusal(status: number): RerankErrorKind {
  if (status === 408 || status === 504) return "timeout";
  return classifyStatus(status) ?? "transport";
}

// A body that stops arriving ends at the same deadline as a call that never answers.
function classifyBodyError(error: unknown, built: BuiltRequest): RerankErrorKind {
  const kind = classifyDispatchError(error, built.timeoutSignal, built.callerSignal);
  return kind === "transport" ? "invalid-response" : kind;
}

async function decodeSuccess(
  response: Response,
  built: BuiltRequest,
  request: LiteLLMRerankRequest,
): Promise<RerankOutcome> {
  let payload: unknown;
  try {
    payload = await readJsonCapped(response);
  } catch (error) {
    return { ok: false, kind: classifyBodyError(error, built) };
  }
  const results = parseRerankResults(payload, request.documents, request.api);
  if (results === null) return { ok: false, kind: "invalid-response" };
  return {
    ok: true,
    value: {
      modelId: request.modelId,
      results,
    },
  };
}

// TEI's default `--max-client-batch-size`. A larger pool is judged in consecutive batches of this
// size; a cross-encoder's scores are absolute per query and passage, so the batches merge by score.
const TEI_CLIENT_BATCH_SIZE = 32;

function teiBatchResult(item: unknown, documentCount: number): RerankResult | null {
  if (!isRecord(item)) return null;
  const { index, score } = item;
  if (typeof index !== "number" || !Number.isInteger(index)) return null;
  if (index < 0 || index >= documentCount) return null;
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  return { index, relevanceScore: score };
}

function byScoreDesc(left: RerankResult, right: RerankResult): number {
  const scoreOrder = (right.relevanceScore ?? 0) - (left.relevanceScore ?? 0);
  return scoreOrder !== 0 ? scoreOrder : left.index - right.index;
}

async function requestTeiRerankInBatches(request: LiteLLMRerankRequest): Promise<RerankOutcome> {
  const merged: RerankResult[] = [];
  for (let offset = 0; offset < request.documents.length; offset += TEI_CLIENT_BATCH_SIZE) {
    const documents = request.documents.slice(offset, offset + TEI_CLIENT_BATCH_SIZE);
    const outcome = await requestSingleRerank({ ...request, documents, topN: documents.length });
    if (!outcome.ok) return outcome;
    for (const result of outcome.value.results) {
      // Merging batches needs a score on every result; a scoreless answer cannot be ordered.
      if (result.relevanceScore === undefined) return { ok: false, kind: "invalid-response" };
      merged.push({ index: result.index + offset, relevanceScore: result.relevanceScore });
    }
  }
  merged.sort(byScoreDesc);
  return { ok: true, value: { modelId: request.modelId, results: merged.slice(0, request.topN) } };
}

export async function requestLiteLLMRerank(request: LiteLLMRerankRequest): Promise<RerankOutcome> {
  if (
    request.api === "tei" &&
    request.documents.length > TEI_CLIENT_BATCH_SIZE &&
    Number.isInteger(request.topN) &&
    request.topN > 0
  ) {
    return requestTeiRerankInBatches(request);
  }
  return requestSingleRerank(request);
}

async function requestSingleRerank(request: LiteLLMRerankRequest): Promise<RerankOutcome> {
  if (request.documents.length === 0) {
    return { ok: true, value: { modelId: request.modelId, results: [] } };
  }
  if (!Number.isInteger(request.topN) || request.topN <= 0) {
    return { ok: false, kind: "invalid-response" };
  }
  const built = buildRequest(request);
  const dispatched = await dispatch(built, request);
  if (typeof dispatched === "string") {
    return { ok: false, kind: dispatched };
  }
  if (!dispatched.ok) {
    const kind = classifyRefusal(dispatched.status);
    await discardBody(dispatched);
    return { ok: false, kind };
  }
  return decodeSuccess(dispatched, built, request);
}
