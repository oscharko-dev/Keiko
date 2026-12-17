// In-turn follow-up search over the attached Knowledge Pods (#4799). A pod answer is no longer
// one-shot: the model asks Keiko's hybrid retrieval again with its own reformulated question, as
// often as it needs, and reads the ranked passages. The view runs inside the same managed call as
// every other `knowledge.documents` view, so authority, pod binding, content redaction, the
// result bound and the Activity Log line are the existing ones.

import {
  readCitationExcerpt,
  searchVectorsForScope,
  type KnowledgeStore,
  type SearchOutcome,
  type VectorIndexOptions,
} from "@oscharko-dev/keiko-local-knowledge";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";
import type {
  CitationReference,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import { knowledgeDocumentScope } from "./knowledge-document-source.js";
import {
  createKnowledgeRetrievalTurn,
  KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX,
  type KnowledgeRetrievalTurn,
} from "./knowledge-retrieval-turn.js";
import {
  knowledgeToolFailure,
  type KnowledgeToolEnvironment,
  type KnowledgeToolRead,
} from "./knowledge-tool-execution.js";

/** Passages one search returns: enough to answer, small enough for a small model's window. */
export const KNOWLEDGE_RETRIEVE_PASSAGES = 8;
export const KNOWLEDGE_RETRIEVE_EXCERPT_CHARS = 1200;
/** Two searches in a row that add nothing new end the follow-ups of the turn. */
const EMPTY_SEARCH_STREAK_MAX = 2;
const RRF_K = 60;
const QUERY_CHARS_MAX = 200;

const NEXT_STEP = {
  found:
    "Answer from these passages and name their documents. If they do not answer the question, search again with a different wording, a narrower term or one part of the question. Use view read with a documentScope for more of a document.",
  stale:
    "No passage you had not seen. Answer from what you have, or search once more with clearly different words: one more search without new passages ends the searches of this turn.",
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
function fuseGroups(outcomes: readonly SearchOutcome[]): readonly Reference[] {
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
    .slice(0, KNOWLEDGE_RETRIEVE_PASSAGES)
    .map((entry) => entry.reference);
}

function passageId(reference: Reference): string {
  return `p${sha256Hex(`${String(reference.capsuleId)}|${String(reference.chunkId)}`).slice(0, 8)}`;
}

function location(citation: CitationReference): string | undefined {
  if (citation.pageLabel !== undefined) return `page ${citation.pageLabel}`;
  if (citation.pageNumber !== undefined) return `page ${String(citation.pageNumber)}`;
  const section = citation.sectionPath?.join(" > ");
  return section === undefined || section.length === 0 ? undefined : section;
}

function passageData(
  environment: KnowledgeToolEnvironment,
  reference: Reference,
  seen: ReadonlySet<string>,
): CatalogJsonObject {
  const { store, redact, snapshot } = environment;
  const { citation } = reference;
  const id = passageId(reference);
  const isNew = !seen.has(id);
  const document = snapshot.documents.find(
    (candidate) => String(candidate.documentId) === String(citation.documentId),
  );
  const where = location(citation);
  return {
    passageId: id,
    documentName: redact(citation.safeDisplayName).slice(0, 180),
    ...(document === undefined ? {} : { documentScope: knowledgeDocumentScope(document) }),
    ...(where === undefined ? {} : { location: redact(where).slice(0, 180) }),
    text: redact(
      readCitationExcerpt(store, reference.capsuleId, citation, KNOWLEDGE_RETRIEVE_EXCERPT_CHARS),
    ),
    isNew,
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
}

async function searchGroups(
  environment: KnowledgeToolEnvironment,
  input: SearchInput,
): Promise<readonly SearchOutcome[]> {
  const { deps, context } = environment;
  const { centralEmbeddingModelOption, createEmbeddingAdapter } = await groundedAnswerModule();
  const created = createEmbeddingAdapter(deps);
  // Without an embedding model the keyword lane still answers; dense search reports itself failed.
  const adapter = "status" in created ? NO_EMBEDDINGS : created;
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
          topK: KNOWLEDGE_RETRIEVE_PASSAGES,
          signal: context.signal,
          ...(input.vectorIndex === undefined ? {} : { vectorIndex: input.vectorIndex }),
          logContext: { correlationId: context.correlationId },
          ...centralEmbeddingModelOption(deps),
        },
      ),
    );
  }
  return outcomes;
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

function nextStep(returned: number, fresh: number, remaining: number): string {
  if (remaining === 0) return NEXT_STEP.spent;
  if (returned === 0) return NEXT_STEP.none;
  return fresh === 0 ? NEXT_STEP.stale : NEXT_STEP.found;
}

function queryOf(args: CatalogJsonObject): string | undefined {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  return query.length === 0 ? undefined : query.slice(0, QUERY_CHARS_MAX);
}

function admitSearch(turn: KnowledgeRetrievalTurn): KnowledgeToolRead | undefined {
  if (turn.searches >= KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX)
    return {
      data: { ...knowledgeToolFailure("retrieval-budget-spent").data, nextStep: NEXT_STEP.spent },
    };
  if (turn.emptyStreak >= EMPTY_SEARCH_STREAK_MAX)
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
  const outcomes = await searchGroups(environment, {
    store: environment.store,
    vectorIndex: environment.vectorIndex,
    query,
  });
  if (refusedForReindex(outcomes)) return knowledgeToolFailure("pods-need-reindex");
  const references = fuseGroups(outcomes);
  const items = references.map((reference) => passageData(environment, reference, turn.seen));
  const fresh = items.filter((item) => item.isNew === true).length;
  const remaining = KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - (turn.searches + 1);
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
      nextStep: nextStep(items.length, fresh, remaining),
      items,
    },
    // The turn counts the search and its passages only once the result reached the model.
    confirmModelOperation: (): void => {
      turn.searches += 1;
      turn.emptyStreak = fresh === 0 ? turn.emptyStreak + 1 : 0;
      for (const reference of references) turn.seen.add(passageId(reference));
    },
    retrieveObservation: { newPassageCount: fresh, remainingSearchCount: remaining },
  };
}
