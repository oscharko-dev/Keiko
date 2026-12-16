import {
  memoryInputEmbeddingIdentity as inputIdentity,
  memoryStoredEmbeddingIdentity as rowIdentity,
} from "./memory-embedding-identity.js";
// Shared conversation-retrieval signal builder (#204, O-F4).
//
// Both conversation retrieval surfaces — the desktop chat path (chat-handlers) and the BFF
// /api/memory/context route (memory-conv-handlers) — need the same two model/usage-derived ranking
// signals on top of the pure lexical ranker:
//   - semanticById: per-memory cosine of the query embedding to each candidate's stored vector
//     (embedding-based recall), gated by the secondary-model egress check.
//   - strengthById: per-memory reinforcement strength from the vault's access counters (O-P1).
// Previously only the chat path built them; the BFF route silently ran lexical-only. Centralising
// them here keeps the two surfaces from drifting (the same class of duplication C3 guards for
// suppression) and gives any future consumer of the route the stronger embedding signal by default.
//
// Policy-aware but content-free in diagnostics: the caller builds a gate from local policy/provider
// locality, then this module degrades without echoing queries or memory bodies. Graceful: no
// embedding model => semanticById undefined (lexical fallback); empty access history => strengthById
// empty (the ranker zeroes its weight).

import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";

import type { MemoryId, MemoryScope } from "@oscharko-dev/keiko-contracts/memory";
import type {
  EmbeddingModelIdentity,
  VectorIndexDiagnostics,
  VectorIndexPort,
  VectorIndexResult,
} from "@oscharko-dev/keiko-contracts";
import {
  embeddingIdentityKey,
  isValidVectorIndexQuery,
} from "@oscharko-dev/keiko-contracts/runtime/vector-index-port";
import {
  searchUsearchAnnIndex,
  type UsearchVectorEntry,
} from "@oscharko-dev/keiko-local-knowledge";
import { assertCompatibleEmbeddingIdentity } from "@oscharko-dev/keiko-model-gateway";
import {
  buildStrengthById,
  DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
  DEFAULT_SEMANTIC_MIN_SCORE,
  DEFAULT_STALE_CONFIDENCE_THRESHOLD,
  retrieveMemoryContext,
  type MemoryQueryPort,
  type MemoryRetrievalRequest,
  type MemoryRetrievalResult,
  type RankingFusionMode,
} from "@oscharko-dev/keiko-memory-retrieval";
import type {
  MemoryEmbeddingInput,
  MemoryEmbeddingRow,
  MemoryMetadata,
  MemoryVaultStore,
} from "@oscharko-dev/keiko-memory-vault";
import {
  memoryTextEgressRejectionReason,
  type CapturePolicyOptions,
  type RejectionReason,
} from "@oscharko-dev/keiko-memory-capture";

import { currentGatewayConfig, type UiHandlerDeps } from "./deps.js";
import { statesOneFact } from "./memory-same-fact.js";
import { emitServerDiagnostic } from "./diagnostics-log.js";
import { configuredEmbeddingProviders } from "./local-knowledge-handlers.js";
import {
  bindMemoryQueryEmbedding,
  logMemoryEmbeddingProviderUnavailable,
  memoryEmbeddingCalibrationFor,
  memorySemanticFloorFor,
  memoryEmbeddingProviderIdentity,
} from "./memory-embedding.js";

export type SemanticRetrievalGateReason =
  | "allowed"
  | "blocked-by-policy"
  | "no-query"
  | "no-budget"
  | "no-embeddings"
  | "no-embedder"
  | "query-mismatch"
  | "identity-mismatch"
  | "vector-index-failed";

type SemanticRetrievalGate =
  | {
      readonly allowed: true;
      readonly reason: "allowed";
      readonly matchesQuery: (query: string | undefined) => boolean;
      readonly providerIdentity: string;
      // The configured provider model id: it selects the query instruction and the built-in floor.
      readonly configuredModelId: string;
      readonly embedQuery: (signal?: AbortSignal) => Promise<MemoryEmbeddingInput | null>;
    }
  | {
      readonly allowed: false;
      readonly reason: "blocked-by-policy" | "no-query" | "query-mismatch";
    }
  | {
      readonly allowed: false;
      readonly reason: "no-embedder";
      readonly eligibleForAnyProvider: boolean;
    };

