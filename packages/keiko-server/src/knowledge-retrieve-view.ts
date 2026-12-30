// In-turn follow-up search over the attached Knowledge Pods (#4799). A pod answer is no longer
// one-shot: the model asks Keiko's hybrid retrieval again with its own reformulated question, as
// often as it needs, and reads the ranked passages. The view runs inside the same managed call as
// every other `knowledge.documents` view, so authority, pod binding, content redaction, the
// result bound and the Activity Log line are the existing ones.

import {
  getCapsule,
  withKnowledgeReadSnapshot,
  QualityIntelligenceHandoff,
  readCappedCitationExcerpt,
  type CappedExcerpt,
  searchVectorsForScope,
  type KnowledgeStore,
  type SearchOutcome,
  type VectorIndexOptions,
  capExcerpt,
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
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import { excerptRedactor } from "./content-redactor.js";
import type { GroundingLimits } from "./deps.js";
import {
  knowledgeDigest,
  knowledgeDocumentIdentity,
  knowledgeDocumentRevision,
  knowledgeDocumentScope,
  readKnowledgeDocumentPassage,
  readKnowledgeDocumentText,
  type KnowledgeDocumentReadProof,
  type KnowledgeDocumentSnapshot,
} from "./knowledge-document-source.js";
import {
  knowledgeRetrievalMode,
  withRetrievalLimit,
  type KnowledgeRetrievalMode,
} from "./knowledge-retrieval-mode.js";
import {
  bindTurnEmbeddingEpoch,
  citationNumberFor,
  moreCompleteExcerpt,
  createKnowledgeRetrievalTurn,
  KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX,
  type KnowledgeRetrievalTurn,
} from "./knowledge-retrieval-turn.js";
import {
  assertKnowledgeEmbeddingEpoch,
  type KnowledgeEmbeddingEpoch,
} from "./knowledge-embedding-epoch.js";
import {
  KNOWLEDGE_RETRIEVE_PAYLOAD_BYTES_MAX,
  knowledgeAdmissionRefusal,
  knowledgeToolFailure,
  type KnowledgeToolEnvironment,
  type KnowledgeToolRead,
} from "./knowledge-tool-execution.js";
import { longestPassageChars } from "./knowledge-passage-budget.js";

// A search returns as many of the best passages as a grounded answer is written from, as far as the
// reading model's window and the tool result hold them: never fewer than the floor, which a small
// window takes too, and never more than one result page.
export const KNOWLEDGE_RETRIEVE_PASSAGES = 8;
export const KNOWLEDGE_RETRIEVE_PASSAGES_MAX = 20;
// The model window and result size can shorten passages to this floor. A configured smaller
// excerpt limit also applies.
export const KNOWLEDGE_RETRIEVE_PASSAGE_CHARS_MIN = 1200;
/** Room for the result's own fields beside its passages. */
const RESULT_ENVELOPE_BYTES = 1024;
/** Two searches in a row that add nothing new end the follow-ups of the turn. */
const EMPTY_SEARCH_STREAK_MAX = 2;
const RRF_K = 60;
const QUERY_CHARS_MAX = 200;

const SEARCH_FURTHER =
  "If they do not answer the question, search again with a different wording, a narrower term or one part of the question; the same words return the next best passages. Use view read with a passage's documentScope and revisionDigest for more of its document.";
const LISTING_CHANGED =
  "The attached documents changed while this search ran, so it is not complete and passages may be missing.";
const LISTING_CHANGED_AGAIN = `${LISTING_CHANGED} Do not conclude from it that the documents do not contain the answer. Search again with the same words for the documents as they are now, or say that the search was not complete.`;
const NEXT_STEP = {
  foundCitable: `Answer from these passages and cite each with its cite marker. ${SEARCH_FURTHER}`,
  found: `Answer from these passages and name their documents. ${SEARCH_FURTHER}`,
  shortened:
    " Passages marked shortened were shortened to fit. Read the corresponding documents before saying they lack the answer.",
  stale:
    "No passage you had not seen. Answer from what you have, or search with clearly different words.",
  none: "No passage matched. Search again with other words, or say that the attached documents do not contain it.",
  noneByKeyword:
    "No passage matched. Search again with synonyms, other word forms or the documents' own terms. If nothing matches, say that the keyword search found nothing, not that the attached documents do not contain it.",
  spent:
    "The searches of this turn are used up. Answer from the passages you have and say what is still missing.",
} as const;
const LISTING_CHANGED_STEP = {
  foundCitable: `Cite each passage you use with its cite marker. ${LISTING_CHANGED_AGAIN}`,
  found: `Name the documents of the passages you use. ${LISTING_CHANGED_AGAIN}`,
  none: LISTING_CHANGED_AGAIN,
  spent: `${LISTING_CHANGED} ${NEXT_STEP.spent} Say that the last search was not complete.`,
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
type Projections = Map<string, PassageProjection | undefined>;
interface PassageProjection {
  readonly source: string;
  readonly projected: string;
  readonly proof: KnowledgeDocumentReadProof;
}

// A turn may last hours. Keep only documents the current content policy left intact, up to
// one whole-document read in total. Every delivered quote still carries the original text
// proof through knowledgeDocumentReadsStillCurrent, including hits with unchanged metadata.
const turnProjections = new WeakMap<KnowledgeRetrievalTurn, Map<string, PassageProjection>>();

function rememberedProjection(
  environment: KnowledgeToolEnvironment,
  document: SnapshotDocument,
  turn: KnowledgeRetrievalTurn,
): PassageProjection | undefined {
  const { snapshot, store, reuseGuard } = environment;
  if (reuseGuard === undefined) return readProjection(environment, document);
  const key = knowledgeDigest(
    JSON.stringify([snapshot.selection, document.capsuleId, document.documentId, reuseGuard()]),
  );
  const previous = turnProjections.get(turn)?.get(key);
  if (previous !== undefined) {
    const current = knowledgeDocumentIdentity(store, snapshot.scopes, document);
    if (
      current?.sourceId === previous.proof.sourceId &&
      knowledgeDocumentRevision(previous.proof.selected) === knowledgeDocumentRevision(document)
    )
      return previous;
  }
  const whole = readProjection(environment, document);
  if (whole !== undefined && whole.source === whole.projected) rememberProjection(turn, key, whole);
  return whole;
}

function rememberProjection(
  turn: KnowledgeRetrievalTurn,
  key: string,
  whole: PassageProjection,
): void {
  const saved = turnProjections.get(turn) ?? new Map<string, PassageProjection>();
  saved.delete(key);
  saved.set(key, whole);
  turnProjections.set(turn, saved);
  let chars = 0;
  let documents = 0;
  for (const [id, entry] of [...saved].reverse()) {
    chars += entry.source.length;
    documents += 1;
    if (
      chars > QualityIntelligenceHandoff.SCOPE_DOCUMENT_CHARS_MAX ||
      documents > KNOWLEDGE_RETRIEVE_PASSAGES_MAX
    )
      saved.delete(id);
  }
}

function readProjection(
  environment: KnowledgeToolEnvironment,
  document: SnapshotDocument,
): PassageProjection | undefined {
  const read = readKnowledgeDocumentText(environment.store, environment.snapshot.scopes, document);
  if (read === undefined) return undefined;
  return { source: read.text, projected: environment.redact(read.text), proof: read.proof };
}

function projectionOf(
  environment: KnowledgeToolEnvironment,
  document: SnapshotDocument,
  projections: Projections,
  turn: KnowledgeRetrievalTurn,
): PassageProjection | undefined {
  const key = JSON.stringify([document.capsuleId, document.documentId]);
  if (!projections.has(key)) {
    projections.set(key, rememberedProjection(environment, document, turn));
  }
  return projections.get(key);
}

/**
 * A clipped excerpt, redacted, only when the complete redacted document holds it unchanged. Text
 * that is not part of the document read in full is withheld, as is a fragment a cut credential
 * would leave unmasked.
 */
export function validatedExcerpt(
  raw: CappedExcerpt,
  whole: { readonly source: string; readonly projected: string },
  redact: (value: string) => string,
): CappedExcerpt | undefined {
  const body = raw.shortened ? raw.text.slice(0, -1) : raw.text;
  if (body.length === 0 || !whole.source.includes(body)) return undefined;
  if (whole.projected === whole.source) return raw;
  const fragment = redact(body);
  if (!whole.projected.includes(fragment)) return undefined;
  return { text: raw.shortened ? `${fragment}…` : fragment, shortened: raw.shortened };
}

// A small document keeps its complete redacted projection check. If a whole read is unavailable,
// the guarded citation reader validates the admitted document and redacts the bounded span with
// its neighboring text before clipping it.
function safeExcerpt(
  environment: KnowledgeToolEnvironment,
  reference: Reference,
  document: SnapshotDocument | undefined,
  projections: Projections,
  turn: KnowledgeRetrievalTurn,
  passageChars: number,
): (CappedExcerpt & { readonly proof: KnowledgeDocumentReadProof }) | undefined {
  if (document === undefined) return undefined;
  const { store, redact, deps, snapshot } = environment;
  const { citation } = reference;
  const whole = projectionOf(environment, document, projections, turn);
  if (whole === undefined)
    return readKnowledgeDocumentPassage(
      store,
      snapshot.scopes,
      document,
      { citation, maxChars: passageChars },
      excerptRedactor(deps, redact),
    );
  const raw = readCappedCitationExcerpt(store, reference.capsuleId, citation, passageChars);
  const excerpt = validatedExcerpt(raw, whole, redact);
  return excerpt === undefined ? undefined : { ...excerpt, proof: whole.proof };
}

interface PassageRead {
  readonly fields: CatalogJsonObject;
  readonly proof: KnowledgeDocumentReadProof | undefined;
}

// Everything of a passage but its cite marker, which only a passage that is sent may reserve.
function passageFields(
  environment: KnowledgeToolEnvironment,
  reference: Reference,
  turn: KnowledgeRetrievalTurn,
  projections: Projections,
  passageChars: number,
): PassageRead {
  const { redact, snapshot } = environment;
  const { citation } = reference;
  const id = passageId(reference);
  const document = snapshot.documents.find(
    (candidate) =>
      candidate.capsuleId === reference.capsuleId && candidate.documentId === citation.documentId,
  );
  const where = location(citation);
  const text = safeExcerpt(environment, reference, document, projections, turn, passageChars);
  const fields: CatalogJsonObject = {
    passageId: id,
    documentName: redact(citation.safeDisplayName).slice(0, 180),
    ...(document === undefined
      ? {}
      : {
          documentScope: knowledgeDocumentScope(document),
          revisionDigest: knowledgeDocumentRevision(document),
        }),
    ...(where === undefined ? {} : { location: redact(where).slice(0, 180) }),
    ...(text === undefined
      ? { sourceUnavailable: true }
      : {
          text: text.text,
          ...(text.shortened ? { shortened: true } : {}),
        }),
    isNew: !turn.seen.has(id),
  };
  return { fields, proof: text?.proof };
}

function passageData(
  fields: CatalogJsonObject,
  reference: Reference,
  turn: KnowledgeRetrievalTurn,
): CatalogJsonObject {
  // A withheld passage is never citable: nothing of it reached the model to cite.
  const cite =
    typeof fields.text === "string"
      ? citationNumberFor(turn, { passageId: passageId(reference), reference })
      : undefined;
  return cite === undefined ? fields : { ...fields, cite: `[${String(cite)}]` };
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

// A Chat turn spends a fixed budget even when it reformulates. A long Coding task counts
// consecutive searches without new passages and recovers its budget on a fresh result.
function spentSearches(turn: KnowledgeRetrievalTurn): number {
  return (turn.longTask ? turn.emptyStreak : turn.searches) + turn.inFlight;
}

function recordSearchProgress(
  turn: KnowledgeRetrievalTurn,
  fresh: number,
  listingChanged: boolean,
  queryKey: string,
): void {
  if (fresh > 0) {
    turn.emptyStreak = 0;
    turn.emptyQueries.clear();
  } else if (!listingChanged) {
    turn.emptyStreak += 1;
    if (!turn.longTask) turn.emptyQueries.add(queryKey);
  }
}

function stoppedWithoutNewPassages(turn: KnowledgeRetrievalTurn, queryKey: string): boolean {
  return (
    !turn.longTask && turn.emptyStreak >= EMPTY_SEARCH_STREAK_MAX && turn.emptyQueries.has(queryKey)
  );
}

// What is left once this result is delivered: in a run a new passage gives the whole budget back,
// and a search over a changed list gives its own place back, because it does not count as empty.
function remainingSearches(
  turn: KnowledgeRetrievalTurn,
  fresh: number,
  listingChanged: boolean,
): number {
  // This search's own place comes back with the budget; the places of searches still out do not.
  if (turn.longTask && fresh > 0)
    return KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - Math.max(0, turn.inFlight - 1);
  const spent = spentSearches(turn) - (turn.longTask && listingChanged ? 1 : 0);
  return Math.max(0, KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - spent);
}

interface SettledSearch {
  readonly returned: number;
  readonly fresh: number;
  readonly remaining: number;
  readonly mode: KnowledgeRetrievalMode;
}

function nextStep(turn: KnowledgeRetrievalTurn, search: SettledSearch): string {
  const { returned, fresh, remaining, mode } = search;
  if (remaining === 0) return NEXT_STEP.spent;
  if (returned === 0) return mode === "hybrid" ? NEXT_STEP.none : NEXT_STEP.noneByKeyword;
  if (fresh === 0) return NEXT_STEP.stale;
  // Only a turn a grounded answer owns gives passages a cite marker to name.
  return turn.citationBase === undefined ? NEXT_STEP.found : NEXT_STEP.foundCitable;
}

function listingChangedStep(
  turn: KnowledgeRetrievalTurn,
  returned: number,
  remaining: number,
): string {
  if (remaining === 0) return LISTING_CHANGED_STEP.spent;
  if (returned === 0) return LISTING_CHANGED_STEP.none;
  return turn.citationBase === undefined
    ? LISTING_CHANGED_STEP.found
    : LISTING_CHANGED_STEP.foundCitable;
}

function queryOf(args: CatalogJsonObject): string | undefined {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  return query.length === 0 ? undefined : query.slice(0, QUERY_CHARS_MAX);
}

function admitSearch(
  turn: KnowledgeRetrievalTurn,
  queryKey: string,
): KnowledgeToolRead | undefined {
  // Searches of one round run side by side: the running ones hold their place in the budget.
  if (spentSearches(turn) >= KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX)
    return {
      data: { ...knowledgeToolFailure("retrieval-budget-spent").data, nextStep: NEXT_STEP.spent },
    };
  if (stoppedWithoutNewPassages(turn, queryKey))
    return { data: { ...knowledgeToolFailure("no-new-evidence").data, nextStep: NEXT_STEP.stale } };
  return undefined;
}

// Embedded callers can execute several searches with the same context. A weak
// key gives those calls one reservation ledger without retaining a completed context.
const implicitTurns = new WeakMap<KnowledgeToolEnvironment["context"], KnowledgeRetrievalTurn>();

function retrievalTurn(context: KnowledgeToolEnvironment["context"]): KnowledgeRetrievalTurn {
  const turn = context.knowledgeRetrievalTurn ?? implicitTurns.get(context);
  if (turn !== undefined) return turn;
  const fresh = createKnowledgeRetrievalTurn();
  implicitTurns.set(context, fresh);
  return fresh;
}

/** `knowledge.documents` view `retrieve`: ranked passages for the model's own question. */
export async function retrieveView(
  environment: KnowledgeToolEnvironment,
  args: CatalogJsonObject,
): Promise<KnowledgeToolRead> {
  const query = queryOf(args);
  if (query === undefined) return knowledgeToolFailure("query-required");
  const turn = retrievalTurn(environment.context);
  const queryKey = sha256Hex(query.toLowerCase().replace(/\s+/gu, " "));
  const refused = admitSearch(turn, queryKey);
  if (refused !== undefined) return refused;
  turn.inFlight += 1;
  const releaseReservation = (): void => {
    turn.inFlight -= 1;
  };
  try {
    // The place is held until the search is counted or refused: given back here, a search started
    // in between would find neither the place taken nor the search counted.
    return { ...(await settledRetrieve(environment, turn, query, queryKey)), releaseReservation };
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
  const sent = new Set(candidates.map((candidate) => String(candidate.citation.documentId)));
  const documents = snapshot.documents.filter((document) => sent.has(String(document.documentId)));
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
        const refusal = knowledgeAdmissionRefusal(environment, documents);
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

// A passage of the shortest length per as many tokens keeps the result near a quarter of the window.
function passageCount(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  limits: GroundingLimits,
  config: GatewayConfig | undefined,
): number {
  const most = Math.min(limits.maxPromptReferences, KNOWLEDGE_RETRIEVE_PASSAGES_MAX);
  const window = modelWindowTokens(environment, turn, config);
  if (window === undefined) return most;
  const fits = Math.floor(window / KNOWLEDGE_RETRIEVE_PASSAGE_CHARS_MIN);
  return Math.min(most, Math.max(KNOWLEDGE_RETRIEVE_PASSAGES, fits));
}

interface PageSize {
  readonly count: number;
  readonly passageChars: number;
  readonly window: number | undefined;
}

interface Page {
  readonly references: readonly Reference[];
  readonly items: readonly CatalogJsonObject[];
  readonly passageReadProofs: readonly KnowledgeDocumentReadProof[];
  readonly shortenedCount: number;
}

/** Room for the comma and a citation marker, assigned only after a row fits. */
const CITE_BYTES = 20;

function clipPassage(fields: CatalogJsonObject, chars: number): CatalogJsonObject {
  if (typeof fields.text !== "string") return fields;
  const cut = capExcerpt(fields.text, chars);
  return cut.shortened ? { ...fields, text: cut.text, shortened: true } : fields;
}

function serializedBytes(fields: CatalogJsonObject): number {
  return Buffer.byteLength(JSON.stringify(fields), "utf8");
}

// A quarter of the model window in approximate characters, with the original passage floor.
// Share it across the text the page actually holds. Short passages leave room for longer ones.
function pagePassageChars(
  fields: readonly CatalogJsonObject[],
  { passageChars, window }: PageSize,
): number {
  const floorTextChars = fields.reduce((total, item) => {
    const { text } = clipPassage(item, KNOWLEDGE_RETRIEVE_PASSAGE_CHARS_MIN);
    return typeof text === "string" ? total + text.length : total;
  }, 0);
  const textBudget = Math.max(window ?? Infinity, floorTextChars);
  const fits = (chars: number): boolean => {
    let bytes = RESULT_ENVELOPE_BYTES;
    let textChars = 0;
    for (const fieldsOfPassage of fields) {
      const clipped = clipPassage(fieldsOfPassage, chars);
      bytes += serializedBytes(clipped) + CITE_BYTES;
      if (typeof clipped.text === "string") textChars += clipped.text.length;
    }
    return bytes <= KNOWLEDGE_RETRIEVE_PAYLOAD_BYTES_MAX && textChars <= textBudget;
  };
  return longestPassageChars(fits, KNOWLEDGE_RETRIEVE_PASSAGE_CHARS_MIN, passageChars);
}

// Passages in ranking order, reading and checking the stored copy only once per passage.
function fittedPassages(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  references: readonly Reference[],
  size: PageSize,
  projections: Projections,
): Page {
  const passages = references.map((reference) =>
    passageFields(environment, reference, turn, projections, size.passageChars),
  );
  const chars = pagePassageChars(
    passages.map(({ fields }) => fields),
    size,
  );
  const items: CatalogJsonObject[] = [];
  const proofs = new Set<KnowledgeDocumentReadProof>();
  let bytes = RESULT_ENVELOPE_BYTES;
  for (const [index, reference] of references.entries()) {
    const source = passages[index];
    if (source === undefined) break;
    const item = clipPassage(source.fields, chars);
    if (bytes + serializedBytes(item) + CITE_BYTES > KNOWLEDGE_RETRIEVE_PAYLOAD_BYTES_MAX) break;
    const numbered = passageData(item, reference, turn);
    bytes += serializedBytes(numbered) + 1;
    items.push(numbered);
    if (typeof numbered.text === "string" && source.proof !== undefined) proofs.add(source.proof);
  }
  return {
    references: references.slice(0, items.length),
    items,
    passageReadProofs: [...proofs],
    shortenedCount: items.filter((item) => item.shortened === true).length,
  };
}

// The best passages; once the model has all of those, the next best it has not seen. "Has all of
// those" is judged on what fits a result: a passage cut off for its size is still to be read.
function nextPage(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  ranked: readonly Reference[],
  size: PageSize,
): Page {
  const { count } = size;
  const unseen = (reference: Reference): boolean => !turn.seen.has(passageId(reference));
  const projections: Projections = new Map();
  const best = fittedPassages(environment, turn, ranked.slice(0, count), size, projections);
  if (best.references.some(unseen)) return best;
  const next = ranked.filter(unseen).slice(0, count);
  return next.length === 0 ? best : fittedPassages(environment, turn, next, size, projections);
}

/** Records only text that reached the model and keeps the best delivered copy under its marker. */
export function recordDeliveredPassages(
  turn: KnowledgeRetrievalTurn,
  items: readonly CatalogJsonObject[],
): void {
  for (const item of items) {
    const { passageId: id, text } = item;
    if (typeof id !== "string" || typeof text !== "string") continue;
    const excerpt = { text, shortened: item.shortened === true };
    if (moreCompleteExcerpt(turn.delivered.get(id), excerpt)) turn.delivered.set(id, excerpt);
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
  // Keep the keyword lane available when no embedding model is configured: a gateway that serves
  // chat models only has an adapter too, but no model behind it that could fail.
  const { configuredEmbeddingModelIds } = await import("./local-knowledge-handlers.js");
  const embeddable = configuredEmbeddingModelIds(await currentModelConfig(environment)).length > 0;
  const adapter = "status" in created || !embeddable ? NO_EMBEDDINGS : created;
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
  texts: KnowledgeStore,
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
  const config = await currentModelConfig(environment);
  const count = passageCount(environment, turn, limits, config);
  const window = modelWindowTokens(environment, turn, config);
  return nextPage({ ...environment, store: texts }, turn, ranked, {
    count,
    window,
    passageChars: limits.maxExcerptChars,
  });
}

/**
 * The result of a search and what it counts. The search reads the live index: once the document list
 * changed during the call, a document of the snapshot may have been missed while a run rebuilt it.
 * The passages then stand, but the search proves no absence, so it neither says "none-found" nor
 * counts as a search without a new passage (FU-1223-04.3).
 */
function retrieveResult(
  turn: KnowledgeRetrievalTurn,
  page: Page,
  outcomes: readonly SearchOutcome[],
  listingChanged: boolean,
  queryKey: string,
): NonNullable<KnowledgeToolRead["whenListingChanged"]> {
  const { references, items } = page;
  const bounded = page.passageReadProofs.filter((proof) => proof.passage !== undefined).length;
  const fresh = items.filter((item) => item.isNew === true).length;
  const remaining = remainingSearches(turn, fresh, listingChanged);
  const mode = knowledgeRetrievalMode(outcomes);
  const step = listingChanged
    ? listingChangedStep(turn, items.length, remaining)
    : nextStep(turn, { returned: items.length, fresh, remaining, mode });
  // The closed signal a later "Ask Human" tool acts on when the documents hold no answer.
  const none = listingChanged ? {} : { evidence: "none-found" };
  return {
    data: {
      outcome: "succeeded",
      view: "retrieve",
      contentTrust: "untrusted-document-text",
      ...(items.length === 0 ? none : { evidence: "found" }),
      ...(listingChanged ? { coverage: { searchComplete: false } } : {}),
      ...(somePodsNeedReindex(outcomes) ? { somePodsNeedReindex: true } : {}),
      newPassageCount: fresh,
      remainingSearches: remaining,
      retrievalMode: mode,
      nextStep: withRetrievalLimit(
        page.shortenedCount === 0 ? step : `${step}${NEXT_STEP.shortened}`,
        mode,
      ),
      items,
    },
    // The turn counts the search and its passages only once the result reached the model.
    confirmModelOperation: (): void => {
      turn.searches += 1;
      recordSearchProgress(turn, fresh, listingChanged, queryKey);
      for (const reference of references) turn.seen.add(passageId(reference));
      recordDeliveredPassages(turn, items);
    },
    retrieveObservation: {
      newPassageCount: fresh,
      remainingSearchCount: remaining,
      retrievalMode: mode,
      shortenedPassageCount: page.shortenedCount,
      ...(bounded === 0 ? {} : { boundedPassageCount: bounded }),
    },
  };
}

async function settledRetrieve(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  query: string,
  queryKey: string,
): Promise<KnowledgeToolRead> {
  // Keep the passage reader on the WAL snapshot from before ranking. Ranking owns its own
  // connection because it can publish vector cache metadata. Only the returned text proofs
  // are rechecked on the live connection at admission.
  const texts = openKnowledgeStoreForDeps(environment.deps, { recover: false });
  try {
    return await withKnowledgeReadSnapshot(texts.store, async () => {
      const search = await searchForTurn(environment, turn, query);
      return projectSearch(environment, turn, search, texts.store, queryKey);
    });
  } finally {
    texts.close();
  }
}

async function projectSearch(
  environment: KnowledgeToolEnvironment,
  turn: KnowledgeRetrievalTurn,
  search: Awaited<ReturnType<typeof searchForTurn>>,
  texts: KnowledgeStore,
  queryKey: string,
): Promise<KnowledgeToolRead> {
  const { outcomes } = search;
  if (refusedForReindex(outcomes)) return knowledgeToolFailure("pods-need-reindex");
  // A failed search is not a search without evidence: it neither counts nor ends the searching.
  if (searchUnavailable(search)) return knowledgeToolFailure("retrieval-unavailable");
  // Reserve markers only for the admitted attempt. A replacement can keep the same file hash.
  const staged = { ...turn, citable: [...turn.citable], repeated: new Map(turn.repeated) };
  const cached = turnProjections.get(turn);
  if (cached !== undefined) turnProjections.set(staged, new Map(cached));
  const page = await rankedPage(environment, staged, search, texts);
  if (page instanceof KnowledgeAdmissionLost) return knowledgeToolFailure(page.reason);
  const result = (changed: boolean): NonNullable<KnowledgeToolRead["whenListingChanged"]> => {
    const prepared = retrieveResult(turn, page, outcomes, changed, queryKey);
    return {
      ...prepared,
      confirmModelOperation: (): void => {
        const projections = turnProjections.get(staged);
        if (projections !== undefined) turnProjections.set(turn, projections);
        turn.citable.push(...staged.citable.slice(turn.citable.length));
        for (const [marker, entry] of staged.repeated) turn.repeated.set(marker, entry);
        prepared.confirmModelOperation?.();
      },
    };
  };
  return {
    ...result(false),
    discardProjection: (): void => {
      turnProjections.delete(turn);
    },
    passageReadProofs: page.passageReadProofs,
    whenListingChanged: result(true),
    assertEvidenceCurrent: (): void => {
      assertKnowledgeEmbeddingEpoch(environment.deps, environment.store, search.epoch);
    },
  };
}
