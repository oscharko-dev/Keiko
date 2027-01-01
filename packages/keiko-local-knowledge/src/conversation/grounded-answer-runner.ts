// Grounded-answer runner (Epic #189, Issue #200). The single entry point the
// Conversation Center BFF will call: question text + capsule scope ⇒ structured answer
// with attached citations, ready to persist to the chat row and the audit ledger.
//
// Composition (all dependencies UNCHANGED from #199):
//   1. `runLocalKnowledgeRetrieval` resolves scope + policy and produces ranked refs.
//   2. `assembleGroundedContext` projects the refs into a `LocalKnowledgeGroundedContextPack`.
//   3. The injected `AnswerGenerator` turns the pack into an answer string. The runner
//      passes through the AbortSignal so cancellation reaches the model call.
//   4. `attachCitationsToAnswer` scans the answer for `[n]` markers and pairs them with
//      the original reference array.
//
// No-evidence short-circuit: if retrieval returns `noEvidence: true` the runner returns
// immediately WITHOUT invoking the generator. The audit ledger / UI surfaces the
// `reason` so the user sees an honest "we found nothing" message rather than a
// hallucinated answer.
//
// This module owns NO new business logic — it is wiring. Every behaviour invariant
// (scope resolution, embedding identity check, strictest-policy floor, answer-grounding
// rejection) is enforced by the underlying retrieval layer; the runner merely composes.

import type { RetrievalReference } from "@oscharko-dev/keiko-contracts";
import type { GroundedRerankerDiagnostics } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  hasOwnAssessmentTag,
  splitOwnAssessment,
} from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import { isNoEvidenceAnswerText } from "@oscharko-dev/keiko-contracts/runtime/no-evidence-answer";

import {
  assembleGroundedContext,
  type LocalKnowledgeGroundedContextPack,
} from "../retrieval/context-pack-assembler.js";
import { runLocalKnowledgeRetrieval } from "../retrieval/retrieval-runner.js";
import type { RetrievalDependencies } from "../retrieval/retrieval-runner.js";
import type {
  RetrievalNoEvidenceReason,
  RetrievalQuery,
  RetrievalResult,
} from "../retrieval/types.js";

import {
  attachCitationsToAnswer,
  type AttachCitationsResult,
  type CitationFaithfulnessOptions,
} from "./citation-attacher.js";
import type {
  AnswerGenerator,
  AnswerGeneratorInput,
  ConversationGroundedAnswer,
  ConversationGroundedQuery,
  FollowUpSearchSummary,
  GroundedCitationRepair,
  ReferenceReranker,
} from "./types.js";
import { answerWithFollowUpSearch } from "./follow-up-search.js";
import type { FollowUpSearchPorts } from "./follow-up-search.js";

export interface GroundedAnswerDependencies {
  readonly retrieval: RetrievalDependencies;
  readonly answerGenerator: AnswerGenerator;
  readonly observeRetrieval?: ((result: RetrievalResult) => void) | undefined;
  readonly referenceReranker?: ReferenceReranker | undefined;
  readonly citationFaithfulness?: CitationFaithfulnessOptions | undefined;
  // Prompt-only follow-up search (#4799): the model may ask for up to `maxSearches` further
  // searches in the same scope before it answers. Absent means one answer from one retrieval, as
  // for a caller whose model searches through a tool instead.
  readonly followUpSearch?:
    | {
        readonly maxSearches: number;
        /** Only the phase leaves the search loop. The model's words stay within the turn. */
        readonly onSearch?: FollowUpSearchPorts["onSearch"];
        /** The owner's content redactor: the model's search words leave only through it. */
        readonly redactQuery: (text: string) => string;
        /** The most passages one answer request carries. */
        readonly windowSize?: number;
      }
    | undefined;
  // Caller-supplied cancellation. Propagates to both retrieval (the embedding call) and
  // the answer generator (the model call) so a single abort cancels the whole pipeline.
  readonly signal?: AbortSignal;
}

