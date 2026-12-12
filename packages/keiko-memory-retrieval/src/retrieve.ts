// Top-level scoped-memory retrieval orchestrator.
//
// Cross-scope isolation is structural: the function ONLY iterates `request.scopes` when
// calling port.listByScope. A caller cannot trick this layer into surfacing records from
// a scope it did not authorise because no other code path reaches the port.
//
// Pipeline:
//   1. Validate request (non-empty scopes, finite non-negative weights, finite integer
//      budget/maxIncluded).
//   2. For each scope in request.scopes -> port.listByScope(scope, {maxResults, include*}).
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
  scopeCoordinateKey,
  type MemoryEdge,
  type MemoryId,
  type MemoryRecord,
  type MemoryScope,
} from "@oscharko-dev/keiko-contracts/memory";

import { assembleContextBlock, type AssembleContextOptions } from "./context.js";
import { decisionDetailOf, withRecallableDetails } from "./decision-details.js";
import { DEFAULT_MMR_LAMBDA, reorderByMmr } from "./diversity.js";
import { RetrievalError } from "./errors.js";
import { asksAboutEarlierValues } from "./history-intent.js";
import { sharedInformativeWordCountInText, tokenize } from "./relevance.js";
import { rankMemories, type RankMemoriesQuery } from "./ranking.js";
import { isMemorySuppressed } from "./suppression.js";
import {
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
  DEFAULT_MAX_INCLUDED,
  DEFAULT_RANKING_WEIGHTS,
  DEFAULT_SEMANTIC_MIN_SCORE,
  DEFAULT_STALE_CONFIDENCE_THRESHOLD,
  type IncludedMemory,
  type MemoryQueryPort,
  type MemoryRetrievalRequest,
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

function fetchScoped(
  port: MemoryQueryPort,
  scopes: readonly MemoryScope[],
  includeSuperseded: boolean,
): readonly MemoryRecord[] {
  const all: MemoryRecord[] = [];
  for (const scope of scopes) {
    try {
      const batch = port.listByScope(scope, {
        includeForgotten: true,
        includeArchived: true,
        includeExpired: true,
        includeSuperseded,
        maxResults: DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
      });
      for (const r of batch) all.push(r);
    } catch (cause) {
      throw new RetrievalError("port-failure", `listByScope threw for scope.kind=${scope.kind}`, {
        cause,
      });
    }
  }
  return all;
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

function hasQuerySignal(request: MemoryRetrievalRequest): boolean {
  const lexicalSignal = request.queryText !== undefined && tokenize(request.queryText).length > 0;
  return lexicalSignal || hasPositiveSemanticSignal(request.semanticById);
}

interface ThresholdStep {
  readonly ranked: readonly IncludedMemory[];
  readonly omitted: readonly OmittedMemory[];
  // Below-threshold decisions admitted only as companions of a matched one; they never take a
  // place ahead of a memory the question matched.
  readonly companions?: ReadonlySet<MemoryId>;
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
// request admits. Another scope belongs to another owner and is never shown.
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
function earlierValuesOf(source: EarlierValueSource, record: MemoryRecord): readonly string[] {
  const { port, request } = source;
  const home = scopeCoordinateKey(record.scope);
  const seen = new Set<MemoryId>([record.id]);
  const values: string[] = [];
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
    values.push(...next.slice(0, EARLIER_VALUES_MAX - values.length).map((value) => value.body));
    frontier = next;
    edges =
      next.length === 0 || values.length >= EARLIER_VALUES_MAX
        ? undefined
        : buildEdgesIndex(port, next);
  }
  return values;
}

// History reaches the answer only for a question about what held before (history-intent.ts).
function earlierValueOption(
  source: EarlierValueSource,
): Pick<AssembleContextOptions, "earlierValuesOf"> {
  if (!asksAboutEarlierValues(source.request.queryText)) return {};
  return { earlierValuesOf: (record): readonly string[] => earlierValuesOf(source, record) };
}

interface StrictFloorInput {
  readonly request: MemoryRetrievalRequest;
  readonly candidates: ReadonlyMap<MemoryId, MemoryRecord>;
  readonly superseded: ReadonlyMap<MemoryId, readonly string[]>;
}

function comparisonSuppliedMatch(record: MemoryRecord, request: MemoryRetrievalRequest): boolean {
  const comparison = decisionDetailOf(record, "comparison");
  if (comparison === "") return false;
  const threshold = request.strictRelevanceFloor === true ? strictMinSharedWords(request) : 1;
  return (
    sharedInformativeWordCountInText(request.queryText, record.body) < threshold &&
    sharedInformativeWordCountInText(request.queryText, `${record.body} ${comparison}`) >= threshold
  );
}

function sharedWords(input: StrictFloorInput, memoryId: MemoryId): number {
  const record = input.candidates.get(memoryId);
  if (record === undefined) return 0;
  const comparison = decisionDetailOf(record, "comparison");
  const text = comparison === "" ? record.body : `${record.body} ${comparison}`;
  const texts = [text, ...(input.superseded.get(memoryId) ?? [])];
  return Math.max(
    ...texts.map((text) => sharedInformativeWordCountInText(input.request.queryText, text)),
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
  const below: IncludedMemory[] = [];
  for (const entry of ranked) {
    const semantic = entry.subscores.semantic > 0 && profileIds?.has(entry.memoryId) !== true;
    if (semantic || sharedWords(input, entry.memoryId) >= minShared) kept.push(entry);
    else below.push(entry);
  }
  return withRequestedCompanions(kept, below, { ...input, isAnchor: () => true });
}

// Below-threshold entries stay out unless the question asks for a companion decision of a kept one.
function withRequestedCompanions(
  kept: readonly IncludedMemory[],
  below: readonly IncludedMemory[],
  input: CompanionInput,
): ThresholdStep {
  const companions = requestedCompanions(kept, below, input);
  const omitted: OmittedMemory[] = [];
  const ranked = [...kept];
  for (const entry of below) {
    if (companions.has(entry.memoryId)) ranked.push(entry);
    else omitted.push({ memoryId: entry.memoryId, reason: "below-threshold" });
  }
  return companions.size === 0 ? { ranked, omitted } : { ranked, omitted, companions };
}

// A companion follows every memory the question matched, whatever its own rank, so a bounded
// context never trades the named decision for it.
function companionsLast(
  ordered: readonly IncludedMemory[],
  companions: ReadonlySet<MemoryId> | undefined,
): readonly IncludedMemory[] {
  if (companions === undefined) return ordered;
  return [
    ...ordered.filter((entry) => !companions.has(entry.memoryId)),
    ...ordered.filter((entry) => companions.has(entry.memoryId)),
  ];
}

// "What else did I choose?" or "Which other decision …?" asks for the decisions the person stated
// together with the one the question names. They share the message they were learned from and the
// scope (#4684). "other" asks for one only when it names a decision ("the other decision"), never
// for another thing ("the other material", "other routers").
const COMPANION_REQUEST_WORDS: ReadonlySet<string> = new Set([
  "else",
  "besides",
  "außer",
  "ausser",
  "außerdem",
  "ausserdem",
  "sonst",
]);
// "other" and "both" ask for more decisions only where they name one ("both decisions", "the other
// decision") or stand for one beside the same message ("which other one was in that same
// message?"); "both walls" or "the other material" ask about the named decision itself.
const OTHER_WORDS: ReadonlySet<string> = new Set([
  "other",
  "another",
  "both",
  "andere",
  "anderen",
  "anderer",
  "anderes",
  "weitere",
  "weiteren",
  "beide",
  "beiden",
  "beides",
]);
const SAME_MESSAGE_RE =
  /\b(?:same|that)\s+message\b|\b(?:derselben|der\s+gleichen|dieser|jener)\s+nachricht\b/iu;
// A number between "other" and the noun keeps the request ("the other two decisions").
const COUNT_WORDS: ReadonlySet<string> = new Set(["two", "three", "zwei", "drei"]);
// "the other choice of material" names an alternative, not a further decision.
const ALTERNATIVE_OF_WORDS: ReadonlySet<string> = new Set(["of", "between", "von", "zwischen"]);
const DECISION_WORDS: ReadonlySet<string> = new Set([
  "decision",
  "decisions",
  "choice",
  "choices",
  "entscheidung",
  "entscheidungen",
  "wahl",
]);

// "both of the decisions" names them as "both decisions" does; "both of the materials" does not.
const PARTITIVE_WORDS: readonly (readonly string[])[] = [
  ["of", "the"],
  ["of", "my"],
  ["of", "those"],
  ["der"],
  ["von", "den"],
];

function afterPartitive(words: readonly string[], start: number): number {
  const partitive = PARTITIVE_WORDS.find((phrase) =>
    phrase.every((word, offset) => words[start + offset] === word),
  );
  return start + (partitive?.length ?? 0);
}

// After "of the" only a plural names further decisions: "the other of the decision" is its
// alternative.
const PLURAL_DECISION_WORDS: ReadonlySet<string> = new Set([
  "decisions",
  "choices",
  "entscheidungen",
]);

function namesFurtherDecision(words: readonly string[], index: number): boolean {
  const start = afterPartitive(words, index + 1);
  const next = COUNT_WORDS.has(words[start] ?? "") ? start + 1 : start;
  const nouns = start > index + 1 ? PLURAL_DECISION_WORDS : DECISION_WORDS;
  return nouns.has(words[next] ?? "") && !ALTERNATIVE_OF_WORDS.has(words[next + 1] ?? "");
}

// Beside the same message, "other" or "both" asks for more decisions only where it stands for one
// on its own ("which other one was …", "welche andere stand …"), never before a noun of its own
// ("both walls", "beide Wände"). Only these words may follow it there; any other word fails closed.
const STANDS_ALONE_FOLLOWERS: ReadonlySet<string> = new Set([
  "",
  "one",
  "ones",
  "was",
  "were",
  "is",
  "are",
  "did",
  "came",
  "i",
  "in",
  "stand",
  "standen",
  "steht",
  "stehen",
  "war",
  "waren",
  "ist",
  "sind",
  "kam",
  "kamen",
  "habe",
  "hatte",
  "ich",
  "noch",
]);

// "cork over both of the choices", "Kork statt der anderen Entscheidungen": a comparison marker
// before "other" or "both" names the alternatives the named decision was weighed against, never
// further decisions. Articles, possessives and "of" may stand between them.
const COMPARISON_MARKERS: ReadonlySet<string> = new Set([
  "over",
  "than",
  "instead",
  "versus",
  "vs",
  "against",
  "statt",
  "anstatt",
  "anstelle",
  "gegenüber",
  "gegenueber",
]);
const MARKER_GAP_WORDS: ReadonlySet<string> = new Set([
  "of",
  "the",
  "those",
  "my",
  "der",
  "den",
  "die",
  "dem",
  "meinen",
  "meiner",
]);

// "over" after a verb it belongs to ("go over the other decisions", "look over both choices")
// compares nothing: it asks to review them.
const OVER_VERBS: ReadonlySet<string> = new Set([
  "go",
  "goes",
  "going",
  "went",
  "gone",
  "look",
  "looks",
  "looking",
  "looked",
  "read",
  "reading",
  "talk",
  "talking",
  "talked",
  "think",
  "thinking",
  "check",
  "checking",
  "pass",
  "run",
  "running",
  "ran",
]);

function comparedAgainst(words: readonly string[], index: number): boolean {
  let at = index - 1;
  while (at >= 0 && MARKER_GAP_WORDS.has(words[at] ?? "")) at -= 1;
  const marker = words[at] ?? "";
  if (marker === "over" && OVER_VERBS.has(words[at - 1] ?? "")) return false;
  return COMPARISON_MARKERS.has(marker);
}

function standsForDecision(words: readonly string[], index: number): boolean {
  return STANDS_ALONE_FOLLOWERS.has(words[index + 1] ?? "");
}

function asksForCompanion(text = ""): boolean {
  const words = text.toLowerCase().split(/[^\p{L}]+/u);
  const sameMessage = SAME_MESSAGE_RE.test(text);
  return words.some(
    (word, index) =>
      COMPANION_REQUEST_WORDS.has(word) ||
      (OTHER_WORDS.has(word) &&
        !comparedAgainst(words, index) &&
        (namesFurtherDecision(words, index) || (sameMessage && standsForDecision(words, index)))),
  );
}

function decisionSources(record: MemoryRecord | undefined): readonly string[] {
  if (record?.type !== "decision") return [];
  return record.provenance.sourceMessageIds ?? [];
}

interface CompanionInput {
  readonly request: MemoryRetrievalRequest;
  readonly candidates: ReadonlyMap<MemoryId, MemoryRecord>;
  // Whether a kept entry matched the question itself, so a decision kept for another reason
  // (pinned, a correction) never draws in a companion.
  readonly isAnchor: (entry: IncludedMemory) => boolean;
}

function requestedCompanions(
  kept: readonly IncludedMemory[],
  below: readonly IncludedMemory[],
  input: CompanionInput,
): ReadonlySet<MemoryId> {
  const companions = new Set<MemoryId>();
  if (below.length === 0 || !asksForCompanion(input.request.queryText)) {
    return companions;
  }
  const anchors = new Set(
    kept.filter(input.isAnchor).flatMap((entry) => {
      const record = input.candidates.get(entry.memoryId);
      return decisionSources(record).map((source) => `${scopeKey(record)}\u0000${source}`);
    }),
  );
  for (const entry of below) {
    const record = input.candidates.get(entry.memoryId);
    const keys = decisionSources(record).map((source) => `${scopeKey(record)}\u0000${source}`);
    if (keys.some((key) => anchors.has(key))) companions.add(entry.memoryId);
  }
  return companions;
}

function scopeKey(record: MemoryRecord | undefined): string {
  return record === undefined ? "" : JSON.stringify(record.scope);
}

function applyRelevanceFloor(
  ranked: readonly IncludedMemory[],
  request: MemoryRetrievalRequest,
  candidates: readonly MemoryRecord[],
  superseded: () => ReadonlyMap<MemoryId, readonly string[]>,
): ThresholdStep {
  if (request.strictRelevanceFloor === true) {
    return applyStrictRelevanceFloor(ranked, {
      request,
      candidates: new Map(candidates.map((record) => [record.id, record])),
      superseded: superseded(),
    });
  }
  if (!hasQuerySignal(request)) {
    return { ranked, omitted: [] };
  }
  const kept: IncludedMemory[] = [];
  const below: IncludedMemory[] = [];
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
      below.push(entry);
      continue;
    }
    kept.push(entry);
  }
  return withRequestedCompanions(kept, below, {
    request,
    candidates: new Map(candidates.map((record) => [record.id, record])),
    isAnchor: queryMatched,
  });
}

function queryMatched(entry: IncludedMemory): boolean {
  const { relevance, semantic, graph } = entry.subscores;
  return relevance > 0 || semantic > 0 || graph > 0;
}

function requestWithSemanticFloor(
  request: MemoryRetrievalRequest,
  semanticById: ReadonlyMap<MemoryId, number> | undefined,
  semanticMinScore: number,
): MemoryRetrievalRequest {
  return semanticById === undefined ? request : { ...request, semanticById, semanticMinScore };
}

function buildRankQuery(
  request: MemoryRetrievalRequest,
  resolved: ResolvedRequest,
  semanticById: ReadonlyMap<MemoryId, number> | undefined,
): RankMemoriesQuery {
  return {
    nowMs: request.nowMs,
    weights: resolved.weights,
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
  companions: ReadonlySet<MemoryId> | undefined,
): readonly IncludedMemory[] {
  const diverse =
    request.embeddingById === undefined
      ? ranked
      : reorderByMmr(ranked, request.embeddingById, request.mmrLambda ?? DEFAULT_MMR_LAMBDA);
  return companionsLast(diverse, companions);
}

function recallableRecords(
  fetched: readonly MemoryRecord[],
  port: MemoryQueryPort,
): readonly MemoryRecord[] {
  const recallable = port.recallsDecisionDetail?.bind(port);
  return dedupeById(fetched).map((record) => withRecallableDetails(record, recallable));
}

function decisionDetailOptions(
  port: MemoryQueryPort,
  relevanceRequest: MemoryRetrievalRequest,
): Partial<AssembleContextOptions> {
  return {
    // Every candidate's details went through the port's policy in recallableRecords.
    renderDecisionDetails: true,
    onDecisionDetailsIncluded: (count): void => port.onDecisionDetailsIncluded?.(count),
    prioritizeComparison: (record): boolean => comparisonSuppliedMatch(record, relevanceRequest),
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
  const fetched = fetchScoped(port, request.scopes, request.includeSuperseded === true);
  const deduped = recallableRecords(fetched, port);
  const filtered = applyFilters(deduped, request, resolved);
  const edgesByMemory = buildEdgesIndex(port, filtered.candidates);
  const semanticById = semanticScoresAboveFloor(request.semanticById, resolved.semanticMinScore);
  const relevanceRequest = requestWithSemanticFloor(
    request,
    semanticById,
    resolved.semanticMinScore,
  );
  const rankQuery = buildRankQuery(request, resolved, semanticById);
  const ranked = rankMemories(
    filtered.candidates,
    rankQuery,
    edgesByMemory === undefined ? {} : { edgesByMemory },
  );
  const thresholded = applyRelevanceFloor(ranked, relevanceRequest, filtered.candidates, () =>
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
  const selectionOrder = reorderSelection(admittedOrder, request, thresholded.companions);
  const assembled = assembleContextBlock(selectionOrder, filtered.candidates, {
    budgetTokens: resolved.budgetTokens,
    maxIncluded: resolved.maxIncluded,
    ...decisionDetailOptions(port, relevanceRequest),
    ...earlierValueOption({ port, request, candidateEdges: edgesByMemory }),
  });
  return {
    ...assembled,
    omitted: [...filtered.omitted, ...thresholded.omitted, ...assembled.omitted],
    request,
  };
}
