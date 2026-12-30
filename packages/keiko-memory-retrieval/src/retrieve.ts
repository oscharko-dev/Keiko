// Top-level scoped-memory retrieval orchestrator.
//
// Cross-scope isolation is structural: the function ONLY iterates `request.scopes` when
// calling port.listByScope. A caller cannot trick this layer into surfacing records from
// a scope it did not authorise because no other code path reaches the port.
//
// Pipeline:
//   1. Validate request (non-empty scopes, finite non-negative weights, finite integer
//      budget/maxIncluded).
//   2. For each scope in request.scopes -> port.listByScope(scope, {maxResults, include*}):
//      one bounded window of records valid at nowMs, one of expired records (omitted only).
//      Wrap any port throw as RetrievalError('port-failure', cause: original).
//   3. Dedupe by memoryId (a record reachable from multiple scopes appears once).
//   4. Apply suppression (status / validity / confidence) -> "suppressed-by-status".
//      Apply type filter when request.types is set -> "type-filtered".
//   5. Build an edges-by-memory map for the candidate set if the port exposes
//      listOutgoingEdges/listIncomingEdges (bounded fetch — only candidates we still hold).
//   6. Rank with the hybrid ranker; assemble with the token-budgeted greedy assembler.
//   7. Attach request to the assembler's result and return.
//
// Determinism: every step is pure given the port's return values, so identical port
// responses + identical request -> identical output. The cross-scope isolation test pins
// this with a spy port that records every listByScope call.

import {
  isCorrectedMemoryValue,
  memoryWordsText,
  scopeCoordinateKey,
  type MemoryEdge,
  type MemoryId,
  type MemoryRecord,
  type MemoryScope,
} from "@oscharko-dev/keiko-contracts/memory";

import { assembleContextBlock, type AssembleContextOptions } from "./context.js";
import { DEFAULT_MMR_LAMBDA, reorderByMmr, type MmrSameFact } from "./diversity.js";
import { RetrievalError } from "./errors.js";
import {
  backgroundWordsOf,
  type BackgroundWords,
  hasInformativeWord,
  poolWordsOf,
  tokenize,
  sharedInformativeWordCountInText,
  type CommonWords,
  type PoolWords,
} from "./relevance.js";
import { rankMemories, type RankMemoriesQuery } from "./ranking.js";
import { memorySourceParts, memorySourceSha256 } from "./source-digest.js";
import { isMemorySuppressed } from "./suppression.js";
import {
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
  DEFAULT_MAX_INCLUDED,
  DEFAULT_RANKING_WEIGHTS,
  DEFAULT_SEMANTIC_MIN_SCORE,
  DEFAULT_STALE_CONFIDENCE_THRESHOLD,
  type EarlierMemoryValue,
  type IncludedMemory,
  type ListByScopeOptions,
  type MemoryQueryPort,
  type MemoryRetrievalRequest,
  type MemoryValidityView,
  type MemoryRetrievalResult,
  type OmittedMemory,
  type RankingWeights,
} from "./types.js";

interface ResolvedRequest {
  readonly budgetTokens: number;
  readonly maxIncluded: number;
  readonly weights: RankingWeights;
  readonly semanticMinScore: number;
  readonly staleConfidenceThreshold: number;
}

function emptyResult(request: MemoryRetrievalRequest, budgetTokens: number): MemoryRetrievalResult {
  return {
    contextBlock: {
      text: "",
      memories: [],
    },
    included: [],
    omitted: [],
    budget: {
      tokens: budgetTokens,
      used: 0,
    },
    request,
  };
}

function resolveWeights(request: MemoryRetrievalRequest): RankingWeights {
  return {
    relevance: request.relevanceWeight ?? DEFAULT_RANKING_WEIGHTS.relevance,
    recency: request.recencyWeight ?? DEFAULT_RANKING_WEIGHTS.recency,
    confidence: request.confidenceWeight ?? DEFAULT_RANKING_WEIGHTS.confidence,
    pinned: request.pinnedBoost ?? DEFAULT_RANKING_WEIGHTS.pinned,
    correction: request.correctionBoost ?? DEFAULT_RANKING_WEIGHTS.correction,
    graph: request.graphProximityBoost ?? DEFAULT_RANKING_WEIGHTS.graph,
    semantic: request.semanticWeight ?? DEFAULT_RANKING_WEIGHTS.semantic,
    strength: request.strengthWeight ?? DEFAULT_RANKING_WEIGHTS.strength,
    importance: request.importanceWeight ?? DEFAULT_RANKING_WEIGHTS.importance,
  };
}

function assertNonNegativeWeights(weights: RankingWeights): void {
  for (const [name, value] of Object.entries(weights) as readonly [string, number][]) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RetrievalError(
        "invalid-weight",
        `weight ${name} must be a finite number >= 0 (got ${String(value)})`,
      );
    }
  }
}

