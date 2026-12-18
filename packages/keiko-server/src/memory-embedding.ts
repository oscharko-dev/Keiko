import {
  memoryInputEmbeddingIdentity as inputIdentity,
  memoryStoredEmbeddingIdentity as rowIdentity,
} from "./memory-embedding-identity.js";
import { statesOneFact } from "./memory-same-fact.js";
import { cosineSimilarity } from "@oscharko-dev/keiko-memory-retrieval";
import { normalizedEndpointFingerprint } from "./embedding-provider-identity.js";
// Memory embeddings — the model/IO boundary for semantic memory (#204).
//
// Mirrors the proven Local Knowledge embedding pipeline (selectEmbeddingModelId +
// createEmbeddingAdapter + requestOpenAIEmbedding) but for governed memory records. Two public
// surfaces:
//   embedMemoryText(deps, text, kind)  — embed an arbitrary query/document string, returning a
//                                        vault-ready MemoryEmbeddingInput or null. NEVER throws.
//   embedAndStoreMemory(deps, vault,…) — best-effort embed-on-capture: store the embedding if it
//                                        and the vault accept it; swallow every failure so the
//                                        capture path is never broken.
//   cosineSimilarity(a, b)             — pure cosine in [0,1] over two Float32Array vectors.
//
// Graceful degradation is the contract: when no embedding-capable model is configured, every
// function is inert (embedMemoryText -> null, embedAndStoreMemory -> no-op) and the caller keeps
// its pre-semantic behaviour byte-for-byte.

import {
  assertCompatibleEmbeddingIdentity,
  requestOpenAIEmbedding,
  type GatewayConfig,
  type ModelProviderConfig,
  type OpenAIEmbeddingAdapter,
  type OpenAIEmbeddingOutcome,
  type OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { createHash, randomUUID } from "node:crypto";
import {
  activityLogErrorKindOr,
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  MemoryEdgeId,
  MemoryId,
  MemoryRecord,
  MemoryStatus,
} from "@oscharko-dev/keiko-contracts/memory";
import type {
  MemoryEmbeddingInput,
  MemoryEmbeddingRow,
  MemoryVaultStore,
} from "@oscharko-dev/keiko-memory-vault";
import { currentGatewayConfig, type UiHandlerDeps } from "./deps.js";
import {
  memoryCaptureDisabledReason,
  memoryEffectivelyEnabled,
  type MemoryCaptureDisabledReason,
} from "./memory-enablement.js";
import type { CapturePolicyOptions } from "@oscharko-dev/keiko-memory-capture";
import {
  FORGOTTEN_MEMORY_SUPPRESSION_REASON,
  memoryCapturePolicyForDeps,
  REJECTED_MEMORY_SUPPRESSION_REASON,
  type MemoryCaptureSuppressionReason,
} from "./memory-capture-policy.js";
import {
  memoryEmbeddingEgressRefusal,
  type MemoryEmbeddingEgressRefusal,
} from "./memory-embedding-egress.js";
import {
  configuredEmbeddingProviders,
  selectEmbeddingModelId,
} from "./local-knowledge-handlers.js";
import { errorKindOf, getServerLogger, startLogTimer } from "./observability/index.js";
import { processServerLogSink } from "./process-log-sink.js";

const MEMORY_VECTOR_METRIC = "cosine" as const;
export type MemoryEmbeddingKind = "query" | "document";

const MEMORY_EMBEDDING_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  owner: "keiko-server",
  causal: "none",
  releaseImpact: "patch",
} as const;

const EMBEDDING_MEMORY_UNAVAILABLE_OPERATION = defineActivityLogOperation({
  ...MEMORY_EMBEDDING_OPERATION_BASE,
  op: "embedding.memory.unavailable",
  category: "embedding",
  emitter: "memory-embedding.logEmbeddingUnavailable",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "no-embedding-capable-model",
        "provider-absent",
        "egress-refused-secret",
        "egress-refused-outside-tenant",
      ],
    },
    providerCount: { type: "integer", dataClass: "count", required: true },
  },
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["memory-embedding-unavailable"],
  proofIds: ["embedding.memory.unavailable.line"],
});

const EMBEDDING_MEMORY_FAILED_OPERATION = defineActivityLogOperation({
  ...MEMORY_EMBEDDING_OPERATION_BASE,
  op: "embedding.memory.failed",
  category: "embedding",
  emitter: "memory-embedding.logEmbeddingFailed",
  fields: {
    modelId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 240 },
    providerIdentity: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["memory-embedding-request"],
  proofIds: ["embedding.memory.failed.line"],
});

const MEMORY_EMBEDDING_STORE_REJECTED_OPERATION = defineActivityLogOperation({
  ...MEMORY_EMBEDDING_OPERATION_BASE,
  op: "memory.embedding.store-rejected",
  category: "memory",
  emitter: "memory-embedding.logEmbeddingStoreRejected.store",
  fields: {
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["memory-embedding-storage"],
  proofIds: ["memory.embedding.store-rejected.line"],
});

const MEMORY_EMBEDDING_INVALIDATION_FAILED_OPERATION = defineActivityLogOperation({
  ...MEMORY_EMBEDDING_OPERATION_BASE,
  op: "memory.embedding.invalidation-failed",
  category: "memory",
  emitter: "memory-embedding.logEmbeddingStoreRejected.invalidation",
  fields: {
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["memory-embedding-invalidation"],
  proofIds: ["memory.embedding.invalidation-failed.line"],
});

const EMBEDDING_MEMORY_SUCCEEDED_OPERATION = defineActivityLogOperation({
  ...MEMORY_EMBEDDING_OPERATION_BASE,
  op: "embedding.memory.succeeded",
  category: "embedding",
  emitter: "memory-embedding.logEmbeddingSucceeded",
  fields: {
    modelId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 240 },
    providerIdentity: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    embeddingKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["query", "document"],
    },
    dimensions: { type: "integer", dataClass: "count", required: true },
  },
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["memory-embedding-request"],
  proofIds: ["embedding.memory.succeeded.line"],
});

const MEMORY_EMBEDDING_INVALIDATED_OPERATION = defineActivityLogOperation({
  ...MEMORY_EMBEDDING_OPERATION_BASE,
  op: "memory.embedding.invalidated",
  category: "memory",
  emitter: "memory-embedding.logEmbeddingInvalidated",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["no-embedding", "store-rejected"],
    },
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["memory-embedding-invalidation"],
  proofIds: ["memory.embedding.invalidated.line"],
});