// A refusal ("nothing about this in the documents") makes no source-backed claim, so a missing
// citation on it is not a defect and a citation-repair model call would be wasted on it. The
// detector is the one shared with the BFF's answer enforcement (keiko-contracts).
// Keiko's assessment alone, with an empty source-backed part, claims nothing from the sources
// either; an empty answer without one is still repaired (KEIKO-0275).
function shouldRepairMissingCitations(
  generated: GeneratedAnswer,
  references: readonly unknown[],
): boolean {
  const { attached } = generated;
  if (references.length === 0 || attached.citations.length > 0) return false;
  if (generated.ownAssessment !== undefined && attached.text.trim().length === 0) return false;
  if (generated.neutralized && attached.text.trim().length === 0) return false;
  return !isNoEvidenceAnswerText(attached.text);
}

// The model's answer, split by the policy: an allowed assessment leaves the source-backed part. A
// block the policy disables is dropped, never promoted to source-backed text its citations and
// judge would not cover (PR #3678 review, P1).
interface GeneratedAnswer {
  readonly attached: AttachCitationsResult;
  readonly ownAssessment?: string;
  readonly neutralized: boolean;
  readonly citationRepair?: GroundedCitationRepair;
}

function splitGeneratedAnswer(
  text: string,
  query: ConversationGroundedQuery,
): { readonly grounded: string; readonly ownAssessment?: string; readonly neutralized: boolean } {
  const { grounded, assessment } = splitOwnAssessment(text);
  if (query.ownAssessment !== "allowed") {
    return { grounded, neutralized: hasOwnAssessmentTag(text) };
  }
  return assessment === undefined
    ? { grounded, neutralized: false }
    : { grounded, ownAssessment: assessment, neutralized: false };
}

function attachGenerated(
  deps: GroundedAnswerDependencies,
  answerInput: AnswerGeneratorInput,
  text: string,
): GeneratedAnswer {
  const split = splitGeneratedAnswer(text, answerInput.query);
  const attached = attachCitationsToAnswer(
    split.grounded,
    deps.answerGenerator.citableReferences?.() ?? promptReferencesOf(deps, answerInput.references),
    deps.citationFaithfulness,
  );
  return split.ownAssessment === undefined
    ? { attached, neutralized: split.neutralized }
    : { attached, ownAssessment: split.ownAssessment, neutralized: split.neutralized };
}

// ─── Retrieval wiring ─────────────────────────────────────────────────────────
function buildRetrievalDependencies(deps: GroundedAnswerDependencies): RetrievalDependencies {
  return {
    store: deps.retrieval.store,
    embeddingAdapter: deps.retrieval.embeddingAdapter,
    centralEmbeddingModel: deps.retrieval.centralEmbeddingModel,
    ...(deps.retrieval.logContext !== undefined ? { logContext: deps.retrieval.logContext } : {}),
    ...(deps.retrieval.queryTransformer !== undefined
      ? { queryTransformer: deps.retrieval.queryTransformer }
      : {}),
    ...(deps.retrieval.vectorIndex !== undefined
      ? { vectorIndex: deps.retrieval.vectorIndex }
      : {}),
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  };
}

async function retrieveGroundingEvidence(
  deps: GroundedAnswerDependencies,
  retrieval: RetrievalDependencies,
  query: ConversationGroundedQuery,
): Promise<RetrievalResult> {
  const result = await runLocalKnowledgeRetrieval(retrieval, buildRetrievalQuery(query));
  deps.observeRetrieval?.(result);
  return result;
}

function buildRetrievalQuery(query: ConversationGroundedQuery): RetrievalQuery {
  return {
    text: query.text,
    ...(query.capsuleId !== undefined ? { capsuleId: query.capsuleId } : {}),
    ...(query.capsuleSetId !== undefined ? { capsuleSetId: query.capsuleSetId } : {}),
    ...(query.topK !== undefined ? { topK: query.topK } : {}),
    ...(query.minScore !== undefined ? { minScore: query.minScore } : {}),
    ...(query.strategy !== undefined ? { strategy: query.strategy } : {}),
  };
}