function assertNonNegativeBudget(budgetTokens: number, maxIncluded: number): void {
  if (!Number.isFinite(budgetTokens) || !Number.isInteger(budgetTokens) || budgetTokens < 0) {
    throw new RetrievalError(
      "invalid-budget",
      `budgetTokens must be a finite integer >= 0 (got ${String(budgetTokens)})`,
    );
  }
  if (!Number.isFinite(maxIncluded) || !Number.isInteger(maxIncluded) || maxIncluded < 0) {
    throw new RetrievalError(
      "invalid-budget",
      `maxIncluded must be a finite integer >= 0 (got ${String(maxIncluded)})`,
    );
  }
}

function assertUnitThreshold(name: string, value: number): void {
  if (Number.isFinite(value) && value >= 0 && value <= 1) {
    return;
  }
  throw new RetrievalError(
    "invalid-threshold",
    `${name} must be a finite number in [0, 1] (got ${String(value)})`,
  );
}

function validateAndResolve(request: MemoryRetrievalRequest): ResolvedRequest {
  if (request.scopes.length === 0) {
    throw new RetrievalError("empty-scopes", "request.scopes must contain at least one scope");
  }
  // #2906 KEIKO-0574 — nowMs is a REQUIRED field on MemoryRetrievalRequest but was never
  // validated here. exponentialDecay's `ageMs <= 0` guard is false for NaN, so an invalid
  // clock silently produces a NaN decay score that propagates into the ranking sort
  // comparator instead of failing closed at the boundary.
  // #2906 round-3 review — finiteness alone still accepted a negative epoch (e.g. nowMs = -1):
  // every normal positive validUntil then reads as "in the future" and every record reads as
  // future/fresh for recency, silently re-admitting already-expired memories. Require a finite,
  // non-negative timestamp, matching the same "finite non-negative number" contract every other
  // durable memory timestamp is held to (see isFiniteNonNegativeNumber's callers across
  // keiko-contracts's memory-*-validation modules).
  if (!Number.isFinite(request.nowMs) || request.nowMs < 0) {
    throw new RetrievalError(
      "invalid-clock",
      `nowMs must be a finite non-negative number (got ${String(request.nowMs)})`,
    );
  }
  const budgetTokens = request.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  const maxIncluded = request.maxIncluded ?? DEFAULT_MAX_INCLUDED;
  assertNonNegativeBudget(budgetTokens, maxIncluded);
  const weights = resolveWeights(request);
  assertNonNegativeWeights(weights);
  const staleConfidenceThreshold =
    request.staleConfidenceThreshold ?? DEFAULT_STALE_CONFIDENCE_THRESHOLD;
  assertUnitThreshold("staleConfidenceThreshold", staleConfidenceThreshold);
  const semanticMinScore = request.semanticMinScore ?? DEFAULT_SEMANTIC_MIN_SCORE;
  assertUnitThreshold("semanticMinScore", semanticMinScore);
  // #2906 KEIKO-0696 — mmrLambda is optional (defaults to DEFAULT_MMR_LAMBDA at the read site)
  // but must be a unit threshold when supplied so NaN cannot silently degrade reorderByMmr
  // to always-pick-first-remaining. Mirrors the staleConfidenceThreshold/semanticMinScore
  // pattern above.
  if (request.mmrLambda !== undefined) {
    assertUnitThreshold("mmrLambda", request.mmrLambda);
  }
  return {
    budgetTokens,
    maxIncluded,
    weights,
    semanticMinScore,
    staleConfidenceThreshold,
  };
}

/**
 * Reads the candidate window of each scope. Validity is decided before the bound (#4698 review):
 * the window holds only records still valid at `nowMs`, so newer expired records cannot crowd an
 * older valid one out of it. Expired records come from their own window, bounded the same way,
 * and are read only so each one is omitted with its concrete reason: as fields only where the port
 * offers that, so their bodies are never opened.
 */
function fetchScoped(
  port: MemoryQueryPort,
  request: MemoryRetrievalRequest,
): { readonly valid: readonly MemoryRecord[]; readonly expired: readonly MemoryValidityView[] } {
  const valid: MemoryRecord[] = [];
  const expired: MemoryValidityView[] = [];
  const shared = {
    includeForgotten: true,
    includeArchived: true,
    includeSuperseded: request.includeSuperseded === true,
    nowMs: request.nowMs,
    maxResults: DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
  } as const;
  for (const scope of request.scopes) {
    valid.push(...listScope(port, scope, { ...shared, includeExpired: false }));
    expired.push(...listExpiredScope(port, scope, { ...shared, expiredOnly: true }));
  }
  return { valid, expired };
}

function listExpiredScope(
  port: MemoryQueryPort,
  scope: MemoryScope,
  options: ListByScopeOptions,
): readonly MemoryValidityView[] {
  if (port.listExpiredByScope === undefined) return listScope(port, scope, options);
  try {
    return port.listExpiredByScope(scope, options);
  } catch (cause) {
    throw new RetrievalError(
      "port-failure",
      `listExpiredByScope threw for scope.kind=${scope.kind}`,
      { cause },
    );
  }
}