const MEMORY_EMBEDDING_REFRESH_SKIPPED_OPERATION = defineActivityLogOperation({
  ...MEMORY_EMBEDDING_OPERATION_BASE,
  op: "memory.embedding.refresh.skipped",
  category: "memory",
  emitter: "memory-embedding.logEmbeddingRefreshSkipped",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["body-changed-or-missing"],
    },
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["memory-embedding-invalidation"],
  proofIds: ["memory.embedding.refresh.skipped.line"],
});

const MEMORY_CAPTURE_NOVELTY_GATE_OPERATION = defineActivityLogOperation({
  ...MEMORY_EMBEDDING_OPERATION_BASE,
  op: "memory.capture.novelty-gate",
  category: "memory",
  emitter: "memory-embedding.logNoveltyDecision",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["inserted", "merged", "suppressed"],
    },
    scopeKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["user", "workspace", "project", "workflow", "global"],
    },
    embedded: { type: "boolean", dataClass: "closed-enum", required: true },
    dedupThreshold: { type: "number", dataClass: "count", required: true },
    neighborCount: { type: "integer", dataClass: "count", required: false },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["suppressed-by-forget", "suppressed-by-rejection"],
    },
  },
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["memory-capture-novelty"],
  proofIds: ["memory.capture.novelty-gate.line"],
});

const QWEN3_MEMORY_QUERY_INSTRUCTION =
  "Given a user conversation query, retrieve the most relevant durable memories for assisting the user.";

export function selectMemoryEmbeddingModelId(
  config: GatewayConfig | undefined,
): string | undefined {
  return selectEmbeddingModelId(config);
}

// The model-gateway log port, named through the request that carries it (the package does not
// export the interface itself).
type EmbeddingLogSink = NonNullable<OpenAIEmbeddingRequest["log"]>;

