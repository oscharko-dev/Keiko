import type {
  GroundedRerankerDiagnostics,
  GroundedRerankerFailureKind,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  requestLiteLLMRerank,
  resolveOutboundHttpEgressConfig,
  type GatewayConfig,
  type LiteLLMRerankRequest,
  type OutboundHttpEgressConfig,
  type RerankErrorKind,
  type RerankOutcome,
  type RerankResult,
  type RerankerConfig,
} from "@oscharko-dev/keiko-model-gateway";

import type { UiHandlerDeps } from "./deps.js";
import { currentGatewayConfig } from "./deps.js";
import { correlationIdOrUnknown, UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { reserveGatewaySpendForAttempt } from "./gateway-spend-budget.js";
import { getServerLogger, startLogTimer } from "./observability/index.js";
import { processServerLogSink } from "./process-log-sink.js";
import { admitReranker, rerankerAnswers, type SilentRerankerAdmission } from "./silent-reranker.js";

export type RerankFallbackMode = "slice-topN" | "identity";

const SEARCH_RERANK_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.rerank.completed",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-rerank-facade.logRerankOutcome",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["disabled", "denied", "unavailable", "invalid-response", "applied"],
    },
    mode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["none", "local-only", "provider-backed"],
    },
    candidateCount: { type: "integer", dataClass: "count", required: true },
    documentCount: { type: "integer", dataClass: "count", required: true },
    keptCount: { type: "integer", dataClass: "count", required: true },
    transportLatencyMs: { type: "number", dataClass: "duration", required: false },
    fallbackMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["slice-topN", "identity"],
    },
    topN: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["rerank-degradation"],
  proofIds: ["search.rerank.completed.line"],
  releaseImpact: "patch",
});

const RERANK_ERROR_KIND: Readonly<Record<GroundedRerankerFailureKind, ActivityLogErrorKind>> = {
  "not-configured": "unavailable",
  "policy-denied": "authority-denied",
  "wrong-header": "validation-failed",
  "rate-limited": "rate-limited",
  "unsupported-model": "unavailable",
  timeout: "timeout",
  cancelled: "cancelled",
  transport: "unavailable",
  "proxy-unreachable": "unavailable",
  "proxy-auth-required": "permission-denied",
  "proxy-egress-failed": "unavailable",
  "proxy-blocked-by-policy": "authority-denied",
  "tls-ca-failure": "unavailable",
  "invalid-response": "validation-failed",
};

export interface RerankSelectionPolicy {
  readonly externalReranking: "allow" | "deny";
  /** Reserved for the future bundled local reranker; intentionally unenforced today. */
  readonly localReranking: "allow" | "deny";
}

export interface RerankSelectionInput<T> {
  readonly deps: UiHandlerDeps;
  readonly query: string;
  readonly candidates: readonly T[];
  /**
   * Optional provider-visible subset when a caller's fallback/diagnostic pool is wider than the
   * documents it is allowed to send. Provider indices are resolved against this subset.
   */
  readonly providerCandidates?: readonly T[] | undefined;
  /** Keep candidates outside the provider-visible batch in their original order. */
  readonly preserveUnsubmittedCandidates?: boolean | undefined;
  readonly documentFor: (candidate: T) => string;
  readonly topN: number;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly assertEvidenceCurrent?: (() => void) | undefined;
  readonly policy?: RerankSelectionPolicy | undefined;
  readonly applyScore?: ((candidate: T, result: RerankResult) => T) | undefined;
  readonly fallbackMode: RerankFallbackMode;
  /** An already-admitted candidate identity; this never adds provider-visible documents. */
  readonly requiredCandidateKey?: (candidate: T) => string | undefined;
  /** Apply deferred text limits after continuity retention, before logging the final count. */
  readonly finalizeSelection?: (selected: readonly T[]) => readonly T[];
  /**
   * Pins the gateway-config generation this call reports against. `currentGatewayConfig` is a live
   * accessor whose backing closure is replaced by the gateway-setup save route, so a caller that
   * already captured a config snapshot (the readiness probe, which runs its probes concurrently
   * against one selection) must pass it here. Omitted by request-scoped callers, which correctly
   * want the current generation.
   */
  // `null` pins an observed absence; `undefined` asks the facade to capture the live generation.
  readonly gatewayConfig?: GatewayConfig | null | undefined;
  readonly correlationId?: string | undefined;
  /** The readiness check asks a paused reranker too, and an answer ends the pause. */
  readonly readinessCheck?: boolean | undefined;
}