/** Why an expired record is left out, in the order the filters decide it. */
function expiredDetail(
  status: MemoryValidityView["status"],
  request: MemoryRetrievalRequest,
): string {
  if (status === "superseded" && request.includeSuperseded !== true) return "superseded";
  if (status === "accepted" || status === "superseded") return "expired";
  return status;
}

/**
 * Each record whose validity ended, omitted with the reason the filters would give it: its type
 * left out, history not asked for, or its validity over.
 */
function expiredOmissions(
  records: readonly MemoryValidityView[],
  request: MemoryRetrievalRequest,
  seen: ReadonlySet<MemoryId>,
): readonly OmittedMemory[] {
  const omitted: OmittedMemory[] = [];
  const reported = new Set<MemoryId>();
  for (const r of records) {
    if (seen.has(r.id) || reported.has(r.id)) continue;
    reported.add(r.id);
    if (request.types !== undefined && !request.types.includes(r.type)) {
      omitted.push({ memoryId: r.id, reason: "type-filtered" });
    } else {
      omitted.push({
        memoryId: r.id,
        reason: "suppressed-by-status",
        suppressionDetail: expiredDetail(r.status, request),
      });
    }
  }
  return omitted;
}

function listScope(
  port: MemoryQueryPort,
  scope: MemoryScope,
  options: ListByScopeOptions,
): readonly MemoryRecord[] {
  try {
    return port.listByScope(scope, options);
  } catch (cause) {
    throw new RetrievalError("port-failure", `listByScope threw for scope.kind=${scope.kind}`, {
      cause,
    });
  }
}

function dedupeById(records: readonly MemoryRecord[]): readonly MemoryRecord[] {
  const seen = new Set<MemoryId>();
  const out: MemoryRecord[] = [];
  for (const r of records) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

interface FilterStep {
  readonly candidates: readonly MemoryRecord[];
  readonly omitted: readonly OmittedMemory[];
}

function applyFilters(
  records: readonly MemoryRecord[],
  request: MemoryRetrievalRequest,
  resolved: ResolvedRequest,
): FilterStep {
  const typeFilter = request.types;
  const candidates: MemoryRecord[] = [];
  const omitted: OmittedMemory[] = [];
  for (const r of records) {
    if (typeFilter !== undefined && !typeFilter.includes(r.type)) {
      omitted.push({ memoryId: r.id, reason: "type-filtered" });
      continue;
    }
    if (r.status === "superseded" && request.includeSuperseded !== true) {
      omitted.push({
        memoryId: r.id,
        reason: "suppressed-by-status",
        suppressionDetail: "superseded",
      });
      continue;
    }
    const sup = isMemorySuppressed(r, request.nowMs, resolved.staleConfidenceThreshold);
    if (sup.suppressed) {
      // sup.reason is optional on SuppressionResult; under exactOptionalPropertyTypes we
      // must conditionally add the field so we never write `suppressionDetail: undefined`.
      omitted.push(
        sup.reason === undefined
          ? { memoryId: r.id, reason: "suppressed-by-status" }
          : { memoryId: r.id, reason: "suppressed-by-status", suppressionDetail: sup.reason },
      );
      continue;
    }
    candidates.push(r);
  }
  return { candidates, omitted };
}

/** The scopes' windows read, the valid records filtered, and every expired one omitted. */
function fetchAndFilter(
  port: MemoryQueryPort,
  request: MemoryRetrievalRequest,
  resolved: ResolvedRequest,
): { readonly deduped: readonly MemoryRecord[]; readonly filtered: FilterStep } {
  const fetched = fetchScoped(port, request);
  const deduped = dedupeById(fetched.valid);
  const valid = applyFilters(deduped, request, resolved);
  const seen = new Set(deduped.map(({ id }) => id));
  return {
    deduped,
    filtered: {
      candidates: valid.candidates,
      omitted: [...valid.omitted, ...expiredOmissions(fetched.expired, request, seen)],
    },
  };
}

function buildEdgesIndex(
  port: MemoryQueryPort,
  candidates: readonly MemoryRecord[],
): ReadonlyMap<MemoryId, readonly MemoryEdge[]> | undefined {
  if (port.listEdgesForMemories !== undefined) {
    return buildBatchedEdgesIndex(port, candidates);
  }
  if (port.listOutgoingEdges === undefined && port.listIncomingEdges === undefined)
    return undefined;
  return buildPerCandidateEdgesIndex(port, candidates);
}

function buildBatchedEdgesIndex(
  port: MemoryQueryPort,
  candidates: readonly MemoryRecord[],
): ReadonlyMap<MemoryId, readonly MemoryEdge[]> {
  try {
    const ids = candidates.map((candidate) => candidate.id);
    const batched = port.listEdgesForMemories?.(ids) ?? new Map<MemoryId, readonly MemoryEdge[]>();
    return nonEmptyEdgesForCandidates(candidates, batched);
  } catch (cause) {
    throw new RetrievalError("port-failure", "listEdgesForMemories threw", { cause });
  }
}

function nonEmptyEdgesForCandidates(
  candidates: readonly MemoryRecord[],
  batched: ReadonlyMap<MemoryId, readonly MemoryEdge[]>,
): ReadonlyMap<MemoryId, readonly MemoryEdge[]> {
  const map = new Map<MemoryId, readonly MemoryEdge[]>();
  for (const candidate of candidates) {
    const edges = dedupeEdges(batched.get(candidate.id) ?? []);
    if (edges.length > 0) map.set(candidate.id, edges);
  }
  return map;
}

function buildPerCandidateEdgesIndex(
  port: MemoryQueryPort,
  candidates: readonly MemoryRecord[],
): ReadonlyMap<MemoryId, readonly MemoryEdge[]> {
  const map = new Map<MemoryId, readonly MemoryEdge[]>();
  for (const candidate of candidates) {
    try {
      // Call through the port object directly so `this` binds correctly on a class-based
      // port implementation (avoids the @typescript-eslint/unbound-method trap).
      const edges = dedupeEdges([
        ...(port.listOutgoingEdges?.(candidate.id) ?? []),
        ...(port.listIncomingEdges?.(candidate.id) ?? []),
      ]);
      if (edges.length > 0) map.set(candidate.id, edges);
    } catch (cause) {
      throw new RetrievalError("port-failure", `listEdges threw for ${candidate.id}`, { cause });
    }
  }
  return map;
}

function dedupeEdges(edges: readonly MemoryEdge[]): readonly MemoryEdge[] {
  const seen = new Set<string>();
  const out: MemoryEdge[] = [];
  for (const edge of edges) {
    if (seen.has(edge.id)) continue;
    seen.add(edge.id);
    out.push(edge);
  }
  return out;
}

function hasPositiveSemanticSignal(semanticById: MemoryRetrievalRequest["semanticById"]): boolean {
  if (semanticById === undefined) return false;
  for (const score of semanticById.values()) {
    if (score > 0) return true;
  }
  return false;
}

function semanticScoresAboveFloor(
  semanticById: MemoryRetrievalRequest["semanticById"],
  minScore: number,
): ReadonlyMap<MemoryId, number> | undefined {
  if (semanticById === undefined) return undefined;
  const filtered = new Map<MemoryId, number>();
  for (const [id, score] of semanticById) {
    if (score >= minScore) filtered.set(id, score);
  }
  return filtered;
}

function hasQuerySignal(request: MemoryRetrievalRequest, commonWords: CommonWords): boolean {
  return (
    hasInformativeWord(request.queryText, commonWords) ||
    hasPositiveSemanticSignal(request.semanticById)
  );
}

interface ThresholdStep {
  readonly ranked: readonly IncludedMemory[];
  readonly omitted: readonly OmittedMemory[];
}

function strictMinSharedWords(request: MemoryRetrievalRequest): number {
  const value = request.lexicalMinSharedWords ?? 1;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RetrievalError(
      "invalid-threshold",
      `lexicalMinSharedWords must be a positive integer, got ${String(value)}`,
    );
  }
  return value;
}