const SECRET_EGRESS_REJECTION_REASONS = new Set<RejectionReason>([
  "credential-shape",
  "private-credential-path",
  "provider-base-url",
  "raw-log-content",
  "customer-identifier",
  "denied-category",
]);

const SEMANTIC_SWEEP_MAX_CANDIDATES = 160;
const SEMANTIC_RECENCY_HALF_LIFE_MS = 45 * 24 * 60 * 60 * 1000;

function normalizedEndpointHost(baseUrl: string): string | undefined {
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname.toLocaleLowerCase("en-US").replace(/^\[|\]$/gu, "");
  } catch {
    return undefined;
  }
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map((part) => Number.parseInt(part, 10));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  const [first, second] = parts as [number, number, number, number];
  return (
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isPrivateIpv6(host: string): boolean {
  const normalized = host.toLocaleLowerCase("en-US");
  return (
    normalized === "::1" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe80:")
  );
}

function isInTenantEndpoint(baseUrl: string): boolean {
  const host = normalizedEndpointHost(baseUrl);
  if (host === undefined) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateIpv4(host);
  if (ipVersion === 6) return isPrivateIpv6(host);
  return false;
}

export function semanticRetrievalGateForText(
  deps: UiHandlerDeps,
  queryText: string | undefined,
  policy: CapturePolicyOptions,
): SemanticRetrievalGate {
  if (queryText === undefined || queryText.trim().length === 0) {
    return { allowed: false, reason: "no-query" };
  }
  const rejection = memoryTextEgressRejectionReason(queryText, policy);
  if (rejection !== null && SECRET_EGRESS_REJECTION_REASONS.has(rejection)) {
    return { allowed: false, reason: "blocked-by-policy" };
  }
  // Use the same preferred provider as document embeddings. Authorize that recipient and bind
  // the checked text to it so a different gateway configuration cannot change the dispatch.
  const provider = configuredEmbeddingProviders(currentGatewayConfig(deps))[0];
  if (provider === undefined) {
    return { allowed: false, reason: "no-embedder", eligibleForAnyProvider: rejection === null };
  }
  if (rejection !== null && !isInTenantEndpoint(provider.baseUrl)) {
    return { allowed: false, reason: "blocked-by-policy" };
  }
  return {
    allowed: true,
    reason: "allowed",
    matchesQuery: (query) => query === queryText,
    providerIdentity: memoryEmbeddingProviderIdentity(provider),
    configuredModelId: provider.modelId,
    embedQuery: bindMemoryQueryEmbedding(deps, provider, queryText),
  };
}

function isSemanticRetrievalMetadataCandidate(record: MemoryMetadata, nowMs: number): boolean {
  if (record.status !== "accepted") return false;
  if (record.validity.validFrom > nowMs) return false;
  if (record.validity.validUntil !== undefined && record.validity.validUntil <= nowMs) return false;
  return record.confidence > DEFAULT_STALE_CONFIDENCE_THRESHOLD;
}

function recencySignal(updatedAt: number, nowMs: number): number {
  const ageMs = Math.max(0, nowMs - updatedAt);
  return 1 / (1 + ageMs / SEMANTIC_RECENCY_HALF_LIFE_MS);
}

function cleartextCandidateScore(
  record: MemoryMetadata,
  nowMs: number,
  strengthById: ReadonlyMap<MemoryId, number>,
): number {
  return (
    record.confidence * 0.35 +
    recencySignal(record.updatedAt, nowMs) * 0.25 +
    (record.pinned ? 0.25 : 0) +
    (strengthById.get(record.id) ?? 0) * 0.15
  );
}

function gatherCandidateMetadata(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[],
  nowMs: number,
  signal?: AbortSignal,
): MemoryMetadata[] {
  const candidates: MemoryMetadata[] = [];
  const seen = new Set<string>();
  for (const scope of scopes) {
    throwIfAborted(signal);
    for (const record of vault.listMemoryMetadataByScope(scope, {
      // Only an accepted record valid at `nowMs` is a candidate (see below); asking for it at the
      // query keeps history, expired and not-yet-valid rows from taking a place in the bounded
      // read window.
      includeExpired: false,
      nowMs,
      status: ["accepted"],
      limit: DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
    })) {
      throwIfAborted(signal);
      if (!isSemanticRetrievalMetadataCandidate(record, nowMs)) continue;
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      candidates.push(record);
    }
  }
  return candidates;
}

function semanticCandidateIds(
  candidates: MemoryMetadata[],
  nowMs: number,
  strengthById: ReadonlyMap<MemoryId, number>,
): readonly MemoryId[] {
  candidates.sort((a, b) => {
    const scoreDelta =
      cleartextCandidateScore(b, nowMs, strengthById) -
      cleartextCandidateScore(a, nowMs, strengthById);
    if (scoreDelta !== 0) return scoreDelta;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  });
  return candidates.slice(0, SEMANTIC_SWEEP_MAX_CANDIDATES).map((record) => record.id);
}

// Per-memory semantic score map for the candidate set, or undefined when no embedding model is
// configured (query embedding null) — that undefined drives the byte-identical lexical fallback in
// the ranker. A candidate whose stored vector is missing is omitted (semantic subscore 0 for it).
// Query-cosine scores for the candidate set, computed from the already-fetched embeddings. Gated by
// the egress check (it embeds the query). Returns undefined when no model / no query embedding.

function compatibleMemoryEntries(
  queryEmbedding: MemoryEmbeddingInput,
  queryIdentity: EmbeddingModelIdentity,
  candidateIds: readonly MemoryId[],
  embeddings: ReadonlyMap<MemoryId, MemoryEmbeddingRow>,
): { readonly entries: readonly UsearchVectorEntry[]; readonly skipped: number } {
  const entries: UsearchVectorEntry[] = [];
  let skipped = 0;
  for (const id of candidateIds) {
    const stored = embeddings.get(id);
    if (
      stored === undefined ||
      !assertCompatibleEmbeddingIdentity(rowIdentity(stored), queryIdentity).ok ||
      !vectorsComparable(queryEmbedding.vector, stored.vector)
    ) {
      if (stored !== undefined) skipped += 1;
      continue;
    }
    entries.push({ id, vector: stored.vector });
  }
  return { entries, skipped };
}

// Content-free operator diagnostic (O-F4 / #2902): routes through the single redaction-safe
// server diagnostic sink (diagnostics-log.ts) instead of console.* directly, mirroring
// emitSalienceDiagnostic in memory-salience.ts. Never the query text, a memory body, or a model
// id — only bounded counts and the closed-vocabulary skip reason.
function warnSkippedIncompatible(deps: UiHandlerDeps, skipped: number, candidates: number): void {
  if (skipped === 0) return;
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: randomUUID(),
    timestamp: new Date().toISOString(),
    operation: "memory.retrieval.semantic-skipped",
    source: "memory-retrieval-signals.semanticScoresFrom",
    errorClass: "SemanticRetrievalSkipped",
    message: "Semantic memory retrieval skipped incompatible embeddings.",
    code: "identity-mismatch",
    semanticSkippedCount: skipped,
    semanticCandidateCount: candidates,
  });
}