// ─── No-evidence short-circuit ────────────────────────────────────────────────
function buildNoEvidenceAnswer(
  retrieval: RetrievalResult,
  pack: LocalKnowledgeGroundedContextPack,
): ConversationGroundedAnswer {
  return {
    answer: "",
    references: retrieval.references,
    citations: [],
    pack,
    noEvidence: true,
    ...(retrieval.reason !== undefined ? { reason: retrieval.reason } : {}),
    ...(retrieval.diagnostics !== undefined ? { retrievalDiagnostics: retrieval.diagnostics } : {}),
    ...(retrieval.embeddingDegraded === true ? { embeddingDegraded: true as const } : {}),
  };
}

// ─── Optional pre-answer reranking ────────────────────────────────────────────
interface RerankOutcome {
  readonly references: readonly RetrievalReference[];
  readonly diagnostics: GroundedRerankerDiagnostics | undefined;
}

function evidenceOf(retrieval: RetrievalResult): readonly RetrievalReference[] {
  return retrieval.noEvidence ? [] : retrieval.references;
}

async function rerankReferences(
  deps: GroundedAnswerDependencies,
  query: ConversationGroundedQuery,
  references: readonly RetrievalReference[],
): Promise<RerankOutcome> {
  if (deps.referenceReranker === undefined || references.length === 0) {
    return { references, diagnostics: undefined };
  }
  const reranked = await deps.referenceReranker.rerank({
    query,
    references,
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  });
  return { references: reranked.references, diagnostics: reranked.diagnostics };
}

// ─── First answer, with an optional prompt-only follow-up search ──────────────
interface FirstAnswer {
  readonly answerInput: AnswerGeneratorInput;
  readonly text: string;
  readonly followUpSearch?: FollowUpSearchSummary;
  /** What the reranker did to the first follow-up passages. */
  readonly reranker?: GroundedRerankerDiagnostics;
}

// The generator's own record of what its last prompt carried, when it fits prompts to a window.
function promptReferencesPort(
  generator: AnswerGenerator,
): Pick<FollowUpSearchPorts, "promptReferences"> {
  const read = generator.promptReferences;
  return read === undefined
    ? {}
    : { promptReferences: (): readonly RetrievalReference[] => read.call(generator) };
}

// A scope that holds nothing the search may read finds nothing with other words either. After any
// other empty search the model's own words can still find what the question's did not.
const UNSEARCHABLE_REASONS: ReadonlySet<RetrievalNoEvidenceReason> = new Set([
  "no-scope",
  "no-vectors",
  "incompatible-embedding-identity",
  "empty-query",
  "policy-denied",
]);

function searchableAgain(retrieval: RetrievalResult): boolean {
  if (!retrieval.noEvidence) return true;
  // Whatever kept the vector search from answering, such as a policy that keeps embeddings local,
  // the keyword index still takes other words. A strict citation policy reports its own reason; the
  // lanes say whether anything is indexed.
  const lanes = retrieval.diagnostics;
  if (lanes?.lexicalIndex === "available") return true;
  if (lanes?.denseIndex === "missing" && lanes.lexicalIndex === "missing") return false;
  return retrieval.reason === undefined || !UNSEARCHABLE_REASONS.has(retrieval.reason);
}

function followUpSearchPorts(
  deps: GroundedAnswerDependencies,
  query: ConversationGroundedQuery,
  offered: NonNullable<GroundedAnswerDependencies["followUpSearch"]>,
  observeReranker: (diagnostics: GroundedRerankerDiagnostics | undefined) => void,
): FollowUpSearchPorts {
  // A follow-up search keeps the scope, filters and strategy and only takes the model's words. It
  // skips the broad-query transformer: the words already are the model's reformulation.
  const { queryTransformer: _skipped, ...retrieval } = buildRetrievalDependencies(deps);
  const searchedFor = (text: string): ConversationGroundedQuery => ({
    ...query,
    text: offered.redactQuery(text),
  });
  return {
    maxSearches: offered.maxSearches,
    onSearch: offered.onSearch,
    generate: (input) => deps.answerGenerator.generate(input),
    search: (text) => retrieveGroundingEvidence(deps, retrieval, searchedFor(text)),
    rerank: async (text, references): Promise<readonly RetrievalReference[]> => {
      const reranked = await rerankReferences(deps, searchedFor(text), references);
      observeReranker(reranked.diagnostics);
      return reranked.references;
    },
    aborted: () => deps.signal?.aborted === true,
    ...(offered.windowSize === undefined ? {} : { windowSize: offered.windowSize }),
    ...promptReferencesPort(deps.answerGenerator),
  };
}

