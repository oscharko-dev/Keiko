// In-turn follow-up search over the attached Knowledge Pods (#4799). A pod answer is no longer
// one-shot: the model asks Keiko's hybrid retrieval again with its own reformulated question, as
// often as it needs, and reads the ranked passages. The view runs inside the same managed call as
// every other `knowledge.documents` view, so authority, pod binding, content redaction, the
// result bound and the Activity Log line are the existing ones.

import {
  getCapsule,
  readCitationExcerpt,
  searchVectorsForScope,
  type KnowledgeStore,
  type SearchOutcome,
  type VectorIndexOptions,
} from "@oscharko-dev/keiko-local-knowledge";
import {
  findConfiguredCapability,
  type OpenAIEmbeddingAdapter,
  type GatewayConfig,
} from "@oscharko-dev/keiko-model-gateway";
import type {
  CitationReference,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { effectiveContextWindow } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import type { GroundingLimits } from "./deps.js";
import {
  knowledgeDocumentRevision,
  knowledgeDocumentScope,
  readKnowledgeDocumentText,
  type KnowledgeDocumentSnapshot,
} from "./knowledge-document-source.js";
import {
  bindTurnEmbeddingEpoch,
  citationNumberFor,
  createKnowledgeRetrievalTurn,
  KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX,
  type KnowledgeRetrievalTurn,
} from "./knowledge-retrieval-turn.js";
import {
  assertKnowledgeEmbeddingEpoch,
  type KnowledgeEmbeddingEpoch,
} from "./knowledge-embedding-epoch.js";
import {
  KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX,
  knowledgeAdmissionRefusal,
  knowledgeToolFailure,
  type KnowledgeToolEnvironment,
  type KnowledgeToolRead,
} from "./knowledge-tool-execution.js";

// A search returns as many of the best passages as a grounded answer is written from, as far as the
// reading model's window and the tool result hold them: never fewer than the floor, which a small
// window takes too, and never more than one result page.
export const KNOWLEDGE_RETRIEVE_PASSAGES = 8;
export const KNOWLEDGE_RETRIEVE_PASSAGES_MAX = 20;
export const KNOWLEDGE_RETRIEVE_EXCERPT_CHARS = 1200;
/** Room for the result's own fields beside its passages. */
const RESULT_ENVELOPE_BYTES = 1024;
/** Two searches in a row that add nothing new end the follow-ups of the turn. */
const EMPTY_SEARCH_STREAK_MAX = 2;
const RRF_K = 60;
const QUERY_CHARS_MAX = 200;

const SEARCH_FURTHER =
  "If they do not answer the question, search again with a different wording, a narrower term or one part of the question; the same words return the next best passages. Use view read with a passage's documentScope and revisionDigest for more of its document.";
const NEXT_STEP = {
  foundCitable: `Answer from these passages and cite each with its cite marker. ${SEARCH_FURTHER}`,
  found: `Answer from these passages and name their documents. ${SEARCH_FURTHER}`,
  stale:
    "No passage you had not seen. Answer from what you have, or search once more with clearly different words: one more search without new passages ends the searches of this turn.",
  staleInRun:
    "No passage you had not seen. Answer from what you have, or search with clearly different words.",
  none: "No passage matched. Search again with other words, or say that the attached documents do not contain it.",
  spent:
    "The searches of this turn are used up. Answer from the passages you have and say what is still missing.",
} as const;

interface ScopeGroup {
  readonly capsuleIds: readonly KnowledgeCapsuleId[];
  readonly sourceFilter?: readonly KnowledgeSourceId[] | undefined;
}

// Pods read in full share one ranking; a pod limited to some of its sources needs its own filter.
function scopeGroups(environment: KnowledgeToolEnvironment): readonly ScopeGroup[] {
  const whole: KnowledgeCapsuleId[] = [];
  const groups: ScopeGroup[] = [];
  for (const scope of environment.snapshot.scopes) {
    if (scope.sourceFilter === undefined) whole.push(...scope.capsuleIds);
    else groups.push({ capsuleIds: scope.capsuleIds, sourceFilter: scope.sourceFilter });
  }
  return whole.length === 0 ? groups : [{ capsuleIds: whole }, ...groups];
}

type Reference = SearchOutcome["references"][number];

const NO_EMBEDDINGS: OpenAIEmbeddingAdapter = {
  endpoint: "local-knowledge",
  apiKey: "local-knowledge",
  request: () => Promise.resolve({ ok: false, kind: "unsupported-model" }),
};

/** Rank fusion across scope groups; a passage found by several keeps its best contribution. */
function fuseGroups(outcomes: readonly SearchOutcome[], limit: number): readonly Reference[] {
  const scored = new Map<string, { readonly reference: Reference; score: number }>();
  for (const outcome of outcomes) {
    outcome.references.forEach((reference, rank) => {
      const key = String(reference.chunkId);
      const contribution = 1 / (RRF_K + rank + 1);
      const existing = scored.get(key);
      if (existing === undefined) scored.set(key, { reference, score: contribution });
      else existing.score = Math.max(existing.score, contribution);
    });
  }
  return [...scored.values()]
    .sort(
      (left, right) =>
        right.score - left.score ||
        String(left.reference.chunkId).localeCompare(String(right.reference.chunkId)),
    )
    .slice(0, limit)
    .map((entry) => entry.reference);
}

function passageId(reference: Reference): string {
  const key = `${String(reference.capsuleId)}|${String(reference.chunkId)}`;
  return `p${sha256Hex(key).slice(0, 8)}`;
}

function location(citation: CitationReference): string | undefined {
  if (citation.pageLabel !== undefined) return `page ${citation.pageLabel}`;
  if (citation.pageNumber !== undefined) return `page ${String(citation.pageNumber)}`;
  const section = citation.sectionPath?.join(" > ");
  return section === undefined || section.length === 0 ? undefined : section;
}

type SnapshotDocument = KnowledgeDocumentSnapshot["documents"][number];

/** The complete safe projection of each document read once per search, with its source text. */
type Projections = Map<string, { readonly source: string; readonly projected: string } | undefined>;

function projectionOf(
  environment: KnowledgeToolEnvironment,
  document: SnapshotDocument,
  projections: Projections,
): { readonly source: string; readonly projected: string } | undefined {
  const key = String(document.documentId);
  if (!projections.has(key)) {
    const read = readKnowledgeDocumentText(
      environment.store,
      environment.snapshot.scopes,
      document,
    );
    projections.set(
      key,
      read === undefined
        ? undefined
        : { source: read.text, projected: environment.redact(read.text) },
    );
  }
  return projections.get(key);
}

/**
 * A clipped excerpt, redacted, only when the complete redacted document holds it unchanged. Text
 * that is not part of the document read in full is withheld, as is a fragment a cut credential
 * would leave unmasked.
 */
export function validatedExcerpt(
  raw: string,
  whole: { readonly source: string; readonly projected: string },
  redact: (value: string) => string,
): string | undefined {
  const clipped = raw.endsWith("…");
  const body = clipped ? raw.slice(0, -1) : raw;
  if (body.length === 0 || !whole.source.includes(body)) return undefined;
  if (whole.projected === whole.source) return raw;
  const fragment = redact(body);
  if (!whole.projected.includes(fragment)) return undefined;
  return clipped ? `${fragment}…` : fragment;
}

// The excerpt is clipped before it is redacted, so a credential cut by the clip could escape the
// redactor. It is returned only when the complete redacted document contains it, as the read view
// does; otherwise the passage comes without text and the model reads the document instead.
function safeExcerpt(
  environment: KnowledgeToolEnvironment,
  reference: Reference,
  document: SnapshotDocument | undefined,
  projections: Projections,
): string | undefined {
  if (document === undefined) return undefined;
  const whole = projectionOf(environment, document, projections);
  if (whole === undefined) return undefined;
  const { store, redact } = environment;
  const { citation } = reference;
  const raw = readCitationExcerpt(
    store,
    reference.capsuleId,
    citation,
    KNOWLEDGE_RETRIEVE_EXCERPT_CHARS,
  );
  return validatedExcerpt(raw, whole, redact);
}

function passageData(
  environment: KnowledgeToolEnvironment,
  reference: Reference,
  turn: KnowledgeRetrievalTurn,
  projections: Projections,
): CatalogJsonObject {
  const { redact, snapshot } = environment;
  const { citation } = reference;
  const id = passageId(reference);
  const document = snapshot.documents.find(
    (candidate) => String(candidate.documentId) === String(citation.documentId),
  );
  const where = location(citation);
  const text = safeExcerpt(environment, reference, document, projections);
  // A withheld passage is never citable: nothing of it reached the model to cite.
  const cite =
    text === undefined ? undefined : citationNumberFor(turn, { passageId: id, reference });
  return {
    passageId: id,
    ...(cite === undefined ? {} : { cite: `[${String(cite)}]` }),
    documentName: redact(citation.safeDisplayName).slice(0, 180),
    ...(document === undefined
      ? {}
      : {
          documentScope: knowledgeDocumentScope(document),
          revisionDigest: knowledgeDocumentRevision(document),
        }),
    ...(where === undefined ? {} : { location: redact(where).slice(0, 180) }),
    ...(text === undefined ? { sourceUnavailable: true } : { text }),
    isNew: !turn.seen.has(id),
  };
}

// Loaded on first use: the grounded-answer module reaches the Knowledge tools at load time, and a
// static import here would close that cycle before either side is initialised.
let groundedAnswer: Promise<typeof import("./local-knowledge-grounded-qa.js")> | undefined;
function groundedAnswerModule(): Promise<typeof import("./local-knowledge-grounded-qa.js")> {
  groundedAnswer ??= import("./local-knowledge-grounded-qa.js");
  return groundedAnswer;
}

interface SearchInput {
  readonly store: KnowledgeStore;
  readonly vectorIndex: VectorIndexOptions | undefined;
  readonly query: string;
  readonly epoch: KnowledgeEmbeddingEpoch;
  readonly adapter: OpenAIEmbeddingAdapter;
}

export interface GroupSearch {
  readonly outcomes: readonly SearchOutcome[];
  /** An embedding model is configured, so a failed dense search is a real failure. */
  readonly denseConfigured: boolean;
}

async function searchGroups(
  environment: KnowledgeToolEnvironment,
  input: SearchInput,
): Promise<GroupSearch> {
  const { deps, context } = environment;
  assertKnowledgeEmbeddingEpoch(deps, input.store, input.epoch);
  const { adapter } = input;
  const { LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES } = await groundedAnswerModule();
  const outcomes: SearchOutcome[] = [];
  for (const group of scopeGroups(environment)) {
    outcomes.push(
      await /* NOSONAR typescript:S9382 -- groups share one store connection. */ searchVectorsForScope(
        input.store,
        adapter,
        {
          capsuleIds: group.capsuleIds,
          ...(group.sourceFilter === undefined ? {} : { sourceFilter: group.sourceFilter }),
        },
        input.query,
        {
          topK: LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES,
          signal: context.signal,
          ...(input.vectorIndex === undefined ? {} : { vectorIndex: input.vectorIndex }),
          logContext: { correlationId: context.correlationId },
          ...input.epoch.searchOptions,
        },
      ),
    );
    assertKnowledgeEmbeddingEpoch(deps, input.store, input.epoch);
  }
  return { outcomes, denseConfigured: adapter !== NO_EMBEDDINGS };
}

function somePodsNeedReindex(outcomes: readonly SearchOutcome[]): boolean {
  return outcomes.some((outcome) =>
    (outcome.diagnostics.embeddingLanes ?? []).some(
      (lane) => lane.status === "identity-incompatible",
    ),
  );
}

function refusedForReindex(outcomes: readonly SearchOutcome[]): boolean {
  return (
    outcomes.length > 0 &&
    outcomes.every((outcome) => outcome.noEvidenceReason === "incompatible-embedding-identity")
  );
}

// Nothing found while the configured embedding model failed: the search did not really run.
export function searchUnavailable(search: GroupSearch): boolean {
  return (
    search.denseConfigured &&
    search.outcomes.every((outcome) => outcome.references.length === 0) &&
    search.outcomes.some((outcome) => outcome.noEvidenceReason === "embedding-failed")
  );
}

function staleStep(turn: KnowledgeRetrievalTurn): string {
  return turn.longTask ? NEXT_STEP.staleInRun : NEXT_STEP.stale;
}

// A Chat turn has one budget of searches and stops after two without a new passage. A Coding run's
// message can be a long task: only searches in a row without a new passage spend its budget, which
// keeps the guard against a runaway loop and lets a task that keeps finding go on.
function spentSearches(turn: KnowledgeRetrievalTurn): number {
  return (turn.longTask ? turn.emptyStreak : turn.searches) + turn.inFlight;
}

function stoppedWithoutNewPassages(turn: KnowledgeRetrievalTurn): boolean {
  return !turn.longTask && turn.emptyStreak >= EMPTY_SEARCH_STREAK_MAX;
}

// What is left once this result is delivered: in a run a new passage gives the whole budget back.
function remainingSearches(turn: KnowledgeRetrievalTurn, fresh: number): number {
  const spent = turn.longTask && fresh > 0 ? 0 : spentSearches(turn);
  return Math.max(0, KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - spent);
}

function nextStep(
  turn: KnowledgeRetrievalTurn,
  returned: number,
  fresh: number,
  remaining: number,
): string {
  if (remaining === 0) return NEXT_STEP.spent;
  if (returned === 0) return NEXT_STEP.none;
  if (fresh === 0) return staleStep(turn);
  // Only a turn a grounded answer owns gives passages a cite marker to name.
  return turn.citationBase === undefined ? NEXT_STEP.found : NEXT_STEP.foundCitable;
}

function queryOf(args: CatalogJsonObject): string | undefined {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  return query.length === 0 ? undefined : query.slice(0, QUERY_CHARS_MAX);
}

function admitSearch(turn: KnowledgeRetrievalTurn): KnowledgeToolRead | undefined {
  // Searches of one round run side by side: the running ones hold their place in the budget.
  if (spentSearches(turn) >= KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX)
    return {
      data: { ...knowledgeToolFailure("retrieval-budget-spent").data, nextStep: NEXT_STEP.spent },
    };
  if (stoppedWithoutNewPassages(turn))
    return { data: { ...knowledgeToolFailure("no-new-evidence").data, nextStep: NEXT_STEP.stale } };
  return undefined;
}

/** `knowledge.documents` view `retrieve`: ranked passages for the model's own question. */
export async function retrieveView(
  environment: KnowledgeToolEnvironment,
  args: CatalogJsonObject,
): Promise<KnowledgeToolRead> {
  const query = queryOf(args);
  if (query === undefined) return knowledgeToolFailure("query-required");
  const turn = environment.context.knowledgeRetrievalTurn ?? createKnowledgeRetrievalTurn();
  const refused = admitSearch(turn);
  if (refused !== undefined) return refused;
  turn.inFlight += 1;
  const releaseReservation = (): void => {
    turn.inFlight -= 1;
  };
  try {
    // The place is held until the search is counted or refused: given back here, a search started
    // in between would find neither the place taken nor the search counted.
    return { ...(await settledRetrieve(environment, turn, query)), releaseReservation };
  } catch (error) {
    releaseReservation();
    throw error;
  }
}

// Passages only from documents of the turn's snapshot: a search runs over the pods' current index,
// which can hold a document the person's selection or the turn's snapshot does not.
export function snapshotReferences(
  documents: readonly { readonly documentId: unknown }[],
  references: readonly Reference[],
): readonly Reference[] {
  const inSnapshot = new Set(documents.map((document) => String(document.documentId)));
  return references.filter((reference) => inSnapshot.has(String(reference.citation.documentId)));
}

class KnowledgeAdmissionLost extends Error {
  constructor(readonly reason: "denied" | "source-changed") {
    super("The selected sources may no longer be read.");
  }
}

// Off until the reranked order is measured with the customer's reranker: the model's search then
// keeps the fused order. Paging, the passage count and the size fit work on any order.
const RERANK_MODEL_SEARCH = false as boolean;

// The reranker of a grounded answer, over the candidates of this search. It hands back the whole
// ranking, with what the reranker did not judge behind it, so a later search can go on below the
// passages already read.
async function rankedReferences(
  environment: KnowledgeToolEnvironment,
  limits: GroundingLimits,
  search: { readonly epoch: KnowledgeEmbeddingEpoch; readonly query: string },
  candidates: readonly Reference[],
): Promise<readonly Reference[]> {
  if (!RERANK_MODEL_SEARCH || candidates.length === 0) return candidates;
  const { deps, store, context, snapshot } = environment;
  const { referenceRerankerForScope } = await groundedAnswerModule();
  const capsules = snapshot.scopes
    .flatMap((scope) => scope.capsuleIds)
    .flatMap((capsuleId) => getCapsule(store, capsuleId) ?? []);
  const reranker = referenceRerankerForScope(
    deps,
    store,
    { capsules },
    {
      ...limits,
      maxPromptReferences: Math.max(limits.maxPromptReferences, limits.maxRerankCandidates),
    },
    {
      correlationId: context.correlationId,
      // Before every send: a detached Pod or a removed source sends nothing to the reranker.
      assertCurrent: (): void => {
        const refusal = knowledgeAdmissionRefusal(environment);
        if (refusal !== undefined) throw new KnowledgeAdmissionLost(refusal);
        assertKnowledgeEmbeddingEpoch(deps, store, search.epoch);
      },
    },
  );
  const ranked = await reranker.rerank({
    query: { conversationId: context.chatId, text: search.query },
    references: candidates,
    signal: context.signal,
  });
  const judged = new Set(ranked.references.map(passageId));
  return [
    ...ranked.references,
    ...candidates.filter((candidate) => !judged.has(passageId(candidate))),
  ];
}

async function currentModelConfig(
  environment: KnowledgeToolEnvironment,
): Promise<GatewayConfig | undefined> {
  const { currentGatewayConfig } = await groundedAnswerModule();
  return currentGatewayConfig(environment.deps);
}

function modelWindowTokens(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  config: GatewayConfig | undefined,
): number | undefined {
  if (turn.modelWindowTokens !== undefined) return turn.modelWindowTokens;
  const modelId = environment.context.knowledgeReviewModelId?.();
  if (modelId === undefined || config === undefined) return undefined;
  const capability = findConfiguredCapability(config, modelId);
  return capability === undefined ? undefined : effectiveContextWindow(capability);
}

// A passage of the excerpt length per as many tokens keeps the result near a quarter of the window.
function passageCount(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  limits: GroundingLimits,
  config: GatewayConfig | undefined,
): number {
  const most = Math.min(limits.maxPromptReferences, KNOWLEDGE_RETRIEVE_PASSAGES_MAX);
  const window = modelWindowTokens(environment, turn, config);
  if (window === undefined) return most;
  const fits = Math.floor(window / KNOWLEDGE_RETRIEVE_EXCERPT_CHARS);
  return Math.min(most, Math.max(KNOWLEDGE_RETRIEVE_PASSAGES, fits));
}

interface Page {
  readonly references: readonly Reference[];
  readonly items: readonly CatalogJsonObject[];
}

// Whole passages only, in ranking order, as far as the tool result holds them.
function fittedPassages(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  references: readonly Reference[],
): Page {
  const projections: Projections = new Map();
  const items: CatalogJsonObject[] = [];
  let bytes = RESULT_ENVELOPE_BYTES;
  for (const reference of references) {
    const item = passageData(environment, reference, turn, projections);
    bytes += Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (bytes > KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX && items.length > 0) break;
    items.push(item);
  }
  return { references: references.slice(0, items.length), items };
}

// The best passages; once the model has all of those, the next best it has not seen. "Has all of
// those" is judged on what fits a result: a passage cut off for its size is still to be read.
function nextPage(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  ranked: readonly Reference[],
  count: number,
): Page {
  const unseen = (reference: Reference): boolean => !turn.seen.has(passageId(reference));
  const best = fittedPassages(environment, turn, ranked.slice(0, count));
  if (best.references.some(unseen)) return best;
  const next = ranked.filter(unseen).slice(0, count);
  return next.length === 0 ? best : fittedPassages(environment, turn, next);
}

/**
 * Records the passages of a result that reached the model. Only a passage whose text the model
 * received becomes citable, and under that text: a withheld copy in a later result never delivers
 * a number that an earlier, unsent result reserved.
 */
export function recordDeliveredPassages(
  turn: KnowledgeRetrievalTurn,
  items: readonly CatalogJsonObject[],
): void {
  for (const item of items) {
    const { passageId: id, text } = item;
    if (typeof id === "string" && typeof text === "string" && !turn.delivered.has(id)) {
      turn.delivered.set(id, text);
    }
  }
}

async function searchForTurn(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  query: string,
): Promise<GroupSearch & { readonly epoch: KnowledgeEmbeddingEpoch; readonly query: string }> {
  const { deps, store, vectorIndex } = environment;
  const { captureScopedKnowledgeEmbeddingEpoch, createEmbeddingAdapter } =
    await groundedAnswerModule();
  const epoch =
    turn.embeddingEpoch ??
    bindTurnEmbeddingEpoch(turn, captureScopedKnowledgeEmbeddingEpoch(deps, store));
  const created = createEmbeddingAdapter(deps);
  // Keep the keyword lane available when there is no configured embedding adapter.
  const adapter = "status" in created ? NO_EMBEDDINGS : created;
  const redacted = environment.redact(query);
  const result = await searchGroups(environment, {
    store,
    vectorIndex,
    query: redacted,
    epoch,
    adapter,
  });
  assertKnowledgeEmbeddingEpoch(deps, store, epoch);
  return { ...result, epoch, query: redacted };
}

// What a search found, ranked as a grounded answer ranks it, as far as one result holds it.
async function rankedPage(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  search: Awaited<ReturnType<typeof searchForTurn>>,
): Promise<Page | KnowledgeAdmissionLost> {
  const { LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES, currentGroundingLimits } =
    await groundedAnswerModule();
  const candidates = snapshotReferences(
    environment.snapshot.documents,
    fuseGroups(search.outcomes, LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES),
  );
  const limits = currentGroundingLimits(environment.deps);
  let ranked: readonly Reference[];
  try {
    ranked = await rankedReferences(environment, limits, search, candidates);
  } catch (error) {
    if (error instanceof KnowledgeAdmissionLost) return error;
    throw error;
  }
  const count = passageCount(environment, turn, limits, await currentModelConfig(environment));
  return nextPage(environment, turn, ranked, count);
}

async function settledRetrieve(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  query: string,
): Promise<KnowledgeToolRead> {
  const search = await searchForTurn(environment, turn, query);
  const { outcomes } = search;
  if (refusedForReindex(outcomes)) return knowledgeToolFailure("pods-need-reindex");
  // A failed search is not a search without evidence: it neither counts nor ends the searching.
  if (searchUnavailable(search)) return knowledgeToolFailure("retrieval-unavailable");
  const page = await rankedPage(environment, turn, search);
  if (page instanceof KnowledgeAdmissionLost) return knowledgeToolFailure(page.reason);
  const { references, items } = page;
  const fresh = items.filter((item) => item.isNew === true).length;
  const remaining = remainingSearches(turn, fresh);
  return {
    data: {
      outcome: "succeeded",
      view: "retrieve",
      contentTrust: "untrusted-document-text",
      // The closed signal a later "Ask Human" tool acts on when the documents hold no answer.
      evidence: items.length === 0 ? "none-found" : "found",
      ...(somePodsNeedReindex(outcomes) ? { somePodsNeedReindex: true } : {}),
      newPassageCount: fresh,
      remainingSearches: remaining,
      nextStep: nextStep(turn, items.length, fresh, remaining),
      items,
    },
    assertEvidenceCurrent: (): void => {
      assertKnowledgeEmbeddingEpoch(environment.deps, environment.store, search.epoch);
    },
    // The turn counts the search and its passages only once the result reached the model.
    confirmModelOperation: (): void => {
      turn.searches += 1;
      turn.emptyStreak = fresh === 0 ? turn.emptyStreak + 1 : 0;
      for (const reference of references) turn.seen.add(passageId(reference));
      recordDeliveredPassages(turn, items);
    },
    retrieveObservation: { newPassageCount: fresh, remainingSearchCount: remaining },
  };
}