function memoryPartitionRevision(
  identity: EmbeddingModelIdentity,
  entries: readonly UsearchVectorEntry[],
): string {
  const hash = createHash("sha256").update(embeddingIdentityKey(identity));
  for (const entry of entries) {
    hash.update(`${String(Buffer.byteLength(entry.id, "utf8"))}:`);
    hash.update(entry.id, "utf8");
    hash.update(
      new Uint8Array(entry.vector.buffer, entry.vector.byteOffset, entry.vector.byteLength),
    );
  }
  return hash.digest("hex");
}

function compareMemoryEntryIds(left: UsearchVectorEntry, right: UsearchVectorEntry): number {
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function memoryPartitionCacheGroupKey(partitionKey: string): string {
  return `keiko-memory-vector-group-v3:${createHash("sha256")
    .update(JSON.stringify([partitionKey]), "utf8")
    .digest("hex")}`;
}

function memoryPartitionCacheKey(
  cacheGroupKey: string,
  entries: readonly UsearchVectorEntry[],
): string {
  const hash = createHash("sha256").update(cacheGroupKey, "utf8");
  for (const entry of entries) {
    hash.update(`${String(Buffer.byteLength(entry.id, "utf8"))}:`);
    hash.update(entry.id, "utf8");
  }
  return `keiko-memory-vector-partition-v3:${hash.digest("hex")}`;
}

function memoryPortDiagnostics(
  result: Awaited<ReturnType<typeof searchUsearchAnnIndex>>,
  vectorCount: number,
): VectorIndexDiagnostics {
  if (!result.ok) {
    return { provider: "usearch", status: "fallback-query-error", reason: result.reason };
  }
  return {
    provider: "usearch",
    status: "available",
    indexName: "keiko-memory-usearch",
    vectorCount,
    searchMode: result.mode,
    examinedCandidateCount: result.examinedCandidates,
    estimatedIndexBytes: result.estimatedIndexBytes,
  };
}

function memoryPortFailure(reason: string): VectorIndexResult {
  return {
    ok: false,
    diagnostics: { provider: "usearch", status: "fallback-query-error", reason },
  };
}

function createMemoryVectorIndexPort(
  identity: EmbeddingModelIdentity,
  entries: readonly UsearchVectorEntry[],
): VectorIndexPort {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return {
    async search(query): Promise<VectorIndexResult> {
      if (!isValidVectorIndexQuery(query)) return memoryPortFailure("invalid-query");
      if (query.namespace !== "memory") return memoryPortFailure("namespace-mismatch");
      if (embeddingIdentityKey(query.identity) !== embeddingIdentityKey(identity)) {
        return memoryPortFailure("identity-mismatch");
      }
      const requestedIds = query.candidateIds ?? [...byId.keys()];
      const requestedEntries = requestedIds.flatMap((id) => {
        const entry = byId.get(id);
        return entry === undefined ? [] : [entry];
      });
      const canonicalEntries = [...requestedEntries];
      canonicalEntries.sort(compareMemoryEntryIds);
      const cacheGroupKey = memoryPartitionCacheGroupKey(query.partitionKey);
      const cacheKey = memoryPartitionCacheKey(cacheGroupKey, canonicalEntries);
      const result = await searchUsearchAnnIndex({
        partition: {
          cacheKey,
          cacheGroupKey,
          revision: memoryPartitionRevision(identity, canonicalEntries),
          identity,
          rowCount: canonicalEntries.length,
          loadEntries: () => canonicalEntries,
        },
        queryVector: query.queryVector,
        candidateLimit: query.candidateLimit,
      });
      if (!result.ok) {
        return { ok: false, diagnostics: memoryPortDiagnostics(result, canonicalEntries.length) };
      }
      return {
        ok: true,
        candidates: result.candidates,
        diagnostics: memoryPortDiagnostics(result, canonicalEntries.length),
      };
    },
  };
}

interface SemanticScores {
  readonly byId: ReadonlyMap<MemoryId, number>;
  // The floor of the model that produced the scores: its calibration, else retrieval's default.
  readonly minScore: number;
}

async function semanticScoresFrom(
  deps: UiHandlerDeps,
  gate: Extract<SemanticRetrievalGate, { readonly allowed: true }>,
  candidateIds: readonly MemoryId[],
  embeddings: ReadonlyMap<MemoryId, MemoryEmbeddingRow>,
  signal?: AbortSignal,
): Promise<SemanticScores | undefined> {
  throwIfAborted(signal);
  // The bound provider cannot produce a comparable query vector for an old provider's rows.
  // The configured model name can be a same-endpoint alias. The gateway supplies the canonical
  // model only in its response, including when the alias itself looks like a familiar model ID.
  if (!candidateIds.some((id) => embeddings.get(id)?.provider === gate.providerIdentity)) {
    warnSkippedIncompatible(deps, embeddings.size, candidateIds.length);
    return undefined;
  }
  const queryEmbedding = await gate.embedQuery(signal);
  throwIfAborted(signal);
  if (queryEmbedding === null) {
    warnSemanticRetrievalDisabled(deps, "no-embedder", candidateIds.length);
    return undefined;
  }
  const queryIdentity = inputIdentity(queryEmbedding);
  const compatible = compatibleMemoryEntries(
    queryEmbedding,
    queryIdentity,
    candidateIds,
    embeddings,
  );
  warnSkippedIncompatible(deps, compatible.skipped, candidateIds.length);
  if (compatible.entries.length === 0) return undefined;
  throwIfAborted(signal);
  const result = await createMemoryVectorIndexPort(queryIdentity, compatible.entries).search({
    namespace: "memory",
    partitionKey: "conversation-retrieval",
    identity: queryIdentity,
    queryVector: queryEmbedding.vector,
    candidateLimit: compatible.entries.length,
    candidateIds,
  });
  if (!result.ok) {
    warnSemanticRetrievalDisabled(
      deps,
      "vector-index-failed",
      compatible.entries.length,
      result.diagnostics.reason ?? "unknown",
    );
    return undefined;
  }
  return semanticScoresOf(deps, gate.configuredModelId, queryIdentity, result.candidates);
}

function semanticScoresOf(
  deps: UiHandlerDeps,
  configuredModelId: string,
  identity: EmbeddingModelIdentity,
  candidates: readonly { readonly id: string; readonly score: number }[],
): SemanticScores {
  return {
    byId: new Map(candidates.map((candidate) => [candidate.id as MemoryId, candidate.score])),
    minScore:
      memorySemanticFloorFor(deps.env, configuredModelId, identity) ?? DEFAULT_SEMANTIC_MIN_SCORE,
  };
}

// Content-free operator diagnostic (O-F4 / #2902): see warnSkippedIncompatible above for why this
// routes through emitServerDiagnostic rather than console.warn. `vectorIndexReason` is the vector
// index port's own contract-guaranteed content-free reason code (VectorIndexDiagnostics.reason,
// "never a body, a path, an endpoint, or a query string") — safe to compose onto `code` alongside
// the already-closed `reason` union.
function warnSemanticRetrievalDisabled(
  deps: UiHandlerDeps,
  reason: SemanticRetrievalGateReason,
  candidates: number,
  vectorIndexReason?: string,
): void {
  if (reason === "allowed") return;
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: randomUUID(),
    timestamp: new Date().toISOString(),
    operation: "memory.retrieval.semantic-disabled",
    source: "memory-retrieval-signals",
    errorClass: "SemanticRetrievalDisabled",
    ...(reason === "vector-index-failed" ||
    reason === "identity-mismatch" ||
    reason === "query-mismatch"
      ? {}
      : { diagnosticOutcome: "routine" as const }),
    message: "Semantic memory retrieval was disabled for this turn.",
    code: vectorIndexReason === undefined ? reason : `${reason}:${vectorIndexReason}`,
    semanticCandidateCount: candidates,
  });
}