// A correction is still about what it corrected: "Ab jetzt bevorzuge ich Listen." answers "Wie
// sollst du mir Zahlen zeigen?" because the fact it superseded spoke of numbers (lab 2026-11-11,
// update-lists-de). Under the strict floor a standing profile fact therefore also shares the
// informative words of the facts it superseded, up to this many steps back. Only profile facts
// inherit them: they are the memories semantic similarity may not admit, while another memory
// keeps its semantic match and would otherwise be pulled into a question that only names its old
// value ("Ich arbeite bei Bosch" for "Was macht Siemens?"). Only the match reads these words; a
// superseded fact reaches the answer only as a labelled earlier value of a recalled memory (see
// earlierValuesOf), never as a memory of its own, and a forgotten one contributes nothing.
const SUPERSEDED_WORD_DEPTH = 4;

interface Lineage {
  readonly origin: MemoryId;
  readonly record: MemoryRecord;
}

function supersededPredecessors(
  lineage: Lineage,
  edges: ReadonlyMap<MemoryId, readonly MemoryEdge[]>,
  resolve: (id: MemoryId) => MemoryRecord | undefined,
): readonly Lineage[] {
  return (edges.get(lineage.record.id) ?? [])
    .filter((edge) => edge.kind === "supersedes" && edge.toMemoryId === lineage.record.id)
    .map((edge) => resolve(edge.fromMemoryId))
    .filter((record): record is MemoryRecord => record?.status === "superseded")
    .map((record) => ({ origin: lineage.origin, record }));
}

function standingProfileCandidates(
  candidates: readonly MemoryRecord[],
  profileIds: ReadonlySet<MemoryId> | undefined,
): readonly MemoryRecord[] {
  return profileIds === undefined ? [] : candidates.filter((record) => profileIds.has(record.id));
}

function lineageKey(origin: MemoryId, memoryId: MemoryId): string {
  return `${origin}\u0000${memoryId}`;
}