export interface RerankSelection<T> {
  readonly selected: readonly T[];
  readonly diagnostics: GroundedRerankerDiagnostics;
}

interface MaterializedRerankInput {
  readonly deps: UiHandlerDeps;
  readonly query: string;
  readonly documents: readonly string[];
  readonly topN: number;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly assertEvidenceCurrent?: (() => void) | undefined;
  readonly gatewayConfig?: GatewayConfig | undefined;
  readonly correlationId?: string | undefined;
}

interface SafeRerankTransportResult {
  readonly outcome?: RerankOutcome | undefined;
  readonly thrownKind?: RerankErrorKind | undefined;
  readonly latencyMs: number;
}

function rerankTimeoutMs(configuredMs: number, remainingMs: number | undefined): number {
  if (remainingMs === undefined) return configuredMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 1;
  return Math.max(1, Math.min(configuredMs, Math.floor(remainingMs)));
}

export function fallbackRerankSelection<T>(
  candidates: readonly T[],
  topN: number,
  mode: RerankFallbackMode,
): readonly T[] {
  if (mode === "identity") return candidates;
  return topN <= 0 ? [] : candidates.slice(0, topN);
}

export function applyRerankMapping<T>(
  candidates: readonly T[],
  results: readonly RerankResult[],
  topN: number,
  applyScore?: (candidate: T, result: RerankResult) => T,
): readonly T[] | undefined {
  if (candidates.length === 0) return [];
  if (results.length === 0 || topN <= 0) return undefined;
  const used = new Set<number>();
  const selected: T[] = [];
  for (const result of results) {
    const candidate = mappedCandidateFor(candidates, result.index, used);
    if (candidate === undefined) return undefined;
    selected.push(applyScore?.(candidate, result) ?? candidate);
  }
  return selected.slice(0, topN);
}

function mappedCandidateFor<T>(
  candidates: readonly T[],
  index: number,
  used: Set<number>,
): T | undefined {
  if (!Number.isInteger(index) || index < 0 || index >= candidates.length || used.has(index)) {
    return undefined;
  }
  const candidate = candidates[index];
  if (candidate === undefined) return undefined;
  used.add(index);
  return candidate;
}

function policyDeniedDiagnostics(
  candidateCount: number,
  keptCount: number,
): GroundedRerankerDiagnostics {
  return {
    status: "denied",
    mode: "local-only",
    candidateCount,
    documentCount: 0,
    keptCount,
    failureKind: "policy-denied",
    latencyMs: 0,
  };
}

function disabledDiagnostics(
  candidateCount: number,
  keptCount: number,
  failureKind?: "not-configured",
): GroundedRerankerDiagnostics {
  return {
    status: "disabled",
    mode: "none",
    candidateCount,
    documentCount: 0,
    keptCount,
    ...(failureKind === undefined ? {} : { failureKind }),
    latencyMs: 0,
  };
}

function unavailableStatus(kind: RerankErrorKind): GroundedRerankerDiagnostics["status"] {
  if (kind === "disabled" || kind === "not-configured") return "disabled";
  if (kind === "invalid-response") return "invalid-response";
  return "unavailable";
}

