// Scoped vector search (Epic #189, Issue #199). Given a list of capsule ids and a
// pre-embedded query vector per capsule, returns the ranked top-K `RetrievalReference`
// across the scope. The "no global pool" invariant lives in the SQL: every SELECT
// filters by `capsule_id` and we never join across capsules — so a bug in caller
// composition can never silently leak rows from a capsule outside scope.
//
// Vector blob layout: each row's `embedding` is `vectorDimensions * 4` bytes encoded as
// a little-endian Float32 array (see `floatToBytes` in `../indexing/embedding-batcher.ts`).
// Exact in-process vector scans are capped. When a capsule is larger than that cap, the
// lexical index first supplies a bounded chunk-id pool for dense reranking. Dense-only
// oversized capsules fall back to a scoped ANN sidecar and exact-rerank only those ANN
// candidates, avoiding an unbounded O(N*D) query scan without widening retrieval outside
// the requested scope.

import type {
  CitationReference,
  EmbeddingModelIdentity,
  EmbeddingVectorMetric,
  EmbeddingVectorNormalization,
  KnowledgeCapsule,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  RetrievalReference,
} from "@oscharko-dev/keiko-contracts";
// One canonical identity key, owned by contracts (ADR-0152 D1). This module used to carry its own
// byte-equivalent copy; a third copy is forbidden, because a drifting key silently compares vectors
// from incompatible embedding spaces as if they were comparable.
import { embeddingIdentityKey as identityKey } from "@oscharko-dev/keiko-contracts/runtime/vector-index-port";
import {
  assertCompatibleEmbeddingIdentity,
  invalidateEmbeddingCapability,
  vectorL2Norm,
  l2NormalizeVector,
  verifyEmbeddingCapability,
  type OpenAIEmbeddingAdapter,
  type ModelGatewayLogContext,
} from "@oscharko-dev/keiko-model-gateway";

import { UNPUBLISHED_INDEX_DOCUMENTS_SQL } from "../capsule-answerability.js";
import { getCapsule } from "../capsule-lifecycle.js";
import type { ComposedRetrievalScope } from "../composition.js";
import { resolveCapsuleModelUsePolicy } from "../model-use-policy.js";
import { knowledgeErrorKind, startKnowledgeLogTimer } from "../knowledge-log.js";
import type { KnowledgeStore } from "../store.js";
import type { StoreContentCipher } from "../store-content-cipher.js";

import { shapeEmbeddingQuery } from "./embedding-query-shaping.js";
import { readExactTermHolders, type ExactTermHolder } from "./exact-lexical-scan.js";
import {
  ftsPhrase,
  isExactTerm,
  lexicalGroupMatch,
  type LexicalGroupMatch,
  lexicalGroupWeight,
  type LexicalCoverageWeights,
  lexicalQueryTermGroups,
  type LexicalQueryTermGroup,
} from "./lexical-normalization.js";
import { logKnowledgePodRanking, type RankingEffects } from "./ranking-activity-log.js";
import { lexicalScope, type LexicalScope } from "./lexical-scope.js";
import { decomposeChainedQuery } from "./query-decomposition.js";
import { chunkFilterClause, chunkParams, sourceFilterClause, sourceParams } from "./scope-sql.js";
import {
  RetrievalError,
  type RetrievalEmbeddingLaneDiagnostics,
  type RetrievalEmbeddingLaneStatus,
  type QueryTransformer,
  type ResolvedRetrievalStrategy,
  type RetrievalDiagnostics,
  type RetrievalNoEvidenceReason,
  type RetrievalStrategy,
  type SearchEmptyReason,
  type RetrievalVectorIndexDiagnostics,
} from "./types.js";
import {
  searchVectorIndex,
  VECTOR_INDEX_CHANGED_DURING_SEARCH,
  type VectorIndexCandidate,
  type VectorIndexOptions,
} from "./vector-index.js";
import { dotProduct, scoreVector, vectorNorm } from "./vector-scoring.js";
import {
  embeddingIdentityMatchesCentralModel,
  logCentralEmbeddingRefusals,
  type CentralEmbeddingModel,
} from "./central-embedding-model.js";

const LEXICAL_RECALL_MAX_TERMS = 12;
const LEXICAL_RECALL_MIN_TOKEN_LENGTH = 3;
// A question that pastes a log can name a thousand identifiers. The exact-term read compares each
// passage it reads with every one of them, and beyond about a thousand the database refuses the
// condition, which would end the whole keyword lane, so only the first ones are looked up.
const MAX_QUESTION_EXACT_TERMS = 64;
const MAX_DECODED_VECTOR_CACHE_ENTRIES = 16;
const DEFAULT_MAX_EXACT_VECTOR_SCAN_ROWS = 20_000;
const GUIDED_DENSE_RERANK_MAX_ROWS = 1_000;
// A term ends in a name character: a closing mark belongs to the sentence (#4781).
const EXACT_TERM_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}._:/#-]+[\p{L}\p{N}_]/gu;
const EXACT_QUOTED_PHRASE_PATTERN = /"([^"\r\n]{3,})"/gu;
const BROAD_QUERY_PATTERN =
  /\b(compare|comparez|summari[sz]e|overview|explain|describe|analyse|analyze|erkl[aä]re|ueberblick|überblick|vergleiche|zusammenfassung)\b/iu;
const SEARCH_STOPWORDS = new Set([
  "a",
  "about",
  "and",
  "are",
  "auf",
  "aus",
  "bei",
  "das",
  "der",
  "die",
  "ein",
  "eine",
  "einen",
  "einer",
  "eines",
  "for",
  "from",
  "how",
  "in",
  "ist",
  "mit",
  "of",
  "on",
  "oder",
  "sagen",
  "steht",
  "the",
  "to",
  "und",
  "uber",
  "ueber",
  "über",
  "von",
  "was",
  "what",
  "wie",
  "zu",
  "zum",
  "zur",
]);

// ─── Public input shape ──────────────────────────────────────────────────────
// A pre-built scope (single capsule or composed set) reshaped into the union the search
// needs. `capsuleIds` is non-empty and already contains every capsule the caller wants
// searched — the search NEVER widens this list. `sourceFilter` is an optional restriction
// (used by #200 when the conversation pins the user to a sub-set of the capsule's
// sources).
export interface RetrievalScopeInput {
  readonly capsuleIds: readonly KnowledgeCapsuleId[];
  readonly sourceFilter?: readonly KnowledgeSourceId[];
  // Pre-loaded capsule metadata for exactly `capsuleIds` (existing members only,
  // same order), threaded from scope resolution so the search never re-fetches it
  // (GEN-PERF-LK-001). Optional: callers without the objects in hand omit it and
  // the search falls back to loading by id — behaviour is identical either way.
  readonly capsules?: readonly KnowledgeCapsule[];
}

export interface SearchOptions {
  readonly logContext?: ModelGatewayLogContext;
  readonly topK: number;
  // Restricts every dense and lexical lane to an exact caller-owned candidate set. An empty
  // filter means "search nothing", never "all chunks". Repository freshness uses this to keep
  // newly embedded live-file candidates from competing with unrelated pod-wide rows.
  readonly chunkFilter?: readonly string[];
  readonly minScore?: number;
  readonly signal?: AbortSignal;
  readonly strategy?: RetrievalStrategy;
  readonly queryTransformer?: QueryTransformer;
  readonly queryTransformTimeoutMs?: number;
  readonly maxExactVectorScanRows?: number;
  readonly vectorIndex?: VectorIndexOptions;
  // The central embedding model (#4821): a pod indexed with any other model is refused as a whole,
  // dense and keyword lanes alike, and reported as identity-incompatible. Every caller states it.
  // `undefined` says that no central model exists (none is configured and no index was built with
  // one, or an offline evaluation): no pod can differ from it, so none is refused, and without a
  // model that can embed the question the keyword lane still answers.
  readonly centralEmbeddingModel: CentralEmbeddingModel | undefined;
  /** Request-private, validated query data; never persisted or emitted as activity evidence. */
  readonly observeQueryEmbedding?: (observation: {
    readonly identity: EmbeddingModelIdentity;
    readonly query: string;
    readonly vector: Float32Array;
  }) => void;
}

interface QueryProfile {
  readonly strategy: ResolvedRetrievalStrategy;
  readonly tokens: readonly string[];
  readonly exactTerms: readonly string[];
  readonly exactPhrases: readonly string[];
  readonly lexicalRecallTerms: readonly LexicalQueryTermGroup[];
  readonly documentDiversityPenalty: number;
  readonly sectionDiversityPenalty: number;
}

interface CandidateBudgets {
  readonly denseCandidateBudget: number;
  readonly lexicalCandidateBudget: number;
  readonly fusedCandidateBudget: number;
}

// ─── Compose a scope object from either `ComposedRetrievalScope` or a single capsule ────
export function toScopeInput(
  scope: ComposedRetrievalScope | { readonly capsuleId: KnowledgeCapsuleId },
): RetrievalScopeInput {
  if ("capsuleId" in scope) {
    return { capsuleIds: [scope.capsuleId] };
  }
  return { capsuleIds: scope.capsuleIds, sourceFilter: scope.sourceIds, capsules: scope.capsules };
}

// ─── Vector row reader ───────────────────────────────────────────────────────
interface VectorRow {
  readonly chunk_id: string;
  readonly capsule_id: string;
  readonly source_id: string;
  readonly document_id: string;
  readonly embedding: Uint8Array;
  readonly embedding_model_provider: string;
  readonly embedding_model_id: string;
  readonly embedding_model_revision: string | null;
  readonly embedding_normalization: string | null;
  readonly embedding_instruction_version: string | null;
  readonly embedding_space_fingerprint: string | null;
  readonly embedding_dimensions_param: number | null;
  readonly vector_dimensions: number;
  readonly vector_metric: string;
  readonly created_at: number;
}

interface DecodedVectorRow extends Omit<VectorRow, "embedding"> {
  readonly vector: Float32Array;
  // Euclidean norm of `vector`, precomputed at decode time with the same ascending-index
  // summation as `cosineSimilarity` so the cosine fast path divides by bit-identical factors.
  readonly norm: number;
}

interface VectorCacheStampRow {
  readonly n: number;
  readonly max_created_at: number | null;
}

const SELECT_VECTORS_FOR_CAPSULE_SQL = [
  "SELECT chunk_id, capsule_id, source_id, document_id, embedding,",
  "  embedding_model_provider, embedding_model_id, embedding_model_revision,",
  "  embedding_normalization, embedding_instruction_version, embedding_space_fingerprint,",
  "  embedding_dimensions_param, vector_dimensions, vector_metric, created_at",
  "FROM vectors",
  "WHERE capsule_id = :capsule_id",
  `AND document_id NOT IN (${UNPUBLISHED_INDEX_DOCUMENTS_SQL})`,
].join(" ");

function vectorCacheStampSql(filters = ""): string {
  const aggregate =
    "SELECT json_array(COUNT(*), MAX(created_at)) FROM vectors WHERE capsule_id = :capsule_id " +
    filters;
  // The settled case only touches the covering index. Both branches share one read snapshot, so
  // a concurrent checkpoint cannot slip between checking for unpublished rows and stamping.
  return [
    `WITH unpublished AS MATERIALIZED (${UNPUBLISHED_INDEX_DOCUMENTS_SQL}),`,
    "stamp AS MATERIALIZED (SELECT CASE WHEN EXISTS (SELECT 1 FROM unpublished)",
    `THEN (${aggregate} AND document_id NOT IN (SELECT document_id FROM unpublished))`,
    `ELSE (${aggregate}) END AS value)`,
    "SELECT json_extract(value, '$[0]') AS n, json_extract(value, '$[1]') AS max_created_at",
    "FROM stamp",
  ].join(" ");
}

const SELECT_VECTOR_CACHE_STAMP_SQL = vectorCacheStampSql();

// GEN-PERF-CHAT-004: the grounded-ask path opens a FRESH KnowledgeStore per request and
// closes it in a `finally`, so a WeakMap keyed by store IDENTITY never hit across requests
// — every ask re-SELECTed and re-decrypted (AES-GCM) every capsule vector from scratch.
// We re-key by the store's on-disk dbPath (`db.location()`), a stable identity that
// survives the fresh-store-per-request boundary. Correctness is preserved because the
// INNER cache key already embeds the capsule content stamp (`decodeCacheKey` folds in
// `stamp.n` + `stamp.max_created_at`): any indexing write bumps the stamp and yields a new
// inner key, so a stale decoded set can never be served after content changes. Key
// rotation / store reopen changes the on-disk file's decoded content only via the stamp,
// and an in-memory (never persisted) decrypted vector for a rotated key would still be
// re-derived because rotation re-writes rows (new stamp). The outer map is bounded by an
// LRU over dbPaths so distinct runtimes cannot grow it without bound.
const MAX_DECODED_VECTOR_STORE_ENTRIES = 8;

function storeCacheIdentity(store: KnowledgeStore): string {
  // `location()` returns the resolved absolute dbPath for the connection. In-memory stores
  // (":memory:") share the literal string, but each such store is a distinct connection —
  // fall back to a per-store unique tag so two independent in-memory fixtures never alias.
  const location = store._internal.db.location();
  if (location === null || location.length === 0 || location === ":memory:") {
    return inMemoryStoreTag(store);
  }
  return location;
}

const IN_MEMORY_STORE_TAGS = new WeakMap<KnowledgeStore, string>();
let inMemoryStoreCounter = 0;
function inMemoryStoreTag(store: KnowledgeStore): string {
  const existing = IN_MEMORY_STORE_TAGS.get(store);
  if (existing !== undefined) return existing;
  inMemoryStoreCounter += 1;
  const tag = `:memory:#${String(inMemoryStoreCounter)}`;
  IN_MEMORY_STORE_TAGS.set(store, tag);
  return tag;
}