async function firstAnswer(
  deps: GroundedAnswerDependencies,
  retrieval: RetrievalResult,
  answerInput: AnswerGeneratorInput,
): Promise<FirstAnswer> {
  const offered = deps.followUpSearch;
  if (offered === undefined || offered.maxSearches <= 0 || !searchableAgain(retrieval)) {
    return { answerInput, text: await deps.answerGenerator.generate(answerInput) };
  }
  let reranker: GroundedRerankerDiagnostics | undefined;
  const settled = await answerWithFollowUpSearch(
    followUpSearchPorts(deps, answerInput.query, offered, (diagnostics) => {
      reranker ??= diagnostics;
    }),
    answerInput,
  );
  return {
    answerInput: settled.answerInput,
    text: settled.text,
    followUpSearch: settled.summary,
    ...(reranker === undefined ? {} : { reranker }),
  };
}

// ─── Answer generation + citation-repair retry ────────────────────────────────
async function generateGroundedAnswerText(
  deps: GroundedAnswerDependencies,
  answerInput: AnswerGeneratorInput,
  text: string,
): Promise<GeneratedAnswer> {
  const generated = attachGenerated(deps, answerInput, text);
  const sent = promptReferencesOf(deps, answerInput.references);
  if (deps.signal?.aborted === true || !shouldRepairMissingCitations(generated, sent)) {
    return { ...generated, citationRepair: "not-needed" };
  }
  if (deps.answerGenerator.reportsToolAction?.() === true)
    return { ...generated, citationRepair: "skipped-tool-action" };
  if (deps.answerGenerator.repairAvailable?.() === false)
    return { ...generated, citationRepair: "skipped-budget" };
  const generatedComplete = lastAnswerComplete(deps);
  const repairedText = await repairedAnswer(deps, answerInput);
  if (repairedText === undefined) return { ...generated, citationRepair: "skipped-budget" };
  const repaired = attachGenerated(deps, answerInput, repairedText);
  return settledRepair(generated, generatedComplete, repaired, lastAnswerComplete(deps));
}

/** The repaired text, or undefined when the optional call was only refused. */
async function repairedAnswer(
  deps: GroundedAnswerDependencies,
  answerInput: AnswerGeneratorInput,
): Promise<string | undefined> {
  try {
    return await deps.answerGenerator.generate({ ...answerInput, citationRepair: true });
  } catch (error) {
    if (deps.answerGenerator.repairRefused?.(error) === true) return undefined;
    throw error;
  }
}

function lastAnswerComplete(deps: GroundedAnswerDependencies): boolean {
  return deps.answerGenerator.lastAnswerComplete?.() !== false;
}

// A repair regenerates the whole answer. One cut at its output limit, or one that still cites
// nothing, would replace a complete answer with a worse one, so a complete first answer stands
// (S12 of epic #4173: a repair with the remaining output grant cut a 41-line coverage matrix at
// line 28). An empty first answer has nothing to keep.
function settledRepair(
  generated: GeneratedAnswer,
  generatedComplete: boolean,
  repaired: GeneratedAnswer,
  repairedComplete: boolean,
): GeneratedAnswer {
  const generatedEmpty =
    generated.attached.text.trim().length === 0 && generated.ownAssessment === undefined;
  if (!generatedEmpty && generatedComplete) {
    if (!repairedComplete) return { ...generated, citationRepair: "rejected-truncated" };
    if (repaired.attached.citations.length === 0)
      return { ...generated, citationRepair: "rejected-uncited" };
  }
  return { ...repaired, citationRepair: "applied" };
}