function failedDiagnostics(
  pool: Pick<GroundedRerankerDiagnostics, "candidateCount" | "documentCount">,
  fallbackCount: number,
  kind: RerankErrorKind,
  latencyMs: number,
): GroundedRerankerDiagnostics {
  return {
    status: unavailableStatus(kind),
    mode: "provider-backed",
    ...pool,
    keptCount: fallbackCount,
    failureKind: kind === "disabled" ? "not-configured" : kind,
    latencyMs,
  };
}

function appliedDiagnostics(
  input: MaterializedRerankInput,
  outcome: Extract<RerankOutcome, { readonly ok: true }>,
  latencyMs: number,
): GroundedRerankerDiagnostics {
  return {
    status: "applied",
    mode: "provider-backed",
    candidateCount: input.documents.length,
    documentCount: input.documents.length,
    keptCount: Math.min(outcome.value.results.length, input.topN),
    latencyMs,
  };
}

function buildRerankRequest(
  input: MaterializedRerankInput,
  reranker: RerankerConfig,
  egress: OutboundHttpEgressConfig | undefined,
): LiteLLMRerankRequest {
  return {
    endpoint: reranker.baseUrl,
    apiKey: reranker.apiKey,
    ...(reranker.apiKeyHeaderName === undefined
      ? {}
      : { apiKeyHeaderName: reranker.apiKeyHeaderName }),
    modelId: reranker.modelId,
    ...(reranker.api === undefined ? {} : { api: reranker.api }),
    query: input.query,
    documents: input.documents,
    topN: input.topN,
    timeoutMs: rerankTimeoutMs(reranker.timeoutMs, input.timeoutMs),
    ...(egress === undefined ? {} : { egress }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    assertEvidenceCurrent: input.assertEvidenceCurrent,
    // Wired so a failing reranker leaves `http.gateway.fetch.failed` / TLS-trust lines in the
    // Activity Log instead of counting them as `port-unwired` loss.
    log: input.deps.activityLog ?? processServerLogSink(),
    logContext: { correlationId: input.correlationId ?? UNKNOWN_CORRELATION_ID },
  };
}

function thrownRerankKind(input: MaterializedRerankInput): RerankErrorKind {
  return input.signal?.aborted === true ? "cancelled" : "transport";
}

// Egress resolution follows the pinned config generation first when the caller supplied one, so a
// pinned call cannot pick up a concurrently saved gateway config through the live accessor.
function rerankEgress(
  input: MaterializedRerankInput,
  reranker: RerankerConfig,
): OutboundHttpEgressConfig | undefined {
  return (
    reranker.egress ??
    input.gatewayConfig?.egress ??
    input.deps.egress ??
    input.deps.config?.egress ??
    resolveOutboundHttpEgressConfig(undefined, input.deps.env)
  );
}

async function requestRerankTransport(
  input: MaterializedRerankInput,
  reranker: RerankerConfig,
): Promise<SafeRerankTransportResult> {
  const startedAt = Date.now();
  const request = input.deps.rerankRequest ?? requestLiteLLMRerank;
  const egress = rerankEgress(input, reranker);
  try {
    const reservation = reserveGatewaySpendForAttempt(
      input.deps.env,
      // A chat context limit is not a billable bound for a rerank document batch. The current
      // capability contract supplies no verified aggregate token/chunk or per-search price
      // ceiling. The shared monetary owner must refuse this unknown bound when a qualification
      // budget is configured; ordinary unbudgeted reranking keeps its existing behavior.
      undefined,
      {
        modelId: reranker.modelId,
        messages: [{ role: "user", content: "Gateway reranker request." }],
      },
      input.correlationId ?? UNKNOWN_CORRELATION_ID,
    );
    let outcome: RerankOutcome;
    try {
      outcome = await request(buildRerankRequest(input, reranker, egress));
    } finally {
      reservation?.settle(undefined);
    }
    return { outcome, latencyMs: Math.max(0, Date.now() - startedAt) };
  } catch {
    return {
      thrownKind: thrownRerankKind(input),
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
  }
}

// A readiness probe bypasses the pause. Only its successful reply can end that pause.
function recordReply(
  input: MaterializedRerankInput,
  reranker: RerankerConfig,
  admission: SilentRerankerAdmission | null,
  transport: SafeRerankTransportResult,
): void {
  if (admission !== null) admission.settle(howItEnded(transport));
  else if (transport.outcome?.ok === true) rerankerAnswers(input.deps, reranker);
}

function cancelledOutcome(outcome: RerankOutcome): boolean {
  return !outcome.ok && outcome.kind === "cancelled";
}

function howItEnded(transport: SafeRerankTransportResult): "answered" | "unanswered" | "cancelled" {
  // Without an outcome nothing was sent or learned, so a pause stays as it was.
  if (transport.outcome === undefined || cancelledOutcome(transport.outcome)) return "cancelled";
  return !transport.outcome.ok && transport.outcome.kind === "timeout" ? "unanswered" : "answered";
}

function withKeptCount(
  diagnostics: GroundedRerankerDiagnostics,
  keptCount: number,
): GroundedRerankerDiagnostics {
  return { ...diagnostics, keptCount };
}

function invalidMappingDiagnostics(
  diagnostics: GroundedRerankerDiagnostics,
  keptCount: number,
): GroundedRerankerDiagnostics {
  return {
    ...diagnostics,
    status: "invalid-response",
    failureKind: "invalid-response",
    keptCount,
  };
}

function captureGatewayConfig<T>(input: RerankSelectionInput<T>): GatewayConfig | undefined {
  const current =
    input.gatewayConfig === undefined
      ? currentGatewayConfig(input.deps)
      : (input.gatewayConfig ?? undefined);
  return current === undefined ? undefined : structuredClone(current);
}

// A failed local read must release a half-open probe without blaming the provider.
function prepareRerankInput<T>(
  input: RerankSelectionInput<T>,
  providerCandidates: readonly T[],
  gatewayConfig: GatewayConfig,
  admission: SilentRerankerAdmission | null,
): MaterializedRerankInput {
  try {
    // A scope can expire before preparation starts. Keep the second check too, since
    // reading the entire pool can outlive the evidence it was selected from.
    input.assertEvidenceCurrent?.();
    const request: MaterializedRerankInput = {
      deps: input.deps,
      query: input.query,
      documents: providerCandidates.map(input.documentFor),
      topN: input.topN,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      fetchImpl: input.fetchImpl,
      correlationId: input.correlationId,
      gatewayConfig,
      assertEvidenceCurrent: input.assertEvidenceCurrent,
    };
    input.assertEvidenceCurrent?.();
    return request;
  } catch (error) {
    admission?.settle("cancelled");
    throw error;
  }
}

async function configuredSelection<T>(
  input: RerankSelectionInput<T>,
  providerCandidates: readonly T[],
  fallback: readonly T[],
  reranker: RerankerConfig,
  gatewayConfig: GatewayConfig,
): Promise<RerankSelection<T>> {
  // Check before reading and redacting every passage. A paused reranker cannot use any of them.
  const admission =
    input.readinessCheck === true
      ? null
      : admitReranker(input.deps, reranker, input.signal, input.correlationId);
  const candidateCount = providerCandidates.length;
  if (admission === undefined) {
    input.assertEvidenceCurrent?.();
    const pool = { candidateCount, documentCount: 0 };
    return {
      selected: fallback,
      diagnostics: failedDiagnostics(pool, fallback.length, "timeout", 0),
    };
  }
  const requestInput = prepareRerankInput(input, providerCandidates, gatewayConfig, admission);
  const transport = await requestRerankTransport(requestInput, reranker);
  recordReply(requestInput, reranker, admission, transport);
  input.assertEvidenceCurrent?.();
  if (transport.outcome?.ok !== true) {
    const kind = transport.outcome?.kind ?? transport.thrownKind ?? "transport";
    return {
      selected: fallback,
      diagnostics: failedDiagnostics(
        { candidateCount, documentCount: requestInput.documents.length },
        fallback.length,
        kind,
        transport.latencyMs,
      ),
    };
  }
  const diagnostics = appliedDiagnostics(requestInput, transport.outcome, transport.latencyMs);
  return configuredMappingSelection(
    input,
    providerCandidates,
    fallback,
    transport.outcome.value.results,
    diagnostics,
  );
}

function configuredMappingSelection<T>(
  input: RerankSelectionInput<T>,
  providerCandidates: readonly T[],
  fallback: readonly T[],
  results: readonly RerankResult[],
  diagnostics: GroundedRerankerDiagnostics,
): RerankSelection<T> {
  const selected = applyRerankMapping(providerCandidates, results, input.topN, input.applyScore);
  if (incompleteIdentityMapping(input, selected, providerCandidates.length)) {
    return {
      selected: fallback,
      diagnostics: invalidMappingDiagnostics(diagnostics, fallback.length),
    };
  }
  return selected === undefined
    ? { selected: fallback, diagnostics: invalidMappingDiagnostics(diagnostics, fallback.length) }
    : { selected, diagnostics: withKeptCount(diagnostics, selected.length) };
}

function incompleteIdentityMapping<T>(
  input: RerankSelectionInput<T>,
  selected: readonly T[] | undefined,
  submittedCount: number,
): boolean {
  return input.preserveUnsubmittedCandidates === true && (selected?.length ?? 0) < submittedCount;
}

// Every non-applied outcome below is a SILENT degradation from the caller's point of view: the
// caller still receives a usable selection, so nothing upstream can tell that the provider was
// never asked, refused, timed out, or answered with an unusable mapping. The activity row carries
// the diagnostics for one query in the UI; this line is the same decision in the operator's log.
// `denied`, `unavailable` and `invalid-response` warn — those are a policy rejection and two
// provider faults. `applied` and `disabled` stay at debug: the first is the happy path and the
// second is the steady state of a default install with no reranker configured.
function rerankLogLevel(diagnostics: GroundedRerankerDiagnostics): "debug" | "warn" {
  return diagnostics.status === "applied" || diagnostics.status === "disabled" ? "debug" : "warn";
}

function logRerankOutcome(
  diagnostics: GroundedRerankerDiagnostics,
  fallbackMode: RerankFallbackMode,
  topN: number,
  correlationId: string | undefined,
  durationMs: number,
): void {
  getServerLogger().log(rerankLogLevel(diagnostics), () =>
    activityLogEvent(
      SEARCH_RERANK_COMPLETED_OPERATION,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        durationMs,
        ...(diagnostics.failureKind === undefined
          ? {}
          : { errorKind: RERANK_ERROR_KIND[diagnostics.failureKind] }),
      },
      {
        // `outcome`, not `status`: the envelope's `status` is an HTTP code, and the reranker's is a
        // word. Sharing the name would put a string where every operator query expects a number.
        outcome: diagnostics.status,
        ...(diagnostics.mode === undefined ? {} : { mode: diagnostics.mode }),
        candidateCount: diagnostics.candidateCount,
        documentCount: diagnostics.documentCount,
        keptCount: diagnostics.keptCount,
        ...(diagnostics.latencyMs === undefined
          ? {}
          : { transportLatencyMs: diagnostics.latencyMs }),
        fallbackMode,
        topN: Number.isSafeInteger(topN) && topN >= 0 ? topN : 0,
        ...(diagnostics.failureKind === undefined ? {} : { failureKind: diagnostics.failureKind }),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

export async function rerankSelection<T>(
  input: RerankSelectionInput<T>,
): Promise<RerankSelection<T>> {
  const elapsed = startLogTimer();
  const selection = retainRequiredCandidates(
    input,
    retainUnsubmittedCandidates(input, await resolveRerankSelection(input)),
  );
  const selected = input.finalizeSelection?.(selection.selected) ?? selection.selected;
  const diagnostics =
    selected === selection.selected
      ? selection.diagnostics
      : withKeptCount(selection.diagnostics, selected.length);
  logRerankOutcome(diagnostics, input.fallbackMode, input.topN, input.correlationId, elapsed());
  return { selected, diagnostics };
}

function retainRequiredCandidates<T>(
  input: RerankSelectionInput<T>,
  selection: RerankSelection<T>,
): RerankSelection<T> {
  const key = input.requiredCandidateKey;
  if (key === undefined) return selection;
  const retained: T[] = [];
  const seen = new Set<string>();
  for (const candidate of input.candidates) {
    const identity = key(candidate);
    if (identity === undefined || seen.has(identity)) continue;
    seen.add(identity);
    retained.push(selection.selected.find((selected) => key(selected) === identity) ?? candidate);
  }
  if (retained.length === 0) return selection;
  const selected = [
    ...retained,
    ...selection.selected.filter((candidate) => key(candidate) === undefined),
  ].slice(0, Math.max(0, input.topN));
  return { selected, diagnostics: withKeptCount(selection.diagnostics, selected.length) };
}

function retainUnsubmittedCandidates<T>(
  input: RerankSelectionInput<T>,
  selection: RerankSelection<T>,
): RerankSelection<T> {
  if (input.preserveUnsubmittedCandidates !== true) return selection;
  let selected = selection.selected;
  if (selection.diagnostics.status === "applied") {
    const submitted = new Set(input.providerCandidates ?? input.candidates);
    const complete = [...selected];
    for (const candidate of input.candidates) {
      if (!submitted.has(candidate)) complete.push(candidate);
    }
    selected = complete;
  }
  return {
    selected,
    diagnostics: {
      ...selection.diagnostics,
      candidateCount: input.candidates.length,
      keptCount: selected.length,
    },
  };
}

async function resolveRerankSelection<T>(
  input: RerankSelectionInput<T>,
): Promise<RerankSelection<T>> {
  const fallback = fallbackRerankSelection(input.candidates, input.topN, input.fallbackMode);
  if (input.policy?.externalReranking === "deny") {
    return {
      selected: fallback,
      diagnostics: policyDeniedDiagnostics(input.candidates.length, fallback.length),
    };
  }
  // Guard order is deliberate and load-bearing (issue #2567 D5). The two pre-facade implementations
  // this consolidates DISAGREED on the empty-pool-and-unconfigured intersection: the hybrid path
  // (`requestConfiguredRerank`) guarded the empty pool first and reported a bare "disabled", while
  // the single-scope path decided the unconfigured case upstream (`createNotConfiguredReranker`) and
  // always reported "disabled" + "not-configured" regardless of pool size. One shared facade cannot
  // reproduce both, so the configuration check runs FIRST: "the reranker was never configured" is the
  // stable, true reason, whereas an empty pool is incidental to it. This also keeps the default
  // install suppressible by `rerankerForRetrievalActivity`, which recognises the default state only
  // by the "disabled" + "not-configured" pair — a bare "disabled" would leak into the activity row.
  // Capture the live accessor exactly once. Runtime setup replaces its backing reference, so this
  // immutable request-local reference keeps reranker credentials, endpoint, and shared egress on
  // one generation even if a save lands while documents are materialized or transport is awaited.
  const gatewayConfigSnapshot = captureGatewayConfig(input);
  if (gatewayConfigSnapshot?.reranker === undefined) {
    return {
      selected: fallback,
      diagnostics: disabledDiagnostics(input.candidates.length, fallback.length, "not-configured"),
    };
  }
  const providerCandidates = input.providerCandidates ?? input.candidates;
  if (providerCandidates.length === 0 || input.topN <= 0) {
    return {
      selected: fallback,
      diagnostics: disabledDiagnostics(providerCandidates.length, fallback.length),
    };
  }
  return configuredSelection(
    input,
    providerCandidates,
    fallback,
    gatewayConfigSnapshot.reranker,
    gatewayConfigSnapshot,
  );
}