function hasNonZeroMagnitude(vector: Float32Array): boolean {
  for (const value of vector) {
    if (value !== 0) return true;
  }
  return false;
}

function hasFiniteNonZeroNorm(vector: Float32Array): boolean {
  let squared = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) return false;
    squared += value * value;
    if (!Number.isFinite(squared)) return false;
  }
  return squared > 0;
}

function vectorsComparable(query: Float32Array, stored: Float32Array): boolean {
  return (
    query.length > 0 &&
    query.length === stored.length &&
    hasNonZeroMagnitude(query) &&
    hasFiniteNonZeroNorm(stored)
  );
}

// Signal-fusion mode for the conversation retrieval surfaces (#204, O-F2). Conversation recall now
// defaults to rank-based Reciprocal Rank Fusion; set KEIKO_MEMORY_FUSION=weighted-sum to force the
// legacy weighted scorer for rollout comparison.
export function conversationFusionMode(deps: UiHandlerDeps): RankingFusionMode {
  return deps.env.KEIKO_MEMORY_FUSION === "weighted-sum" ? "weighted-sum" : "rrf";
}

export interface ConversationRetrievalSignals {
  readonly semanticById?: ReadonlyMap<MemoryId, number> | undefined;
  // The semantic floor of the embedding model that produced semanticById; present exactly when
  // semanticById is. Callers hand it to retrieval as semanticMinScore.
  readonly semanticMinScore?: number | undefined;
  readonly strengthById: ReadonlyMap<MemoryId, number>;
  // Raw candidate vectors for MMR diversity (#204, O-F3). Built from the SAME getEmbeddings call as
  // semanticById (no extra IO, no egress — local vectors), so MMR works even when the query itself is
  // not egress-safe. Empty when the vault has no embeddings.
  readonly embeddingById: ReadonlyMap<MemoryId, Float32Array>;
  readonly mmrLambda?: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw new Error("memory retrieval aborted");
  }
}