function touchStoreCache<V>(cache: Map<string, V>, identity: string, created: V): V {
  const existing = cache.get(identity);
  if (existing !== undefined) {
    // LRU: re-insert to move to the newest position.
    cache.delete(identity);
    cache.set(identity, existing);
    return existing;
  }
  cache.set(identity, created);
  while (cache.size > MAX_DECODED_VECTOR_STORE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return created;
}

const DECODED_VECTOR_CACHE = new Map<string, Map<string, readonly DecodedVectorRow[]>>();

function readVectorsForCapsule(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceFilter?: readonly KnowledgeSourceId[],
  chunkFilter?: readonly string[],
): readonly VectorRow[] {
  if (sourceFilter?.length === 0) return [];
  if (chunkFilter?.length === 0) return [];
  return store._internal.db
    .prepare(
      `${SELECT_VECTORS_FOR_CAPSULE_SQL}${sourceFilterClause(
        sourceFilter,
        "",
      )}${chunkFilterClause(chunkFilter, "")}`,
    )
    .all({
      capsule_id: String(capsuleId),
      ...sourceParams(sourceFilter),
      ...chunkParams(chunkFilter),
    }) as unknown as readonly VectorRow[];
}

function vectorCacheStamp(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): VectorCacheStampRow {
  return store._internal.db
    .prepare(SELECT_VECTOR_CACHE_STAMP_SQL)
    .get({ capsule_id: String(capsuleId) }) as unknown as VectorCacheStampRow;
}

function vectorCacheStampForScope(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  chunkFilter?: readonly string[],
): VectorCacheStampRow {
  if (sourceFilter === undefined && chunkFilter === undefined) {
    return vectorCacheStamp(store, capsuleId);
  }
  if (sourceFilter?.length === 0) return { n: 0, max_created_at: null };
  if (chunkFilter?.length === 0) return { n: 0, max_created_at: null };
  return store._internal.db
    .prepare(
      vectorCacheStampSql(
        [sourceFilterClause(sourceFilter, ""), chunkFilterClause(chunkFilter, "")].join(" "),
      ),
    )
    .get({
      capsule_id: String(capsuleId),
      ...sourceParams(sourceFilter),
      ...chunkParams(chunkFilter),
    }) as unknown as VectorCacheStampRow;
}

function decodeCacheForStore(store: KnowledgeStore): Map<string, readonly DecodedVectorRow[]> {
  const identity = storeCacheIdentity(store);
  const cached = DECODED_VECTOR_CACHE.get(identity);
  if (cached !== undefined) {
    return touchStoreCache(DECODED_VECTOR_CACHE, identity, cached);
  }
  const created = new Map<string, readonly DecodedVectorRow[]>();
  return touchStoreCache(DECODED_VECTOR_CACHE, identity, created);
}

function decodeCacheKey(
  capsule: KnowledgeCapsule,
  stamp: VectorCacheStampRow,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  chunkFilter: readonly string[] | undefined,
): string {
  return [
    String(capsule.id),
    identityKey(capsule.embeddingModelIdentity),
    sourceFilterKey(sourceFilter),
    chunkFilterKey(chunkFilter),
    String(stamp.n),
    String(stamp.max_created_at ?? 0),
  ].join("|");
}

function sourceFilterKey(sourceFilter: readonly KnowledgeSourceId[] | undefined): string {
  if (sourceFilter === undefined) return "*";
  return [...new Set(sourceFilter.map(String))].sort((a, b) => a.localeCompare(b)).join("\u0000");
}

function chunkFilterKey(chunkFilter: readonly string[] | undefined): string {
  if (chunkFilter === undefined) return "*";
  return [...new Set(chunkFilter)].sort((a, b) => a.localeCompare(b)).join("\u0000");
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

type DecodedVectorReadResult =
  | {
      readonly kind: "ready";
      readonly rows: readonly DecodedVectorRow[];
      readonly rowCount: number;
      readonly readMode: "exact" | "guided";
    }
  | {
      readonly kind: "skipped-too-large";
      readonly rowCount: number;
      readonly limit: number;
    };

interface DecodedVectorReadPlan {
  readonly kind: "plan";
  readonly fullStamp: VectorCacheStampRow;
  readonly stamp: VectorCacheStampRow;
  readonly chunkFilter: readonly string[] | undefined;
  readonly readMode: "exact" | "guided";
  readonly rowLimit: number;
}

function vectorReadPlan(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  maxRows: number,
  guidedChunkIds: readonly string[] | undefined,
  requiredChunkFilter: readonly string[] | undefined,
): DecodedVectorReadPlan | DecodedVectorReadResult {
  if (sourceFilter?.length === 0) {
    return { kind: "ready", rows: [], rowCount: 0, readMode: "exact" };
  }
  const fullStamp = vectorCacheStampForScope(store, capsule.id, sourceFilter, requiredChunkFilter);
  if (fullStamp.n === 0) return { kind: "ready", rows: [], rowCount: 0, readMode: "exact" };
  if (fullStamp.n <= maxRows) {
    return {
      kind: "plan",
      fullStamp,
      stamp: fullStamp,
      chunkFilter: requiredChunkFilter,
      readMode: "exact",
      rowLimit: maxRows,
    };
  }
  if (guidedChunkIds === undefined || guidedChunkIds.length === 0) {
    return { kind: "skipped-too-large", rowCount: fullStamp.n, limit: maxRows };
  }
  const guided = new Set(guidedChunkIds);
  const chunkFilter =
    requiredChunkFilter === undefined
      ? uniqueStrings(guidedChunkIds)
      : uniqueStrings(requiredChunkFilter).filter((chunkId) => guided.has(chunkId));
  const stamp = vectorCacheStampForScope(store, capsule.id, sourceFilter, chunkFilter);
  if (stamp.n === 0) {
    return { kind: "ready", rows: [], rowCount: fullStamp.n, readMode: "guided" };
  }
  return {
    kind: "plan",
    fullStamp,
    stamp,
    chunkFilter,
    readMode: "guided",
    rowLimit: GUIDED_DENSE_RERANK_MAX_ROWS,
  };
}

function decodedRowsForPlan(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  plan: DecodedVectorReadPlan,
): readonly DecodedVectorRow[] {
  const cache = decodeCacheForStore(store);
  const key = decodeCacheKey(capsule, plan.stamp, sourceFilter, plan.chunkFilter);
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const rows = readVectorsForCapsule(store, capsule.id, sourceFilter, plan.chunkFilter).map((row) =>
    decodeVectorRowForIdentity(row, store._internal.contentCipher, capsule.embeddingModelIdentity),
  );
  cache.set(key, rows);
  while (cache.size > MAX_DECODED_VECTOR_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return rows;
}

function readDecodedVectorsForCapsule(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  maxRows: number,
  guidedChunkIds: readonly string[] | undefined,
  requiredChunkFilter: readonly string[] | undefined,
): DecodedVectorReadResult {
  const plan = vectorReadPlan(
    store,
    capsule,
    sourceFilter,
    maxRows,
    guidedChunkIds,
    requiredChunkFilter,
  );
  if (plan.kind !== "plan") return plan;
  if (plan.stamp.n > plan.rowLimit) {
    return { kind: "skipped-too-large", rowCount: plan.stamp.n, limit: plan.rowLimit };
  }
  const rows = decodedRowsForPlan(store, capsule, sourceFilter, plan);
  return {
    kind: "ready",
    rows,
    rowCount: plan.fullStamp.n,
    readMode: plan.readMode,
  };
}

// ─── Citation row reader ─────────────────────────────────────────────────────
// One LEFT JOIN against documents (for the safe display name) + parsed_units (for the
// page/section/character span). All filtered by `capsule_id` so an upstream FK violation
// cannot cross tenants. The `chunk_id IN (…)` list is bounded by the surviving top-K
// candidate set, so the IN clause is never larger than `topK * scope.capsuleIds.length`.
interface CitationRow {
  readonly chunk_id: string;
  readonly capsule_id: string;
  readonly source_id: string;
  readonly document_id: string;
  readonly parsed_unit_id: string | null;
  readonly safe_display_name: string | null;
  readonly page_number: number | null;
  readonly page_label: string | null;
  readonly section_path_json: string | null;
  readonly json_pointer: string | null;
  readonly table_name: string | null;
  readonly row_index: number | null;
  readonly anchor_id: string | null;
  readonly character_start: number | null;
  readonly character_end: number | null;
}

function readCitationRows(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  chunkIds: readonly string[],
): readonly CitationRow[] {
  if (chunkIds.length === 0) return [];
  const placeholders = chunkIds.map((_, i) => `:c${String(i)}`).join(", ");
  const sql = [
    "SELECT c.id AS chunk_id, c.capsule_id, c.source_id, c.document_id, c.parsed_unit_id,",
    "  d.safe_display_name AS safe_display_name,",
    "  COALESCE(pu.page_number, (",
    "    SELECT p.page_number FROM pages p",
    "    WHERE p.capsule_id = c.capsule_id AND p.document_id = c.document_id",
    "      AND p.character_end > p.character_start",
    "      AND p.character_start <= COALESCE(c.character_end, pu.character_end)",
    "      AND p.character_end >= COALESCE(c.character_start, pu.character_start)",
    "    ORDER BY p.page_number ASC LIMIT 1",
    "  )) AS page_number,",
    "  COALESCE(pu.page_label, (",
    "    SELECT p.page_label FROM pages p",
    "    WHERE p.capsule_id = c.capsule_id AND p.document_id = c.document_id",
    "      AND p.character_end > p.character_start",
    "      AND p.character_start <= COALESCE(c.character_end, pu.character_end)",
    "      AND p.character_end >= COALESCE(c.character_start, pu.character_start)",
    "    ORDER BY p.page_number ASC LIMIT 1",
    "  )) AS page_label,",
    "  COALESCE(pu.section_path_json, pu.heading_path_json) AS section_path_json,",
    "  pu.json_pointer, pu.table_name, pu.row_index, pu.anchor_id,",
    "  COALESCE(c.character_start, pu.character_start) AS character_start,",
    "  COALESCE(c.character_end, pu.character_end) AS character_end",
    "FROM chunks c",
    "LEFT JOIN documents d ON d.capsule_id = c.capsule_id AND d.id = c.document_id",
    "LEFT JOIN parsed_units pu",
    "  ON pu.capsule_id = c.capsule_id AND pu.id = c.parsed_unit_id",
    `WHERE c.capsule_id = :capsule_id AND c.id IN (${placeholders})`,
    `AND c.document_id NOT IN (${UNPUBLISHED_INDEX_DOCUMENTS_SQL})`,
  ].join(" ");

  const params: Record<string, string> = { capsule_id: String(capsuleId) };
  for (let i = 0; i < chunkIds.length; i += 1) {
    params[`c${String(i)}`] = chunkIds[i] ?? "";
  }
  const rows = store._internal.db.prepare(sql).all(params);
  return rows as unknown as readonly CitationRow[];
}

// ─── Similarity primitives ───────────────────────────────────────────────────
// Float32 decode. The row blob is a fresh-copied Uint8Array; we wrap it in a Float32Array
// view backed by the same ArrayBuffer. The byteLength must be exactly `dims * 4` — a
// length mismatch indicates DB corruption and we surface a `RetrievalError`.
function decodeEmbedding(row: VectorRow, cipher: StoreContentCipher): Float32Array {
  const embedding = cipher.openVector(row.embedding, row.vector_dimensions * 4);
  if (embedding.byteLength !== row.vector_dimensions * 4) {
    throw new RetrievalError(
      "STORE_READ_FAILED",
      "vector blob length does not match vector_dimensions",
    );
  }
  const copy = new Uint8Array(embedding); // detach from sqlite row buffer / decrypted envelope
  return new Float32Array(copy.buffer, copy.byteOffset, row.vector_dimensions);
}

function shouldL2Normalize(identity: EmbeddingModelIdentity): boolean {
  return identity.normalization === undefined || identity.normalization === "l2";
}

function normalizeVectorForIdentity(
  vector: Float32Array,
  identity: EmbeddingModelIdentity,
): Float32Array {
  return shouldL2Normalize(identity) ? l2NormalizeVector(vector) : new Float32Array(vector);
}

function decodeVectorRowForIdentity(
  row: VectorRow,
  cipher: StoreContentCipher,
  identity: EmbeddingModelIdentity,
): DecodedVectorRow {
  const vector = normalizeVectorForIdentity(decodeEmbedding(row, cipher), identity);
  return { ...row, vector, norm: vectorNorm(vector) };
}

// Local `scoreFor` alias so the fast-path cosine call site below (which needs the
// combined dispatcher for non-cosine metrics) keeps its historical name.
const scoreFor = scoreVector;

// ─── Query embedding ─────────────────────────────────────────────────────────
// Embeds the query once per distinct embedding identity in scope. Different capsules can
// pin different embedding models (#192 invariant), so we cache by the identity tuple to
// avoid duplicate adapter calls when two capsules share the same identity. Returns the
// vector and the dimension the adapter actually produced — the dim is compared to each
// capsule's `vectorDimensions` before any similarity is computed.
interface EmbeddedQuery {
  readonly vector: Float32Array;
  readonly dimensions: number;
}

function fnv1a32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.slice(i, i + 1).codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function embeddingLaneId(identity: EmbeddingModelIdentity): string {
  return `embedding-lane-${fnv1a32(identityKey(identity)).toString(16).padStart(8, "0")}`;
}

function queryEmbeddingCacheKey(identity: EmbeddingModelIdentity, query: string): string {
  return `${identityKey(identity)}\u0000${query}`;
}

// ─── Cross-request embedding caches ─────────────────────────────────────────
// GEN-PERF-LK-002: the grounded-ask path opens a fresh KnowledgeStore per request, and the
// query-embedding + identity-preflight caches used to be request-local Maps — every ask paid
// one preflight probe per identity plus one embedding call per (identity × query variant),
// serially. These caches carry the network results across requests. In-memory only: nothing
// here is persisted or emitted into evidence/diagnostics.
//
// Both caches are scoped PER ADAPTER INSTANCE via WeakMap. Correctness depends on it: two
// adapters can answer the same (identity, query) differently (scripted eval adapters, or a
// reconfigured gateway endpoint), so cache entries must never travel between adapters. Callers
// that construct a fresh adapter per request simply get no cross-request reuse; the BFF holds
// one adapter per live gateway config, so a config change rotates the adapter and drops every
// cache scoped to it. `embedQueryFor` re-validates the response identity on every MISS, and
// the gateway verifier retains the connection's capability proof until explicit verification or
// connection replacement. Actual query responses are still validated on every cache miss.
const QUERY_EMBEDDING_CACHES = new WeakMap<OpenAIEmbeddingAdapter, Map<string, EmbeddedQuery>>();
const QUERY_EMBEDDING_LRU_MAX = 256;

function queryEmbeddingCacheFor(adapter: OpenAIEmbeddingAdapter): Map<string, EmbeddedQuery> {
  const existing = QUERY_EMBEDDING_CACHES.get(adapter);
  if (existing !== undefined) return existing;
  const created = new Map<string, EmbeddedQuery>();
  QUERY_EMBEDDING_CACHES.set(adapter, created);
  return created;
}

function lruTouchQueryEmbedding(
  cache: Map<string, EmbeddedQuery>,
  key: string,
  value: EmbeddedQuery,
): void {
  cache.delete(key);
  if (cache.size >= QUERY_EMBEDDING_LRU_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function queryOutcomeIdentity(
  stored: EmbeddingModelIdentity,
  dimensions: number,
  modelId: string,
  modelRevision: string | undefined,
): EmbeddingModelIdentity {
  const revision = modelRevision ?? (modelId === stored.modelId ? undefined : modelId);
  return {
    provider: stored.provider,
    modelId: stored.modelId,
    vectorDimensions: dimensions,
    vectorMetric: stored.vectorMetric,
    ...(revision !== undefined ? { modelRevision: revision } : {}),
    ...(stored.normalization !== undefined ? { normalization: stored.normalization } : {}),
    ...(stored.instructionVersion !== undefined
      ? { instructionVersion: stored.instructionVersion }
      : {}),
    ...(stored.embeddingSpaceFingerprint !== undefined
      ? { embeddingSpaceFingerprint: stored.embeddingSpaceFingerprint }
      : {}),
    ...(stored.dimensionsParam !== undefined ? { dimensionsParam: stored.dimensionsParam } : {}),
  };
}

function rejectIncompatibleQueryIdentity(
  adapter: OpenAIEmbeddingAdapter,
  modelId: string,
): RetrievalError {
  invalidateEmbeddingCapability(adapter, modelId);
  return new RetrievalError(
    "INCOMPATIBLE_EMBEDDING_IDENTITY",
    "embedding model identity changed — existing capsule vectors require re-indexing",
  );
}

async function embedQueryFor(
  adapter: OpenAIEmbeddingAdapter,
  identity: EmbeddingModelIdentity,
  text: string,
  signal: AbortSignal | undefined,
  logContext: ModelGatewayLogContext | undefined,
): Promise<EmbeddedQuery | RetrievalError> {
  const outcome = await adapter.request({
    endpoint: adapter.endpoint,
    apiKey: adapter.apiKey,
    ...(adapter.apiKeyHeaderName !== undefined
      ? { apiKeyHeaderName: adapter.apiKeyHeaderName }
      : {}),
    modelId: identity.modelId,
    input: shapeEmbeddingQuery(identity, text),
    ...(logContext !== undefined ? { logContext } : {}),
    ...(identity.dimensionsParam !== undefined ? { dimensions: identity.dimensionsParam } : {}),
    ...(adapter.egress !== undefined ? { egress: adapter.egress } : {}),
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!outcome.ok) {
    return new RetrievalError(
      "EMBEDDING_ADAPTER_FAILED",
      `embedding adapter returned ${outcome.kind}`,
    );
  }
  const norm = vectorL2Norm(outcome.value.vector);
  if (!Number.isFinite(norm) || norm <= 0) {
    invalidateEmbeddingCapability(adapter, identity.modelId);
    return new RetrievalError(
      "EMBEDDING_ADAPTER_FAILED",
      "embedding adapter returned an invalid vector",
    );
  }
  const current = queryOutcomeIdentity(
    identity,
    outcome.value.vector.length,
    outcome.value.modelId,
    outcome.value.modelRevision,
  );
  const compatibility = assertCompatibleEmbeddingIdentity(identity, current);
  if (!compatibility.ok) return rejectIncompatibleQueryIdentity(adapter, identity.modelId);
  return {
    vector: normalizeVectorForIdentity(outcome.value.vector, identity),
    dimensions: outcome.value.vector.length,
  };
}

// ─── Citation builder ────────────────────────────────────────────────────────
function parseSectionPath(
  json: string | null,
  cipher: StoreContentCipher,
): readonly string[] | undefined {
  if (json === null) return undefined;
  const opened = cipher.openText(json);
  try {
    const parsed = JSON.parse(opened) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") return undefined;
      out.push(item);
    }
    return out;
  } catch {
    return undefined;
  }
}

function openOptionalText(value: string | null, cipher: StoreContentCipher): string | undefined {
  if (value === null) return undefined;
  const opened = cipher.openText(value);
  return opened.trim().length === 0 ? undefined : opened;
}

function rowCitationPageMetadata(row: CitationRow): Partial<CitationReference> {
  return {
    ...(row.parsed_unit_id !== null ? { parsedUnitId: row.parsed_unit_id } : {}),
    ...(row.page_number !== null ? { pageNumber: row.page_number } : {}),
    ...(row.page_label !== null ? { pageLabel: row.page_label } : {}),
    ...(row.json_pointer !== null ? { jsonPointer: row.json_pointer } : {}),
  };
}

function rowCitationStructuredMetadata(
  row: CitationRow,
  sectionPath: readonly string[] | undefined,
  anchorId: string | undefined,
): Partial<CitationReference> {
  return {
    ...(sectionPath !== undefined ? { sectionPath } : {}),
    ...(anchorId !== undefined ? { anchorId } : {}),
    ...(row.table_name !== null ? { tableName: row.table_name } : {}),
    ...(row.row_index !== null ? { rowIndex: row.row_index } : {}),
    ...(row.character_start !== null ? { characterStart: row.character_start } : {}),
    ...(row.character_end !== null ? { characterEnd: row.character_end } : {}),
  };
}

function rowToCitation(row: CitationRow, cipher: StoreContentCipher): CitationReference {
  const sectionPath = parseSectionPath(row.section_path_json, cipher);
  const anchorId = openOptionalText(row.anchor_id, cipher);
  // Build the citation without `undefined` literals to keep `exactOptionalPropertyTypes`
  // happy. The contract permits omission of each optional field but rejects the explicit
  // `undefined` value.
  return {
    documentId: row.document_id as CitationReference["documentId"],
    capsuleId: row.capsule_id as CitationReference["capsuleId"],
    sourceId: row.source_id as CitationReference["sourceId"],
    chunkId: row.chunk_id as CitationReference["chunkId"],
    safeDisplayName: row.safe_display_name ?? row.document_id,
    ...rowCitationPageMetadata(row),
    ...rowCitationStructuredMetadata(row, sectionPath, anchorId),
  };
}

// ─── Candidate selection + fusion ────────────────────────────────────────────
// Dense and lexical rankings stay separate until reciprocal-rank fusion. Dense scores remain
// vector-space scores; BM25 scores remain SQLite FTS scores where lower is better. The final
// `score` exposed on references is the RRF score, not an additive cosine/BM25 blend.
interface DenseCandidate {
  readonly chunkId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly laneId: string;
  readonly laneKey: string;
  readonly score: number;
}

interface CapsuleScoreResult {
  readonly candidates: readonly DenseCandidate[];
  readonly sawDimensionCompatible: boolean;
  readonly sawIdentityIncompatible: boolean;
}

/** Exported for tests only. */
export interface LexicalCandidate {
  readonly chunkId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly bm25Score: number;
  readonly lexicalPriority: number;
  // Share of the query's term groups this passage contains, in [0, 1] (#4798). Orders the keyword
  // lane and scales the candidate's weight in fusion, so one common word never counts like a
  // passage that matches the whole question. Only a rare exact term lifts that scale.
  readonly coverage: number;
  // Share of the question's weight this passage holds, in [0, 1]. Unlike `coverage` it never
  // saturates, so it orders passages of equal coverage by how much of the question each holds,
  // never by their chunk id (#4882).
  readonly heldShare: number;
  // Whether the passage holds any of the question's words. Decides whether a strict pass found
  // evidence or the OR recall fallback must run, independently of how the passage ranks.
  readonly holdsQuestion: boolean;
  // True when THIS candidate came from the OR recall fallback rather than a strict AND/exact
  // match. Set once per collection pass (see `collectLexicalCandidates`) and carried on the
  // candidate itself — NOT derived from the merged multi-leg `LexicalCollection.usedOrFallback`
  // flag — so a genuine strict match from one chained-question leg is never discounted just
  // because a different leg needed the fallback.
  readonly viaOrFallback: boolean;
  // Whether the passage holds an exact term of the question that few passages hold, such as an
  // identifier (`RARE_EXACT_TERM_MAX_PASSAGES`). Fusion never lets a dense leader pass such a
  // passage (#4882).
  readonly holdsRareExactTerm: boolean;
}

export interface FusedCandidate {
  readonly chunkId: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly score: number;
  readonly provenance: "dense" | "lexical" | "both";
  readonly denseRank?: number;
  readonly denseScore?: number;
  readonly lexicalRank?: number;
  readonly lexicalBm25Score?: number;
  /** Set when the dense-leader floor lifted this candidate (#4882). */
  readonly denseLeaderLifted?: true;
  /** Set when a keyword copy of this passage holds a rare exact term of the question (#4882). */
  readonly holdsRareExactTerm?: true;
}

const RRF_K = 60;
// OR-fallback lexical candidates are recall-only because they may match only ONE query term. A
// fallback-only candidate receives half weight so it remains behind a top dense hit. When the same
// candidate already exists in the dense lane, the fallback contributes metadata but zero score;
// otherwise even half of rank 1 can promote dense rank 2 above dense rank 1 and make a weak lexical
// coincidence override semantic relevance. Every lexical contribution is further scaled by the
// candidate's term-group coverage (#4798): a strict AND match covers every group and keeps full
// weight, a passage that shares one word of a long question contributes that share only. A passage
// with a rare exact term is the exception and always counts in full; see `lexicalFusionWeight`.
const LEXICAL_OR_FALLBACK_RRF_WEIGHT = 0.5;
const LEXICAL_CANDIDATE_LIMIT = 100;
const QUERY_TRANSFORM_MAX_VARIANTS = 4;
const QUERY_TRANSFORM_TIMEOUT_MS = 750;

function vectorMetricFromRow(value: string): EmbeddingVectorMetric | undefined {
  if (value === "cosine" || value === "dot" || value === "euclidean") return value;
  return undefined;
}

function normalizationFromRow(value: string | null): EmbeddingVectorNormalization | undefined {
  if (value === "l2" || value === "none" || value === "unknown") return value;
  return undefined;
}

function identityFromVectorRow(row: DecodedVectorRow): EmbeddingModelIdentity | undefined {
  const vectorMetric = vectorMetricFromRow(row.vector_metric);
  if (vectorMetric === undefined) return undefined;
  const normalization = normalizationFromRow(row.embedding_normalization);
  return {
    provider: row.embedding_model_provider,
    modelId: row.embedding_model_id,
    vectorDimensions: row.vector_dimensions,
    vectorMetric,
    ...(row.embedding_model_revision !== null
      ? { modelRevision: row.embedding_model_revision }
      : {}),
    ...(normalization !== undefined ? { normalization } : {}),
    ...(row.embedding_instruction_version !== null
      ? { instructionVersion: row.embedding_instruction_version }
      : {}),
    ...(row.embedding_space_fingerprint !== null
      ? { embeddingSpaceFingerprint: row.embedding_space_fingerprint }
      : {}),
    ...(row.embedding_dimensions_param !== null
      ? { dimensionsParam: row.embedding_dimensions_param }
      : {}),
  };
}

function denseRowScore(
  metric: EmbeddingVectorMetric,
  queryVector: Float32Array,
  queryNorm: number,
  row: DecodedVectorRow,
): number {
  if (metric !== "cosine") return scoreFor(metric, queryVector, row.vector);
  if (queryNorm === 0 || row.norm === 0) return 0;
  return dotProduct(queryVector, row.vector) / (queryNorm * row.norm);
}

function scoreCapsuleVectors(
  rows: readonly DecodedVectorRow[],
  capsule: KnowledgeCapsule,
  laneId: string,
  laneKey: string,
  queryVector: Float32Array,
  candidateLimit: number,
  minScore: number | undefined,
): CapsuleScoreResult {
  const metric = capsule.embeddingModelIdentity.vectorMetric;
  // Cosine fast path: with the row norm precomputed at decode time and the query norm computed
  // once per scan, cosine = dot / (queryNorm * rowNorm) skips two of the three per-lane
  // accumulations inside the O(rows × dims) hot loop. Both norms use the same summation order
  // as `cosineSimilarity`, so the resulting scores are bit-identical to the single-pass form.
  const queryNorm = metric === "cosine" ? vectorNorm(queryVector) : 0;
  const scored: DenseCandidate[] = [];
  let sawDimensionCompatible = false;
  let sawIdentityIncompatible = false;
  for (const row of rows) {
    // Belt-and-braces: the SQL filter already restricts to `capsule_id = capsule.id`, but
    // we re-assert at decode time so an arbitrary store-bypass cannot leak a row.
    if (row.capsule_id !== String(capsule.id)) continue;
    const rowIdentity = identityFromVectorRow(row);
    if (
      rowIdentity === undefined ||
      !assertCompatibleEmbeddingIdentity(capsule.embeddingModelIdentity, rowIdentity).ok
    ) {
      sawIdentityIncompatible = true;
      continue;
    }
    if (row.vector_dimensions !== queryVector.length) continue;
    sawDimensionCompatible = true;
    const score = denseRowScore(metric, queryVector, queryNorm, row);
    if (minScore !== undefined && score < minScore) continue;
    scored.push({ chunkId: row.chunk_id, capsuleId: capsule.id, laneId, laneKey, score });
  }
  scored.sort(scoreDesc);
  return {
    candidates: scored.slice(0, candidateLimit),
    sawDimensionCompatible,
    sawIdentityIncompatible,
  };
}

interface LexicalIndexCandidateRow {
  readonly chunk_id: string;
  readonly capsule_id: string;
  readonly bm25_score: number;
}

interface LexicalIndexCountRow {
  readonly n: number;
}

interface ExactLexicalIndexCandidateRow extends LexicalIndexCandidateRow {
  readonly exact_text: string;
}

// The lexical rows of one capsule scope.
function countLexicalRowsForCapsuleScope(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  chunkFilter: readonly string[] | undefined,
): number {
  const row = store._internal.db
    .prepare(
      [
        "SELECT COUNT(*) AS n FROM chunk_lexical_index AS li",
        `WHERE li.capsule_id = :capsule_id${sourceFilterClause(
          sourceFilter,
          "li.",
        )}${chunkFilterClause(chunkFilter, "li.")}`,
        `AND li.document_id NOT IN (${UNPUBLISHED_INDEX_DOCUMENTS_SQL})`,
      ].join(" "),
    )
    .get({
      capsule_id: String(capsuleId),
      ...sourceParams(sourceFilter),
      ...chunkParams(chunkFilter),
    }) as LexicalIndexCountRow | undefined;
  return typeof row?.n === "number" ? row.n : 0;
}

function lexicalFtsSql(
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  chunkFilter: readonly string[] | undefined,
): string {
  return [
    "SELECT li.chunk_id AS chunk_id, li.capsule_id AS capsule_id,",
    "  bm25(chunk_lexical_fts) AS bm25_score, li.exact_text AS exact_text",
    "FROM chunk_lexical_fts",
    "JOIN chunk_lexical_index AS li ON li.rowid = chunk_lexical_fts.rowid",
    `WHERE chunk_lexical_fts MATCH :match AND li.capsule_id = :capsule_id${sourceFilterClause(
      sourceFilter,
      "li.",
    )}${chunkFilterClause(chunkFilter, "li.")}`,
    `AND li.document_id NOT IN (${UNPUBLISHED_INDEX_DOCUMENTS_SQL})`,
    "ORDER BY bm25_score ASC, li.chunk_id ASC",
    "LIMIT :limit",
  ].join(" ");
}

function ftsGroupQuery(group: LexicalQueryTermGroup): string {
  const terms = group.terms.map(ftsPhrase);
  if (terms.length === 1) return terms[0] ?? "";
  return `(${terms.join(" OR ")})`;
}

function buildFtsMatchQuery(profile: QueryProfile): string | undefined {
  const groups = profile.lexicalRecallTerms.slice(0, LEXICAL_RECALL_MAX_TERMS);
  if (groups.length === 0) return undefined;
  const operator = profile.strategy === "broad" ? " OR " : " AND ";
  return groups
    .map(ftsGroupQuery)
    .filter((term) => term.length > 0)
    .join(operator);
}

// Recall fallback for the AND-joined strategies: one query term that appears nowhere in the
// index (a typo, a synonym, chit-chat wrapped around the real subject) zeroes out the entire
// lexical lane even though the other terms match well. When the strict query returns no rows
// and there are at least two term groups, one bounded OR retry recovers those candidates; BM25
// ranking still rewards chunks matching more of the terms, and RRF fusion keeps the dense
// lane's view unchanged. Never used for "broad" (already OR) or single-group queries
// (AND === OR there).
function buildFtsOrFallbackQuery(profile: QueryProfile): string | undefined {
  if (profile.strategy === "broad") return undefined;
  const groups = profile.lexicalRecallTerms.slice(0, LEXICAL_RECALL_MAX_TERMS);
  if (groups.length < 2) return undefined;
  return groups
    .map(ftsGroupQuery)
    .filter((term) => term.length > 0)
    .join(" OR ");
}

// How much of the query a passage covers; see `lexicalGroupMatch`. `heldExactTerms` are the exact
// terms the passage was verified to hold.
type CoverageOf = (text: string, heldExactTerms?: readonly string[]) => LexicalGroupMatch;

// The question's exact terms: its identifiers and the phrases it puts in quotes.
function questionExactTerms(profile: QueryProfile): readonly string[] {
  return uniqueStrings([...profile.exactTerms, ...profile.exactPhrases]);
}

// Each term group's specificity in the whole searched scope (#4797): coverage weighs a rare
// identifier above words most passages share, so a passage holding the one specific term of a long
// question is not ranked as if it held one word in many. The statistics pool every admitted capsule
// of the scope, so coverages from different capsules compare on one scale, and they are counted
// once per search, on first use: a strict match that covers every group never counts them. A group
// query the index refuses fails the lexical pass like the keyword query itself would.
function coverageForScope(scope: LexicalScope, profile: QueryProfile): CoverageOf {
  const groups = coverageGroups(profile);
  const exactGroups = exactTermGroups(profile, groups);
  let weights: LexicalCoverageWeights | undefined;
  const weigh = (): LexicalCoverageWeights => {
    const rows = scope.count();
    let absent = 0;
    // Spend at most one extra recall lane on scope counts. Overflow groups retain unit
    // weight so verified exact hits still count toward coverage at every position.
    const measured = groups.slice(0, profile.lexicalRecallTerms.length + LEXICAL_RECALL_MAX_TERMS);
    const weighed = measured.map((group) => {
      const query = ftsGroupQuery(group);
      if (query.length === 0) return 1;
      const held = scope.count(query);
      const weight = lexicalGroupWeight(held, rows, scope.activity);
      if (held === 0) absent += weight;
      return weight;
    });
    return {
      groups: weighed,
      identifying: lexicalGroupWeight(1, rows),
      absent,
      jointWeight: (matched): number | undefined => {
        const query = matched.map(ftsGroupQuery).join(" AND ");
        // The scope memoizes each conjunction across passages and query variants.
        const hits = scope.countJoint(query);
        return hits === undefined ? undefined : lexicalGroupWeight(hits, rows, scope.activity);
      },
    };
  };
  return (text, heldExactTerms = []): LexicalGroupMatch => {
    if (weights === undefined) {
      weights = weigh();
      scope.activity.weightedGroups += weights.groups.length;
    }
    const verified = new Set(heldExactTerms.flatMap((term) => exactGroups.get(term) ?? []));
    const match = lexicalGroupMatch(text, groups, weights, verified);
    scope.activity.weighedPassages += 1;
    if (match.coverage > match.share) scope.activity.weightRaisedPassages += 1;
    return match;
  };
}

function groupKey(group: LexicalQueryTermGroup): string {
  return group.terms.join("\u0000");
}

// The question's term groups a passage's coverage is measured against: the keyword search's own
// groups, plus every identifier the keyword group limit left out and every word of a quoted phrase
// that is too short for the keyword search. The exact-term reader still finds a passage by such a
// term, and that verified match must not count as no coverage.
function coverageGroups(profile: QueryProfile): readonly LexicalQueryTermGroup[] {
  const groups = profile.lexicalRecallTerms;
  const known = new Set(groups.map(groupKey));
  const dropped = lexicalQueryTermGroups([
    ...profile.exactTerms,
    ...profile.exactPhrases.flatMap(tokenise).slice(0, MAX_QUESTION_EXACT_TERMS),
  ]).filter((group) => !known.has(groupKey(group)));
  return dropped.length === 0 ? groups : [...groups, ...dropped];
}

// The positions of the term groups each exact term stands for. A passage verified to hold the term
// holds these groups, also where its text splits into other tokens than the question does: "a.b"
// is held by "a.b--c", which the token pattern reads as one longer token.
function exactTermGroups(
  profile: QueryProfile,
  groups: readonly LexicalQueryTermGroup[],
): ReadonlyMap<string, readonly number[]> {
  const positions = new Map(groups.map((group, index) => [groupKey(group), index]));
  const positionsOf = (terms: readonly string[]): readonly number[] =>
    lexicalQueryTermGroups(terms).flatMap((group) => positions.get(groupKey(group)) ?? []);
  return new Map([
    ...profile.exactPhrases.map((phrase) => [phrase, positionsOf(tokenise(phrase))] as const),
    ...profile.exactTerms.map((term) => [term, positionsOf([term])] as const),
  ]);
}

function readFtsCandidatesForCapsule(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  chunkFilter: readonly string[] | undefined,
  matchQuery: string,
  limit: number,
  coverageOf: CoverageOf,
): readonly LexicalCandidate[] {
  const rows = store._internal.db.prepare(lexicalFtsSql(sourceFilter, chunkFilter)).all({
    capsule_id: String(capsuleId),
    match: matchQuery,
    limit,
    ...sourceParams(sourceFilter),
    ...chunkParams(chunkFilter),
  }) as unknown as readonly ExactLexicalIndexCandidateRow[];
  return rows.map((row) => ({
    chunkId: row.chunk_id,
    capsuleId: row.capsule_id as KnowledgeCapsuleId,
    bm25Score: row.bm25_score,
    lexicalPriority: 0,
    ...keywordCoverage(coverageOf(row.exact_text)),
    // Overwritten by `collectLexicalCandidates` with the actual per-pass fallback status.
    viaOrFallback: false,
    holdsRareExactTerm: false,
  }));
}

type LexicalCoverage = Pick<LexicalCandidate, "coverage" | "heldShare" | "holdsQuestion">;

function keywordCoverage(match: LexicalGroupMatch): LexicalCoverage {
  const { coverage, heldShare } = match;
  return { coverage, heldShare, holdsQuestion: coverage > 0 };
}

type ExactHoldersByPod = ReadonlyMap<string, readonly ExactTermHolder[]>;

// The passages of the scope that hold an exact term of the question, by Knowledge Pod. Read at most
// once per question leg: the strict pass and the OR recovery look for the same terms.
function exactHoldersForScope(scope: LexicalScope, profile: QueryProfile): () => ExactHoldersByPod {
  let byPod: Map<string, ExactTermHolder[]> | undefined;
  return () => {
    if (byPod !== undefined) return byPod;
    const found = new Map<string, ExactTermHolder[]>();
    const questionQueries = coverageGroups(profile).map(ftsGroupQuery);
    const read = readExactTermHolders(
      scope.passages,
      questionExactTerms(profile),
      questionQueries.filter((query) => query.length > 0),
    );
    scope.activity.exactTermPassages += read.holders.length;
    scope.activity.exactReadsAtBound += read.readsAtBound;
    for (const holder of read.holders) {
      const pod = found.get(holder.capsuleId);
      if (pod === undefined) found.set(holder.capsuleId, [holder]);
      else pod.push(holder);
    }
    byPod = found;
    return found;
  };
}

/**
 * Exact-term hits rank by the share of the question they hold, after every keyword match of the
 * same coverage, never by length (#4781, #4798).
 */
function exactCandidate(holder: ExactTermHolder, search: LexicalLeg): LexicalCandidate {
  return {
    chunkId: holder.chunkId,
    capsuleId: holder.capsuleId as KnowledgeCapsuleId,
    bm25Score: 0,
    ...keywordCoverage(search.coverageOf(holder.exactText, holder.terms)),
    lexicalPriority: holder.terms.length,
    // Overwritten by `collectLexicalCandidates` with the actual per-pass fallback status.
    viaOrFallback: false,
    holdsRareExactTerm: holder.terms.some(search.scope.isRare),
  };
}

interface LexicalCollection {
  readonly candidates: readonly LexicalCandidate[];
  readonly indexedRowCount: number;
  readonly queryError: boolean;
  // True when at least one in-scope capsule's `rawContentRelease` policy denied the
  // lexical lane (see `isRawContentReleaseAllowed`). Threaded through to `SearchState` so
  // `selectTopCandidates` reports `policy-denied` instead of a generic empty result.
  readonly policyDenied: boolean;
  // True when the candidates came from the OR recall fallback rather than the strict
  // strategy query. Fallback matches are weaker evidence (they can match a single term), so
  // fusion discounts their reciprocal-rank contribution — see LEXICAL_OR_FALLBACK_RRF_WEIGHT.
  readonly usedOrFallback: boolean;
}

function boundedCandidateBudget(topK: number, multiplier: number, extraCap: number): number {
  const base = Math.max(1, topK);
  return Math.max(base, Math.min(base * multiplier, base + extraCap));
}

function candidateBudgets(topK: number, profile: QueryProfile): CandidateBudgets {
  if (profile.strategy === "exact") {
    const dense = boundedCandidateBudget(topK, 12, 96);
    const lexical = Math.min(LEXICAL_CANDIDATE_LIMIT, boundedCandidateBudget(topK, 14, 128));
    return {
      denseCandidateBudget: dense,
      lexicalCandidateBudget: lexical,
      fusedCandidateBudget: lexical,
    };
  }
  if (profile.strategy === "broad") {
    const dense = boundedCandidateBudget(topK, 10, 64);
    const lexical = Math.min(LEXICAL_CANDIDATE_LIMIT, boundedCandidateBudget(topK, 8, 64));
    return {
      denseCandidateBudget: dense,
      lexicalCandidateBudget: lexical,
      fusedCandidateBudget: dense,
    };
  }
  const dense = boundedCandidateBudget(topK, 8, 64);
  const lexical = Math.min(LEXICAL_CANDIDATE_LIMIT, boundedCandidateBudget(topK, 10, 80));
  return {
    denseCandidateBudget: dense,
    lexicalCandidateBudget: lexical,
    fusedCandidateBudget: Math.max(dense, lexical),
  };
}

function lexicalCandidateLimit(topK: number, profile: QueryProfile): number {
  return candidateBudgets(topK, profile).lexicalCandidateBudget;
}

interface LexicalCapsuleCollection {
  readonly candidates: readonly LexicalCandidate[];
  readonly indexedRowCount: number;
  readonly policyDenied: boolean;
}

interface CapsuleLexicalScope {
  readonly sourceFilter: readonly KnowledgeSourceId[] | undefined;
  readonly chunkFilter: readonly string[] | undefined;
}

// One leg of the question (the question itself or a part of it) in the searched scope; shared by the
// leg's strict pass and its OR recovery.
interface LexicalLeg {
  readonly scope: LexicalScope;
  readonly coverageOf: CoverageOf;
  readonly exactHolders: () => ExactHoldersByPod;
}

function mergeExactLexicalCandidates(
  byKey: Map<string, LexicalCandidate>,
  capsule: KnowledgeCapsule,
  leg: LexicalLeg,
): void {
  for (const holder of leg.exactHolders().get(String(capsule.id)) ?? []) {
    const candidate = exactCandidate(holder, leg);
    const key = candidateKey(candidate);
    const existing = byKey.get(key);
    const promoted =
      existing === undefined
        ? candidate
        : {
            ...candidate,
            bm25Score: existing.bm25Score,
            coverage: Math.max(candidate.coverage, existing.coverage),
            heldShare: Math.max(candidate.heldShare, existing.heldShare),
            holdsQuestion: candidate.holdsQuestion || existing.holdsQuestion,
          };
    byKey.set(key, keepLexicalCopy(existing, promoted, lexicalCandidateAsc));
  }
}

// One keyword query and whether it required every term group (the AND strategies' strict pass).
interface LexicalMatch {
  readonly query: string | undefined;
  readonly requiresAllGroups: boolean;
  readonly leg: LexicalLeg;
}

// A strict AND match contains every term group by construction, so it covers the whole query
// even where the index tokenizer and the query analysis split an identifier differently.
function lexicalMatchCoverage(match: LexicalMatch): CoverageOf {
  if (match.requiresAllGroups) return () => ({ coverage: 1, heldShare: 1, share: 1 });
  return match.leg.coverageOf;
}

function readMatchedCandidates(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  chunkFilter: readonly string[] | undefined,
  limit: number,
  match: LexicalMatch,
): Map<string, LexicalCandidate> {
  if (match.query === undefined) return new Map();
  const candidates = readFtsCandidatesForCapsule(
    store,
    capsuleId,
    sourceFilter,
    chunkFilter,
    match.query,
    limit,
    lexicalMatchCoverage(match),
  );
  return new Map(
    candidates.map((candidate) => [
      `${String(candidate.capsuleId)}|${candidate.chunkId}`,
      candidate,
    ]),
  );
}

// The keyword and exact-term candidates of one capsule, each with its specificity-weighted
// coverage of the question, best first.
function readCapsuleCandidates(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  scope: CapsuleLexicalScope,
  limit: number,
  match: LexicalMatch,
): readonly LexicalCandidate[] {
  const { sourceFilter, chunkFilter } = scope;
  const byKey = readMatchedCandidates(store, capsule.id, sourceFilter, chunkFilter, limit, match);
  mergeExactLexicalCandidates(byKey, capsule, match.leg);
  return [...byKey.values()].sort(lexicalCandidateAsc).slice(0, limit);
}

function collectLexicalCandidatesForCapsule(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  chunkFilter: readonly string[] | undefined,
  limit: number,
  match: LexicalMatch,
): LexicalCapsuleCollection {
  const indexedRowCount = countLexicalRowsForCapsuleScope(
    store,
    capsule.id,
    sourceFilter,
    chunkFilter,
  );
  if (indexedRowCount === 0) return { candidates: [], indexedRowCount, policyDenied: false };
  if (!isRawContentReleaseAllowed(capsule)) {
    // The capsule's governance was tightened after its lexical rows were persisted
    // (capsule-lifecycle.ts marks it `stale` but does not purge the FTS index). Refuse to
    // surface those rows rather than trusting stale on-disk state.
    return { candidates: [], indexedRowCount, policyDenied: true };
  }
  return {
    candidates: readCapsuleCandidates(store, capsule, { sourceFilter, chunkFilter }, limit, match),
    indexedRowCount,
    policyDenied: false,
  };
}

function collectLexicalCandidates(
  store: KnowledgeStore,
  capsules: readonly KnowledgeCapsule[],
  scope: RetrievalScopeInput,
  profile: QueryProfile,
  topK: number,
  chunkFilter: readonly string[] | undefined,
  searched: LexicalScope,
): LexicalCollection {
  const leg: LexicalLeg = {
    scope: searched,
    coverageOf: coverageForScope(searched, profile),
    exactHolders: exactHoldersForScope(searched, profile),
  };
  const strict = collectLexicalCandidatesPass(
    store,
    capsules,
    scope,
    profile,
    topK,
    {
      query: buildFtsMatchQuery(profile),
      requiresAllGroups: profile.strategy !== "broad",
      leg,
    },
    chunkFilter,
  );
  // Whole-lane OR fallback: only when the strict AND pass found NOTHING across every in-scope
  // capsule (and the pass didn't hard-fail) do we retry once with OR. Running the fallback per
  // capsule instead would dilute ranking whenever a sibling capsule matches the strict query
  // well. `strict.policyDenied` is deliberately NOT part of this short-circuit (regression for
  // AUDIT-E1819-001): a denied capsule already contributes zero rows to `strict.candidates` (see
  // `collectLexicalCandidatesForCapsule`), so retrying the fallback here only ever surfaces
  // candidates from the scope's non-denied members — it must not be suppressed scope-wide just
  // because a co-selected sealed/denied sibling is also present.
  // A row that covers none of the question never enters fusion, so only covering rows count as
  // found: an exact phrase of stop words alone must not suppress the recovery below.
  if (strict.queryError || strict.candidates.some((candidate) => candidate.holdsQuestion))
    return strict;
  const fallbackQuery = buildFtsOrFallbackQuery(profile);
  if (fallbackQuery === undefined) return strict;
  const fallback = collectLexicalCandidatesPass(
    store,
    capsules,
    scope,
    profile,
    topK,
    { query: fallbackQuery, requiresAllGroups: false, leg },
    chunkFilter,
  );
  return {
    ...fallback,
    // Tag every candidate from THIS pass as fallback-sourced. Fusion applies the discount
    // per-candidate (see `fuseCandidates`), so this only ever affects this query variant's own
    // lexical evidence — never a different chained-question leg's strict match merged in later.
    candidates: fallback.candidates.map((candidate) => ({ ...candidate, viaOrFallback: true })),
    usedOrFallback: fallback.candidates.length > 0,
  };
}

function collectLexicalCandidatesPass(
  store: KnowledgeStore,
  capsules: readonly KnowledgeCapsule[],
  scope: RetrievalScopeInput,
  profile: QueryProfile,
  topK: number,
  match: LexicalMatch,
  chunkFilter: readonly string[] | undefined,
): LexicalCollection {
  const limit = lexicalCandidateLimit(topK, profile);
  const out: LexicalCandidate[] = [];
  let indexedRowCount = 0;
  let policyDenied = false;
  try {
    for (const capsule of capsules) {
      const collected = collectLexicalCandidatesForCapsule(
        store,
        capsule,
        sourceFilterForCapsule(scope.sourceFilter, capsule),
        chunkFilter,
        limit,
        match,
      );
      indexedRowCount += collected.indexedRowCount;
      policyDenied ||= collected.policyDenied;
      // Every admitted pod is read before the budget applies: the best candidates of the whole
      // scope are kept, never the first pods' (audit of #4831).
      out.push(...collected.candidates);
    }
  } catch (cause) {
    const { activity } = match.leg.scope;
    activity.failedPasses += 1;
    activity.failureKind ??= knowledgeErrorKind(cause);
    return {
      candidates: [],
      indexedRowCount,
      queryError: true,
      policyDenied,
      usedOrFallback: false,
    };
  }
  return {
    candidates: [...out].sort(lexicalCandidateAsc).slice(0, limit),
    indexedRowCount,
    policyDenied,
    queryError: false,
    usedOrFallback: false,
  };
}

function oversampleTopK(topK: number, profile: QueryProfile): number {
  return candidateBudgets(topK, profile).denseCandidateBudget;
}

function scoreDesc(
  a: { readonly score: number; readonly chunkId: string },
  b: { readonly score: number; readonly chunkId: string },
): number {
  if (b.score !== a.score) return b.score - a.score;
  // Stable tiebreak by chunkId so reordering of equal-score rows is deterministic across
  // platforms — important for the snapshot tests in #200.
  return a.chunkId.localeCompare(b.chunkId);
}

function lexicalCandidateAsc(a: LexicalCandidate, b: LexicalCandidate): number {
  // A passage that covers more of the question ranks first; an exact-term hit or a keyword score
  // only orders passages of equal coverage (#4798).
  const coverage = b.coverage - a.coverage;
  if (coverage !== 0) return coverage;
  const priority = b.lexicalPriority - a.lexicalPriority;
  if (priority !== 0) return priority;
  // Of two candidates with equal coverage and priority, a strict match ranks before a fallback
  // one. Which copy of one chunk several legs found is kept is `dedupeLexicalCandidates`'s rule.
  if (a.viaOrFallback !== b.viaOrFallback) return a.viaOrFallback ? 1 : -1;
  if (a.bm25Score !== b.bm25Score) return a.bm25Score - b.bm25Score;
  // Exact-term hits have no keyword score: the share of the question they hold orders them, and
  // the chunk id only keeps truly equal passages deterministic (#4882).
  const held = b.heldShare - a.heldShare;
  if (held !== 0) return held;
  return a.chunkId.localeCompare(b.chunkId);
}

// Whether nothing before the held share orders two neighbours of the keyword lane.
function settledByHeldShare(a: LexicalCandidate, b: LexicalCandidate): boolean {
  const keys = (candidate: LexicalCandidate): string =>
    JSON.stringify([
      candidate.coverage,
      candidate.lexicalPriority,
      candidate.viaOrFallback,
      candidate.bm25Score,
    ]);
  return a.heldShare !== b.heldShare && keys(a) === keys(b);
}

function provenanceRank(candidate: FusedCandidate): number {
  if (candidate.provenance === "both") return 0;
  if (candidate.provenance === "lexical") return 1;
  return 2;
}

function fusedScoreDesc(a: FusedCandidate, b: FusedCandidate): number {
  if (b.score !== a.score) return b.score - a.score;
  const provenance = provenanceRank(a) - provenanceRank(b);
  if (provenance !== 0) return provenance;
  return a.chunkId.localeCompare(b.chunkId);
}

function rrf(rank: number): number {
  return 1 / (RRF_K + rank);
}

function upsertFusedCandidate(
  byKey: Map<string, FusedCandidate>,
  key: string,
  patch: Partial<FusedCandidate> & Pick<FusedCandidate, "chunkId" | "capsuleId">,
  increment: number,
): void {
  const existing = byKey.get(key);
  if (existing === undefined) {
    byKey.set(key, {
      chunkId: patch.chunkId,
      capsuleId: patch.capsuleId,
      score: increment,
      provenance: patch.denseRank === undefined ? "lexical" : "dense",
      ...(patch.denseRank !== undefined ? { denseRank: patch.denseRank } : {}),
      ...(patch.denseScore !== undefined ? { denseScore: patch.denseScore } : {}),
      ...(patch.lexicalRank !== undefined ? { lexicalRank: patch.lexicalRank } : {}),
      ...(patch.lexicalBm25Score !== undefined ? { lexicalBm25Score: patch.lexicalBm25Score } : {}),
      ...(patch.holdsRareExactTerm === true ? { holdsRareExactTerm: true } : {}),
    });
    return;
  }
  const denseRank = bestDenseRank(existing.denseRank, patch.denseRank);
  byKey.set(key, {
    ...existing,
    ...patch,
    ...(denseRank === undefined ? {} : { denseRank }),
    score: existing.score + increment,
    provenance: "both",
  });
}

// A chunk that several query variants' dense lanes hold keeps its best rank, so a lane leader is
// never hidden behind its rank in a later lane (#4882).
function bestDenseRank(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.min(left, right);
}

// What the match itself is worth, by how much of the question it covers and how it was found; see
// LEXICAL_OR_FALLBACK_RRF_WEIGHT.
function lexicalMatchWeight(candidate: LexicalCandidate, denseHeld: boolean): number {
  if (!candidate.viaOrFallback) return candidate.coverage;
  return denseHeld ? 0 : LEXICAL_OR_FALLBACK_RRF_WEIGHT * candidate.coverage;
}

// What a keyword candidate's rank counts for in fusion. A verified term that only a few passages
// hold identifies its passage, whatever else the question says ("Where is E410 mentioned?"), so
// there the rank counts in full (#4842).
function lexicalFusionWeight(candidate: LexicalCandidate, denseHeld: boolean): number {
  return candidate.holdsRareExactTerm ? 1 : lexicalMatchWeight(candidate, denseHeld);
}

/** Reciprocal-rank fusion of both lanes over every query variant. Exported for tests only. */
export function fuseCandidates(
  denseCandidates: readonly DenseCandidate[],
  lexicalCandidates: readonly LexicalCandidate[],
  limit: number,
): readonly FusedCandidate[] {
  const byKey = new Map<string, FusedCandidate>();
  for (const rankedDense of denseCandidateLanes(denseCandidates)) {
    rankedDense.forEach((candidate, index) => {
      const rank = index + 1;
      const key = candidateKey(candidate);
      upsertFusedCandidate(
        byKey,
        key,
        {
          chunkId: candidate.chunkId,
          capsuleId: candidate.capsuleId,
          denseRank: rank,
          denseScore: candidate.score,
        },
        rrf(rank),
      );
    });
  }
  const rankedLexical = [...lexicalCandidates].sort(lexicalCandidateAsc);
  rankedLexical.forEach((candidate, index) => {
    const rank = index + 1;
    const key = candidateKey(candidate);
    const existing = byKey.get(key);
    const increment = lexicalFusionWeight(candidate, existing?.denseRank !== undefined) * rrf(rank);
    // A keyword row that covers none of the question adds nothing and never enters on its own.
    if (increment === 0 && existing === undefined) return;
    upsertFusedCandidate(
      byKey,
      key,
      {
        chunkId: candidate.chunkId,
        capsuleId: candidate.capsuleId,
        lexicalRank: rank,
        lexicalBm25Score: candidate.bm25Score,
        ...(candidate.holdsRareExactTerm ? { holdsRareExactTerm: true as const } : {}),
      },
      increment,
    );
  });
  return keepDenseLeaders([...byKey.values()].sort(fusedScoreDesc)).slice(0, limit);
}

// The dense lane's leaders keep a floor in the fused order (#4882). Keyword hits that resemble the
// question also rank high in the dense lane, so they collect credit from both lanes; a question
// that names a source ("as reported by TechCrunch") fills the keyword lane with such passages and
// pushed the dense lane's answer, which never names the source, out of the results. The candidate
// with best dense rank r (r <= DENSE_LEADER_COUNT; with several query variants, the first such
// candidate in fused order) never falls below fused position 2r, except behind a passage that
// holds a rare exact term of the question, such as an identifier: a lift never passes it.
// Position 1 is never taken by a lift: it stays with whichever lane earned it. Later diversity
// selection may still reorder.
const DENSE_LEADER_COUNT = 3;

/** Exported for tests only. */
export function keepDenseLeaders(sorted: readonly FusedCandidate[]): readonly FusedCandidate[] {
  const order = [...sorted];
  for (let rank = 1; rank <= DENSE_LEADER_COUNT; rank += 1) {
    const at = order.findIndex((candidate) => candidate.denseRank === rank);
    if (at === -1) continue;
    const target = liftTarget(order, at, 2 * rank - 1);
    const ahead = order[target - 1];
    const anchor = order[target];
    const leader = order[at];
    if (target >= at || ahead === undefined || anchor === undefined || leader === undefined) {
      continue;
    }
    order.splice(at, 1);
    // Later steps re-sort by score and break ties by this order, so the lifted score lies between
    // the two candidates it lands between and never passes the one ahead of its target.
    order.splice(target, 0, {
      ...leader,
      score: (ahead.score + anchor.score) / 2,
      denseLeaderLifted: true,
    });
  }
  return order;
}

// The position a leader at `at` is lifted to: its floor, but never ahead of a passage that holds a
// rare exact term of the question, such as an identifier, which identifies that passage (#4882).
function liftTarget(order: readonly FusedCandidate[], at: number, floor: number): number {
  let target = floor;
  for (let index = floor; index < at; index += 1) {
    if (order[index]?.holdsRareExactTerm === true) target = index + 1;
  }
  return target;
}

function denseCandidateLanes(candidates: readonly DenseCandidate[]): readonly DenseCandidate[][] {
  const byLane = new Map<string, DenseCandidate[]>();
  for (const candidate of dedupeDenseCandidates(candidates)) {
    const bucket = byLane.get(candidate.laneKey);
    if (bucket === undefined) {
      byLane.set(candidate.laneKey, [candidate]);
    } else {
      bucket.push(candidate);
    }
  }
  return [...byLane.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, laneCandidates]) => [...laneCandidates].sort(scoreDesc));
}

function dedupeDenseCandidates(candidates: readonly DenseCandidate[]): readonly DenseCandidate[] {
  const byKey = new Map<string, DenseCandidate>();
  for (const candidate of candidates) {
    const key = `${candidate.laneKey}|${String(candidate.capsuleId)}|${candidate.chunkId}`;
    const existing = byKey.get(key);
    if (existing === undefined || candidate.score > existing.score) byKey.set(key, candidate);
  }
  return [...byKey.values()];
}

/**
 * One copy per passage: the one that adds most to it in fusion. `denseKeys` are the passages the
 * dense lane holds, as `candidateKey` spells them. Exported for tests only.
 */
export function dedupeLexicalCandidates(
  candidates: readonly LexicalCandidate[],
  denseKeys: ReadonlySet<string>,
): readonly LexicalCandidate[] {
  const byKey = new Map<string, LexicalCandidate>();
  const rare = new Set(candidates.filter((copy) => copy.holdsRareExactTerm).map(candidateKey));
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    // A rare term counts in full whichever copy is kept, so there the better keyword rank decides.
    const prefer = rare.has(key) ? lexicalCandidateAsc : preferredCopy(denseKeys.has(key));
    byKey.set(key, keepLexicalCopy(byKey.get(key), candidate, prefer));
  }
  return [...byKey.values()];
}

/** Exported for tests only. */
export function candidateKey(candidate: Pick<LexicalCandidate, "capsuleId" | "chunkId">): string {
  return `${String(candidate.capsuleId)}|${candidate.chunkId}`;
}

/**
 * The copy of one passage that `prefer` ranks first, holding a rare exact term when any copy
 * does. Which copy wins decides only the passage's rank inputs; whether it holds an identifier is
 * a fact about the passage, so it survives every merge of copies from lanes, passes and legs
 * (#4882). Exported for tests only.
 */
export function keepLexicalCopy(
  existing: LexicalCandidate | undefined,
  candidate: LexicalCandidate,
  prefer: (a: LexicalCandidate, b: LexicalCandidate) => number,
): LexicalCandidate {
  if (existing === undefined) return candidate;
  const winner = prefer(candidate, existing) < 0 ? candidate : existing;
  const rare = candidate.holdsRareExactTerm || existing.holdsRareExactTerm;
  return winner.holdsRareExactTerm === rare ? winner : { ...winner, holdsRareExactTerm: rare };
}

// Which copy of one passage that several question legs found keeps its lexical credit: the one whose
// match weighs more (a passage with a rare term keeps its best-ranked copy instead). A strict match of one part of the question that covers little of it no
// longer hides a recovered match that covers all of another part (#4842), and a recovered copy still
// never hides a strict one where the dense lane found the passage too, because there it adds
// nothing. Copies of equal weight keep the one that ranks first in the keyword lane.
function preferredCopy(denseHeld: boolean): (a: LexicalCandidate, b: LexicalCandidate) => number {
  return (a, b) => {
    const weight = lexicalMatchWeight(b, denseHeld) - lexicalMatchWeight(a, denseHeld);
    return weight === 0 ? lexicalCandidateAsc(a, b) : weight;
  };
}

function uniqueQueries(queries: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const query of queries) {
    const trimmed = query.trim();
    if (trimmed.length === 0) continue;
    const key = normaliseForSearch(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

async function withQueryTransformTimeout(
  promise: Promise<readonly string[]>,
  timeoutMs: number,
): Promise<readonly string[] | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => {
          resolve(undefined);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function searchQueriesFor(
  query: string,
  profile: QueryProfile,
  options: SearchOptions,
): Promise<readonly string[]> {
  // Chained multi-part questions are decomposed deterministically for EVERY strategy: each
  // part retrieves its own evidence and RRF merges the legs. Single-part queries decompose to
  // [] and behave exactly as before.
  const baseQueries = uniqueQueries([query, ...decomposeChainedQuery(query)]);
  if (profile.strategy !== "broad" || options.queryTransformer === undefined) {
    return baseQueries.slice(0, QUERY_TRANSFORM_MAX_VARIANTS);
  }
  const variants = await withQueryTransformTimeout(
    options.queryTransformer.rewrite({
      query,
      strategy: "broad",
      maxVariants: QUERY_TRANSFORM_MAX_VARIANTS,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }),
    options.queryTransformTimeoutMs ?? QUERY_TRANSFORM_TIMEOUT_MS,
  );
  if (variants === undefined) return baseQueries.slice(0, QUERY_TRANSFORM_MAX_VARIANTS);
  return uniqueQueries([...baseQueries, ...variants]).slice(0, QUERY_TRANSFORM_MAX_VARIANTS);
}

function mergeLexicalCollections(
  collections: readonly LexicalCollection[],
  dense: readonly DenseCandidate[],
): LexicalCollection {
  let indexedRowCount = 0;
  let queryError = false;
  let policyDenied = false;
  let usedOrFallback = false;
  const candidates: LexicalCandidate[] = [];
  for (const collection of collections) {
    indexedRowCount = Math.max(indexedRowCount, collection.indexedRowCount);
    queryError ||= collection.queryError;
    policyDenied ||= collection.policyDenied;
    usedOrFallback ||= collection.usedOrFallback;
    candidates.push(...collection.candidates);
  }
  return {
    candidates: dedupeLexicalCandidates(candidates, new Set(dense.map(candidateKey))),
    indexedRowCount,
    queryError,
    policyDenied,
    usedOrFallback,
  };
}

function guidedChunkIdsForCapsule(
  candidates: readonly LexicalCandidate[],
  capsuleId: KnowledgeCapsuleId,
): readonly string[] | undefined {
  const chunkIds: string[] = [];
  for (const candidate of candidates) {
    if (String(candidate.capsuleId) !== String(capsuleId)) continue;
    chunkIds.push(candidate.chunkId);
  }
  if (chunkIds.length === 0) return undefined;
  return uniqueStrings(chunkIds);
}

// ─── Main entry point ────────────────────────────────────────────────────────
// `searchVectorsForScope` keeps the retrieval legs separate until fusion:
//   1. Resolve every in-scope capsule (skip ids that no longer exist).
//   2. Embed the query once per distinct identity tuple.
//   3. Per capsule: read vectors, dense-score, and keep dense candidates.
//   4. Query the SQLite FTS5/BM25 lexical index independently.
//   5. Fuse dense rank + lexical BM25 rank with RRF.
//   6. Read citation metadata for the surviving fused candidates.
//
// Returns either the ranked references or a structured failure reason — never throws on
// expected paths (embedding failure, dim mismatch). Throws `RetrievalError` only on
// store-corruption invariants (e.g. blob length mismatch).
export interface SearchOutcome {
  readonly references: readonly RetrievalReference[];
  // Set when the search produced no references for a reason the runner needs to
  // discriminate. `noEvidence` mirrors `RetrievalResult` (same vocabulary).
  readonly noEvidenceReason?: RetrievalNoEvidenceReason;
  // True when a dense embedding lane degraded but lexical candidates kept the
  // result non-empty. Observability signal only — does not change which references
  // are returned.
  readonly embeddingDegraded?: true;
  readonly diagnostics: RetrievalDiagnostics;
}

// Tracks the accumulated state of a single search pass. Hoisted out of the entry function
// so the orchestrator stays under the cyclomatic-complexity budget (the per-capsule loop
// has 4 distinct branches; bundling them into one function pushes it past the lint cap).
interface SearchState {
  readonly candidates: DenseCandidate[];
  readonly lanes: Map<string, EmbeddingLaneState>;
  readonly vectorIndexDiagnostics: RetrievalVectorIndexDiagnostics[];
  anyVectorSeen: boolean;
  anyDimensionCompatible: boolean;
  anyIdentityIncompatible: boolean;
  readonly refusedCentralEmbeddingCapsuleIds: KnowledgeCapsuleId[];
  admittedPodCount: number;
  embeddingFailed: boolean;
  embeddingPolicyDenied: boolean;
  denseSkippedTooLarge: boolean;
  denseGuided: boolean;
  denseAnn: boolean;
}

interface EmbeddingLaneState {
  readonly laneId: string;
  readonly laneKey: string;
  readonly capsuleIds: Set<string>;
  readonly keywordOnlyCapsuleIds: Set<string>;
  status: RetrievalEmbeddingLaneStatus;
  queryEmbeddingRequested: boolean;
  vectorCount: number;
  denseCandidateCount: number;
  denseSearchRan: boolean;
}

function emptyState(): SearchState {
  return {
    candidates: [],
    lanes: new Map(),
    vectorIndexDiagnostics: [],
    anyVectorSeen: false,
    anyDimensionCompatible: false,
    anyIdentityIncompatible: false,
    refusedCentralEmbeddingCapsuleIds: [],
    admittedPodCount: 0,
    embeddingFailed: false,
    embeddingPolicyDenied: false,
    denseSkippedTooLarge: false,
    denseGuided: false,
    denseAnn: false,
  };
}

function laneStateFor(state: SearchState, capsule: KnowledgeCapsule): EmbeddingLaneState {
  const laneKey = identityKey(capsule.embeddingModelIdentity);
  const laneId = embeddingLaneId(capsule.embeddingModelIdentity);
  const existing = state.lanes.get(laneKey);
  if (existing !== undefined) {
    existing.capsuleIds.add(String(capsule.id));
    return existing;
  }
  const created: EmbeddingLaneState = {
    laneId,
    laneKey,
    capsuleIds: new Set([String(capsule.id)]),
    keywordOnlyCapsuleIds: new Set(),
    status: "no-vectors",
    queryEmbeddingRequested: false,
    vectorCount: 0,
    denseCandidateCount: 0,
    denseSearchRan: false,
  };
  state.lanes.set(laneKey, created);
  return created;
}

function markLaneStatus(lane: EmbeddingLaneState, status: RetrievalEmbeddingLaneStatus): void {
  if (status === "searched") lane.denseSearchRan = true;
  if (lane.status === "policy-denied") return;
  if (lane.status === "identity-incompatible" || lane.status === "embedding-failed") return;
  if (lane.status === "degraded" && status === "searched") return;
  lane.status = status;
}

type IdentityPreflightResult = "ok" | "incompatible" | "failed";

function hasHardenedEmbeddingSpace(identity: EmbeddingModelIdentity): boolean {
  return (
    identity.normalization === "l2" &&
    identity.instructionVersion !== undefined &&
    identity.embeddingSpaceFingerprint !== undefined
  );
}

// Request-local promises coalesce pods/variants; the gateway verifier owns the connection's
// startup proof. Retrieval never renews it on a timer or turns a failed proof into a probe storm.
function ensureIdentityPreflight(
  adapter: OpenAIEmbeddingAdapter,
  identity: EmbeddingModelIdentity,
  signal: AbortSignal | undefined,
  inFlight: Map<string, Promise<IdentityPreflightResult>>,
  logContext: ModelGatewayLogContext | undefined,
): Promise<IdentityPreflightResult> {
  if (!hasHardenedEmbeddingSpace(identity)) return Promise.resolve("incompatible");
  const key = identityKey(identity);
  const pending = inFlight.get(key);
  if (pending !== undefined) return pending;
  const started = runIdentityPreflight(adapter, identity, signal, logContext);
  inFlight.set(key, started);
  return started;
}

async function runIdentityPreflight(
  adapter: OpenAIEmbeddingAdapter,
  identity: EmbeddingModelIdentity,
  signal: AbortSignal | undefined,
  logContext: ModelGatewayLogContext | undefined,
): Promise<IdentityPreflightResult> {
  const checked = await verifyEmbeddingCapability(
    adapter,
    {
      modelId: identity.modelId,
      provider: identity.provider,
      vectorMetric: identity.vectorMetric,
      expectedDimensions: identity.vectorDimensions,
      ...(identity.dimensionsParam !== undefined
        ? { dimensionsParam: identity.dimensionsParam }
        : {}),
      ...(identity.normalization !== undefined ? { normalization: identity.normalization } : {}),
      ...(identity.instructionVersion !== undefined
        ? { instructionVersion: identity.instructionVersion }
        : {}),
      includeSpaceFingerprint: true,
      ...(logContext !== undefined ? { logContext } : {}),
      ...(signal !== undefined ? { signal } : {}),
    },
    "connection",
  );
  if (!checked.ok) {
    return checked.reason === "dimension-mismatch" ? "incompatible" : "failed";
  }
  return assertCompatibleEmbeddingIdentity(identity, checked.identity).ok ? "ok" : "incompatible";
}

type CapsuleQueryEmbeddingResult =
  | { readonly kind: "ready"; readonly embedded: EmbeddedQuery }
  | { readonly kind: "identity-incompatible" }
  | { readonly kind: "embedding-failed" };

async function ensureCapsuleQueryEmbedding(
  embeddingAdapter: OpenAIEmbeddingAdapter,
  capsule: KnowledgeCapsule,
  query: string,
  options: SearchOptions,
  cache: Map<string, Promise<EmbeddedQuery | RetrievalError>>,
  preflightCache: Map<string, Promise<IdentityPreflightResult>>,
): Promise<CapsuleQueryEmbeddingResult> {
  const preflight = await ensureIdentityPreflight(
    embeddingAdapter,
    capsule.embeddingModelIdentity,
    options.signal,
    preflightCache,
    options.logContext,
  );
  if (preflight === "incompatible") return { kind: "identity-incompatible" };
  if (preflight === "failed") return { kind: "embedding-failed" };

  const embedded = await ensureQueryEmbedded(
    embeddingAdapter,
    capsule.embeddingModelIdentity,
    query,
    options.signal,
    cache,
    options.logContext,
  );
  if (embedded instanceof RetrievalError) {
    return {
      kind:
        embedded.code === "INCOMPATIBLE_EMBEDDING_IDENTITY"
          ? "identity-incompatible"
          : "embedding-failed",
    };
  }
  if (embedded.dimensions !== capsule.embeddingModelIdentity.vectorDimensions) {
    return { kind: "identity-incompatible" };
  }
  if (options.signal?.aborted !== true)
    options.observeQueryEmbedding?.({
      identity: { ...capsule.embeddingModelIdentity },
      query,
      vector: Float32Array.from(embedded.vector),
    });
  return { kind: "ready", embedded };
}

function recordEmbeddingFailure(
  state: SearchState,
  lane: EmbeddingLaneState,
  result: Exclude<CapsuleQueryEmbeddingResult, { readonly kind: "ready" }>,
): void {
  if (result.kind === "identity-incompatible") {
    state.anyIdentityIncompatible = true;
    markLaneStatus(lane, "identity-incompatible");
  } else {
    state.embeddingFailed = true;
    markLaneStatus(lane, "embedding-failed");
  }
}

function pushScoredCandidates(
  state: SearchState,
  lane: EmbeddingLaneState,
  scored: CapsuleScoreResult,
): void {
  if (scored.sawIdentityIncompatible) {
    state.anyIdentityIncompatible = true;
    markLaneStatus(lane, "identity-incompatible");
  }
  if (scored.sawDimensionCompatible) {
    state.anyDimensionCompatible = true;
    markLaneStatus(lane, "searched");
  } else if (!scored.sawIdentityIncompatible) {
    markLaneStatus(lane, "identity-incompatible");
  }
  lane.denseCandidateCount += scored.candidates.length;
  state.candidates.push(...scored.candidates);
}

function isExternalEmbeddingAllowed(capsule: KnowledgeCapsule): boolean {
  return resolveCapsuleModelUsePolicy(capsule).operations.externalEmbeddings === "allow";
}

// The lexical/BM25 lane never calls an embedding model, so `externalEmbeddings` does not
// govern it — but it DOES return raw chunk text as a citation body, which is exactly what
// `rawContentRelease` governs (see ADR-backed sealed-local defaults in
// `local-knowledge-model-use-policy.ts`). Without this gate a capsule whose policy was
// tightened to sealed-local after indexing (capsule-lifecycle.ts only flips the lifecycle
// hint to `stale`; it does not purge already-persisted lexical rows) would still leak its
// content through any lexically-matching query.
function isRawContentReleaseAllowed(capsule: KnowledgeCapsule): boolean {
  return resolveCapsuleModelUsePolicy(capsule).operations.rawContentRelease === "allow";
}

function denseCandidatesFromVectorIndex(
  candidates: readonly VectorIndexCandidate[],
  capsule: KnowledgeCapsule,
  laneId: string,
  laneKey: string,
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
): readonly DenseCandidate[] {
  const allowedSources = sourceFilter === undefined ? undefined : new Set(sourceFilter.map(String));
  const out: DenseCandidate[] = [];
  for (const candidate of candidates) {
    if (String(candidate.capsuleId) !== String(capsule.id)) continue;
    if (
      allowedSources !== undefined &&
      (candidate.sourceId === undefined || !allowedSources.has(String(candidate.sourceId)))
    ) {
      continue;
    }
    out.push({
      chunkId: candidate.chunkId,
      capsuleId: capsule.id,
      laneId,
      laneKey,
      score: candidate.score,
    });
  }
  return out;
}

interface VectorIndexCapsuleInput {
  readonly store: KnowledgeStore;
  readonly capsule: KnowledgeCapsule;
  readonly lane: EmbeddingLaneState;
  readonly sourceFilter: readonly KnowledgeSourceId[] | undefined;
  readonly embedded: EmbeddedQuery;
  readonly options: SearchOptions;
  readonly profile: QueryProfile;
  readonly state: SearchState;
}

async function tryVectorIndexForCapsule(input: VectorIndexCapsuleInput): Promise<boolean> {
  const { store, capsule, lane, sourceFilter, embedded, options, profile, state } = input;
  const indexed = await searchVectorIndex(
    {
      store,
      capsule,
      ...(sourceFilter !== undefined ? { sourceFilter } : {}),
      queryVector: embedded.vector,
      candidateLimit: oversampleTopK(options.topK, profile),
      ...(options.chunkFilter !== undefined ? { chunkFilter: options.chunkFilter } : {}),
      ...(options.minScore !== undefined ? { minScore: options.minScore } : {}),
    },
    options.vectorIndex,
  );
  state.vectorIndexDiagnostics.push(indexed.diagnostics);
  if (indexed.ok && indexed.diagnostics.searchMode === "ann") state.denseAnn = true;
  if (indexed.sawIdentityIncompatible) {
    state.anyIdentityIncompatible = true;
    markLaneStatus(lane, "identity-incompatible");
  }
  if (indexed.sawDimensionCompatible) {
    state.anyDimensionCompatible = true;
    if (indexed.ok) markLaneStatus(lane, "searched");
  }
  if (!indexed.ok) return false;
  state.anyVectorSeen = true;
  const candidates = denseCandidatesFromVectorIndex(
    indexed.candidates,
    capsule,
    lane.laneId,
    lane.laneKey,
    sourceFilter,
  );
  lane.denseCandidateCount += candidates.length;
  state.candidates.push(...candidates);
  return true;
}

interface ProcessCapsuleInput {
  readonly store: KnowledgeStore;
  readonly embeddingAdapter: OpenAIEmbeddingAdapter;
  readonly capsule: KnowledgeCapsule;
  readonly sourceFilter: readonly KnowledgeSourceId[] | undefined;
  readonly guidedChunkIds: readonly string[] | undefined;
  readonly query: string;
  readonly options: SearchOptions;
  readonly profile: QueryProfile;
  readonly cache: Map<string, Promise<EmbeddedQuery | RetrievalError>>;
  readonly preflightCache: Map<string, Promise<IdentityPreflightResult>>;
  readonly state: SearchState;
}

// A pod without vectors leaves no mark on the status of a lane it shares, so the lane names it. An
// empty pod holds nothing to miss, and a pod whose policy denies the keyword lane is not searched.
function recordPodWithoutVectors(input: ProcessCapsuleInput, lane: EmbeddingLaneState): void {
  const { store, capsule, sourceFilter, options } = input;
  if (!isRawContentReleaseAllowed(capsule)) return;
  if (countLexicalRowsForCapsuleScope(store, capsule.id, sourceFilter, options.chunkFilter) === 0)
    return;
  lane.keywordOnlyCapsuleIds.add(String(capsule.id));
}

// eslint-disable-next-line max-lines-per-function
async function processCapsule(input: ProcessCapsuleInput): Promise<void> {
  const {
    store,
    embeddingAdapter,
    capsule,
    sourceFilter,
    guidedChunkIds,
    query,
    options,
    profile,
    cache,
    preflightCache,
    state,
  } = input;
  const lane = laneStateFor(state, capsule);
  const vectorStamp = vectorCacheStampForScope(
    store,
    capsule.id,
    sourceFilter,
    options.chunkFilter,
  );
  if (vectorStamp.n === 0) {
    recordPodWithoutVectors(input, lane);
    return;
  }
  lane.vectorCount += vectorStamp.n;
  state.anyVectorSeen = true;
  if (!isExternalEmbeddingAllowed(capsule)) {
    state.embeddingPolicyDenied = true;
    markLaneStatus(lane, "policy-denied");
    return;
  }
  lane.queryEmbeddingRequested = true;

  const queryEmbedding = await ensureCapsuleQueryEmbedding(
    embeddingAdapter,
    capsule,
    query,
    options,
    cache,
    preflightCache,
  );
  if (queryEmbedding.kind !== "ready") {
    recordEmbeddingFailure(state, lane, queryEmbedding);
    return;
  }
  if (
    await tryVectorIndexForCapsule({
      store,
      capsule,
      lane,
      sourceFilter,
      embedded: queryEmbedding.embedded,
      options,
      profile,
      state,
    })
  ) {
    return;
  }

  const vectorRead = readDecodedVectorsForCapsule(
    store,
    capsule,
    sourceFilter,
    options.maxExactVectorScanRows ?? DEFAULT_MAX_EXACT_VECTOR_SCAN_ROWS,
    guidedChunkIds,
    options.chunkFilter,
  );
  if (vectorRead.kind === "skipped-too-large") {
    state.denseSkippedTooLarge = true;
    markLaneStatus(lane, "degraded");
    return;
  }
  if (vectorRead.rowCount > 0) state.anyVectorSeen = true;
  if (vectorRead.readMode === "guided") state.denseGuided = true;
  const rows = vectorRead.rows;
  if (rows.length === 0) return;

  const scored = scoreCapsuleVectors(
    rows,
    capsule,
    lane.laneId,
    lane.laneKey,
    queryEmbedding.embedded.vector,
    oversampleTopK(options.topK, profile),
    options.minScore,
  );
  pushScoredCandidates(state, lane, scored);
}

// Request-local `inFlight` dedupes concurrent embeds of the same (identity × query); resolved
// successes are promoted into the module-level LRU so later requests skip the network call.
// RetrievalError outcomes stay request-local (shared via the in-flight promise) and are never
// promoted, so a transient adapter failure cannot poison future requests.
function ensureQueryEmbedded(
  adapter: OpenAIEmbeddingAdapter,
  identity: EmbeddingModelIdentity,
  query: string,
  signal: AbortSignal | undefined,
  inFlight: Map<string, Promise<EmbeddedQuery | RetrievalError>>,
  logContext: ModelGatewayLogContext | undefined,
): Promise<EmbeddedQuery | RetrievalError> {
  const key = queryEmbeddingCacheKey(identity, query);
  const lru = queryEmbeddingCacheFor(adapter);
  const cached = lru.get(key);
  if (cached !== undefined) {
    lruTouchQueryEmbedding(lru, key, cached);
    return Promise.resolve(cached);
  }
  const pending = inFlight.get(key);
  if (pending !== undefined) return pending;
  const started = embedQueryFor(adapter, identity, query, signal, logContext).then((result) => {
    if (!(result instanceof RetrievalError)) {
      lruTouchQueryEmbedding(lru, key, result);
    }
    return result;
  });
  inFlight.set(key, started);
  return started;
}

// Fires the (query variant × distinct in-scope embedding identity) preflight + embedding
// network calls concurrently WITHOUT awaiting them, so the synchronous SQLite work of the
// per-capsule loop overlaps with network latency instead of paying each call serially. The
// loop re-awaits the SAME in-flight promises and applies the existing failure taxonomy; the
// detached continuations here only suppress unhandled-rejection noise, never outcomes.
function prefetchQueryEmbeddings(inputs: {
  readonly store: KnowledgeStore;
  readonly embeddingAdapter: OpenAIEmbeddingAdapter;
  readonly capsules: readonly KnowledgeCapsule[];
  readonly scope: RetrievalScopeInput;
  readonly searchQueries: readonly string[];
  readonly options: SearchOptions;
  readonly cache: Map<string, Promise<EmbeddedQuery | RetrievalError>>;
  readonly preflightCache: Map<string, Promise<IdentityPreflightResult>>;
}): void {
  const identities = new Map<string, EmbeddingModelIdentity>();
  for (const capsule of inputs.capsules) {
    if (!isExternalEmbeddingAllowed(capsule)) continue;
    const sourceFilter = sourceFilterForCapsule(inputs.scope.sourceFilter, capsule);
    if (
      vectorCacheStampForScope(inputs.store, capsule.id, sourceFilter, inputs.options.chunkFilter)
        .n === 0
    ) {
      continue;
    }
    identities.set(identityKey(capsule.embeddingModelIdentity), capsule.embeddingModelIdentity);
  }
  for (const identity of identities.values()) {
    for (const query of inputs.searchQueries) {
      const warmed = ensureIdentityPreflight(
        inputs.embeddingAdapter,
        identity,
        inputs.options.signal,
        inputs.preflightCache,
        inputs.options.logContext,
      ).then((preflight) =>
        preflight === "ok"
          ? ensureQueryEmbedded(
              inputs.embeddingAdapter,
              identity,
              query,
              inputs.options.signal,
              inputs.cache,
              inputs.options.logContext,
            )
          : undefined,
      );
      void warmed.catch(() => undefined);
    }
  }
}

// Closed enumeration of the failure surfaces produced by the search. Lifted to a type
// alias so `selectTopCandidates` can return either the surviving list or one of these
// reasons without the loose RetrievalReference shape leaking.
type CandidateSelection =
  | { readonly ok: true; readonly top: readonly FusedCandidate[] }
  | { readonly ok: false; readonly reason: SearchEmptyReason };

// Why the admitted pods' own search failed, ahead of any refused pod: these name what to fix.
function admittedSearchFailure(
  state: SearchState,
  lexicalPolicyDenied: boolean,
): SearchEmptyReason | undefined {
  if (state.denseSkippedTooLarge) return "dense-scan-too-large";
  if (state.embeddingFailed) return "embedding-failed";
  if (state.embeddingPolicyDenied || lexicalPolicyDenied) return "policy-denied";
  return undefined;
}

function selectTopCandidates(
  state: SearchState,
  candidates: readonly FusedCandidate[],
  lexicalPolicyDenied: boolean,
): CandidateSelection {
  // Every pod of the scope was refused for another embedding model: re-index is the remedy.
  if (state.refusedCentralEmbeddingCapsuleIds.length > 0 && state.admittedPodCount === 0) {
    return { ok: false, reason: "incompatible-embedding-identity" };
  }
  if (candidates.length === 0) return emptySelection(state, lexicalPolicyDenied);
  return { ok: true, top: candidates };
}

// Nothing to return. With a refused pod in scope, a failure of the admitted pods' own search names
// what to fix first; otherwise the refused pods may hold the answer once re-indexed, which matters
// more than the admitted pods holding no vectors.
function emptySelection(state: SearchState, lexicalPolicyDenied: boolean): CandidateSelection {
  const admittedFailure = admittedSearchFailure(state, lexicalPolicyDenied);
  if (state.refusedCentralEmbeddingCapsuleIds.length > 0) {
    return { ok: false, reason: admittedFailure ?? "incompatible-embedding-identity" };
  }
  if (!state.anyVectorSeen) return { ok: false, reason: "no-vectors" };
  if (admittedFailure !== undefined) return { ok: false, reason: admittedFailure };
  if (!state.anyDimensionCompatible) {
    return { ok: false, reason: "incompatible-embedding-identity" };
  }
  return { ok: false, reason: "below-min-score" };
}

function hasEmbeddingDegradation(state: SearchState, lexicalPolicyDenied: boolean): boolean {
  return (
    state.embeddingFailed ||
    state.embeddingPolicyDenied ||
    state.anyIdentityIncompatible ||
    state.denseSkippedTooLarge ||
    lexicalPolicyDenied
  );
}

function vectorIndexDiagnostics(
  diagnostics: readonly RetrievalVectorIndexDiagnostics[],
): RetrievalVectorIndexDiagnostics {
  const available = diagnostics.find((diagnostic) => diagnostic.status === "available");
  if (available !== undefined) return available;
  const fallback = diagnostics.find((diagnostic) => diagnostic.provider === "usearch");
  if (fallback !== undefined) return fallback;
  return {
    provider: "brute-force",
    status: "disabled",
    reason: "vector-index-disabled",
  };
}

function finalLaneStatus(lane: EmbeddingLaneState): RetrievalEmbeddingLaneStatus {
  const degradedStatuses = new Set<RetrievalEmbeddingLaneStatus>([
    "identity-incompatible",
    "embedding-failed",
    "policy-denied",
  ]);
  if (lane.denseSearchRan && degradedStatuses.has(lane.status)) {
    return "degraded";
  }
  if (lane.status === "policy-denied") return "policy-denied";
  if (lane.status === "no-vectors" && lane.vectorCount > 0 && lane.queryEmbeddingRequested) {
    return "identity-incompatible";
  }
  if (lane.status === "degraded") return "degraded";
  return lane.denseCandidateCount > 0 ? "searched" : lane.status;
}

function sortedCapsuleIds(ids: ReadonlySet<string>): readonly KnowledgeCapsuleId[] {
  return [...ids].sort((a, b) => a.localeCompare(b)).map((id) => id as KnowledgeCapsuleId);
}

function embeddingLaneDiagnostics(
  state: SearchState,
): readonly RetrievalEmbeddingLaneDiagnostics[] {
  return [...state.lanes.values()]
    .sort((left, right) => left.laneId.localeCompare(right.laneId))
    .map((lane) => ({
      laneId: lane.laneId,
      capsuleIds: sortedCapsuleIds(lane.capsuleIds),
      status: finalLaneStatus(lane),
      queryEmbeddingRequested: lane.queryEmbeddingRequested,
      vectorCount: lane.vectorCount,
      denseCandidateCount: lane.denseCandidateCount,
      ...(lane.denseSearchRan && lane.status !== "searched" && lane.denseCandidateCount === 0
        ? { denseSearchRan: true as const }
        : {}),
      ...(lane.keywordOnlyCapsuleIds.size === 0
        ? {}
        : { keywordOnlyCapsuleIds: sortedCapsuleIds(lane.keywordOnlyCapsuleIds) }),
    }));
}

function lexicalIndexState(lexical: LexicalCollection): RetrievalDiagnostics["lexicalIndex"] {
  if (lexical.queryError) return "query-error";
  return lexical.indexedRowCount === 0 ? "missing" : "available";
}

function denseIndexState(state: SearchState): RetrievalDiagnostics["denseIndex"] {
  if (state.denseSkippedTooLarge) return "skipped-too-large";
  if (state.denseAnn) return "ann";
  if (state.denseGuided) return "guided";
  return state.anyVectorSeen ? "available" : "missing";
}

function retrievalMode(
  state: SearchState,
  lexical: LexicalCollection,
): RetrievalDiagnostics["mode"] {
  const hasDense = state.candidates.length > 0;
  const hasLexical = lexical.candidates.length > 0;
  const denseDegraded = hasEmbeddingDegradation(state, lexical.policyDenied);
  if (denseDegraded && hasLexical && !hasDense) return "lexical-degraded";
  if (hasDense && hasLexical) return "hybrid";
  if (hasLexical) return "lexical-only";
  return "dense-only";
}

function retrievalDiagnostics(
  state: SearchState,
  lexical: LexicalCollection,
  fused: readonly FusedCandidate[],
  strategy: ResolvedRetrievalStrategy,
  budgets: CandidateBudgets,
  queryVariantCount: number,
): RetrievalDiagnostics {
  const lanes = embeddingLaneDiagnostics(state);
  return {
    mode: retrievalMode(state, lexical),
    strategy,
    denseCandidateCount: state.candidates.length,
    lexicalCandidateCount: lexical.candidates.length,
    fusedCandidateCount: fused.length,
    denseCandidateBudget: budgets.denseCandidateBudget,
    lexicalCandidateBudget: budgets.lexicalCandidateBudget,
    fusedCandidateBudget: budgets.fusedCandidateBudget,
    queryVariantCount,
    lexicalOrFallbackUsed: lexical.usedOrFallback,
    lexicalPartialCoverageCount: lexical.candidates.filter(
      ({ coverage }) => coverage > 0 && coverage < 1,
    ).length,
    denseLeaderLiftCount: fused.filter((candidate) => candidate.denseLeaderLifted === true).length,
    denseIndex: denseIndexState(state),
    lexicalIndex: lexicalIndexState(lexical),
    vectorIndex: vectorIndexDiagnostics(state.vectorIndexDiagnostics),
    embeddingLaneCount: lanes.length,
    embeddingLanes: lanes,
    ...(state.refusedCentralEmbeddingCapsuleIds.length === 0
      ? {}
      : { refusedCentralEmbeddingCapsuleIds: state.refusedCentralEmbeddingCapsuleIds }),
  };
}

function capsulesForChunkScope(
  store: KnowledgeStore,
  scope: RetrievalScopeInput,
  options: SearchOptions,
): readonly KnowledgeCapsule[] {
  if (options.chunkFilter?.length === 0) return [];
  return scope.capsules ?? loadCapsules(store, scope.capsuleIds);
}

// eslint-disable-next-line max-lines-per-function
export async function searchVectorsForScope(
  store: KnowledgeStore,
  embeddingAdapter: OpenAIEmbeddingAdapter,
  scope: RetrievalScopeInput,
  query: string,
  options: SearchOptions,
): Promise<SearchOutcome> {
  const scopeCapsules = capsulesForChunkScope(store, scope, options);
  if (scopeCapsules.length === 0) {
    const profile = profileQuery(query, options.strategy);
    const budgets = candidateBudgets(options.topK, profile);
    return {
      references: [],
      noEvidenceReason: "no-vectors",
      diagnostics: {
        mode: "dense-only",
        strategy: profile.strategy,
        denseCandidateCount: 0,
        lexicalCandidateCount: 0,
        fusedCandidateCount: 0,
        denseCandidateBudget: budgets.denseCandidateBudget,
        lexicalCandidateBudget: budgets.lexicalCandidateBudget,
        fusedCandidateBudget: budgets.fusedCandidateBudget,
        queryVariantCount: 0,
        lexicalOrFallbackUsed: false,
        lexicalPartialCoverageCount: 0,
        denseLeaderLiftCount: 0,
        denseIndex: "missing",
        lexicalIndex: "missing",
        vectorIndex: {
          provider: "brute-force",
          status: "disabled",
          reason: "vector-index-disabled",
        },
        embeddingLaneCount: 0,
        embeddingLanes: [],
      },
    };
  }

  const elapsedMs = startKnowledgeLogTimer();
  const state = emptyState();
  const capsules = admitCentralEmbeddingPods(
    store,
    state,
    scopeCapsules,
    options.centralEmbeddingModel,
    { sourceFilter: scope.sourceFilter, chunkFilter: options.chunkFilter },
  );
  logCentralEmbeddingRefusals(
    store._internal.logSink,
    state.refusedCentralEmbeddingCapsuleIds,
    options.logContext,
  );
  const profile = profileQuery(query, options.strategy);
  // No admitted pod, no model call: the refused pods are not searched at all.
  const searchQueries =
    capsules.length === 0 ? [query] : await searchQueriesFor(query, profile, options);
  const budgets = candidateBudgets(options.topK, profile);
  const cache = new Map<string, Promise<EmbeddedQuery | RetrievalError>>();
  const preflightCache = new Map<string, Promise<IdentityPreflightResult>>();
  prefetchQueryEmbeddings({
    store,
    embeddingAdapter,
    capsules,
    scope,
    searchQueries,
    options,
    cache,
    preflightCache,
  });
  // A pod whose policy denies the keyword lane is neither read nor counted.
  const searched = lexicalScope(
    store,
    capsules.filter(isRawContentReleaseAllowed).map((capsule) => ({
      capsuleId: capsule.id,
      sourceFilter: sourceFilterForCapsule(scope.sourceFilter, capsule),
    })),
    options.chunkFilter,
  );
  const lexicalCollections: LexicalCollection[] = [];
  for (const searchQuery of searchQueries) {
    const variantProfile = profileQuery(searchQuery, profile.strategy);
    const lexicalForQuery = collectLexicalCandidates(
      store,
      capsules,
      scope,
      variantProfile,
      options.topK,
      options.chunkFilter,
      searched,
    );
    lexicalCollections.push(lexicalForQuery);
    for (const capsule of capsules) {
      await /* NOSONAR typescript:S9382 -- capsules share state and cache. */ processCapsule({
        store,
        embeddingAdapter,
        capsule,
        sourceFilter: sourceFilterForCapsule(scope.sourceFilter, capsule),
        guidedChunkIds: guidedChunkIdsForCapsule(lexicalForQuery.candidates, capsule.id),
        query: searchQuery,
        options,
        profile: variantProfile,
        cache,
        preflightCache,
        state,
      });
    }
  }
  const lexical = mergeLexicalCollections(lexicalCollections, state.candidates);
  const fused = fuseCandidates(state.candidates, lexical.candidates, budgets.fusedCandidateBudget);
  const diagnostics = retrievalDiagnostics(
    state,
    lexical,
    fused,
    profile.strategy,
    budgets,
    searchQueries.length,
  );
  const selection = selectTopCandidates(state, fused, lexical.policyDenied);
  const refs = selection.ok ? buildReferences(store, selection.top, options.topK, profile) : [];
  logKnowledgePodRanking(store._internal.logSink, options.logContext, {
    diagnostics,
    activity: searched.activity,
    durationMs: elapsedMs(),
    admittedPodCount: state.admittedPodCount,
    vectorRefreshFallbackCount: state.vectorIndexDiagnostics.filter(
      ({ reason }) => reason === VECTOR_INDEX_CHANGED_DURING_SEARCH,
    ).length,
    refusedPodCount: state.refusedCentralEmbeddingCapsuleIds.length,
    returnedPassageCount: refs.length,
    noEvidenceReason: selection.ok ? undefined : selection.reason,
    ...rankingEffects(lexical.candidates, fused),
  });
  if (!selection.ok) {
    return { references: [], noEvidenceReason: selection.reason, diagnostics };
  }
  return hasEmbeddingDegradation(state, lexical.policyDenied)
    ? { references: refs, embeddingDegraded: true, diagnostics }
    : { references: refs, diagnostics };
}

// What the ranking rules did to this search's candidates, in counts only.
function rankingEffects(
  lexical: readonly LexicalCandidate[],
  fused: readonly FusedCandidate[],
): RankingEffects {
  const ranked = [...lexical].sort(lexicalCandidateAsc);
  let withheld = 0;
  for (let rank = 1; rank <= DENSE_LEADER_COUNT; rank += 1) {
    // Only a passage with a rare exact term keeps a leader below its floor (`keepDenseLeaders`).
    if (fused.findIndex((candidate) => candidate.denseRank === rank) > 2 * rank - 1) withheld += 1;
  }
  return {
    lexicalZeroCoverageCount: lexical.filter(({ coverage }) => coverage === 0).length,
    heldShareTieCount: ranked.filter((candidate, index) => {
      const next = ranked[index + 1];
      return next !== undefined && settledByHeldShare(candidate, next);
    }).length,
    denseLeaderLiftWithheldCount: withheld,
  };
}

function admitCentralEmbeddingPods(
  store: KnowledgeStore,
  state: SearchState,
  capsules: readonly KnowledgeCapsule[],
  central: CentralEmbeddingModel | undefined,
  scope: ReachableScope,
): readonly KnowledgeCapsule[] {
  state.admittedPodCount = capsules.length;
  if (central === undefined) return capsules;
  const admitted: KnowledgeCapsule[] = [];
  const refused: KnowledgeCapsule[] = [];
  for (const capsule of capsules) {
    if (embeddingIdentityMatchesCentralModel(capsule.embeddingModelIdentity, central)) {
      admitted.push(capsule);
    } else {
      refused.push(capsule);
    }
  }
  // A refused pod is never searched. It names re-indexing only when the source and chunk filters
  // leave it something to search: re-indexing a pod the search cannot reach would not answer it.
  for (const capsule of reachableRefusedPods(store, refused, scope)) {
    state.refusedCentralEmbeddingCapsuleIds.push(capsule.id);
    state.anyIdentityIncompatible = true;
    markLaneStatus(laneStateFor(state, capsule), "identity-incompatible");
  }
  state.admittedPodCount = admitted.length;
  return admitted;
}

interface ReachableScope {
  readonly sourceFilter: readonly KnowledgeSourceId[] | undefined;
  readonly chunkFilter: readonly string[] | undefined;
}

function reachableRefusedPods(
  store: KnowledgeStore,
  refused: readonly KnowledgeCapsule[],
  scope: ReachableScope,
): readonly KnowledgeCapsule[] {
  if (scope.chunkFilter?.length === 0) return [];
  const inSourceScope = refused.filter(
    (capsule) => sourceFilterForCapsule(scope.sourceFilter, capsule)?.length !== 0,
  );
  if (scope.chunkFilter === undefined || inSourceScope.length === 0) return inSourceScope;

  const sourcesByPod = filteredChunkSourcesByPod(store, inSourceScope, scope);
  return inSourceScope.filter((capsule) => {
    const sources = sourcesByPod.get(String(capsule.id));
    return (
      sources !== undefined &&
      (scope.sourceFilter === undefined ||
        capsule.sourceIds.some((sourceId) => sources.has(String(sourceId))))
    );
  });
}

function filteredChunkSourcesByPod(
  store: KnowledgeStore,
  capsules: readonly KnowledgeCapsule[],
  scope: ReachableScope,
): ReadonlyMap<string, ReadonlySet<string>> {
  const rows = store._internal.db
    .prepare(
      [
        "SELECT DISTINCT capsule_id, source_id FROM chunks",
        `WHERE capsule_id IN (SELECT CAST(value AS TEXT) FROM json_each(:capsule_ids))${sourceFilterClause(scope.sourceFilter, "")}`,
        "AND id IN (SELECT CAST(value AS TEXT) FROM json_each(:chunk_filter_json))",
      ].join(" "),
    )
    .all({
      capsule_ids: JSON.stringify(capsules.map((capsule) => capsule.id)),
      ...sourceParams(scope.sourceFilter),
      ...chunkParams(scope.chunkFilter),
    }) as { readonly capsule_id: string; readonly source_id: string }[];
  const sourcesByPod = new Map<string, Set<string>>();
  for (const row of rows) {
    const sources = sourcesByPod.get(row.capsule_id) ?? new Set<string>();
    sources.add(row.source_id);
    sourcesByPod.set(row.capsule_id, sources);
  }
  return sourcesByPod;
}

function sourceFilterForCapsule(
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  capsule: KnowledgeCapsule,
): readonly KnowledgeSourceId[] | undefined {
  if (sourceFilter === undefined) return undefined;
  const capsuleSourceIds = new Set(capsule.sourceIds.map(String));
  return sourceFilter.filter((sourceId) => capsuleSourceIds.has(String(sourceId)));
}

function loadCapsules(
  store: KnowledgeStore,
  ids: readonly KnowledgeCapsuleId[],
): readonly KnowledgeCapsule[] {
  const out: KnowledgeCapsule[] = [];
  for (const id of ids) {
    const capsule = getCapsule(store, id);
    if (capsule !== undefined) out.push(capsule);
  }
  return out;
}

function buildReferences(
  store: KnowledgeStore,
  candidates: readonly FusedCandidate[],
  limit: number,
  profile: QueryProfile,
): readonly RetrievalReference[] {
  const orderByKey = new Map<string, number>();
  candidates.forEach((candidate, index) => {
    orderByKey.set(`${String(candidate.capsuleId)}|${candidate.chunkId}`, index);
  });
  // Group surviving candidates by capsule so we can issue one citation-read per capsule.
  const byCapsule = new Map<string, FusedCandidate[]>();
  for (const candidate of candidates) {
    const key = String(candidate.capsuleId);
    const bucket = byCapsule.get(key);
    if (bucket === undefined) {
      byCapsule.set(key, [candidate]);
    } else {
      bucket.push(candidate);
    }
  }

  const citationByChunk = new Map<string, CitationReference>();
  for (const [capsuleKey, bucket] of byCapsule.entries()) {
    const rows = readCitationRows(
      store,
      capsuleKey as KnowledgeCapsuleId,
      bucket.map((c) => c.chunkId),
    );
    for (const row of rows) {
      // Composite scoping key — chunk ids ARE globally unique by construction (chunks
      // table PK on `id`), but we still namespace the map by `capsule|chunk` so any
      // future schema change cannot let a citation row for one capsule become the
      // citation for another with the same chunkId by coincidence.
      citationByChunk.set(
        `${row.capsule_id}|${row.chunk_id}`,
        rowToCitation(row, store._internal.contentCipher),
      );
    }
  }

  const refs: RetrievalReference[] = [];
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    const citation = citationByChunk.get(key);
    if (citation === undefined) continue; // Defensive: a missing citation means the chunk
    // row was deleted between the vectors read and the citations read. Drop the
    // candidate rather than fabricate.
    refs.push({
      chunkId: citation.chunkId,
      capsuleId: candidate.capsuleId,
      score: candidate.score,
      citation,
    });
  }
  refs.sort((a, b) => referenceScoreDesc(a, b, orderByKey));
  return diversifyReferences(refs, limit, profile, orderByKey);
}

function referenceScoreDesc(
  a: RetrievalReference,
  b: RetrievalReference,
  orderByKey?: ReadonlyMap<string, number>,
): number {
  if (b.score !== a.score) return b.score - a.score;
  if (orderByKey !== undefined) {
    const aOrder = orderByKey.get(`${String(a.capsuleId)}|${String(a.chunkId)}`) ?? 0;
    const bOrder = orderByKey.get(`${String(b.capsuleId)}|${String(b.chunkId)}`) ?? 0;
    if (aOrder !== bOrder) return aOrder - bOrder;
  }
  return String(a.chunkId).localeCompare(String(b.chunkId));
}

function diversifyReferences(
  references: readonly RetrievalReference[],
  limit: number,
  profile: QueryProfile,
  orderByKey: ReadonlyMap<string, number>,
): readonly RetrievalReference[] {
  if (references.length <= limit) return references;
  const remaining = [...references];
  const selected: RetrievalReference[] = [];
  while (remaining.length > 0 && selected.length < limit) {
    const pick = pickNextReference(remaining, selected, profile, orderByKey);
    selected.push(pick.reference);
    remaining.splice(pick.index, 1);
  }
  selected.sort((a, b) => referenceScoreDesc(a, b, orderByKey));
  return selected;
}

function pickNextReference(
  remaining: readonly RetrievalReference[],
  selected: readonly RetrievalReference[],
  profile: QueryProfile,
  orderByKey: ReadonlyMap<string, number>,
): { readonly reference: RetrievalReference; readonly index: number } {
  let bestIndex = 0;
  let best = withDiversityScore(remaining[0], selected, profile);
  for (let i = 1; i < remaining.length; i += 1) {
    const candidate = withDiversityScore(remaining[i], selected, profile);
    if (referenceScoreDesc(candidate, best, orderByKey) < 0) {
      best = candidate;
      bestIndex = i;
    }
  }
  return { reference: best, index: bestIndex };
}

function withDiversityScore(
  reference: RetrievalReference | undefined,
  selected: readonly RetrievalReference[],
  profile: QueryProfile,
): RetrievalReference {
  if (reference === undefined) throw new RetrievalError("STORE_READ_FAILED", "missing reference");
  const penalty = diversityPenalty(reference, selected, profile);
  if (penalty === 0) return reference;
  return { ...reference, score: reference.score - penalty };
}

function diversityPenalty(
  reference: RetrievalReference,
  selected: readonly RetrievalReference[],
  profile: QueryProfile,
): number {
  let sameDocument = 0;
  let sameSection = 0;
  const sectionKey = referenceSectionKey(reference);
  for (const prior of selected) {
    if (String(prior.citation.documentId) === String(reference.citation.documentId)) {
      sameDocument += 1;
    }
    if (sectionKey !== "" && sectionKey === referenceSectionKey(prior)) {
      sameSection += 1;
    }
  }
  return (
    sameDocument * profile.documentDiversityPenalty + sameSection * profile.sectionDiversityPenalty
  );
}

function referenceSectionKey(reference: RetrievalReference): string {
  const path = reference.citation.sectionPath?.join(">");
  return path === undefined ? "" : `${String(reference.citation.documentId)}:${path}`;
}

function profileQuery(
  query: string,
  requested: SearchOptions["strategy"] | undefined,
): QueryProfile {
  const tokens = uniqueTokens(tokenise(query));
  const exactTerms = extractExactTerms(query);
  const exactPhrases = extractExactPhrases(query);
  const strategy = resolveQueryStrategy(query, tokens, exactTerms, exactPhrases, requested);
  if (strategy === "exact") return exactQueryProfile(tokens, exactTerms, exactPhrases);
  if (strategy === "broad") return broadQueryProfile(tokens, exactTerms, exactPhrases);
  return balancedQueryProfile(tokens, exactTerms, exactPhrases);
}

function resolveQueryStrategy(
  query: string,
  tokens: readonly string[],
  exactTerms: readonly string[],
  exactPhrases: readonly string[],
  requested: SearchOptions["strategy"] | undefined,
): QueryProfile["strategy"] {
  if (requested !== undefined && requested !== "auto") return requested;
  if (exactPhrases.length > 0) return "exact";
  if (exactTerms.some(isStrongLexicalRecallTerm)) return "exact";
  if (tokens.length >= 8 || BROAD_QUERY_PATTERN.test(query)) return "broad";
  return "balanced";
}

function exactQueryProfile(
  tokens: readonly string[],
  exactTerms: readonly string[],
  exactPhrases: readonly string[],
): QueryProfile {
  return {
    strategy: "exact",
    tokens,
    exactTerms,
    exactPhrases,
    lexicalRecallTerms: buildLexicalRecallTerms(tokens, exactTerms),
    documentDiversityPenalty: 0.0018,
    sectionDiversityPenalty: 0.001,
  };
}

function broadQueryProfile(
  tokens: readonly string[],
  exactTerms: readonly string[],
  exactPhrases: readonly string[],
): QueryProfile {
  return {
    strategy: "broad",
    tokens,
    exactTerms,
    exactPhrases,
    lexicalRecallTerms: buildLexicalRecallTerms(tokens, exactTerms),
    documentDiversityPenalty: 0.003,
    sectionDiversityPenalty: 0.0015,
  };
}

function balancedQueryProfile(
  tokens: readonly string[],
  exactTerms: readonly string[],
  exactPhrases: readonly string[],
): QueryProfile {
  return {
    strategy: "balanced",
    tokens,
    exactTerms,
    exactPhrases,
    lexicalRecallTerms: buildLexicalRecallTerms(tokens, exactTerms),
    documentDiversityPenalty: 0.002,
    sectionDiversityPenalty: 0.001,
  };
}

function extractExactTerms(value: string): readonly string[] {
  const out: string[] = [];
  const matches = value.matchAll(EXACT_TERM_PATTERN);
  for (const match of matches) {
    const raw = match[0];
    if (!isExactTerm(raw)) continue;
    const term = normaliseForSearch(raw);
    if (term.length > 0) out.push(term);
  }
  return uniqueTokens(out).slice(0, MAX_QUESTION_EXACT_TERMS);
}

function extractExactPhrases(value: string): readonly string[] {
  const out: string[] = [];
  for (const match of value.matchAll(EXACT_QUOTED_PHRASE_PATTERN)) {
    const phrase = normaliseForSearch(match[1] ?? "")
      .replace(/\s+/gu, " ")
      .trim();
    const tokens = phrase.split(/\s+/u).filter((token) => token.length >= 2);
    if (tokens.length >= 2 || (tokens.length === 1 && phrase.length >= 3)) out.push(phrase);
  }
  return uniqueTokens(out).slice(0, MAX_QUESTION_EXACT_TERMS);
}

function hasDigitAndLetter(value: string): boolean {
  return /\d/u.test(value) && /\p{L}/u.test(value);
}

function isUppercaseLetterTerm(value: string): boolean {
  return value === value.toUpperCase() && /\p{L}/u.test(value);
}

function isStrongLexicalRecallTerm(value: string): boolean {
  const checks = [
    value.length >= 4 && /[._:/#-]/u.test(value),
    value.length >= 4 && hasDigitAndLetter(value),
    value.length >= 8 && /\p{L}/u.test(value),
    value.length >= 6 && isUppercaseLetterTerm(value),
  ];
  return checks.includes(true);
}

function uniqueTokens(tokens: readonly string[]): readonly string[] {
  return [...new Set(tokens)];
}

function buildLexicalRecallTerms(
  tokens: readonly string[],
  exactTerms: readonly string[],
): readonly LexicalQueryTermGroup[] {
  const tokenTerms = tokens.filter((token) => token.length >= LEXICAL_RECALL_MIN_TOKEN_LENGTH);
  return lexicalQueryTermGroups(uniqueTokens([...exactTerms, ...tokenTerms])).slice(
    0,
    LEXICAL_RECALL_MAX_TERMS,
  );
}

function tokenise(value: string): readonly string[] {
  return normaliseForSearch(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 2 && !SEARCH_STOPWORDS.has(token));
}

function normaliseForSearch(value: string): string {
  return value.normalize("NFC").toLocaleLowerCase("und");
}