function requestEmbeddingImpl(
  deps: UiHandlerDeps,
): (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome> {
  // Reuses the same gateway seam as Local Knowledge so a single injected adapter drives both.
  return deps.localKnowledgeEmbeddingRequest ?? requestOpenAIEmbedding;
}

function buildAdapter(
  provider: ModelProviderConfig,
  requestImpl: (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>,
  log: EmbeddingLogSink,
): OpenAIEmbeddingAdapter {
  const connection = {
    endpoint: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.apiKeyHeaderName !== undefined
      ? { apiKeyHeaderName: provider.apiKeyHeaderName }
      : {}),
    ...(provider.egress !== undefined ? { egress: provider.egress } : {}),
  };
  return {
    ...connection,
    request: (request) =>
      // `log` is spread first so a caller-supplied sink wins. Without one the gateway transport
      // resolves the frozen no-op sink and its failure / TLS-trust lines count as `port-unwired`.
      requestImpl({
        log,
        ...request,
        ...connection,
        endpointStyle: provider.endpointStyle,
        apiVersion: provider.apiVersion,
      }),
  };
}

// Strip trailing "/" characters with a single linear scan. The equivalent regex `/\/+$/` is retried
// at every index by `String.replace`, which is O(n^2) on adversarial input such as `"/".repeat(n)+"x"`
// (CodeQL js/polynomial-redos). A codePoint loop is O(n) and behaviourally identical for URL trimming.

export function memoryEmbeddingProviderIdentity(provider: ModelProviderConfig): string {
  return `openai-compatible:${normalizedEndpointFingerprint(provider.baseUrl)}`;
}

function memoryEmbeddingProviderIdentityDigest(provider: ModelProviderConfig): string {
  return createHash("sha256").update(memoryEmbeddingProviderIdentity(provider)).digest("hex");
}

function isQwen3EmbeddingModel(modelId: string): boolean {
  const normalized = modelId.toLocaleLowerCase("en-US");
  return normalized.includes("qwen3") && normalized.includes("embedding");
}

function formatEmbeddingInput(modelId: string, text: string, kind: MemoryEmbeddingKind): string {
  if (kind !== "query" || !isQwen3EmbeddingModel(modelId)) {
    return text;
  }
  return `Instruct: ${QWEN3_MEMORY_QUERY_INSTRUCTION}\nQuery: ${text}`;
}

function toEmbeddingInput(
  provider: string,
  outcome: Extract<OpenAIEmbeddingOutcome, { ok: true }>,
): MemoryEmbeddingInput {
  return {
    provider,
    modelId: outcome.value.modelId,
    ...(outcome.value.modelRevision !== undefined
      ? { modelRevision: outcome.value.modelRevision }
      : {}),
    metric: MEMORY_VECTOR_METRIC,
    vector: outcome.value.vector,
  };
}

// A bound embedder: embeds an arbitrary string against a fixed model/provider, returning a
// vault-ready input or null on any failure. Never throws. `withholds` answers, without a request,
// whether the egress rule keeps a text from this provider, so a batch caller such as the CLI
// backfill can tell a withheld text apart from a failed request.
export interface MemoryEmbedder {
  (
    text: string,
    kind?: MemoryEmbeddingKind,
    signal?: AbortSignal,
  ): Promise<MemoryEmbeddingInput | null>;
  readonly withholds?: (text: string) => boolean;
}

// Graceful degradation is silent by design — every failure below returns `null` and the caller
// keeps its pre-semantic behaviour. That is correct for the product and invisible to an operator
// wondering why memory retrieval stopped finding anything, so each degradation gets one line.
// Field policy: counts, a model id, a hashed provider identity and an error CLASSIFICATION. The
// text being embedded, the vector and the provider's message never appear.
// "No embedding-capable model is configured" is the default install's steady state, not a fault, so
// it stays at debug and is there when an operator asks why memory retrieval finds nothing. A model
// that WAS selected but whose provider is missing is an inconsistent configuration, and warns.
type EmbeddingUnavailableReason =
  | "no-embedding-capable-model"
  | "provider-absent"
  | "egress-refused-secret"
  | "egress-refused-outside-tenant";

function logEmbeddingUnavailable(
  reason: EmbeddingUnavailableReason,
  providerCount: number,
  level: "warn" | "info" | "debug",
): void {
  // A thunk at every level: the debug case must not allocate the event while the threshold is
  // at info, and that is the case an unconfigured install reaches on every capture.
  getServerLogger().log(level, () =>
    activityLogEvent(EMBEDDING_MEMORY_UNAVAILABLE_OPERATION, {}, { reason, providerCount }),
  );
}

// A text the egress rule keeps from this provider is a policy outcome, not a fault, but it is the
// answer to "why did semantic recall not find this memory", so it stays visible at info.
function logEmbeddingEgressRefused(refusal: MemoryEmbeddingEgressRefusal): void {
  const reason = refusal === "secret" ? "egress-refused-secret" : "egress-refused-outside-tenant";
  logEmbeddingUnavailable(reason, 1, "info");
}

export function logMemoryEmbeddingProviderUnavailable(): void {
  logEmbeddingUnavailable("no-embedding-capable-model", 0, "debug");
}

function closedEmbeddingErrorKind(errorKind: string): ActivityLogErrorKind {
  return activityLogErrorKindOr(errorKind, "unknown");
}

function activityEmbeddingModelId(modelId: string): string {
  if (/^[\u0021-\u007e]{1,240}$/u.test(modelId)) return modelId;
  return `model-${createHash("sha256").update(modelId).digest("hex")}`;
}

function logEmbeddingFailed(
  provider: ModelProviderConfig,
  errorKind: string,
  durationMs: number,
  status?: number,
): void {
  getServerLogger().warn(
    activityLogEvent(
      EMBEDDING_MEMORY_FAILED_OPERATION,
      {
        durationMs,
        errorKind: closedEmbeddingErrorKind(errorKind),
        ...(status === undefined ? {} : { status }),
      },
      {
        modelId: activityEmbeddingModelId(provider.modelId),
        providerIdentity: memoryEmbeddingProviderIdentityDigest(provider),
        failureKind: boundedEmbeddingFailureKind(errorKind),
      },
    ),
  );
}

// A vault rejection of a freshly produced vector is swallowed on purpose — the write it belongs to
// already succeeded and must not be undone — but "swallowed" must not mean "invisible". The error
// is reduced to a classification; the vector and the vault's own message never appear.
type EmbeddingStoreRejection = "store-rejected" | "invalidation-failed";

function logEmbeddingStoreRejected(kind: EmbeddingStoreRejection, error: unknown): void {
  const failureKind = boundedEmbeddingFailureKind(errorKindOf(error));
  const envelope = { errorKind: closedEmbeddingErrorKind(failureKind) } as const;
  if (kind === "store-rejected") {
    getServerLogger().warn(
      activityLogEvent(MEMORY_EMBEDDING_STORE_REJECTED_OPERATION, envelope, { failureKind }),
    );
    return;
  }
  getServerLogger().warn(
    activityLogEvent(MEMORY_EMBEDDING_INVALIDATION_FAILED_OPERATION, envelope, { failureKind }),
  );
}

function logEmbeddingSucceeded(
  provider: ModelProviderConfig,
  kind: MemoryEmbeddingKind,
  dimensions: number,
  durationMs: number,
): void {
  getServerLogger().debug(() =>
    activityLogEvent(
      EMBEDDING_MEMORY_SUCCEEDED_OPERATION,
      { durationMs },
      {
        modelId: activityEmbeddingModelId(provider.modelId),
        providerIdentity: memoryEmbeddingProviderIdentityDigest(provider),
        embeddingKind: kind,
        dimensions,
      },
    ),
  );
}

// Builds an embedder from a gateway config, or returns null when no embedding-capable model is
// configured (or its provider is absent). The CLI backfill and the conversation paths both compose
// through this single factory so capability-aware model selection lives in one place.
export function createMemoryEmbedder(
  config: GatewayConfig | undefined,
  requestImpl: (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>,
  log: EmbeddingLogSink = processServerLogSink(),
  policy: CapturePolicyOptions = {},
): MemoryEmbedder | null {
  const providers = configuredEmbeddingProviders(config);
  if (providers.length === 0) {
    logMemoryEmbeddingProviderUnavailable();
    return null;
  }
  const provider = providers[0];
  if (provider === undefined) {
    logEmbeddingUnavailable("provider-absent", providers.length, "warn");
    return null;
  }
  return bindMemoryEmbedder(provider, requestImpl, log, policy);
}

function bindMemoryEmbedder(
  provider: ModelProviderConfig,
  requestImpl: (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>,
  log: EmbeddingLogSink,
  policy: CapturePolicyOptions,
): MemoryEmbedder {
  const adapter = buildAdapter(provider, requestImpl, log);
  // NOT `async`: an async arrow that merely returns an inner promise adopts it, adding two
  // microtask ticks before the caller observes the result. Chat streaming interleaves cancellation
  // with this exact resolution, and those two ticks moved a cancelled turn from "retryable" to
  // "in-progress" (chat-stream-handlers: cancellation during memory preparation).
  const embed = (
    text: string,
    kind: MemoryEmbeddingKind = "document",
    signal?: AbortSignal,
  ): Promise<MemoryEmbeddingInput | null> =>
    requestMemoryEmbedding(adapter, provider, policy, text, kind, signal);
  return Object.assign(embed, {
    withholds: (text: string): boolean =>
      memoryEmbeddingEgressRefusal(text, provider.baseUrl, policy) !== null,
  });
}

export function bindMemoryQueryEmbedding(
  deps: UiHandlerDeps,
  provider: ModelProviderConfig,
  queryText: string,
): (signal?: AbortSignal) => Promise<MemoryEmbeddingInput | null> {
  const embed = bindMemoryEmbedder(
    provider,
    requestEmbeddingImpl(deps),
    deps.activityLog ?? processServerLogSink(),
    memoryCapturePolicyForDeps(deps),
  );
  return (signal) => embed(queryText, "query", signal);
}

// Split out of the factory so the request path stays inside the function-length bar once the three
// outcomes (refused, failed, succeeded) each carry a line.
// Every memory embedding, document or query, passes the one egress rule here, right before its
// request leaves Keiko (memory-embedding-egress.ts).
async function requestMemoryEmbedding(
  adapter: OpenAIEmbeddingAdapter,
  provider: ModelProviderConfig,
  policy: CapturePolicyOptions,
  text: string,
  kind: MemoryEmbeddingKind,
  signal?: AbortSignal,
): Promise<MemoryEmbeddingInput | null> {
  if (text.length === 0) return null;
  const refusal = memoryEmbeddingEgressRefusal(text, provider.baseUrl, policy);
  if (refusal !== null) {
    logEmbeddingEgressRefused(refusal);
    return null;
  }
  const elapsed = startLogTimer();
  try {
    const outcome = await adapter.request({
      endpoint: provider.baseUrl,
      apiKey: provider.apiKey,
      modelId: provider.modelId,
      input: formatEmbeddingInput(provider.modelId, text, kind),
      ...(signal === undefined ? {} : { signal }),
      ...(provider.egress !== undefined ? { egress: provider.egress } : {}),
    });
    if (outcome.ok) {
      const input = toEmbeddingInput(memoryEmbeddingProviderIdentity(provider), outcome);
      logEmbeddingSucceeded(provider, kind, input.vector.length, elapsed());
      return input;
    }
    logEmbeddingFailed(provider, outcome.kind, elapsed(), outcome.status);
  } catch (error) {
    // Model/transport boundary: a failed primary embedding provider disables this embedding pass.
    logEmbeddingFailed(provider, errorKindOf(error), elapsed());
  }
  return null;
}

// Embeds `text` against the configured embedding model. Returns null when no embedding-capable
// model is configured, when the matching provider is absent, or on any request failure. The whole
// IO body is guarded so this NEVER throws into the capture/retrieval path.
export async function embedMemoryText(
  deps: UiHandlerDeps,
  text: string,
  kind: MemoryEmbeddingKind = "document",
  signal?: AbortSignal,
): Promise<MemoryEmbeddingInput | null> {
  if (!memoryEffectivelyEnabled(deps)) return null;
  const embedder = createMemoryEmbedder(
    currentGatewayConfig(deps),
    requestEmbeddingImpl(deps),
    deps.activityLog ?? processServerLogSink(),
    memoryCapturePolicyForDeps(deps),
  );
  if (embedder === null) return null;
  const embedding = await embedder(text, kind, signal);
  return memoryEffectivelyEnabled(deps) ? embedding : null;
}

// Best-effort embed-on-capture. Stores the vector only while its captured body is still current.
// A null embedding (no model / failure) is a no-op; a vault rejection (e.g. dimension/contract
// guard) is swallowed so a malformed vector can never break the capture that already succeeded.
function mayEmbedMemoryBody(vault: MemoryVaultStore, memoryId: MemoryId, text: string): boolean {
  try {
    const record = vault.getMemory(memoryId);
    return record?.body === text && record.provenance.sensitivity === "public";
  } catch (error) {
    logEmbeddingStoreRejected("invalidation-failed", error);
    return false;
  }
}

export async function embedAndStoreMemory(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  memoryId: MemoryId,
  text: string,
): Promise<void> {
  if (!mayEmbedMemoryBody(vault, memoryId, text)) return;
  const input = await embedMemoryText(deps, text, "document");
  if (input === null) return;
  try {
    replaceCurrentEmbedding(vault, memoryId, text, input);
  } catch (error) {
    // gateEmbeddingInput / storage rejection — capture already succeeded; drop the embedding.
    logEmbeddingStoreRejected("store-rejected", error);
  }
}

// Remove the obsolete vector before awaiting the provider, then bind replacement to the body that
// produced it. Metadata-only edits may keep the result; a changed/deleted body skips it. Failure
// never performs a late unconditional delete that could remove another edit's valid vector.
export async function refreshMemoryEmbeddingAfterBodyEdit(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  memoryId: MemoryId,
  text: string,
): Promise<void> {
  try {
    if (!vault.replaceEmbeddingForMemoryBody(memoryId, text, null)) {
      logEmbeddingRefreshSkipped();
      return;
    }
  } catch (error) {
    // A successful replacement can still recover from a failed initial invalidation.
    logEmbeddingStoreRejected("invalidation-failed", error);
  }
  if (!mayEmbedMemoryBody(vault, memoryId, text)) return;
  const input = await embedMemoryText(deps, text, "document");
  if (input === null) {
    logUnavailableEditedEmbedding(vault, memoryId, text);
    return;
  }
  try {
    replaceCurrentEmbedding(vault, memoryId, text, input);
  } catch (error) {
    logEmbeddingStoreRejected("store-rejected", error);
    logEmbeddingInvalidated("store-rejected");
  }
}

function replaceCurrentEmbedding(
  vault: MemoryVaultStore,
  memoryId: MemoryId,
  text: string,
  input: MemoryEmbeddingInput,
): void {
  if (
    !mayEmbedMemoryBody(vault, memoryId, text) ||
    !vault.replaceEmbeddingForMemoryBody(memoryId, text, input)
  ) {
    logEmbeddingRefreshSkipped();
  }
}

function logEmbeddingInvalidated(reason: "no-embedding" | "store-rejected"): void {
  getServerLogger().warn(activityLogEvent(MEMORY_EMBEDDING_INVALIDATED_OPERATION, {}, { reason }));
}

function logUnavailableEditedEmbedding(
  vault: MemoryVaultStore,
  memoryId: MemoryId,
  text: string,
): void {
  try {
    if (vault.getMemory(memoryId)?.body !== text) logEmbeddingRefreshSkipped();
    else if (vault.getEmbedding(memoryId) === undefined) logEmbeddingInvalidated("no-embedding");
  } catch (error) {
    logEmbeddingStoreRejected("invalidation-failed", error);
  }
}

function logEmbeddingRefreshSkipped(): void {
  getServerLogger().info(
    activityLogEvent(
      MEMORY_EMBEDDING_REFRESH_SKIPPED_OPERATION,
      {},
      { reason: "body-changed-or-missing" },
    ),
  );
}

// Pure cosine similarity in [0,1]. Returns 0 when the vectors differ in length or either has zero
// magnitude, and clamps a negative cosine to 0 so the ranker only ever sees a non-negative signal
// (mirrors Local Knowledge's cosine metric semantics).
export { cosineSimilarity } from "@oscharko-dev/keiko-memory-retrieval";

// ─── Semantic novelty gate at capture (#204, O-F1) ──────────────────────────────
// Lexical Jaccard dedup at capture misses semantic restatements ("I use Postgres" vs "my database is
// PostgreSQL"). This catches them BEFORE a second copy is stored: embed the candidate once, compare
// to the in-scope stored vectors, and if it is NEAR-IDENTICAL to an existing memory, reinforce that
// canonical memory instead of duplicating it.
//
// SAFETY: the default threshold is deliberately HIGH and the gate is applied ONLY to the low-stakes
// salience firehose — NOT to explicit user instructions. A pure cosine signal cannot tell a
// paraphrase ("uses PostgreSQL") from a value-change ("region is eu-central-1" vs "us-east-1"), so a
// lower threshold could merge a contradicting update. Model-specific cosine geometry can be
// calibrated through KEIKO_MEMORY_EMBEDDING_CALIBRATION; without calibration only near-verbatim
// restatements merge. Merging reinforces the canonical rather than deleting, so even a false merge
// loses no stored fact. Graceful: with no embedder the candidate embedding is null and the gate is
// inert (prior lexical-only behaviour, byte-for-byte).

export const SEMANTIC_DEDUP_COSINE_THRESHOLD = 0.95;
export const RELATED_LINK_COSINE_THRESHOLD = 0.82;

export interface MemoryEmbeddingCalibration {
  readonly semanticDedupThreshold?: number;
  readonly relatedLinkThreshold?: number;
  readonly mmrLambda?: number;
  // The lowest question-to-memory cosine at which recall admits a memory that shares no
  // informative word with the question (retrieval's default is 0.3).
  readonly semanticMinScore?: number;
}

// Built-in semantic floor of the one embedding model that was measured, Qwen3-Embedding-8B embedded
// in the product's own format (the question with the query instruction, the memory raw). The
// retrieval default of 0.3 lies inside the range of unrelated memories for it, so unrelated memories
// reached the model. Measurement of 2026-11-19 (qwen3-embedding-8b; 54 probes of the lab's seeded
// scenarios, 34 of them with a needed memory): the 43 memories an answer needs score 0.461 at the
// lowest, 0.569 at the tenth percentile and 0.712 at the median; on the 21 probes whose store holds
// 60 to 560 unrelated memories, the highest unrelated memory per probe has a median of 0.312 and a
// maximum of 0.410. Replaying the production retrieval over 53 probes at the chat's limit supplied
// 14 unrelated memories at floor 0.30, 4 at 0.40 and none at 0.42, and the needed memory on 32 of 34
// probes at each of these floors; with a higher limit the needed memory at 0.461 is lost from 0.48
// on. Losing a needed memory is the worse error, so the floor sits at the low end of that gap, 0.061
// below the lowest needed memory; four unrelated memories of one probe (0.404 to 0.410) still pass.
// The unrelated memories of the measurement are pseudo-word filler, both margins are in-sample on
// one model, and the value is a starting point an operator overrides through
// KEIKO_MEMORY_EMBEDDING_CALIBRATION. The 0.6B and 4B sizes are unmeasured and keep the default.
export const QWEN3_EMBEDDING_8B_SEMANTIC_MIN_SCORE = 0.4;

interface EmbeddingCalibrationIdentity {
  readonly provider: string;
  readonly modelId: string;
  readonly modelRevision?: string;
}

function isUnit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function parseCalibrationEntry(value: unknown): MemoryEmbeddingCalibration | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: {
    semanticDedupThreshold?: number;
    relatedLinkThreshold?: number;
    mmrLambda?: number;
    semanticMinScore?: number;
  } = {};
  if (isUnit(raw.semanticDedupThreshold)) out.semanticDedupThreshold = raw.semanticDedupThreshold;
  if (isUnit(raw.relatedLinkThreshold)) out.relatedLinkThreshold = raw.relatedLinkThreshold;
  if (isUnit(raw.mmrLambda)) out.mmrLambda = raw.mmrLambda;
  if (isUnit(raw.semanticMinScore)) out.semanticMinScore = raw.semanticMinScore;
  return Object.keys(out).length === 0 ? undefined : out;
}

function calibrationKeys(identity: EmbeddingCalibrationIdentity): readonly string[] {
  const revision = identity.modelRevision;
  return [
    ...(revision !== undefined ? [`${identity.provider}/${identity.modelId}@${revision}`] : []),
    `${identity.provider}/${identity.modelId}`,
    ...(revision !== undefined ? [`${identity.modelId}@${revision}`] : []),
    identity.modelId,
  ];
}

// The model the built-in floor was measured on: the Qwen3 embedding family (the one that selects
// the query instruction) at the 8B size, named by the configured provider model id. "8b" must
// stand alone: neither a longer number ("18b", "0.8b") nor a longer word ("8bit") names that size.
function isQwen3Embedding8bModel(modelId: string): boolean {
  return (
    isQwen3EmbeddingModel(modelId) &&
    /(?<![a-z0-9.])8b(?![a-z0-9])/u.test(modelId.toLocaleLowerCase("en-US"))
  );
}

// The semantic floor of an embedding. The built-in follows the CONFIGURED provider model id, the
// same signal that selects the query instruction, so it applies only to a geometry that was
// measured; the operator's entry, looked up on the response identity, wins when it names a floor.
// Undefined when neither applies: retrieval's default then stands.
export function memorySemanticFloorFor(
  env: Readonly<Record<string, string | undefined>>,
  configuredModelId: string,
  identity: EmbeddingCalibrationIdentity,
): number | undefined {
  return (
    memoryEmbeddingCalibrationFor(env, identity).semanticMinScore ??
    (isQwen3Embedding8bModel(configuredModelId) ? QWEN3_EMBEDDING_8B_SEMANTIC_MIN_SCORE : undefined)
  );
}

// The operator's calibration entry for an embedding identity, or {} when none applies.
export function memoryEmbeddingCalibrationFor(
  env: Readonly<Record<string, string | undefined>>,
  identity: EmbeddingCalibrationIdentity,
): MemoryEmbeddingCalibration {
  const raw = env.KEIKO_MEMORY_EMBEDDING_CALIBRATION;
  if (raw === undefined || raw.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const table = parsed as Record<string, unknown>;
  // Each field resolves on its own, in key-priority order: a more specific entry that names only a
  // floor must not hide the thresholds a broader entry names for the same model.
  let merged: MemoryEmbeddingCalibration = {};
  for (const key of [...calibrationKeys(identity)].reverse()) {
    const entry = parseCalibrationEntry(table[key]);
    if (entry !== undefined) merged = { ...merged, ...entry };
  }
  return merged;
}

// Pure: the id of the nearest in-scope memory whose cosine to the candidate is at/above the
// threshold, or null (no candidate embedding, no neighbours, or none similar enough). First-max wins
// on ties so the result is deterministic for a fixed neighbour iteration order.
export function findSemanticDuplicate(
  candidate: MemoryEmbeddingInput | null,
  neighbors: ReadonlyMap<MemoryId, MemoryEmbeddingRow>,
  threshold: number = SEMANTIC_DEDUP_COSINE_THRESHOLD,
): MemoryId | null {
  if (candidate === null) return null;
  let bestId: MemoryId | null = null;
  let bestSim = -1;
  for (const [id, row] of neighbors) {
    if (!embeddingIdentitiesCompatible(candidate, row)) continue;
    const sim = cosineSimilarity(candidate.vector, row.vector);
    if (sim > bestSim) {
      bestSim = sim;
      bestId = id;
    }
  }
  return bestSim >= threshold ? bestId : null;
}

// ─── Semantic auto-linking at capture (#204, O-P4) ──────────────────────────────
// A-MEM (2502.12110) self-organises memory by LINKING a new note to its semantic neighbours at
// write time, so associative recall has structure to traverse immediately. Memoria Viva already
// runs graph-proximity recall live (the ranker's `graph` subscore), but until now the only edges
// were supersedes/correction links and the batch consolidation pass — a fresh capture had no
// associations. This forms them deterministically from the SAME embedding used for the novelty
// gate: a novel capture is linked to its nearest in-scope neighbours that fall in a "related" band
// (similar enough to associate, below the dedup threshold so they are not the same fact). No model
// call, no non-determinism — a pure cosine band over vectors already in hand.

// Lower bound of the related band. Above this two memory bodies are topically associated; below it
// the link would be noise. Conservative default; model/provider-specific cosine bands can be
// configured through KEIKO_MEMORY_EMBEDDING_CALIBRATION before auto-linking is enabled.

// At most this many associations per capture, so the graph stays sparse and traversal stays cheap.
export const MAX_AUTO_LINKS = 3;

// Pure: the in-scope neighbours whose cosine to the candidate falls in the band [lower, upper) —
// associated but not a duplicate — ranked by similarity desc (id asc tiebreak) and capped at
// maxLinks. Empty for a null candidate or when nothing lands in the band. Deterministic for a fixed
// neighbour set.
export function findRelatedNeighbors(
  candidate: MemoryEmbeddingInput | null,
  neighbors: ReadonlyMap<MemoryId, MemoryEmbeddingRow>,
  lower: number = RELATED_LINK_COSINE_THRESHOLD,
  upper: number = SEMANTIC_DEDUP_COSINE_THRESHOLD,
  maxLinks: number = MAX_AUTO_LINKS,
): readonly MemoryId[] {
  if (candidate === null) return [];
  const scored: { readonly id: MemoryId; readonly similarity: number }[] = [];
  for (const [id, row] of neighbors) {
    if (!embeddingIdentitiesCompatible(candidate, row)) continue;
    const similarity = cosineSimilarity(candidate.vector, row.vector);
    if (similarity >= lower && similarity < upper) scored.push({ id, similarity });
  }
  scored.sort((a, b) =>
    a.similarity !== b.similarity ? b.similarity - a.similarity : a.id.localeCompare(b.id),
  );
  return scored.slice(0, maxLinks).map((n) => n.id);
}

function embeddingIdentitiesCompatible(
  candidate: MemoryEmbeddingInput,
  row: MemoryEmbeddingRow,
): boolean {
  return assertCompatibleEmbeddingIdentity(rowIdentity(row), inputIdentity(candidate)).ok;
}

// Opt-in (KEIKO_MEMORY_AUTO_LINK=1, default off => byte-identical: no edges, no behaviour change).
// Best-effort: a rejected edge insert must never break the capture that already succeeded.
function autoLinkRelatedMemories(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  fromId: MemoryId,
  embedding: MemoryEmbeddingInput,
  neighbors: ReadonlyMap<MemoryId, MemoryEmbeddingRow>,
  calibration: MemoryEmbeddingCalibration,
): void {
  if (deps.env.KEIKO_MEMORY_AUTO_LINK !== "1") return;
  const relatedIds = findRelatedNeighbors(
    embedding,
    neighbors,
    calibration.relatedLinkThreshold ?? RELATED_LINK_COSINE_THRESHOLD,
    calibration.semanticDedupThreshold ?? SEMANTIC_DEDUP_COSINE_THRESHOLD,
  );
  if (relatedIds.length === 0) return;
  const nowMs = Date.now();
  for (const toId of relatedIds) {
    try {
      vault.insertEdge({
        id: randomUUID() as MemoryEdgeId,
        schemaVersion: "1",
        fromMemoryId: fromId,
        toMemoryId: toId,
        kind: "related",
        createdAt: nowMs,
        provenanceSummary: "semantic auto-link",
      });
    } catch {
      // Validator / storage rejection — association enrichment is best-effort, never fatal.
    }
  }
}

// Bounds the neighbour set so the cosine sweep stays cheap on a large vault (mirrors the lexical
// dedup corpus bound). Scope-local list preserves cross-scope isolation.
const MAX_DEDUP_NEIGHBORS = 200;

// A fresh accepted fact stands on its own even if the same wording was held in an earlier turn.
function duplicateStatusesFor(record: MemoryRecord): readonly MemoryStatus[] {
  return record.status === "accepted" ? ["accepted"] : ["accepted", "proposed"];
}

function gatherScopeEmbeddings(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  candidate: MemoryEmbeddingInput | null,
): ReadonlyMap<MemoryId, MemoryEmbeddingRow> {
  if (candidate === null) return new Map();
  const ids = vault
    .listMemoryMetadataByScope(record.scope, {
      status: duplicateStatusesFor(record),
      limit: MAX_DEDUP_NEIGHBORS,
    })
    .map(({ id }) => id);
  return ids.length === 0 ? new Map() : vault.getEmbeddings(ids);
}

// The same body stored live in the scope, found by the vault's fingerprint index: the neighbour set
// above holds only the newest rows, so an exact repeat of an older fact would otherwise be stored a
// second time. Needs no embedding. The fingerprint ignores every character but letters and digits,
// so a hit counts only when the wording also agrees apart from case, spacing and closing marks
// ("C++" is not "C#"). The fact a candidate replaces is never its duplicate.
function exactLiveDuplicate(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  replaces: MemoryId | undefined,
): MemoryId | null {
  const wording = sameWordingKey(record.body);
  for (let offset = 0; ; offset += EXACT_BODY_PAGE_ROWS) {
    const page = vault.listMemoryMetadataByBody(record.scope, record.body, {
      status: duplicateStatusesFor(record),
      limit: EXACT_BODY_PAGE_ROWS,
      offset,
    });
    for (const { id } of page) {
      if (id === replaces) continue;
      const existing = vault.getMemory(id);
      if (existing !== undefined && sameWordingKey(existing.body) === wording) return id;
    }
    if (page.length < EXACT_BODY_PAGE_ROWS) return null;
  }
}

// Live rows that share one fingerprint (wordings that differ only in symbols) are read page by page
// until none remain, so a repeat of an older one is never missed behind newer variants.
const EXACT_BODY_PAGE_ROWS = 8;

const CLOSING_MARKS = new Set([".", "!", "?", ";", ":", ",", "…"]);

function sameWordingKey(body: string): string {
  const words = body.normalize("NFKC").toLocaleLowerCase("und").split(/\s/u).filter(Boolean);
  let key = words.join(" ");
  while (key.length > 0 && CLOSING_MARKS.has(key.at(-1) ?? "")) key = key.slice(0, -1).trimEnd();
  return key;
}

interface SemanticNeighbourhood {
  readonly embedding: MemoryEmbeddingInput | null;
  readonly neighbors: ReturnType<typeof gatherScopeEmbeddings>;
  readonly dedupThreshold: number;
}

// The exact repeat first, whatever its age; otherwise the nearest neighbour above the threshold.
function nearestDuplicate(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  near: SemanticNeighbourhood,
  replaces: MemoryId | undefined,
): MemoryId | null {
  return (
    exactLiveDuplicate(vault, record, replaces) ??
    findSemanticDuplicate(near.embedding, near.neighbors, near.dedupThreshold)
  );
}

// Three genuinely different endings, kept as a discriminated union so a caller cannot mistake one
// for another. The previous shape returned `{ inserted: null, mergedInto: null }` for a SUPPRESSED
// candidate and `{ inserted: null, mergedInto: id }` for a MERGED one; every caller discriminated on
// `inserted` alone, so a refusal was tallied and reported as "the canonical was reinforced" — a
// statement that was simply false, and one that also skipped the refusal's audit event.
export type NoveltyInsertOutcome =
  | { readonly kind: "inserted"; readonly record: MemoryRecord }
  // The candidate is a semantic near-duplicate of a live in-scope memory. The learning callback
  // determines whether the source can reinforce that memory.
  | { readonly kind: "merged"; readonly mergedInto: MemoryId }
  // The local human already refused this fact (forgot or rejected it) and the candidate is a
  // PARAPHRASE of it: nothing was stored and nothing was reinforced.
  | { readonly kind: "suppressed"; readonly reason: MemoryCaptureSuppressionReason }
  | { readonly kind: "disabled"; readonly reason: MemoryCaptureDisabledReason }
  // The fact the candidate restates is no longer the live one the turn saw: nothing was stored.
  | { readonly kind: "stale" };

export interface NoveltyInsertOptions {
  readonly signal?: AbortSignal;
  // The person's own statement: a forget tombstone an unattended pass left does not refuse it.
  readonly explicitStatement?: boolean;
  // The fact this candidate replaces: it is no duplicate of what it replaces.
  readonly replaces?: MemoryId;
  // How the record is stored. Defaults to a plain insert.
  readonly insert?: (record: MemoryRecord) => MemoryRecord;
  // A refusal by the person that may have arrived while the embedding was computed. Checked after
  // the last wait, immediately before anything is merged or stored.
  readonly refusedSinceStart?: (record: MemoryRecord) => MemoryCaptureSuppressionReason | null;
  // Whether the fact this candidate restates has changed or left the live set since the turn saw
  // it. Checked with the refusal, immediately before anything is stored: then nothing is stored.
  readonly restatedGone?: () => boolean;
  // Learning turns can retry after the vault commits, so their confirmation is replay-safe.
  readonly confirmDuplicate?: (id: MemoryId) => void;
  // Replaces the semantic duplicate when the person now gives the fact another end date. Returns
  // undefined when that duplicate may not be replaced, and the candidate then only confirms it.
  readonly replaceDuplicate?: (
    record: MemoryRecord,
    duplicateOf: MemoryId,
  ) => MemoryRecord | undefined;
}

// The person repeated a known fact with another end date than it has: a repeat that changes when the
// fact stops holding is a change, not a confirmation (#4212).
function endsDifferently(existing: MemoryRecord | undefined, record: MemoryRecord): boolean {
  const end = record.validity.validUntil;
  return end !== undefined && existing !== undefined && existing.validity.validUntil !== end;
}

function replacedDuplicate(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  duplicateOf: MemoryId,
  options: NoveltyInsertOptions,
): MemoryRecord | undefined {
  if (options.replaceDuplicate === undefined) return undefined;
  if (!endsDifferently(vault.getMemory(duplicateOf), record)) return undefined;
  return options.replaceDuplicate(record, duplicateOf);
}

// A semantic near-duplicate that states a changed value or the opposite preference is a new fact,
// however close the two vectors lie.
function confirmedDuplicate(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  duplicateOf: MemoryId | null,
  replaces: MemoryId | undefined,
): MemoryId | null {
  if (duplicateOf === null || duplicateOf === replaces) return null;
  const existing = vault.getMemory(duplicateOf);
  return existing !== undefined && !statesOneFact(existing.body, record.body) ? null : duplicateOf;
}

// Sealed vectors of the memories the local human has refused in this scope: forget tombstones
// (deletion-grade, GEN-AI-MEMORY-003 / RB-4) plus records the operator rejected in the review queue.
// Both are governed refusals, so both must survive a paraphrase — an exact body_hash match is
// already handled upstream by `exactCaptureSuppressionReason` (memory-suppression.ts); this catches
// the cosine-similar re-derivation whose normalized body differs.
function rejectedScopeEmbeddings(
  vault: MemoryVaultStore,
  scope: MemoryRecord["scope"],
): readonly MemoryEmbeddingRow[] {
  const ids = vault
    .listMemoryMetadataByScope(scope, {
      status: ["rejected"],
      limit: MAX_DEDUP_NEIGHBORS,
      includeExpired: true,
    })
    .map((record) => record.id);
  if (ids.length === 0) return [];
  return [...vault.getEmbeddings(ids).values()];
}

function refusalMatchesCandidate(
  vault: MemoryVaultStore,
  scope: MemoryRecord["scope"],
  candidate: MemoryEmbeddingInput,
  threshold: number,
  reason: MemoryCaptureSuppressionReason,
  explicitStatement: boolean,
): boolean {
  if (reason === FORGOTTEN_MEMORY_SUPPRESSION_REASON) {
    return vault.hasSemanticallySimilarForgetTombstone(scope, candidate, threshold, {
      personOnly: explicitStatement,
    });
  }
  return rejectedScopeEmbeddings(vault, scope).some(
    (row) =>
      embeddingIdentitiesCompatible(candidate, row) &&
      cosineSimilarity(candidate.vector, row.vector) >= threshold,
  );
}

// Pure over the vault reads: returns the refusal reason iff some refused vector in scope is at/above
// threshold. A null candidate (no embedder configured) never suppresses — graceful degradation
// matches the rest of this module.
function semanticSuppressionReason(
  vault: MemoryVaultStore,
  scope: MemoryRecord["scope"],
  candidate: MemoryEmbeddingInput | null,
  threshold: number,
  explicitStatement: boolean,
): MemoryCaptureSuppressionReason | null {
  if (candidate === null) return null;
  for (const reason of SEMANTIC_SUPPRESSION_REASONS) {
    if (refusalMatchesCandidate(vault, scope, candidate, threshold, reason, explicitStatement)) {
      return reason;
    }
  }
  return null;
}

const SEMANTIC_SUPPRESSION_REASONS: readonly MemoryCaptureSuppressionReason[] = [
  FORGOTTEN_MEMORY_SUPPRESSION_REASON,
  REJECTED_MEMORY_SUPPRESSION_REASON,
];

// Insert a freshly-built salience capture record UNLESS it is a semantic near-duplicate of an
// existing in-scope memory (reinforce the canonical instead) or a semantic paraphrase of a memory
// the user already forgot (suppress it entirely — RB-4). Embeds the body exactly ONCE (reused for
// the forget check, the novelty check, and storage), so this replaces — not adds to — the prior
// best-effort embed-on-capture call. Never throws past the vault's own guards; a null embedding
// degrades to a plain insert.
// The gate's three outcomes are indistinguishable from outside: two of them store nothing, and a
// suppression in particular is a governed refusal the operator must be able to account for. One
// line per decision, carrying the scope KIND (never the scoping id), whether an embedding was
// available at all, the threshold that was applied and the neighbour count it was applied over.
type NoveltyDecisionEvidence =
  | {
      readonly outcome: "suppressed";
      readonly reason: MemoryCaptureSuppressionReason;
      readonly dedupThreshold: number;
    }
  | {
      readonly outcome: "inserted" | "merged";
      readonly dedupThreshold: number;
      readonly neighborCount: number;
    };

function logNoveltyDecision(
  scopeKind: MemoryRecord["scope"]["kind"],
  embedded: boolean,
  evidence: NoveltyDecisionEvidence,
): void {
  getServerLogger().info(
    activityLogEvent(
      MEMORY_CAPTURE_NOVELTY_GATE_OPERATION,
      {},
      { scopeKind, embedded, ...evidence },
    ),
  );
}

// The person's refusal since the capture started comes first, then a paraphrase of a fact they
// already forgot or rejected.
function noveltySuppression(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  embedding: MemoryEmbeddingInput | null,
  dedupThreshold: number,
  options: NoveltyInsertOptions,
): MemoryCaptureSuppressionReason | null {
  return (
    options.refusedSinceStart?.(record) ??
    semanticSuppressionReason(
      vault,
      record.scope,
      embedding,
      dedupThreshold,
      options.explicitStatement === true,
    )
  );
}

// What stops a candidate after the last wait and before anything is stored: the person's refusal,
// then a restated fact that is no longer the live one the turn saw.
function blockedBeforeStore(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  gate: { readonly embedding: MemoryEmbeddingInput | null; readonly dedupThreshold: number },
  options: NoveltyInsertOptions,
): NoveltyInsertOutcome | null {
  const { embedding, dedupThreshold } = gate;
  const suppression = noveltySuppression(vault, record, embedding, dedupThreshold, options);
  if (suppression !== null) {
    logNoveltyDecision(record.scope.kind, embedding !== null, {
      outcome: "suppressed",
      reason: suppression,
      dedupThreshold,
    });
    return { kind: "suppressed", reason: suppression };
  }
  return options.restatedGone?.() === true ? { kind: "stale" } : null;
}

type DuplicateSettlement =
  | { readonly kind: "none" }
  | { readonly kind: "merged"; readonly mergedInto: MemoryId }
  | { readonly kind: "replaced"; readonly record: MemoryRecord };

// A semantic duplicate merges, or replaces the existing memory when the end date changes.
function settleDuplicate(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  duplicateOf: MemoryId | null,
  options: NoveltyInsertOptions,
): DuplicateSettlement {
  if (duplicateOf === null) return { kind: "none" };
  const replaced = replacedDuplicate(vault, record, duplicateOf, options);
  if (replaced !== undefined) return { kind: "replaced", record: replaced };
  if (options.confirmDuplicate === undefined) {
    vault.recordAccess([duplicateOf], Date.now(), record.provenance.sourceConversationId);
  } else {
    options.confirmDuplicate(duplicateOf);
  }
  return { kind: "merged", mergedInto: duplicateOf };
}

function storeCandidate(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  options: NoveltyInsertOptions,
): MemoryRecord {
  return options.insert?.(record) ?? vault.insertMemory(record);
}

function assertCaptureNotCancelled(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

export async function insertSalienceMemoryWithNoveltyGate(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  record: MemoryRecord,
  options: NoveltyInsertOptions = {},
): Promise<NoveltyInsertOutcome> {
  assertCaptureNotCancelled(options.signal);
  const embedding = await embedMemoryText(deps, record.body, "document", options.signal);
  // A late provider response cannot write after the person's next Chat turn has started.
  assertCaptureNotCancelled(options.signal);
  // The embedding can settle after Memory is switched off. Every Vault write below is synchronous.
  const disabled = memoryCaptureDisabledReason(deps);
  if (disabled !== undefined) return { kind: "disabled", reason: disabled };
  const embedded = embedding !== null;
  const scopeKind = record.scope.kind;
  const calibration = embedding === null ? {} : memoryEmbeddingCalibrationFor(deps.env, embedding);
  const dedupThreshold = calibration.semanticDedupThreshold ?? SEMANTIC_DEDUP_COSINE_THRESHOLD;
  const blocked = blockedBeforeStore(vault, record, { embedding, dedupThreshold }, options);
  if (blocked !== null) return blocked;
  const neighbors = gatherScopeEmbeddings(vault, record, embedding);
  const neighborCount = neighbors.size;
  const duplicateOf = confirmedDuplicate(
    vault,
    record,
    nearestDuplicate(vault, record, { embedding, neighbors, dedupThreshold }, options.replaces),
    options.replaces,
  );
  const settled = settleDuplicate(vault, record, duplicateOf, options);
  if (settled.kind === "merged") {
    logNoveltyDecision(scopeKind, embedded, { outcome: "merged", dedupThreshold, neighborCount });
    return settled;
  }
  const inserted =
    settled.kind === "replaced" ? settled.record : storeCandidate(vault, record, options);
  logNoveltyDecision(scopeKind, embedded, {
    outcome: "inserted",
    dedupThreshold,
    neighborCount,
  });
  storeEmbeddingAndLinks(deps, vault, inserted.id, embedding, neighbors, calibration);
  return { kind: "inserted", record: inserted };
}

function storeEmbeddingAndLinks(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  id: MemoryRecord["id"],
  embedding: MemoryEmbeddingInput | null,
  neighbors: ReturnType<typeof gatherScopeEmbeddings>,
  calibration: MemoryEmbeddingCalibration,
): void {
  if (embedding === null) return;
  try {
    vault.upsertEmbedding(id, embedding);
  } catch (error) {
    // gateEmbeddingInput / storage rejection — capture already succeeded; drop the embedding.
    logEmbeddingStoreRejected("store-rejected", error);
  }
  // A-MEM-style associative linking (#204, O-P4). Reuses the neighbour set already fetched for the
  // novelty gate — no extra IO. Opt-in (default off => no edges, byte-identical).
  autoLinkRelatedMemories(deps, vault, id, embedding, neighbors, calibration);
}

const EMBEDDING_FAILURE_KIND = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;

function boundedEmbeddingFailureKind(errorKind: string): string {
  return EMBEDDING_FAILURE_KIND.test(errorKind) ? errorKind : "unknown";
}