// The candidates' own edges are already fetched for ranking; only older generations cost a fetch.
function supersededBodies(
  port: MemoryQueryPort,
  candidates: readonly MemoryRecord[],
  fetched: readonly MemoryRecord[],
  candidateEdges: ReadonlyMap<MemoryId, readonly MemoryEdge[]> | undefined,
): ReadonlyMap<MemoryId, readonly string[]> {
  const byId = new Map(fetched.map((record) => [record.id, record]));
  // The list read leaves history out, so a predecessor is fetched by edge, one record per edge of
  // the bounded lineage walk.
  const resolve = (id: MemoryId): MemoryRecord | undefined => byId.get(id) ?? port.getMemory?.(id);
  const bodies = new Map<MemoryId, string[]>();
  // Per lineage, so a fact two corrections superseded lends its words to both; it also ends cycles.
  const seen = new Set(candidates.map((record) => lineageKey(record.id, record.id)));
  let frontier: readonly Lineage[] = candidates.map((record) => ({ origin: record.id, record }));
  for (let depth = 0; depth < SUPERSEDED_WORD_DEPTH && frontier.length > 0; depth += 1) {
    const edges =
      depth === 0
        ? candidateEdges
        : buildEdgesIndex(
            port,
            frontier.map((lineage) => lineage.record),
          );
    if (edges === undefined) break;
    const next = frontier
      .flatMap((lineage) => supersededPredecessors(lineage, edges, resolve))
      .filter((lineage) => !seen.has(lineageKey(lineage.origin, lineage.record.id)));
    for (const { origin, record } of next) {
      seen.add(lineageKey(origin, record.id));
      bodies.set(origin, [...(bodies.get(origin) ?? []), record.body]);
    }
    frontier = next;
  }
  return bodies;
}

// A recalled memory carries at most this many of the values it replaced (#4223), and only for a
// question about what held before (see history-intent.ts): only they answer it, and the nearest
// ones are the ones it asks about.
const EARLIER_VALUES_MAX = 2;

function supersedingSources(
  edges: ReadonlyMap<MemoryId, readonly MemoryEdge[]>,
  id: MemoryId,
): readonly MemoryId[] {
  return (edges.get(id) ?? [])
    .filter((edge) => edge.kind === "supersedes" && edge.toMemoryId === id)
    .map((edge) => edge.fromMemoryId);
}

// History of the same fact only: a superseded record of the memory's own scope and of a type the
// request admits. Another scope belongs to another owner and is never shown. A value the person
// corrected was never true, so it is no earlier value (the walk still reaches the ones before it).
function isEarlierValue(
  record: MemoryRecord | undefined,
  home: string,
  request: MemoryRetrievalRequest,
): record is MemoryRecord {
  return (
    record?.status === "superseded" &&
    scopeCoordinateKey(record.scope) === home &&
    (request.types === undefined || request.types.includes(record.type))
  );
}