interface EmbeddingSignals {
  readonly embeddingById: ReadonlyMap<MemoryId, Float32Array>;
  readonly mmrLambda?: number;
}

function collectEmbeddingSignals(
  deps: UiHandlerDeps,
  embeddings: ReadonlyMap<MemoryId, MemoryEmbeddingRow>,
  signal?: AbortSignal,
): EmbeddingSignals {
  const embeddingById = new Map<MemoryId, Float32Array>();
  let mmrLambda: number | undefined;
  for (const [id, row] of embeddings) {
    throwIfAborted(signal);
    embeddingById.set(id, row.vector);
    mmrLambda ??= memoryEmbeddingCalibrationFor(deps.env, row).mmrLambda;
  }
  return {
    embeddingById,
    ...(mmrLambda !== undefined ? { mmrLambda } : {}),
  };
}

function warnSemanticGate(
  deps: UiHandlerDeps,
  semanticGate: SemanticRetrievalGate,
  embeddings: ReadonlyMap<MemoryId, MemoryEmbeddingRow>,
  candidateCount: number,
): void {
  const missingEligibleProvider =
    semanticGate.reason === "no-embedder" && semanticGate.eligibleForAnyProvider;
  if ((semanticGate.allowed || missingEligibleProvider) && embeddings.size === 0) {
    warnSemanticRetrievalDisabled(deps, "no-embeddings", candidateCount);
  } else if (!semanticGate.allowed && semanticGate.reason !== "no-query") {
    if (missingEligibleProvider) logMemoryEmbeddingProviderUnavailable();
    warnSemanticRetrievalDisabled(deps, semanticGate.reason, candidateCount);
  }
}

