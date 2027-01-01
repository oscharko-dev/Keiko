// Requirement inventory of a Chat's Knowledge Pods (#4179, Epic #4173).
//
// The documents of the Pods attached to a Chat are read whole under the scope and policy retrieval
// itself resolves, and the deterministic Quality Intelligence inventory detects their requirement
// units. The `knowledge.requirements` read tool pages those units to the model; the trace of a
// created or edited Jira item is validated against the same units. Nothing here ranks, routes by
// keyword or decides for the model when it needs a complete list.

import { createHash } from "node:crypto";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";

import type { UiHandlerDeps } from "./deps.js";
import { currentContentProjection } from "./content-redactor.js";
import { withRefusedSources } from "./local-knowledge-source-access.js";
import type {
  CapsuleSetId,
  KnowledgeCapsule,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import type { Chat } from "@oscharko-dev/keiko-contracts/bff-wire";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import {
  QualityIntelligenceHandoff,
  capsuleCanAnswer,
  resolveEnumerationScope,
  resolveScopeModelUsePolicy,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import {
  REQUIREMENT_INVENTORY_ENTRIES_MAX,
  assessRequirementInventoryQuality,
  deriveRequirementInventory,
  requirementReference,
  documentScopesOf,
  type RequirementInventoryEntry,
  type RequirementTraceUnit,
} from "@oscharko-dev/keiko-quality-intelligence";

/** Units kept per read; more are counted, never silently dropped. */
export const REQUIREMENT_UNITS_MAX = 5000;

export interface RequirementScopeQuery {
  readonly capsuleId?: KnowledgeCapsuleId | undefined;
  readonly capsuleSetId?: CapsuleSetId | undefined;
}

/** The Pods of a Chat: the plural list supersedes the legacy single scope, never both. */
export function chatKnowledgeScopes(
  chat:
    | {
        readonly localKnowledgeScopes?: Chat["localKnowledgeScopes"];
        readonly localKnowledgeScope?: Chat["localKnowledgeScope"];
      }
    | undefined,
): readonly RequirementScopeQuery[] {
  const scopes =
    chat?.localKnowledgeScopes ?? (chat?.localKnowledgeScope ? [chat.localKnowledgeScope] : []);
  return scopes.map((scope) =>
    scope.kind === "capsule"
      ? { capsuleId: scope.capsuleId }
      : { capsuleSetId: scope.capsuleSetId },
  );
}

export type ScopeRefusal =
  "scope-unavailable" | "indexing" | "stale" | "error" | "not-ready" | "policy-denied";

/** A scope grounded answers would refuse is refused here too: same lifecycle and policy floor. */
export function scopeRefusal(
  store: KnowledgeStore,
  capsules: readonly KnowledgeCapsule[],
): ScopeRefusal | undefined {
  const waiting = capsules
    .map((capsule) => withRefusedSources(store, capsule))
    .filter((capsule) => !capsuleCanAnswer(store, capsule));
  const states = new Set(waiting.map((capsule) => capsule.lifecycleState));
  if (states.has("indexing")) return "indexing";
  if (states.has("stale")) return "stale";
  if (states.has("error")) return "error";
  if (waiting.length > 0) return "not-ready";
  const operations = resolveScopeModelUsePolicy(capsules).operations;
  return operations.answerSynthesis === "deny" || operations.rawContentRelease === "deny"
    ? "policy-denied"
    : undefined;
}

export type RequirementCutReason =
  "unit-bound" | "document-bound" | "document-text-bound" | "scope-refused";

/** A detected unit with what is needed to locate it again in its document. */
export interface LocatedRequirementUnit extends RequirementTraceUnit {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly documentId: string;
}

export interface RequirementDocumentSummary {
  readonly documentScope: string;
  readonly name: string;
  readonly digest: string;
  readonly unitCount: number;
  /** Units detected in the document but not kept; an incomplete inventory proves no removal. */
  readonly unitsOmitted: number;
}

export interface RequirementCollection {
  readonly units: readonly LocatedRequirementUnit[];
  readonly documents: readonly RequirementDocumentSummary[];
  readonly documentsScanned: number;
  readonly documentsNotExtracted: number;
  readonly documentsOmitted: number;
  readonly unitsOmitted: number;
  readonly cutReasons: readonly RequirementCutReason[];
  readonly refusals: readonly ScopeRefusal[];
  /** Identifiers defined with different content, per document scope. */
  readonly conflictingIds: readonly string[];
  /** Identifiers that exist in more than one document: they need their document scope. */
  readonly ambiguousIds: readonly string[];
  readonly referenceOnlyCount: number;
  readonly rejectedCandidateCount: number;
}

interface Accumulator {
  units: LocatedRequirementUnit[];
  documents: RequirementDocumentSummary[];
  documentsScanned: number;
  documentsNotExtracted: number;
  documentsOmitted: number;
  unitsOmitted: number;
  cuts: Set<RequirementCutReason>;
  refusals: ScopeRefusal[];
  conflicting: Set<string>;
  referenceOnly: number;
  rejected: number;
}

function readDocument(
  accumulator: Accumulator,
  document: QualityIntelligenceHandoff.ScopeDocument,
  documentScope: string,
): void {
  const room = REQUIREMENT_UNITS_MAX - accumulator.units.length;
  const inventory = deriveRequirementInventory({
    text: document.text,
    sections: document.sections,
    documentKey: String(document.documentId),
    documentScope,
    maxEntries: Math.max(1, Math.min(room, REQUIREMENT_INVENTORY_ENTRIES_MAX * 10)),
  });
  const entries = inventory.entries.slice(0, Math.max(0, room));
  const findings = assessRequirementInventoryQuality(entries);
  const source = { documentName: document.displayName, documentDigest: document.contentHash };
  const conflicting = new Set(inventory.conflictingIds);
  for (const entry of entries)
    accumulator.units.push({
      entry,
      source,
      findings: findings.get(entry.id) ?? [],
      ...(conflicting.has(entry.id) ? { conflicting: true } : {}),
      capsuleId: document.capsuleId,
      documentId: String(document.documentId),
    });
  accumulator.unitsOmitted += inventory.totalCount - entries.length;
  if (inventory.totalCount > entries.length) accumulator.cuts.add("unit-bound");
  for (const id of inventory.conflictingIds) accumulator.conflicting.add(id);
  accumulator.referenceOnly += inventory.referenceOnlyCount;
  accumulator.rejected += inventory.rejectedCandidateCount;
  accumulator.documents.push({
    documentScope,
    name: document.displayName,
    digest: document.contentHash,
    unitCount: entries.length,
    unitsOmitted: inventory.totalCount - entries.length,
  });
}

export function documentScopeFallback(
  document: Pick<QualityIntelligenceHandoff.ScopeDocument, "documentId">,
): string {
  return createHash("sha256")
    .update(`keiko-document|${String(document.documentId)}`)
    .digest("hex")
    .slice(0, 8);
}

/** Deduplicate overlapping Pods and Pod sets while retaining each capsule's own source filter. */
function mergeScope(
  targets: Map<KnowledgeCapsuleId, Set<KnowledgeSourceId> | undefined>,
  scope: QualityIntelligenceHandoff.ScopeDocumentScope,
): void {
  for (const capsule of scope.capsuleIds) {
    if (targets.has(capsule) && targets.get(capsule) === undefined) continue;
    if (scope.sourceFilter === undefined) targets.set(capsule, undefined);
    else targets.set(capsule, new Set([...(targets.get(capsule) ?? []), ...scope.sourceFilter]));
  }
}

function resolvedQuery(
  store: KnowledgeStore,
  query: RequirementScopeQuery,
): ReturnType<typeof resolveEnumerationScope> {
  return resolveEnumerationScope(store, {
    ...(query.capsuleId === undefined ? {} : { capsuleId: query.capsuleId }),
    ...(query.capsuleSetId === undefined ? {} : { capsuleSetId: query.capsuleSetId }),
  });
}

/**
 * The same floor for a result that is already made. A Pod that is processed may pause new questions
 * while it rebuilds a document in place; that says nothing about the text a result was made from, so
 * only a withdrawn, stale or failed Pod, a refused source or its policy still refuses.
 */
function madeResultRefusal(
  store: KnowledgeStore,
  capsules: readonly KnowledgeCapsule[],
): ScopeRefusal | undefined {
  return scopeRefusal(
    store,
    capsules.map((capsule) =>
      capsule.lifecycleState === "indexing" ? { ...capsule, lifecycleState: "ready" } : capsule,
    ),
  );
}

/** Asked for a new read, or about a result that was made under an earlier admission. */
export type KnowledgeAdmission = "new-read" | "made-result";

export interface AdmittedKnowledgeScopes {
  readonly scopes: readonly QualityIntelligenceHandoff.ScopeDocumentScope[];
  readonly refusals: readonly ScopeRefusal[];
  /**
   * What the person attached, with the Pods and sources it names now, whether or not a Pod can
   * answer at the moment: it changes with the selection, never with a Pod that is processed.
   */
  readonly selection: string;
}

export function admittedKnowledgeDocumentScopes(
  store: KnowledgeStore,
  queries: readonly RequirementScopeQuery[],
  admission: KnowledgeAdmission = "new-read",
): AdmittedKnowledgeScopes {
  const refusalOf = admission === "made-result" ? madeResultRefusal : scopeRefusal;
  const targets = new Map<KnowledgeCapsuleId, Set<KnowledgeSourceId> | undefined>();
  const refusals: ScopeRefusal[] = [];
  const selected: unknown[] = [];
  for (const query of queries) {
    const resolved = resolvedQuery(store, query);
    selected.push([
      query,
      resolved.ok ? [resolved.scope.capsuleIds, resolved.scope.sourceFilter] : undefined,
    ]);
    const refusal = resolved.ok
      ? refusalOf(store, resolved.scope.capsules ?? [])
      : "scope-unavailable";
    if (!resolved.ok || refusal !== undefined) {
      refusals.push(refusal ?? "scope-unavailable");
      continue;
    }
    mergeScope(targets, resolved.scope);
  }
  const scopes = [...targets].map(
    ([capsule, filter]): QualityIntelligenceHandoff.ScopeDocumentScope => ({
      capsuleIds: [capsule],
      ...(filter === undefined ? {} : { sourceFilter: [...filter] }),
    }),
  );
  return { scopes, refusals, selection: JSON.stringify(selected) };
}

/** Whether every query names a Knowledge Pod the store still holds and may be read. */
export function knowledgeScopesAvailable(
  store: KnowledgeStore,
  queries: readonly RequirementScopeQuery[],
): boolean {
  return (
    queries.length > 0 && admittedKnowledgeDocumentScopes(store, queries).refusals.length === 0
  );
}

export const KNOWLEDGE_DOCUMENT_INVENTORY_MAX = 10_000;
export type ScopedKnowledgeDocument = QualityIntelligenceHandoff.ScopeDocumentInventoryEntry & {
  readonly documentScope: string;
};

export function admittedKnowledgeDocumentInventory(
  store: KnowledgeStore,
  queries: readonly RequirementScopeQuery[],
  admission: KnowledgeAdmission = "new-read",
): AdmittedKnowledgeScopes & {
  readonly documents: readonly ScopedKnowledgeDocument[];
  readonly totalCount: number;
  readonly omittedCount: number;
} {
  const admitted = admittedKnowledgeDocumentScopes(store, queries, admission);
  const documents: QualityIntelligenceHandoff.ScopeDocumentInventoryEntry[] = [];
  let totalCount = 0;
  for (const scope of admitted.scopes) {
    const read = QualityIntelligenceHandoff.listScopeDocumentInventory(
      store,
      scope,
      KNOWLEDGE_DOCUMENT_INVENTORY_MAX - documents.length,
    );
    documents.push(...read.documents);
    totalCount += read.totalCount;
  }
  const scopes = documentScopesOf(documents.map((document) => String(document.documentId)));
  return {
    ...admitted,
    documents: documents.map((document) => ({
      ...document,
      documentScope: scopes.get(String(document.documentId)) ?? documentScopeFallback(document),
    })),
    totalCount,
    omittedCount: totalCount - documents.length,
  };
}

function readScope(
  store: KnowledgeStore,
  scope: QualityIntelligenceHandoff.ScopeDocumentScope,
  documents: readonly ScopedKnowledgeDocument[],
  accumulator: Accumulator,
): void {
  const selected = documents.filter((document) => scope.capsuleIds.includes(document.capsuleId));
  const read = QualityIntelligenceHandoff.readScopeDocuments(store, scope, {
    documentIds: selected.map((document) => document.documentId),
  });
  accumulator.documentsNotExtracted += read.notExtractedDocumentCount;
  accumulator.documentsScanned += read.documents.length;
  accumulator.documentsOmitted += read.omittedByCountCount + read.omittedByTextCount;
  if (read.omittedByCountCount > 0) accumulator.cuts.add("document-bound");
  if (read.omittedByTextCount > 0) accumulator.cuts.add("document-text-bound");
  const byId = new Map(
    selected.map((document) => [String(document.documentId), document.documentScope]),
  );
  for (const document of read.documents) {
    const documentScope = byId.get(String(document.documentId));
    if (documentScope !== undefined) readDocument(accumulator, document, documentScope);
  }
}

function ambiguousIdsOf(units: readonly LocatedRequirementUnit[]): readonly string[] {
  const scopes = new Map<string, Set<string>>();
  for (const unit of units) {
    const set = scopes.get(unit.entry.id) ?? new Set<string>();
    scopes.set(unit.entry.id, set.add(unit.entry.documentScope));
  }
  return [...scopes]
    .filter(([, set]) => set.size > 1)
    .map(([id]) => id)
    .sort(compareStrings);
}

/** Every requirement unit the Chat's Pods hold, in a stable order, with honest totals. */
export function collectRequirementUnits(
  store: KnowledgeStore,
  scopes: readonly RequirementScopeQuery[],
): RequirementCollection {
  const accumulator: Accumulator = {
    units: [],
    documents: [],
    documentsScanned: 0,
    documentsNotExtracted: 0,
    documentsOmitted: 0,
    unitsOmitted: 0,
    cuts: new Set(),
    refusals: [],
    conflicting: new Set(),
    referenceOnly: 0,
    rejected: 0,
  };
  const admitted = admittedKnowledgeDocumentInventory(store, scopes);
  accumulator.refusals.push(...admitted.refusals);
  accumulator.documentsOmitted += admitted.omittedCount;
  if (admitted.refusals.length > 0) accumulator.cuts.add("scope-refused");
  if (admitted.omittedCount > 0) accumulator.cuts.add("document-bound");
  for (const scope of admitted.scopes) readScope(store, scope, admitted.documents, accumulator);
  return Object.freeze({
    units: accumulator.units,
    documents: accumulator.documents,
    documentsScanned: accumulator.documentsScanned,
    documentsNotExtracted: accumulator.documentsNotExtracted,
    documentsOmitted: accumulator.documentsOmitted,
    unitsOmitted: accumulator.unitsOmitted,
    cutReasons: [...accumulator.cuts].sort(compareStrings),
    refusals: accumulator.refusals,
    conflictingIds: [...accumulator.conflicting].sort(compareStrings),
    ambiguousIds: ambiguousIdsOf(accumulator.units),
    referenceOnlyCount: accumulator.referenceOnly,
    rejectedCandidateCount: accumulator.rejected,
  });
}

/** The page label of the chunk that covers a unit, read on demand for the units a call returns. */
export function pageLabelOf(
  store: KnowledgeStore,
  unit: LocatedRequirementUnit,
): string | undefined {
  const reference = QualityIntelligenceHandoff.referenceForSpan(
    store,
    { capsuleId: unit.capsuleId, documentId: unit.documentId as never },
    { characterStart: unit.entry.characterStart, characterEnd: unit.entry.characterEnd },
  );
  const citation = reference?.citation;
  return (
    citation?.pageLabel ??
    (citation?.pageNumber === undefined ? undefined : String(citation.pageNumber))
  );
}

// ─── Selection and paging ────────────────────────────────────────────────────

export interface RequirementFilter {
  /** Document scopes from the `documents` view (extended only to disambiguate collisions). */
  readonly documents?: readonly string[] | undefined;
  readonly query?: string | undefined;
  readonly ids?: readonly string[] | undefined;
  readonly priorities?: readonly string[] | undefined;
}

function matchesQuery(
  entry: RequirementInventoryEntry,
  needle: string,
  redact: (value: string) => string,
): boolean {
  const haystack = [entry.id, entry.title, entry.statement, ...entry.sectionPath].join("\n");
  return redact(haystack).toLowerCase().includes(needle);
}

export function selectUnits(
  units: readonly LocatedRequirementUnit[],
  filter: RequirementFilter,
  redact: (value: string) => string,
): readonly LocatedRequirementUnit[] {
  const needle = filter.query?.trim().toLowerCase();
  const wantedIds = filter.ids === undefined ? undefined : new Set(filter.ids);
  const wantedPriorities =
    filter.priorities === undefined
      ? undefined
      : new Set(filter.priorities.map((priority) => priority.trim().toLowerCase()));
  return units.filter(({ entry }) => {
    if (filter.documents !== undefined && !filter.documents.includes(entry.documentScope))
      return false;
    if (wantedIds !== undefined && !wantedIds.has(entry.id)) return false;
    if (
      wantedPriorities !== undefined &&
      !wantedPriorities.has((entry.priority ?? "").toLowerCase())
    )
      return false;
    return needle === undefined || needle.length === 0 || matchesQuery(entry, needle, redact);
  });
}

/** Binds a document-list cursor to the ordered documents and their content revisions. */
export function documentsFingerprint(documents: readonly RequirementDocumentSummary[]): string {
  const hash = createHash("sha256").update("documents");
  for (const document of documents)
    hash.update(`\n${document.documentScope}|${document.digest}|${String(document.unitCount)}`);
  return hash.digest("hex").slice(0, 16);
}

/** Binds a cursor to the exact selection it was issued for; a changed document invalidates it. */
export function selectionFingerprint(
  selected: readonly LocatedRequirementUnit[],
  view: string,
): string {
  const hash = createHash("sha256").update(view);
  for (const { entry } of selected) hash.update(`\n${requirementReference(entry)}|${entry.digest}`);
  return hash.digest("hex").slice(0, 16);
}

export interface PageCursor {
  readonly offset: number;
  readonly fingerprint: string;
}

const CURSOR_SHAPE = /^(\d{1,11})\.([0-9a-f]{16}|[0-9a-f]{64})\.([0-9a-f]{64})$/u;

export function encodeCursor(cursor: PageCursor): string {
  const checksum = sha256Hex(
    canonicalise({
      domain: "keiko.knowledge-cursor.v1",
      offset: cursor.offset,
      fingerprint: cursor.fingerprint,
    }),
  );
  return `${String(cursor.offset)}.${cursor.fingerprint}.${checksum}`;
}

/**
 * Detect altered opaque cursor values; pre-checksum tokens must restart enumeration.
 * This is error detection, not authentication; each reader still checks source, scope and authority.
 */
export function decodeCursor(
  value: string,
  fingerprintLength: 16 | 64 = 16,
  maxOffset = 999_999_999,
): PageCursor | undefined {
  const match = CURSOR_SHAPE.exec(value);
  const [, offset, fingerprint] = match ?? [];
  const position = Number(offset);
  if (
    !Number.isSafeInteger(position) ||
    position < 0 ||
    position > maxOffset ||
    fingerprint?.length !== fingerprintLength
  )
    return undefined;
  const cursor = { offset: position, fingerprint };
  return encodeCursor(cursor) === value ? cursor : undefined;
}

export interface PageWindow {
  /** Index range [from, to) of the selection that fits the byte and item bounds. */
  readonly from: number;
  readonly to: number;
}

/**
 * The largest window starting at `from` whose rendered items fit `maxBytes` and `limit`; a single
 * item larger than the bound is still returned alone so a page always advances.
 */
export function fitWindow(
  sizes: readonly number[],
  from: number,
  limit: number,
  maxBytes: number,
): PageWindow {
  let to = from;
  let bytes = 0;
  while (to < sizes.length && to - from < limit) {
    const size = sizes[to] ?? 0;
    if (to > from && bytes + size > maxBytes) break;
    bytes += size;
    to += 1;
  }
  return { from, to };
}

// ─── Per-turn reuse and redaction ────────────────────────────────────────────

const TURN_CACHE_MAX = 8;
interface TurnEntry {
  /** The resolved scope the units were read from; a different Pod state is a different read. */
  readonly guard: string;
  readonly collection: RequirementCollection;
}
const turnCache = new Map<string, TurnEntry>();

/**
 * The identity of the Pods a read would use right now, or undefined when any scope is unavailable
 * or refused by the lifecycle or model-use floor. Reuse is allowed only under an unchanged guard,
 * so a Pod sealed, replaced or made stale after the first read is never served from the cache.
 */
function scopeGuard(
  store: KnowledgeStore,
  scopes: readonly RequirementScopeQuery[],
): string | undefined {
  const parts: string[] = [];
  for (const query of scopes) {
    const resolved = resolvedQuery(store, query);
    if (!resolved.ok) return undefined;
    const capsules = resolved.scope.capsules ?? [];
    if (scopeRefusal(store, capsules) !== undefined) return undefined;
    for (const capsule of capsules)
      parts.push(`${capsule.id}@${String(capsule.updatedAt)}:${capsule.lifecycleState}`);
  }
  parts.sort(compareStrings);
  return parts.join("|");
}

/**
 * The units of a Chat's Pods for one turn: later pages and the trace of the same turn reuse the
 * first read while the resolved Pods are unchanged and still permitted; a new turn reads again so
 * an edited document is never served stale, and a Pod revoked mid-turn is refused as in a new turn.
 */
export function collectForTurn(
  store: KnowledgeStore,
  scopes: readonly RequirementScopeQuery[],
  chatId: string,
  userMessageId: string | undefined,
): RequirementCollection {
  if (userMessageId === undefined) return collectRequirementUnits(store, scopes);
  const key = `${chatId}|${userMessageId}`;
  const guard = scopeGuard(store, scopes);
  const hit = turnCache.get(key);
  if (guard === undefined || hit?.guard !== guard) {
    turnCache.delete(key);
    const fresh = collectRequirementUnits(store, scopes);
    if (guard !== undefined) rememberTurn(key, { guard, collection: fresh });
    return fresh;
  }
  return hit.collection;
}

function rememberTurn(key: string, entry: TurnEntry): void {
  turnCache.set(key, entry);
  while (turnCache.size > TURN_CACHE_MAX) {
    const oldest = turnCache.keys().next();
    if (oldest.done === true) break;
    turnCache.delete(oldest.value);
  }
}

/** The Chat content policy's redactor as a string function. */
export function contentRedact(deps: UiHandlerDeps): (value: string) => string {
  return contentProjection(deps).redact;
}

export function contentProjection(deps: UiHandlerDeps): {
  readonly redact: (value: string) => string;
  readonly reuseGuard?: () => string;
} {
  const projection = currentContentProjection(deps);
  return {
    ...projection,
    redact: (value: string): string => {
      const redacted = projection.redact(value);
      return typeof redacted === "string" ? redacted : "";
    },
  };
}

/** Test seam: forget the per-turn reads. */
export function resetRequirementTurnCache(): void {
  turnCache.clear();
}