function newestFirst(a: MemoryRecord, b: MemoryRecord): number {
  return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

interface EarlierValueSource {
  readonly port: MemoryQueryPort;
  readonly request: MemoryRetrievalRequest;
  /** The candidates' own edges, already fetched for ranking; only older generations cost a fetch. */
  readonly candidateEdges: ReadonlyMap<MemoryId, readonly MemoryEdge[]> | undefined;
}

/**
 * The bodies of the superseded values `record` replaced, nearest first: its direct predecessors,
 * then theirs. The list read leaves history out, so each one is fetched by edge; a seen-set ends
 * cycles and the walk stops once it holds EARLIER_VALUES_MAX values.
 */
function earlierValuesOf(
  source: EarlierValueSource,
  record: MemoryRecord,
): readonly EarlierMemoryValue[] {
  const { port, request } = source;
  const home = scopeCoordinateKey(record.scope);
  const seen = new Set<MemoryId>([record.id]);
  const values: EarlierMemoryValue[] = [];
  let edges = source.candidateEdges;
  let frontier: readonly MemoryRecord[] = [record];
  while (edges !== undefined && frontier.length > 0 && values.length < EARLIER_VALUES_MAX) {
    const index = edges;
    const ids = frontier
      .flatMap((current) => supersedingSources(index, current.id))
      .filter((id) => !seen.has(id));
    for (const id of ids) seen.add(id);
    const next = ids
      .map((id) => port.getMemory?.(id))
      .filter((candidate) => isEarlierValue(candidate, home, request))
      .sort(newestFirst);
    values.push(
      ...next
        .filter((value) => !isCorrectedMemoryValue(value))
        .slice(0, EARLIER_VALUES_MAX - values.length)
        .map((value) => ({
          memoryId: value.id,
          body: value.body,
          sourceSha256: memorySourceSha256(value),
        })),
    );
    frontier = next;
    edges =
      next.length === 0 || values.length >= EARLIER_VALUES_MAX
        ? undefined
        : buildEdgesIndex(port, next);
  }
  return values;
}

// A full index or the initial vault-only rule needs distinct matches without an index anchor.
function anyTopic(): boolean {
  return true;
}

// A recalled fact brings the values it replaced, each labelled as an earlier value. Whether a
// question asks about the past is the model's to read, never a word list's (#4205 L5).
function earlierValueOption(
  source: EarlierValueSource,
  pool: Pick<StrictFloorInput, "commonWords" | "background">,
): Pick<AssembleContextOptions, "earlierValuesOf"> {
  const { request } = source;
  const { commonWords, background } = pool;
  // Only standing facts were checked against their predecessors at admission. A new
  // fact can be relevant on its own while its history still lacks a second match.
  function mayShowHistory(record: MemoryRecord): boolean {
    if (request.strictRelevanceProfile !== "chat") return true;
    if (request.standingProfileIds?.has(record.id)) return true;
    if (background.kind === "invalid" || background.kind === "none") return false;
    const support = background.kind === "too-small" ? background.corroborates : anyTopic;
    return (
      sharedInformativeWordCountInText(
        request.queryText,
        floorText(record, request),
        commonWords,
        support,
      ) >= 2
    );
  }
  return {
    earlierValuesOf: (record): readonly EarlierMemoryValue[] =>
      mayShowHistory(record) ? earlierValuesOf(source, record) : [],
  };
}

interface StrictFloorInput {
  readonly request: MemoryRetrievalRequest;
  readonly candidates: ReadonlyMap<MemoryId, MemoryRecord>;
  readonly superseded: ReadonlyMap<MemoryId, readonly string[]>;
  // The words most of the candidates state, so they name no topic (#4205 L5).
  readonly commonWords: CommonWords;
  readonly background: BackgroundWords;
  /** A scored Coding candidate must clear its model's floor even when words overlap. */
  readonly scored?: ReadonlyMap<MemoryId, number> | undefined;
}

// The text of a memory the strict floor reads: a Coding memory's source parts, else its statement
// and the person's words that prove it.
function floorText(record: MemoryRecord, request: MemoryRetrievalRequest): string {
  return request.strictRelevanceProfile === "coding"
    ? memorySourceParts(record).join("\n")
    : memoryWordsText(record);
}

function sharedWords(
  input: StrictFloorInput,
  memoryId: MemoryId,
  corroborates?: (word: string) => boolean,
): number {
  const record = input.candidates.get(memoryId);
  if (record === undefined) return 0;
  const { queryText } = input.request;
  const texts = [floorText(record, input.request), ...(input.superseded.get(memoryId) ?? [])];
  const matches = (text: string): number =>
    sharedInformativeWordCountInText(queryText, text, input.commonWords, corroborates);
  return Math.max(...texts.map(matches));
}

function semanticMatch(input: StrictFloorInput, entry: IncludedMemory): boolean {
  if (entry.subscores.semantic <= 0) return false;
  const versions = input.request.scoredVersions;
  return (
    versions === undefined ||
    versions.get(entry.memoryId) === input.candidates.get(entry.memoryId)?.updatedAt
  );
}

// The strict floor of #4228: only a memory the question is about is retrieved. The standing
// profile carries standing facts to every answer, so no record-derived signal is exempt here, and
// a profile fact needs the question's own words (see standingProfileIds).
function applyStrictRelevanceFloor(
  ranked: readonly IncludedMemory[],
  input: StrictFloorInput,
): ThresholdStep {
  const minShared = strictMinSharedWords(input.request);
  const profileIds = input.request.standingProfileIds;
  const kept: IncludedMemory[] = [];
  const omitted: OmittedMemory[] = [];
  for (const entry of ranked) {
    const semantic = semanticMatch(input, entry) && profileIds?.has(entry.memoryId) !== true;
    const lexical =
      !input.scored?.has(entry.memoryId) && lexicalMatch(input, entry.memoryId, minShared);
    if (semantic || lexical) kept.push(entry);
    else omitted.push({ memoryId: entry.memoryId, reason: "below-threshold" });
  }
  return { ranked: kept, omitted };
}

// The words of the weighed memories: one pool for the lexical score, the query signal and both
// floors, so a word names a topic in all of them or in none (#4205 L5).
function poolWords(
  candidates: readonly MemoryRecord[],
  request: MemoryRetrievalRequest,
): PoolWords & { readonly background: BackgroundWords } {
  const pool = poolWordsOf(candidates.map((record) => floorText(record, request)));
  const background = backgroundWordsOf(
    request.queryText,
    request.wordBackground,
    request.strictRelevanceProfile,
  );
  if (!("isCommon" in background)) return { ...pool, background };
  // A question word the person's messages state too often names no topic, however few memories
  // share it (#4841).
  return {
    ...pool,
    background,
    isCommon: (word) => pool.isCommon(word) || background.isCommon(word),
  };
}

function currentProfileLine(input: StrictFloorInput, id: MemoryId): boolean {
  return input.request.standingProfileIds?.has(id) === true && !input.superseded.has(id);
}

// Chat starts with the vault's topic filter (1.15.0). At every history size, moving a
// standing correction into recall can disclose earlier values, so it needs independent matches.
function lexicalMatch(input: StrictFloorInput, id: MemoryId, minimum: number): boolean {
  const { request, background } = input;
  if (request.strictRelevanceProfile !== "chat") {
    return (
      (background.kind === "read" || background.kind === "none") &&
      sharedWords(input, id) >= minimum
    );
  }
  if (background.kind === "invalid" || background.kind === "none") return false;
  if (background.kind === "too-small" && !currentProfileLine(input, id)) {
    return sharedWords(input, id, background.corroborates) >= Math.max(2, minimum);
  }
  if (input.superseded.has(id)) return sharedWords(input, id, anyTopic) >= Math.max(2, minimum);
  return sharedWords(input, id) >= minimum;
}

/** The words of the memories a recall would weigh, and which memories those are. */
export interface ScopePool {
  readonly words: PoolWords;
  readonly memoryIds: ReadonlySet<MemoryId>;
}

/**
 * The words of the memories a recall over `scopes` would weigh, read the way retrieval reads them.
 * A caller that judges a text against those memories after the recall (which memories an answer
 * used) takes the same rule instead of a word list of its own.
 */
export function poolWordsInScopes(
  port: MemoryQueryPort,
  { scopes, nowMs }: Pick<MemoryRetrievalRequest, "scopes" | "nowMs">,
): ScopePool {
  const request: MemoryRetrievalRequest = { scopes, nowMs };
  const { filtered } = fetchAndFilter(port, request, validateAndResolve(request));
  return {
    words: poolWords(filtered.candidates, request),
    memoryIds: new Set(filtered.candidates.map((record) => record.id)),
  };
}

function applyRelevanceFloor(
  ranked: readonly IncludedMemory[],
  request: MemoryRetrievalRequest,
  pool: {
    readonly candidates: readonly MemoryRecord[];
    readonly background: BackgroundWords;
    readonly commonWords: CommonWords;
    readonly scored?: ReadonlyMap<MemoryId, number> | undefined;
  },
  superseded: () => ReadonlyMap<MemoryId, readonly string[]>,
): ThresholdStep {
  if (request.strictRelevanceFloor === true) {
    return applyStrictRelevanceFloor(ranked, {
      request,
      candidates: new Map(pool.candidates.map((record) => [record.id, record])),
      scored: pool.scored,
      background: pool.background,
      superseded: superseded(),
      commonWords: pool.commonWords,
    });
  }
  if (!hasQuerySignal(request, pool.commonWords)) {
    return { ranked, omitted: [] };
  }
  const kept: IncludedMemory[] = [];
  const omitted: OmittedMemory[] = [];
  for (const entry of ranked) {
    // relevance/semantic/graph are the query-derived subscores, so a zero across all three means
    // "this turn does not touch that memory". pinned and correction are NOT query-derived — the
    // ranker computes them from the record alone precisely so the user's standing rules and
    // accepted corrections apply regardless of wording — so they are exempt from a floor that
    // only reasons about query overlap. Exemption is by subscore, not by MemoryType: `pinned` is
    // a boolean flag that can elevate any type (keiko-contracts/memory.ts), and `correction`
    // covers both type "correction" and sourceKind "accepted-correction".
    if (entry.subscores.pinned > 0 || entry.subscores.correction > 0) {
      kept.push(entry);
      continue;
    }
    if (
      entry.subscores.relevance === 0 &&
      entry.subscores.semantic === 0 &&
      entry.subscores.graph === 0
    ) {
      omitted.push({ memoryId: entry.memoryId, reason: "below-threshold" });
      continue;
    }
    kept.push(entry);
  }
  return { ranked: kept, omitted };
}

function requestWithSemanticFloor(
  request: MemoryRetrievalRequest,
  floor: number,
): MemoryRetrievalRequest {
  const semanticById = semanticScoresAboveFloor(request.semanticById, floor);
  return semanticById === undefined
    ? request
    : { ...request, semanticById, semanticMinScore: floor };
}

function buildRankQuery(
  request: MemoryRetrievalRequest,
  resolved: ResolvedRequest,
  semanticById: ReadonlyMap<MemoryId, number> | undefined,
  commonWords: CommonWords,
): RankMemoriesQuery {
  return {
    nowMs: request.nowMs,
    weights: resolved.weights,
    commonWords,
    ...(request.queryText === undefined ? {} : { queryText: request.queryText }),
    // An empty set after the relevance floor offers no evidence for rank fusion.
    ...(semanticById?.size ? { semanticById } : {}),
    ...(request.strengthById === undefined ? {} : { strengthById: request.strengthById }),
    ...(request.fusion === undefined ? {} : { fusion: request.fusion }),
  };
}

// Rank fusion over the memories the floor admitted, not over the whole read window (#4228). A
// fused rank is relative to the set it is computed over: ranked over the window, the hundreds of
// records the floor then removes sit between two admitted memories in every question-independent
// signal (recency, strength, pinned, importance), and 1/(k + rank) turns that distance into a
// difference the semantic order of the admitted memories cannot outweigh. Ranked over the admitted
// set, a memory the question does not touch no longer decides the order of those it does.
// Admission itself is unchanged: the floor decides it on the first ranking, this only orders.
// Only under the strict floor, whose admission reads no rank-relative signal: the lenient floor
// also admits by graph proximity, which refers to the WINDOW's top memories, and a memory admitted
// that way would lose the very score that admitted it if graph were recomputed over the admitted set.
function rankAdmitted(
  thresholded: ThresholdStep,
  candidates: readonly MemoryRecord[],
  rankQuery: RankMemoriesQuery,
  context: { readonly strict: boolean; readonly edgesByMemory: ReturnType<typeof buildEdgesIndex> },
): readonly IncludedMemory[] {
  const admitted = thresholded.ranked;
  if (!context.strict) return admitted;
  const { edgesByMemory } = context;
  const admittedIds = new Set<string>(admitted.map((entry) => entry.memoryId));
  const records = candidates.filter((record) => admittedIds.has(record.id));
  return rankMemories(records, rankQuery, edgesByMemory === undefined ? {} : { edgesByMemory });
}

function reorderSelection(
  ranked: readonly IncludedMemory[],
  request: MemoryRetrievalRequest,
  candidates: readonly MemoryRecord[],
): readonly IncludedMemory[] {
  if (request.embeddingById === undefined) return ranked;
  return reorderByMmr(
    ranked,
    request.embeddingById,
    request.mmrLambda ?? DEFAULT_MMR_LAMBDA,
    sameFactById(request.sameFact, candidates),
  );
}

// The caller's same-fact rule over the candidates' bodies; a memory without a body is no duplicate.
function sameFactById(
  sameFact: MemoryRetrievalRequest["sameFact"],
  candidates: readonly MemoryRecord[],
): MmrSameFact | undefined {
  if (sameFact === undefined) return undefined;
  const bodyById = new Map(candidates.map((record) => [record.id, record.body] as const));
  return (a, b) => {
    const bodyA = bodyById.get(a);
    const bodyB = bodyById.get(b);
    return bodyA !== undefined && bodyB !== undefined && sameFact(bodyA, bodyB);
  };
}

function lexicalEvidence(
  request: MemoryRetrievalRequest,
  pool: { readonly candidates: readonly MemoryRecord[]; readonly commonWords: CommonWords },
  thresholded: ThresholdStep,
): Pick<MemoryRetrievalResult, "lexicalEvidence"> {
  if (request.strictRelevanceFloor !== true) return {};
  const { queryText } = request;
  const common = tokenize(queryText ?? "").filter(pool.commonWords);
  const missingTopic = queryText !== undefined && !hasInformativeWord(queryText, pool.commonWords);
  return {
    lexicalEvidence: {
      poolSize: pool.candidates.length,
      commonQueryWords: new Set(common).size,
      ...(missingTopic
        ? { queryWordGap: hasInformativeWord(queryText) ? "common-only" : "no-topic" }
        : {}),
      floorDrops: thresholded.omitted.length,
    },
  };
}

export function retrieveMemoryContext(
  request: MemoryRetrievalRequest,
  port: MemoryQueryPort,
): MemoryRetrievalResult {
  const resolved = validateAndResolve(request);
  if (resolved.maxIncluded === 0 || resolved.budgetTokens === 0) {
    return emptyResult(request, resolved.budgetTokens);
  }
  const { deduped, filtered } = fetchAndFilter(port, request, resolved);
  const edgesByMemory = buildEdgesIndex(port, filtered.candidates);
  const relevanceRequest = requestWithSemanticFloor(request, resolved.semanticMinScore);
  const { isCommon: commonWords, background } = poolWords(filtered.candidates, request);
  const rankQuery = buildRankQuery(request, resolved, relevanceRequest.semanticById, commonWords);
  const ranked = rankMemories(
    filtered.candidates,
    rankQuery,
    edgesByMemory === undefined ? {} : { edgesByMemory },
  );
  const pool = {
    candidates: filtered.candidates,
    background,
    commonWords,
    scored: request.strictRelevanceProfile === "coding" ? request.semanticById : undefined,
  };
  const thresholded = applyRelevanceFloor(ranked, relevanceRequest, pool, () =>
    supersededBodies(
      port,
      standingProfileCandidates(filtered.candidates, request.standingProfileIds),
      deduped,
      edgesByMemory,
    ),
  );
  // MMR diversity (#204, O-F3): re-order the ranked candidates so near-duplicates do not all consume
  // the token budget. Inert (byte-identical greedy-by-rank) when the caller supplies no embeddings.
  const admittedOrder = rankAdmitted(thresholded, filtered.candidates, rankQuery, {
    strict: request.strictRelevanceFloor === true,
    edgesByMemory,
  });
  const selectionOrder = reorderSelection(admittedOrder, request, filtered.candidates);
  const assembled = assembleContextBlock(selectionOrder, filtered.candidates, {
    budgetTokens: resolved.budgetTokens,
    maxIncluded: resolved.maxIncluded,
    ...earlierValueOption({ port, request, candidateEdges: edgesByMemory }, pool),
  });
  return {
    ...assembled,
    ...lexicalEvidence(request, pool, thresholded),
    omitted: [...filtered.omitted, ...thresholded.omitted, ...assembled.omitted],
    request,
  };
}