export async function buildConversationRetrievalSignals(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  queryText: string | undefined,
  scopes: readonly MemoryScope[],
  nowMs: number,
  semanticGate: SemanticRetrievalGate,
  signal?: AbortSignal,
): Promise<ConversationRetrievalSignals> {
  throwIfAborted(signal);
  const candidates = gatherCandidateMetadata(vault, scopes, nowMs, signal);
  throwIfAborted(signal);
  const strengthById = buildStrengthById(
    vault.getAccessStats(candidates.map((record) => record.id)),
    nowMs,
  );
  const candidateIds = semanticCandidateIds(candidates, nowMs, strengthById);
  throwIfAborted(signal);
  const embeddings =
    candidateIds.length > 0
      ? vault.getEmbeddings(candidateIds)
      : new Map<MemoryId, MemoryEmbeddingRow>();
  throwIfAborted(signal);
  const embeddingSignals = collectEmbeddingSignals(deps, embeddings, signal);
  const gate: SemanticRetrievalGate =
    semanticGate.allowed && !semanticGate.matchesQuery(queryText)
      ? { allowed: false, reason: "query-mismatch" }
      : semanticGate;
  warnSemanticGate(deps, gate, embeddings, candidateIds.length);
  const semantic =
    gate.allowed && embeddings.size > 0
      ? await semanticScoresFrom(deps, gate, candidateIds, embeddings, signal)
      : undefined;
  return {
    strengthById,
    embeddingById: embeddingSignals.embeddingById,
    ...(embeddingSignals.mmrLambda !== undefined ? { mmrLambda: embeddingSignals.mmrLambda } : {}),
    ...(semantic !== undefined
      ? { semanticById: semantic.byId, semanticMinScore: semantic.minScore }
      : {}),
  };
}

export function retrieveMemoryWithZeroBudget(
  deps: UiHandlerDeps,
  port: MemoryQueryPort,
  scopes: readonly MemoryScope[],
  nowMs: number,
): MemoryRetrievalResult {
  warnSemanticRetrievalDisabled(deps, "no-budget", 0);
  return retrieveMemoryContext({ scopes, nowMs, budgetTokens: 0 }, port);
}

/**
 * The retrieval request fields every recall path takes from its signals, in one place (#4698): the
 * semantic floor travels with the semantic scores it judges, and the diversity vectors with the one
 * same-fact rule that decides a duplicate among them. Fields are passed only when present, so a vault
 * with no embeddings or access history ranks byte-identically.
 */
export function retrievalRequestSignals(
  signals: ConversationRetrievalSignals,
): Partial<MemoryRetrievalRequest> {
  return {
    ...(signals.semanticById !== undefined ? { semanticById: signals.semanticById } : {}),
    ...(signals.semanticMinScore !== undefined
      ? { semanticMinScore: signals.semanticMinScore }
      : {}),
    ...(signals.strengthById.size > 0 ? { strengthById: signals.strengthById } : {}),
    ...(signals.embeddingById.size > 0
      ? { embeddingById: signals.embeddingById, sameFact: statesOneFact }
      : {}),
    ...(signals.mmrLambda !== undefined ? { mmrLambda: signals.mmrLambda } : {}),
  };
}