// Citations resolve only against the evidence the model was shown: a window-fitted prompt keeps
// the highest-ranked references under their original numbers, so the rest are out of range.
function promptReferencesOf(
  deps: GroundedAnswerDependencies,
  references: readonly RetrievalReference[],
): readonly RetrievalReference[] {
  return deps.answerGenerator.promptReferences?.() ?? references;
}

// ─── Final answer assembly ─────────────────────────────────────────────────────
function buildGroundedAnswer(
  generated: GeneratedAnswer,
  references: readonly RetrievalReference[],
  pack: LocalKnowledgeGroundedContextPack,
  retrieval: RetrievalResult,
  rerankerDiagnostics: GroundedRerankerDiagnostics | undefined,
): ConversationGroundedAnswer {
  const { attached } = generated;
  return {
    answer: attached.text,
    ...(generated.ownAssessment === undefined ? {} : { ownAssessment: generated.ownAssessment }),
    ...(generated.neutralized ? { ownAssessmentNeutralized: true as const } : {}),
    ...(generated.citationRepair === undefined ? {} : { citationRepair: generated.citationRepair }),
    references,
    citations: attached.citations,
    pack,
    noEvidence: false,
    ...(attached.weakOverlapCount > 0 ? { weakCitationCount: attached.weakOverlapCount } : {}),
    ...(rerankerDiagnostics === undefined ? {} : { reranker: rerankerDiagnostics }),
    ...(retrieval.diagnostics !== undefined ? { retrievalDiagnostics: retrieval.diagnostics } : {}),
    ...(retrieval.embeddingDegraded === true ? { embeddingDegraded: true as const } : {}),
  };
}

// The answer reports how the question's own passages were ordered, or, where the question found none,
// those of the first follow-up search.
function rerankerOf(
  question: GroundedRerankerDiagnostics | undefined,
  first: FirstAnswer,
): GroundedRerankerDiagnostics | undefined {
  return question ?? first.reranker;
}

function withFollowUpSearch(
  answer: ConversationGroundedAnswer,
  followUpSearch: FollowUpSearchSummary | undefined,
): ConversationGroundedAnswer {
  return followUpSearch === undefined ? answer : { ...answer, followUpSearch };
}

export async function runGroundedAnswer(
  deps: GroundedAnswerDependencies,
  query: ConversationGroundedQuery,
): Promise<ConversationGroundedAnswer> {
  const retrieval = await retrieveGroundingEvidence(deps, buildRetrievalDependencies(deps), query);

  // Without evidence the model is asked only when something else may answer: governed personal
  // context, or Keiko's own labelled assessment.
  const answerOnlyContext = query.answerOnlyContextAvailable === true;
  if (retrieval.noEvidence && !answerOnlyContext && query.ownAssessment !== "allowed") {
    return buildNoEvidenceAnswer(retrieval, assembleGroundedContext(retrieval.references));
  }

  const answerOnly = retrieval.noEvidence;
  const { references, diagnostics: rerankerDiagnostics } = await rerankReferences(
    deps,
    query,
    evidenceOf(retrieval),
  );
  const pack = assembleGroundedContext(references);
  const answerInput: AnswerGeneratorInput = {
    query,
    pack,
    references,
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  };

  const first = await firstAnswer(deps, retrieval, answerInput);
  const answered = first.answerInput;
  const generated = await generateGroundedAnswerText(deps, answered, first.text);
  const built = buildGroundedAnswer(
    generated,
    answered.references,
    answered.pack,
    retrieval,
    rerankerOf(rerankerDiagnostics, first),
  );
  const sentCount = promptReferencesOf(deps, answered.references).length;
  const answer = withFollowUpSearch(
    sentCount < answered.references.length ? { ...built, promptReferenceCount: sentCount } : built,
    first.followUpSearch,
  );
  // A follow-up search that found passages turns an answer without evidence into a cited one.
  if (!answerOnly || answered.references.length > 0) return answer;
  return answerOnlyContext
    ? { ...answer, noEvidence: true, answerOnlyContextUsed: true }
    : {
        ...answer,
        noEvidence: true,
        ...(retrieval.reason === undefined ? {} : { reason: retrieval.reason }),
      };
}
