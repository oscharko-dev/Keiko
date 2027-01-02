import { withGitHubPodReadRule } from "./github/chatSourceNotice.js";
import { withToolResultsAsSource } from "./chat-tool-turn-ending.js";
import { knowledgeSourceRef, reportKnowledgeDelivery } from "./chat-source-delivery.js";
import {
  deploymentContentPolicy,
  currentContentRedactor,
  excerptRedactor,
  withChatContentPolicy,
} from "./content-redactor.js";
import { withChatOutageWindow } from "./chat-model-wait.js";
import { withMarkdownSkillAdmission } from "./markdown-skill-admission.js";
import {
  markdownSkillPromptUsage,
  withMarkdownSkillInstructions,
} from "./markdown-skill-prompt.js";
import { assistantReferenceExcerptIds } from "./grounded-assistant-referents.js";
import { mapWithConcurrency } from "./bounded-concurrency.js";
import {
  caughtGroundedPackValidation,
  inspectGroundedPack,
  recordGroundedPackValidation,
} from "./grounded-pack-validation.js";
// Epic #189 Slice 2 — heterogeneous grounded merge. A chat may carry BOTH connected folders
// (#532, lexical) AND Local Knowledge connectors (#189, vector), or two or more connectors. Asking
// one question must retrieve from EVERY source and return ONE merged grounded answer with
// source-tagged citations from both engines. This module owns that merge branch only; the
// folders-only (#532) and single-connector (#189) paths are untouched so their wire output stays
// byte-identical (AC). It composes the exported folder helpers (grounded-qa-multi-source.ts) and
// connector seams (local-knowledge-grounded-qa.ts) without re-implementing retrieval.

import {
  logCitationReconciliation,
  reconcileAndLogInlineCitations,
  type CitationReconciliationMetadata,
} from "./grounded-citation-log.js";
import { plainCitationMarkers } from "@oscharko-dev/keiko-contracts/runtime/citation-markers";
import { splitOwnAssessment } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import { isNoEvidenceAnswerText } from "@oscharko-dev/keiko-contracts/runtime/no-evidence-answer";
import {
  resolveCostClass,
  type ChatMessage as GatewayChatMessage,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { persistConnectedContextEvidence } from "@oscharko-dev/keiko-evidence";
import {
  readCappedRedactedCitationExcerpt,
  type CappedExcerpt,
  resolveScopeModelUsePolicy,
  runLocalKnowledgeRetrieval,
  type KnowledgeStore,
  type RetrievalResult,
  type VectorIndexOptions,
  type ExcerptRedactor,
} from "@oscharko-dev/keiko-local-knowledge";
import type {
  KnowledgeCapsule,
  KnowledgeCapsuleId,
  RetrievalReference,
} from "@oscharko-dev/keiko-contracts";
import {
  rerankAndSelect,
  withFinalMarkers,
  withModelRerankScore,
  type RerankInput,
  type SelectedCandidate,
} from "./grounded-rerank.js";

import {
  connectedContextOmittedCount,
  DEFAULT_EXPLORATION_BUDGET,
  CANDIDATE_OMISSION_REASONS,
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  type CandidateOmissionReason,
  type ConnectedContextPack,
  type EvidenceAtom,
  type RetrievalQuery,
  type SelectedScope,
  type ExplorationBudget,
} from "@oscharko-dev/keiko-contracts/connected-context";
import { compareEvidencePosition } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import {
  type MarkdownSkillDocument,
  buildGroundedAnswerContextPackSummary,
  type ChatConnectedScope,
  type ChatLocalKnowledgeScope,
  type GroundedAnswer,
  type GroundedAnswerContextPackSummary,
  type GroundedEvidenceCitation,
  type GroundedPromptContextWire,
  type GroundedRerankerDiagnostics,
  type GroundedUncertainty,
  type HybridGroundedAnswer,
  type GroundedInsufficiencyDeclaration,
  type CitationRepairDisposition,
  type LocalKnowledgeEvidenceCitation,
  type LocalKnowledgeGroundedAnswerContextSummary,
  KNOWLEDGE_PASSAGE_MAX_CHARS,
} from "@oscharko-dev/keiko-contracts/bff-wire";

import { type RouteResult, errorBody } from "./routes.js";
import {
  bindKnowledgeEvidenceEpoch,
  KnowledgeEmbeddingEpochChanged,
  knowledgeEmbeddingEpochIsCurrent,
  type KnowledgeEmbeddingEpoch,
  withKnowledgeEvidenceEpoch,
} from "./knowledge-embedding-epoch.js";
import {
  beginKnowledgeContextAudit,
  recordKnowledgeRetrieval,
  referenceAllowsEvidencePersistence,
  withKnowledgeContextDispatchObservation,
} from "./grounded-knowledge-audit.js";

import {
  type Redactor,
  type UiHandlerDeps,
  currentContextProfileForModel,
  currentGroundingLimits,
  currentOwnAssessmentPolicy,
  currentRedactionSecrets,
} from "./deps.js";
import { withAdoptedContextWindowRetry } from "./gateway-context-window.js";
import { fitGroundedHistory } from "./grounded-history-fit.js";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import {
  fitKnowledgePrompt,
  logPromptWindowFit,
  type KnowledgePromptInput,
} from "./knowledge-prompt-window.js";
import { shortenedKnowledgeCapsules } from "./knowledge-retrieval-turn.js";
import {
  ANSWER_PASSAGE_CHARS_MIN,
  capPromptPassage,
  passagePromptLabel,
  shortenedAnswerIsGerman,
  SHORTENED_PASSAGES_PROMPT_RULE,
  qualifiedShortenedRefusal,
} from "./knowledge-passage-budget.js";
import type { Chat, ChatMessage } from "./store/index.js";
import {
  ClarificationNeededError,
  clarificationUserMessage,
  type RetrievalOnlyOutput,
  type GroundedAnswerOptions,
} from "./grounded-orchestrator.js";
import {
  buildConnectedScopes,
  defaultRetriever,
  mergeContextPackSummaries,
  groundedSourceScopeFingerprint,
  sourceLabels,
  splitExplorationBudget,
  splitExplorationBudgets,
  recordPluralCitationRepairFailure,
  recordPluralGroundedAnswer,
  finalPluralRepairAnswer,
  uninvokedCitationRepair,
  verifiedPluralInsufficiencyScopeIndex,
  type GroundedRetriever,
} from "./grounded-qa-multi-source.js";
import {
  LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES,
  activityDisplayName,
  buildSelectedScopeSourceLookup,
  captureScopedKnowledgeEmbeddingEpoch,
  knowledgeEmbeddingEpochChangedResult,
  recordKnowledgeEmbeddingEpochChange,
  centralEmbeddingModelOption,
  createEmbeddingAdapter,
  openStoreForDeps,
  projectLocalKnowledgeCitation,
  retrievalActivityResultFromRetrieval,
  scopeStateFailure,
  selectedCapsulesForScope,
  tryBuildKnowledgePodRetrievalActivity,
  type SelectedLocalKnowledgeScope,
} from "./local-knowledge-grounded-qa.js";
import { buildStoredPreviewCitations } from "./local-knowledge-preview-authority.js";
import { groundedSystemPrompt, sentGroundedFileCount } from "./grounded-prompt.js";
import { sentPromptContext } from "./grounded-prompt-context.js";
import { normalizeGroundedAnswerAssessment } from "./grounded-answer-assessment.js";
import { evidenceRetentionObserver } from "./evidence-retention-log.js";
import {
  createGroundedSynthesisCallBudget,
  normalizeGroundedAnswerPayload,
  type GroundedAnswerPayload,
  type GroundedAnswerResult,
  type GroundedSynthesisCallBudget,
} from "./grounded-answer.js";
import {
  callPluralGroundedSynthesis,
  pluralSynthesisCountFields,
  pluralSynthesisMetadata,
  withPluralSynthesisUsage,
  capturePluralSynthesisCounts,
} from "./grounded-plural-synthesis.js";
import { DEFAULT_CONTEXT_PROFILE } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";

import {
  buildPackCitationIndex,
  groundedAnswerEvidenceFields,
  validateGroundedAnswerEvidence,
  connectedSearchNoEvidenceAnswer,
  incompleteAnswerMarker,
  missingCitationMarkerFor,
  assessmentAwareUncertainty,
  noEvidenceMarker,
  citationSourceIdForIndex,
  reconcileNumericCitations,
  unsupportedCitationMarker,
  unsupportedNumericCitationMarker,
  type NumericEntailmentEvidence,
  type NumericCitationReconciliation,
} from "./grounded-faithfulness.js";
import { assertUsableAssistantContent } from "./assistant-response.js";
import { rerankSelection } from "./grounded-rerank-facade.js";
import { buildLocalKnowledgeIndexLifecycle } from "./local-knowledge-index-lifecycle.js";
import { createEntailmentStage, type EntailmentStage } from "./grounded-entailment-stage.js";
import {
  appendGroundedAnswerEntailment,
  appendGroundedAnswerNumericEntailment,
  buildQuery,
  buildSelectedScopeFrom,
  clarificationRequest,
  deriveScopeIdFrom,
  ensureNotCancelled,
  groundedContextAssemblyInput,
  groundedContextSummaryInput,
  groundedEvidenceRunId,
  groundedScopeWorkspaceFs,
  mappedGatewayError,
  mappedWorkspaceError,
  modelWindowAwareBudget,
  modelInputPromptByteLimit,
  promptByteLength,
  fitPromptOmissionMetadata,
  promptSafeExcerptText,
  numberedEvidenceText,
  evidenceProvenanceLine,
  omissionReasonLines,
  sizeExclusionLines,
  redactString,
  groundedRetrievalContinuityFields,
  type GroundedRetrievalContinuityInput,
} from "./grounded-qa.js";
import { persistGroundedExchange } from "./grounded-message-persistence.js";
import { buildCitationRepairPrompt } from "./grounded-citation-repair.js";
import { logGroundedPromptSelection } from "./chat-activity.js";
import { repairGroundedAnswer } from "./grounded-answer-repair.js";
import {
  withSentEvidenceInventory,
  withSentSelectionDiagnostics,
} from "./grounded-answer-evidence.js";
import {
  citationBehaviourFor,
  citationBehaviourObserverFor,
} from "./grounded-citation-capability.js";
import {
  captureConversationReadinessAdmission,
  withConversationReadinessAdmission,
  type ConversationReadinessAdmission,
} from "./conversation-readiness-admission.js";

// ─── Canonical connector reader ───────────────────────────────────────────────

// Mirrors buildConnectedScopes: the plural `localKnowledgeScopes` list supersedes the legacy single
// `localKnowledgeScope`. Readers must not mix the two — the list, when present, is authoritative.
export function buildLocalKnowledgeScopes(chat: Chat): readonly ChatLocalKnowledgeScope[] {
  return chat.localKnowledgeScopes ?? (chat.localKnowledgeScope ? [chat.localKnowledgeScope] : []);
}

// ─── Connector source labels (disambiguated like sourceLabels) ────────────────

export function connectorLabels(rawLabels: readonly string[]): readonly string[] {
  const counts = new Map<string, number>();
  for (const raw of rawLabels) counts.set(raw, (counts.get(raw) ?? 0) + 1);
  const seen = new Map<string, number>();
  return rawLabels.map((raw) => {
    if ((counts.get(raw) ?? 0) <= 1) return raw;
    const ordinal = (seen.get(raw) ?? 0) + 1;
    seen.set(raw, ordinal);
    return `${raw}#${String(ordinal)}`;
  });
}

// ─── Injected seams (tests) ───────────────────────────────────────────────────

export type EntailmentStageFactory = (input: {
  readonly capsules: readonly KnowledgeCapsule[];
  readonly modelId: string;
  readonly signal: AbortSignal;
}) => EntailmentStage | undefined;
export type FolderRetriever = GroundedRetriever;
export type ConnectorRetrieve = (
  store: KnowledgeStore,
  scope: ChatLocalKnowledgeScope,
  selected: SelectedLocalKnowledgeScope,
  signal?: AbortSignal,
) => Promise<RetrievalResult>;
interface HybridAnswerOptions extends GroundedAnswerOptions {
  readonly observeContextDispatch?: (() => void) | undefined;
}

export interface HybridAnswerer {
  (system: string, user: string, options?: HybridAnswerOptions): Promise<GroundedAnswerPayload>;
  readonly remainingSynthesisCalls?: GroundedSynthesisCallBudget["remaining"];
  readonly pendingSynthesisUsage?: GroundedSynthesisCallBudget["pendingUsage"];
  readonly takeFailedSynthesisUsage?: GroundedSynthesisCallBudget["takeUsage"];
  readonly reservedSynthesisOutputTokens?: GroundedSynthesisCallBudget["reservedOutputTokens"];
  readonly logicalSynthesisOutputTokens?: GroundedSynthesisCallBudget["logicalOutputTokens"];
  readonly completedSynthesisCalls?: GroundedSynthesisCallBudget["completed"];
  readonly repair?: (
    original: string,
    options: GroundedAnswerOptions,
  ) => Promise<GroundedAnswerPayload>;
}

interface RepairedHybridAnswer extends GroundedAnswerResult {
  readonly citationRepairDisposition?: CitationRepairDisposition;
  /** A source passage in the prompt or a follow-up result was shortened. */
  readonly passagesShortened?: true;
  readonly shortenedRefusal?: true;
}

export interface HybridGroundedAskCtx extends GroundedRetrievalContinuityInput {
  readonly originalSynthesisBudget?: ExplorationBudget;
  readonly synthesisInputTokensMax?: number;
  /** Verified discovered paths; only actual sent evidence promotes a path to read-state. */
  readonly insufficiencyScopeIndex?: ReadonlyMap<string, GroundedInsufficiencyDeclaration["state"]>;
  readonly startedAtMs?: number;
  readonly sourceScopeFingerprints?: ReadonlyMap<ChatConnectedScope, string>;
  /** Canonical closed omission counts from retrieved folders; no excluded paths or contents. */
  readonly folderOmissionMetadata?: readonly string[];
  readonly folderOmissionPacks?: readonly RetrievedFolder[];
  readonly retrievalContent?: string | undefined;
  readonly chat: Chat;
  readonly content: string;
  readonly answerContent?: string | undefined;
  readonly answerOnlyContextAvailable?: boolean | undefined;
  readonly clientTurnId?: string | undefined;
  readonly userMessage?: ChatMessage | undefined;
  readonly modelId: string;
  readonly contextProfile: UiHandlerDeps["contextProfile"];
  readonly deps: UiHandlerDeps;
  readonly signal: AbortSignal;
  readonly readinessAdmission?: ConversationReadinessAdmission | undefined;
  // ADR-0173 D5: the request-scoped correlation id, threaded from PreparedGroundedAsk into the
  // GatewayCallRequest.logContext the hybrid answerer stamps onto its model.call.
  readonly correlationId?: string | undefined;
  readonly onKnowledgeEmbeddingEpoch?: ((epoch: KnowledgeEmbeddingEpoch) => void) | undefined;
  readonly assertEvidenceCurrent?: () => void;
  readonly folderRetriever?: FolderRetriever;
  readonly connectorRetrieve?: ConnectorRetrieve;
  readonly answer?: HybridAnswerer;
  // Test seam (KEIKO-0237): supply the entailment stage instead of building it from `deps`. In
  // production the factory is undefined and createEntailmentStage runs unchanged.
  readonly entailmentStageFactory?: EntailmentStageFactory;
  // Upfront-skipped folder scopes (inaccessible/denied at canonicalization time). Merged into
  // `skippedFolders` uncertainty entries alongside retrieval-time folder skips.
  readonly preSkippedFolders?: readonly {
    readonly label: string;
    readonly reason: string;
    readonly message: string;
  }[];
}

// ─── Retrieved-source records ─────────────────────────────────────────────────

interface RetrievedFolder {
  readonly sourceScopeFingerprint: string;
  readonly label: string;
  readonly pack: ConnectedContextPack;
  readonly elapsedMs: number;
  readonly scope: SelectedScope;
  readonly plan: RetrievalOnlyOutput["plan"];
  readonly declarationScopeIndexFor?: RetrievalOnlyOutput["declarationScopeIndexFor"];
}

interface RetrievedConnector {
  readonly label: string;
  readonly selected: SelectedLocalKnowledgeScope;
  readonly references: readonly RetrievalReference[];
  readonly result: RetrievalResult;
}

interface SkippedConnector {
  readonly label: string;
  readonly reason: string;
  readonly message: string;
  readonly selected?: SelectedLocalKnowledgeScope | undefined;
}

interface FolderRetrieval {
  readonly retrieved: readonly RetrievedFolder[];
  readonly skipped: readonly SkippedConnector[];
}

interface ConnectorRetrieval {
  readonly retrieved: readonly RetrievedConnector[];
  readonly skipped: readonly SkippedConnector[];
}

// ─── Unified RRF payload types ────────────────────────────────────────────────

interface FolderPayload {
  readonly kind: "folder";
  readonly scopePath: string;
  readonly lineRange: { readonly startLine: number; readonly endLine: number } | undefined;
  readonly score: number;
  readonly stableId: string;
  readonly sourceScopeFingerprint: string;
  readonly sourceId: string;
  readonly provenanceLine: string;
}

interface ConnectorPayload {
  readonly kind: "connector";
  readonly reference: RetrievalReference;
  readonly lookup: ReturnType<typeof buildSelectedScopeSourceLookup>;
  readonly shortened?: boolean;
}

type HybridPayload = FolderPayload | ConnectorPayload;

// Builds a single RRF-selected set that covers both folder and connector candidates. The selected
// set is the SOLE source of truth for both the prompt and the citations; the two paths must not
// diverge from this point forward.
function isFolderCandidate(
  candidate: SelectedCandidate<HybridPayload>,
): candidate is SelectedCandidate<FolderPayload> {
  return candidate.kind === "folder";
}

function isConnectorCandidate(
  candidate: SelectedCandidate<HybridPayload>,
): candidate is SelectedCandidate<ConnectorPayload> {
  return candidate.kind === "connector";
}

// Among equal scores the place in the folder decides, and several folders take turns. The stable id
// carries the chat, so it must not decide which of several equal passages is read.
function folderTieKeys(
  pack: ConnectedContextPack,
  folderIndex: number,
): ReadonlyMap<EvidenceAtom, string> {
  const atoms = pack.files.flatMap((file) => file.excerpts.map((excerpt) => excerpt.atom));
  const placesPerScore = new Map<number, number>();
  return new Map(
    [...atoms].sort(compareEvidencePosition).map((atom) => {
      const place = placesPerScore.get(atom.score) ?? 0;
      placesPerScore.set(atom.score, place + 1);
      return [atom, [place, folderIndex].map(tieKeyPart).join(":")];
    }),
  );
}

function tieKeyPart(value: number): string {
  return String(value).padStart(10, "0");
}

function folderRerankInputs(
  folders: readonly RetrievedFolder[],
  redactor: Redactor,
  references: HybridGroundedAskCtx["assistantReferents"],
): RerankInput<HybridPayload>[] {
  return folders.flatMap((src, index) => {
    const sourceScopeFingerprint = src.sourceScopeFingerprint;
    const tieKeys = folderTieKeys(src.pack, index);
    const required = new Set(
      assistantReferenceExcerptIds(
        src.pack,
        (references ?? []).filter(
          (reference) => reference.sourceScopeFingerprint === sourceScopeFingerprint,
        ),
      ),
    );
    return src.pack.files.flatMap((file) =>
      file.excerpts.map((excerpt) => ({
        kind: "folder" as const,
        redactedText: redactString(redactor, excerpt.content),
        engineScore: excerpt.atom.score,
        sourceLabel: redactString(redactor, src.label),
        tieKey: tieKeys.get(excerpt.atom) ?? "",
        ...(required.has(excerpt.atom.stableId)
          ? { continuityReferenceKey: `${sourceScopeFingerprint}:${excerpt.atom.stableId}` }
          : {}),
        payload: {
          kind: "folder" as const,
          scopePath: excerpt.atom.scopePath,
          lineRange: excerpt.atom.lineRange,
          score: excerpt.atom.score,
          stableId: excerpt.atom.stableId,
          sourceScopeFingerprint,
          sourceId: citationSourceIdForIndex(index),
          provenanceLine: evidenceProvenanceLine(excerpt.atom.provenance, redactor),
        },
      })),
    );
  });
}

// Cheap length proxy for rerankAndSelect's byte-budget check, computed from the citation's own
// character span — no store access. Text/page-unit references carry characterStart/characterEnd on
// every result (see scoped-vector-search), so this covers the overwhelming majority of connector
// candidates and lets the shared budget truncate the raw pool BEFORE any excerpt is decrypted.
// Returns undefined for a reference with no span (e.g. table/JSON-pointer citations), which falls
// back to eager hydration in connectorRerankInput below since there is nothing cheap to estimate.
export function estimateConnectorExcerptBytes(
  reference: RetrievalReference,
  maxExcerptChars: number,
): number | undefined {
  const { characterStart, characterEnd } = reference.citation;
  if (characterStart === undefined || characterEnd === undefined) return undefined;
  return Math.max(0, Math.min(characterEnd - characterStart, maxExcerptChars));
}

function connectorRerankInput(
  reference: RetrievalReference,
  src: RetrievedConnector,
  store: KnowledgeStore,
  redact: ExcerptRedactor,
  maxExcerptChars: number,
  lookup: ReturnType<typeof buildSelectedScopeSourceLookup>,
  includeExcerptText: boolean,
): RerankInput<HybridPayload> {
  const shared = {
    kind: "connector" as const,
    engineScore: reference.score,
    sourceLabel: redact(src.label),
    tieKey: String(reference.chunkId),
    payload: { kind: "connector" as const, reference, lookup },
  };
  if (!includeExcerptText) {
    // Policy-denied path: unchanged — no external rerank call will consume this text, so hydration
    // stays fully deferred until the final prompt-sized selection (see selectHybridPromptCandidates).
    return { ...shared, redactedText: "" };
  }
  // The external reranker needs every preliminary candidate's text, but decrypting EVERY raw
  // candidate up front (up to maxLocalKnowledgeSources * topK, before the shared budget below has
  // truncated anything) is the cost this estimate removes: rank/truncate on the cheap proxy first,
  // then only the survivors need their real text.
  const estimatedBytes = estimateConnectorExcerptBytes(reference, maxExcerptChars);
  if (estimatedBytes !== undefined) return { ...shared, redactedText: "", estimatedBytes };
  const excerpt = connectorRedactedText(store, reference, redact, maxExcerptChars);
  return {
    ...shared,
    redactedText: excerpt.text,
    payload: { ...shared.payload, shortened: excerpt.shortened },
  };
}

function connectorRerankInputs(
  connectors: readonly RetrievedConnector[],
  store: KnowledgeStore,
  redact: ExcerptRedactor,
  maxExcerptChars: number,
  includeExcerptText: boolean,
): RerankInput<HybridPayload>[] {
  return connectors.flatMap((src) => {
    const lookup = buildSelectedScopeSourceLookup(store, src.selected);
    return src.references.map((reference) =>
      connectorRerankInput(
        reference,
        src,
        store,
        redact,
        maxExcerptChars,
        lookup,
        includeExcerptText,
      ),
    );
  });
}

function providerExcerptRedactor(deps: UiHandlerDeps): ExcerptRedactor {
  const redactor = currentContentRedactor(deps);
  return excerptRedactor(deps, (text) => redactString(redactor, text));
}

function connectorRedactedText(
  store: KnowledgeStore,
  reference: RetrievalReference,
  redact: ExcerptRedactor,
  maxExcerptChars: number,
): CappedExcerpt {
  return readCappedRedactedCitationExcerpt(
    store,
    reference.capsuleId,
    reference.citation,
    redact,
    maxExcerptChars,
  );
}

function buildUnifiedSelection(
  ctx: HybridGroundedAskCtx,
  folders: readonly RetrievedFolder[],
  connectors: readonly RetrievedConnector[],
  store: KnowledgeStore,
  includeConnectorExcerptText: boolean,
): readonly SelectedCandidate<HybridPayload>[] {
  const limits = currentGroundingLimits(ctx.deps);
  const redactor = currentContentRedactor(ctx.deps);
  const inputs: RerankInput<HybridPayload>[] = [
    ...folderRerankInputs(folders, redactor, ctx.assistantReferents),
    ...connectorRerankInputs(
      connectors,
      store,
      providerExcerptRedactor(ctx.deps),
      limits.maxExcerptChars,
      includeConnectorExcerptText,
    ),
  ];
  return rerankAndSelect(inputs, {
    maxCandidates: limits.hybridMaxCandidates,
    maxExcerptBytes: limits.hybridMaxExcerptBytes,
  });
}

function hydrateConnectorSelection(
  store: KnowledgeStore,
  candidate: SelectedCandidate<HybridPayload>,
  redact: ExcerptRedactor,
  maxExcerptChars: number,
): SelectedCandidate<HybridPayload> {
  // Already-hydrated candidates (connectorRerankInput's eager-fallback branch) are a no-op here —
  // only a deferred ("") excerpt needs the real read.
  if (!isConnectorCandidate(candidate) || candidate.redactedText.length > 0) return candidate;
  const excerpt = connectorRedactedText(
    store,
    candidate.payload.reference,
    redact,
    maxExcerptChars,
  );
  return {
    ...candidate,
    redactedText: excerpt.text,
    payload: { ...candidate.payload, shortened: excerpt.shortened },
  };
}

interface HybridRerankedSelection<P = HybridPayload> {
  readonly selected: readonly SelectedCandidate<P>[];
  readonly diagnostics: GroundedRerankerDiagnostics;
}

export async function rerankHybridSelection<P>(
  ctx: Pick<
    HybridGroundedAskCtx,
    "deps" | "content" | "signal" | "retrievalContent" | "assertEvidenceCurrent" | "correlationId"
  >,
  preliminary: readonly SelectedCandidate<P>[],
  limits: Pick<
    ReturnType<typeof currentGroundingLimits>,
    "maxPromptReferences" | "hybridMaxExcerptBytes"
  >,
  externalRerankingDenied: boolean,
  hydrate: (candidate: SelectedCandidate<P>) => SelectedCandidate<P>,
): Promise<HybridRerankedSelection<P>> {
  // Only hydrated passages may reach the reranker. Local-only selection defers
  // reading until after top-N and continuity, then uses the same byte check.
  const fit = (pool: readonly SelectedCandidate<P>[]): readonly SelectedCandidate<P>[] => {
    ensureNotCancelled(ctx.signal);
    ctx.assertEvidenceCurrent?.();
    return withFinalMarkers(pool.map(hydrate), limits.hybridMaxExcerptBytes);
  };
  return rerankSelection<SelectedCandidate<P>>({
    deps: ctx.deps,
    query: ctx.retrievalContent ?? ctx.content,
    candidates: externalRerankingDenied ? preliminary : fit(preliminary),
    documentFor: (candidate) => candidate.redactedText,
    topN: limits.maxPromptReferences,
    signal: ctx.signal,
    assertEvidenceCurrent: ctx.assertEvidenceCurrent,
    correlationId: ctx.correlationId,
    policy: {
      externalReranking: externalRerankingDenied ? "deny" : "allow",
      localReranking: "allow",
    },
    applyScore: withModelRerankScore,
    fallbackMode: "slice-topN",
    requiredCandidateKey: (candidate) => candidate.continuityReferenceKey,
    finalizeSelection: externalRerankingDenied ? fit : withFinalMarkers,
  });
}

function connectorsDenyExternalReranking(connectors: readonly RetrievedConnector[]): boolean {
  return connectors.some(
    (connector) =>
      resolveScopeModelUsePolicy(connector.selected.capsules).operations.externalReranking ===
      "deny",
  );
}

// ─── Folder retrieval (mirrors runMultiSourceAsk's loop) ──────────────────────

// Bounded concurrency for folder retrieval, mirroring MAX_CONNECTOR_RETRIEVAL_CONCURRENCY below:
// each folder retrieval is I/O-bound (embedding + repo-search), and paying those serially made
// hybrid asks with multiple folder scopes scale with the folder count instead of the slowest
// single folder.
const MAX_FOLDER_RETRIEVAL_CONCURRENCY = 4;

type FolderSlot =
  | { readonly kind: "retrieved"; readonly value: RetrievedFolder }
  | { readonly kind: "skipped"; readonly value: SkippedConnector }
  | undefined;

function retrievedFolderSlot(
  ctx: HybridGroundedAskCtx,
  cs: ChatConnectedScope,
  label: string,
  scope: SelectedScope,
  out: RetrievalOnlyOutput,
): FolderSlot {
  return {
    kind: "retrieved",
    value: {
      label,
      pack: out.pack,
      elapsedMs: out.elapsedMs,
      scope,
      plan: out.plan,
      declarationScopeIndexFor: out.declarationScopeIndexFor,
      sourceScopeFingerprint: groundedSourceScopeFingerprint(
        scope,
        cs,
        ctx.sourceScopeFingerprints,
      ),
    },
  };
}

function invalidFolderSlot(label: string): FolderSlot {
  return {
    kind: "skipped",
    value: { label, reason: "pack-validation-failed", message: "Pack validation failed." },
  };
}

function recoverableFolderFailure(
  ctx: HybridGroundedAskCtx,
  error: unknown,
  label: string,
  index: number,
): FolderSlot | undefined {
  const failure = caughtGroundedPackValidation(error);
  if (failure !== undefined) {
    recordGroundedPackValidation(ctx.deps, ctx.correlationId, failure, "source-skipped", index);
    return invalidFolderSlot(label);
  }
  if (error instanceof EmbeddingAdapterError) {
    return {
      kind: "skipped",
      value: { label, reason: "embedding-unavailable", message: "Embedding adapter unavailable." },
    };
  }
  return undefined;
}

async function retrieveFolderIntoSlot(
  ctx: HybridGroundedAskCtx,
  retriever: FolderRetriever,
  query: RetrievalQuery,
  budget: ReturnType<typeof splitExplorationBudget>,
  inputs: { readonly cs: ChatConnectedScope; readonly label: string; readonly index: number },
): Promise<FolderSlot> {
  const { cs, label, index } = inputs;
  const scope = buildSelectedScopeFrom(ctx.chat, cs, deriveScopeIdFrom(ctx.chat, cs, index));
  let out: RetrievalOnlyOutput;
  try {
    const workspaceFs = groundedScopeWorkspaceFs(cs);
    out = await retriever(
      {
        scope,
        query,
        workspaceRoot: scope.workspaceRoot,
        budget,
        ...groundedRetrievalContinuityFields(ctx, scope, cs, ctx.sourceScopeFingerprints),
        ...(workspaceFs === undefined ? {} : { workspaceFs }),
      },
      ctx.signal,
    );
    ensureNotCancelled(ctx.signal);
  } catch (error) {
    // Only declared per-source degradation is recoverable; cancellation, gateway and unknown
    // failures retain their original error and propagate to the owning route boundary.
    const recovered = recoverableFolderFailure(ctx, error, label, index);
    if (recovered !== undefined) return recovered;
    throw error;
  }
  const validationFailure = inspectGroundedPack(out.pack, {
    deps: ctx.deps,
    correlationId: ctx.correlationId,
    outcome: "source-skipped",
    sourceIndex: index,
  });
  if (validationFailure !== undefined) return invalidFolderSlot(label);
  return retrievedFolderSlot(ctx, cs, label, scope, out);
}

async function retrieveFolderPacks(
  ctx: HybridGroundedAskCtx,
  folderScopes: readonly ChatConnectedScope[],
  query: RetrievalQuery,
  retriever: FolderRetriever,
): Promise<FolderRetrieval> {
  const labels = sourceLabels(folderScopes);
  // KEIKO-0174 (#2901): the singular form uniformly gives every folder the FIRST slice of an equal
  // split, so with N folders every folder received the same rich share and the total N x work broke
  // the documented "sum of every dimension equals the base cap" invariant. The plural form is
  // query-weighted and per-folder, and re-uses the same allocation runMultiSourceAsk already uses.
  const perFolderBudgets = splitExplorationBudgets(
    modelWindowAwareBudget(ctx.deps, ctx.modelId),
    folderScopes,
    query,
  );
  // Index-addressed slots keep the emitted order identical to the scope order regardless of which
  // worker finishes first — evidence and labels stay deterministic (mirrors retrieveConnectors).
  const slots = await mapWithConcurrency(
    folderScopes,
    MAX_FOLDER_RETRIEVAL_CONCURRENCY,
    async (cs, index, signal): Promise<FolderSlot> => {
      ensureNotCancelled(signal);
      const label = labels[index];
      const folderBudget = perFolderBudgets[index] ?? perFolderBudgets.at(-1);
      if (label === undefined || folderBudget === undefined) return undefined;
      return retrieveFolderIntoSlot({ ...ctx, signal }, retriever, query, folderBudget, {
        cs,
        label,
        index,
      });
    },
    ctx.signal,
  );
  ensureNotCancelled(ctx.signal);
  const retrieved: RetrievedFolder[] = [];
  const skipped: SkippedConnector[] = [];
  for (const slot of slots) {
    if (slot === undefined) continue;
    if (slot.kind === "retrieved") retrieved.push(slot.value);
    else skipped.push(slot.value);
  }
  return { retrieved, skipped };
}

// ─── Connector retrieval ──────────────────────────────────────────────────────

function resolveConnectorScopes(
  connectorScopes: readonly ChatLocalKnowledgeScope[],
  store: KnowledgeStore,
): readonly SelectedLocalKnowledgeScope[] | RouteResult {
  const resolved: SelectedLocalKnowledgeScope[] = [];
  for (const scope of connectorScopes) {
    const selected = selectedCapsulesForScope(scope, store);
    if ("status" in selected) return selected;
    resolved.push(selected);
  }
  return resolved;
}

interface ConnectorQuestionPlan {
  readonly scopes: readonly ChatLocalKnowledgeScope[];
  readonly resolved: readonly SelectedLocalKnowledgeScope[];
  readonly epoch: KnowledgeEmbeddingEpoch | undefined;
  readonly isCurrent: () => boolean;
}

function planConnectorQueries(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  scopes: readonly ChatLocalKnowledgeScope[],
): ConnectorQuestionPlan | RouteResult {
  const hasToolFollowUps =
    ctx.deps.chatToolTurn?.knowledgeCitations !== undefined &&
    buildLocalKnowledgeScopes(ctx.chat).length > 0;
  const epoch =
    scopes.length > 0 || hasToolFollowUps
      ? captureScopedKnowledgeEmbeddingEpoch(ctx.deps, store)
      : undefined;
  const resolved = resolveConnectorScopes(scopes, store);
  if ("status" in resolved) return resolved;
  return {
    scopes,
    resolved,
    epoch,
    isCurrent: () =>
      epoch === undefined || knowledgeEmbeddingEpochIsCurrent(ctx.deps, store, epoch),
  };
}

// Per-connector share of the candidate budget, mirroring splitExplorationBudget on the folder side
// (above): without this, topK stayed fixed per connector regardless of connector count, so raw
// candidate volume scaled as numConnectors * topK (up to maxLocalKnowledgeSources * 100) instead of
// a shared budget. Floored so a large connector count still retrieves a useful minimum per source
// rather than starving to near-zero.
const MIN_CONNECTOR_RETRIEVAL_CANDIDATES = 15;

export function connectorRetrievalTopK(connectorScopeCount: number): number {
  if (connectorScopeCount <= 1) return LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES;
  const share = Math.floor(LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES / connectorScopeCount);
  return Math.max(MIN_CONNECTOR_RETRIEVAL_CANDIDATES, share);
}

export function connectorQuery(
  scope: ChatLocalKnowledgeScope,
  content: string,
  connectorScopeCount: number,
): RetrievalQueryShape {
  return {
    text: content,
    topK: connectorRetrievalTopK(connectorScopeCount),
    ...(scope.kind === "capsule" ? { capsuleId: scope.capsuleId } : {}),
    ...(scope.kind === "capsule-set" ? { capsuleSetId: scope.capsuleSetId } : {}),
  };
}

type RetrievalQueryShape = Parameters<typeof runLocalKnowledgeRetrieval>[1];

function defaultConnectorRetrieve(
  ctx: HybridGroundedAskCtx,
  plan: ConnectorQuestionPlan,
  vectorIndex: VectorIndexOptions,
): ConnectorRetrieve {
  const embeddingAdapter = createEmbeddingAdapter(ctx.deps);
  return async (store, scope, _selected, signal = ctx.signal): Promise<RetrievalResult> => {
    if ("status" in embeddingAdapter) {
      throw new EmbeddingAdapterError(embeddingAdapter);
    }
    const result = await runLocalKnowledgeRetrieval(
      {
        store,
        embeddingAdapter,
        signal,
        vectorIndex,
        // A plan without a captured epoch still refuses pods another model indexed.
        ...(plan.epoch?.searchOptions ?? centralEmbeddingModelOption(ctx.deps, store)),
        ...(ctx.correlationId !== undefined
          ? { logContext: { correlationId: ctx.correlationId } }
          : {}),
      },
      connectorQuery(scope, ctx.retrievalContent ?? ctx.content, plan.scopes.length),
    );
    reportKnowledgeDelivery(ctx.deps, knowledgeSourceRef(scope), result.references.length);
    return result;
  };
}

export class EmbeddingAdapterError extends Error {
  public constructor(public readonly result: RouteResult) {
    super("embedding adapter unavailable");
    this.name = "EmbeddingAdapterError";
  }
}

// Bounded concurrency for connector retrieval, mirroring MAX_RETRIEVAL_CONCURRENCY on the
// folder-source path: the SQLite reads are synchronous either way, but each connector's query
// embedding is a network call, and paying those serially made multi-connector asks scale with
// the connector count instead of the slowest single connector.
const MAX_CONNECTOR_RETRIEVAL_CONCURRENCY = 4;

type ConnectorSlot =
  | { readonly kind: "retrieved"; readonly value: RetrievedConnector }
  | { readonly kind: "skipped"; readonly value: SkippedConnector }
  | undefined;

async function retrieveConnectorIntoSlot(
  retrieve: ConnectorRetrieve,
  store: KnowledgeStore,
  signal: AbortSignal,
  inputs: {
    readonly scope: ChatLocalKnowledgeScope;
    readonly selected: SelectedLocalKnowledgeScope;
    readonly label: string;
  },
): Promise<ConnectorSlot> {
  const failure = scopeStateFailure(store, inputs.selected);
  if (failure !== undefined) {
    return {
      kind: "skipped",
      value: {
        label: inputs.label,
        reason: failure.reason,
        message: failure.message,
        selected: inputs.selected,
      },
    };
  }
  const { scope, selected } = inputs;
  const outcome = await retrieveOneConnector(retrieve, store, scope, selected, signal);
  if ("status" in outcome) {
    return {
      kind: "skipped",
      value: {
        label: inputs.label,
        reason: "embedding-unavailable",
        message: "Embedding adapter unavailable.",
        selected: inputs.selected,
      },
    };
  }
  recordKnowledgeRetrieval(store, inputs.selected.capsules, outcome);
  return {
    kind: "retrieved",
    value: {
      label: inputs.label,
      selected: inputs.selected,
      references: outcome.references,
      result: outcome,
    },
  };
}

async function retrieveConnectors(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  vectorIndex: VectorIndexOptions,
  plan: ConnectorQuestionPlan,
): Promise<ConnectorRetrieval> {
  if (plan.scopes.length === 0) return { retrieved: [], skipped: [] };
  const retrieve = ctx.connectorRetrieve ?? defaultConnectorRetrieve(ctx, plan, vectorIndex);
  const labels = connectorLabels(plan.resolved.map((scope) => scope.scopeLabel));
  // Index-addressed slots keep the emitted order identical to the scope order regardless of
  // which worker finishes first — evidence and labels stay deterministic.
  const slots = await mapWithConcurrency(
    plan.scopes,
    MAX_CONNECTOR_RETRIEVAL_CONCURRENCY,
    async (scope, index, signal): Promise<ConnectorSlot> => {
      ensureNotCancelled(signal);
      if (!plan.isCurrent()) return undefined;
      const selected = plan.resolved[index];
      const label = labels[index];
      if (selected === undefined || label === undefined) return undefined;
      return retrieveConnectorIntoSlot(retrieve, store, signal, { scope, selected, label });
    },
    ctx.signal,
  );
  ensureNotCancelled(ctx.signal);
  const retrieved: RetrievedConnector[] = [];
  const skipped: SkippedConnector[] = [];
  for (const slot of slots) {
    if (slot === undefined) continue;
    if (slot.kind === "retrieved") retrieved.push(slot.value);
    else skipped.push(slot.value);
  }
  return { retrieved, skipped };
}

async function retrieveOneConnector(
  retrieve: ConnectorRetrieve,
  store: KnowledgeStore,
  scope: ChatLocalKnowledgeScope,
  selected: SelectedLocalKnowledgeScope,
  signal: AbortSignal,
): Promise<RetrievalResult | RouteResult> {
  try {
    return await retrieve(store, scope, selected, signal);
  } catch (error) {
    if (error instanceof EmbeddingAdapterError) return error.result;
    throw error;
  }
}

// ─── Merged prompt ────────────────────────────────────────────────────────────

function connectorPassagesShortened(
  selected: readonly SelectedCandidate<HybridPayload>[],
): boolean {
  return selected.some(
    (candidate) => isConnectorCandidate(candidate) && candidate.payload.shortened === true,
  );
}

// Keep partial answers and declarations. Only a bare refusal gets the more precise sentence.
function qualifiedRefusal(
  ctx: HybridGroundedAskCtx,
  assistant: RepairedHybridAnswer,
  { sent }: FittedPassages,
): RepairedHybridAnswer {
  const shortened =
    connectorPassagesShortened(sent) ||
    ctx.deps.chatToolTurn?.knowledgeCitations?.shortened?.() === true;
  if (!shortened || ctx.deps.chatToolTurn?.reportsToolAction === true) return assistant;
  const marked = { ...assistant, passagesShortened: true as const };
  if (assistant.answerKind !== "refusal") return marked;
  const german = shortenedAnswerIsGerman(
    ctx.content,
    splitOwnAssessment(assistant.content).grounded,
  );
  const content = qualifiedShortenedRefusal(assistant.content, german);
  return content === undefined ? marked : { ...marked, content, shortenedRefusal: true };
}

// Folder excerpts are line windows with their own bounds; only stored Pod passages are cut here.
function withPassageChars(
  selected: readonly SelectedCandidate<HybridPayload>[],
  passageChars: number,
): readonly SelectedCandidate<HybridPayload>[] {
  return selected.map((candidate) => {
    if (!isConnectorCandidate(candidate) || candidate.redactedText.length <= passageChars)
      return candidate;
    const cut = capPromptPassage(candidate.redactedText, passageChars);
    return {
      ...candidate,
      redactedText: cut.text,
      bytes: Buffer.byteLength(cut.text, "utf8"),
      payload: {
        ...candidate.payload,
        shortened: cut.shortened || candidate.payload.shortened === true,
      },
    };
  });
}

// What a fit sends: the candidates, and the longest length it allowed a Pod passage.
interface FittedPassages {
  readonly sent: readonly SelectedCandidate<HybridPayload>[];
  readonly passageChars: number;
}

const NO_PASSAGES: FittedPassages = { sent: [], passageChars: KNOWLEDGE_PASSAGE_MAX_CHARS };

// The hybrid topology shares the folder prompt and deterministic localized abstention producer.
function hybridSystemPrompt(deps: UiHandlerDeps, { sent }: FittedPassages = NO_PASSAGES): string {
  const rule = connectorPassagesShortened(sent) ? ` ${SHORTENED_PASSAGES_PROMPT_RULE}` : "";
  const prompt =
    `${groundedSystemPrompt(currentOwnAssessmentPolicy(deps), "numeric", deploymentContentPolicy(deps))} Connector excerpts are indexed-document citations: attribute every ` +
    "connector claim with the matching [n] marker, alone in its brackets, in addition to any file reference." +
    rule;
  return withGitHubPodReadRule(prompt, deps.chatGitHubUnavailableNotice);
}

function hybridCandidateExcerpt(candidate: SelectedCandidate<HybridPayload>): string {
  if (candidate.redactedText.length === 0) return "(No excerpt text available.)";
  const range = isFolderCandidate(candidate) ? candidate.payload.lineRange : undefined;
  return promptSafeExcerptText(numberedEvidenceText(candidate.redactedText, range));
}

function renderHybridCandidateBlock(candidate: SelectedCandidate<HybridPayload>): string {
  const kindLabel = candidate.kind === "folder" ? "Folder" : "Connector";
  const excerpt = hybridCandidateExcerpt(candidate);
  const provenance = isFolderCandidate(candidate) ? `${candidate.payload.provenanceLine}\n` : "";
  const label = passagePromptLabel(
    candidate.sourceLabel,
    isConnectorCandidate(candidate) && candidate.payload.shortened === true,
  );
  return (
    `[${String(candidate.marker)}] ### ${kindLabel} source: ${label}\n` +
    provenance +
    `\`\`\`text\n${excerpt}\n\`\`\``
  );
}

// Builds the user message from the SAME selected set used for citations. Each candidate gets a
// single global [n] marker that is consistent with the citation arrays. redactedText is
// already redacted — do NOT pass it through redactString again.
function buildRerankedHybridUserMessage(
  question: string,
  selected: readonly SelectedCandidate<HybridPayload>[],
  redactor: Redactor,
  omissionMetadata: readonly string[] = [],
): string {
  const folderCount = selected.filter((s) => s.kind === "folder").length;
  const connectorCount = selected.filter((s) => s.kind === "connector").length;
  const lines: string[] = [
    `Connected sources: ${String(folderCount)} folder(s), ${String(connectorCount)} connector(s).`,
    "Cite every claim with its marker alone, such as [1]. Never put a source name inside the brackets.",
    ...omissionMetadata,
    "",
  ];
  for (const candidate of selected) {
    lines.push(renderHybridCandidateBlock(candidate), "");
  }
  lines.push("User question:", redactString(redactor, question), "");
  return lines.join("\n");
}

function hybridProtectedSkill(ctx: HybridGroundedAskCtx): MarkdownSkillDocument | undefined {
  return ctx.userMessage === undefined
    ? undefined
    : ctx.deps.store.markdownSkills.forTurn(ctx.userMessage.id);
}

function hybridUserMessage(
  ctx: HybridGroundedAskCtx,
  selected: readonly SelectedCandidate<HybridPayload>[],
): string {
  return withMarkdownSkillInstructions(
    buildRerankedHybridUserMessage(
      ctx.answerContent ?? ctx.content,
      selected,
      currentContentRedactor(ctx.deps),
      ctx.folderOmissionMetadata,
    ),
    hybridProtectedSkill(ctx),
  );
}

function hybridSkillUsage(
  ctx: HybridGroundedAskCtx,
): import("./markdown-skill-prompt.js").MarkdownSkillPromptUsage | undefined {
  const skill = hybridProtectedSkill(ctx);
  const profile = hybridSynthesisProfile(ctx);
  return skill === undefined
    ? undefined
    : markdownSkillPromptUsage(skill, {
        tokenAccounting: profile?.tokenAccounting,
        maxInputTokens: profile?.maxInputTokens ?? DEFAULT_EXPLORATION_BUDGET.modelInputTokensMax,
      });
}

function numericEntailmentEvidence(
  selected: readonly SelectedCandidate<HybridPayload>[],
): readonly NumericEntailmentEvidence[] {
  return selected.map((candidate) => ({
    marker: candidate.marker,
    // The exact helper used by the prompt is the source of truth for semantic judgment. Every
    // selected folder and connector receives a numeric marker, so every one must reach the judge.
    excerptText: renderHybridCandidateBlock(candidate),
  }));
}

export function createHybridAnswerer(
  model: ModelPort,
  modelId: string,
  signal: AbortSignal,
  correlationId: string | undefined,
  deps?: UiHandlerDeps,
): HybridAnswerer {
  const synthesisBudget = createGroundedSynthesisCallBudget();
  const ctx: HybridGatewayRepairContext = {
    model,
    modelId,
    signal,
    correlationId,
    deps,
    synthesisBudget,
    lastPrompt: undefined,
  };
  return Object.assign(
    (system: string, user: string, options: HybridAnswerOptions = {}) =>
      hybridGatewayAnswer(ctx, system, user, options),
    {
      remainingSynthesisCalls: (): number => synthesisBudget.remaining(),
      pendingSynthesisUsage: (): ReturnType<GroundedSynthesisCallBudget["pendingUsage"]> =>
        synthesisBudget.pendingUsage(),
      takeFailedSynthesisUsage: (): ReturnType<GroundedSynthesisCallBudget["takeUsage"]> =>
        synthesisBudget.takeUsage(),
      reservedSynthesisOutputTokens: (): number => synthesisBudget.reservedOutputTokens(),
      logicalSynthesisOutputTokens: (): number => synthesisBudget.logicalOutputTokens(),
      completedSynthesisCalls: (): number => synthesisBudget.completed(),
      repair: (original: string, options: GroundedAnswerOptions): Promise<GroundedAnswerPayload> =>
        hybridGatewayRepair(ctx, original, options),
    },
  );
}

async function hybridGatewayAnswer(
  ctx: HybridGatewayRepairContext,
  system: string,
  user: string,
  options: HybridAnswerOptions,
): Promise<GroundedAnswerResult> {
  const countsBefore = capturePluralSynthesisCounts(ctx.synthesisBudget);
  ctx.sourceEvidenceCount = options.sourceEvidenceCount;
  ctx.lastPrompt = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  const grants = hybridSynthesisGrants(ctx.deps, ctx.modelId, options, ctx.signal);
  const profile =
    ctx.deps === undefined ? undefined : currentContextProfileForModel(ctx.deps, ctx.modelId);
  const response = await callPluralGroundedSynthesis({
    retryFollows: options.retryFollows,
    deps: ctx.deps,
    evidenceCount: ctx.sourceEvidenceCount,
    model: withKnowledgeContextDispatchObservation(ctx.model, options.observeContextDispatch),
    signal: ctx.signal,
    budget: ctx.synthesisBudget,
    grants,
    accounting: profile?.tokenAccounting,
    request: {
      modelId: ctx.modelId,
      messages: ctx.lastPrompt,
      maxOutputTokens: Math.min(
        ctx.deps === undefined
          ? grants.outputTokensMax
          : modelWindowAwareBudget(ctx.deps, ctx.modelId).modelOutputTokensMax,
        grants.outputTokensMax - ctx.synthesisBudget.pendingUsage().completionTokens,
      ),
      stream: false,
      logContext: { correlationId: ctx.correlationId },
    },
  });
  return withPluralSynthesisUsage(
    hybridGatewayAnswerResult(response, ctx.modelId),
    ctx.synthesisBudget,
    countsBefore,
  );
}

function hybridSynthesisGrants(
  deps: UiHandlerDeps | undefined,
  modelId: string,
  options: GroundedAnswerOptions,
  signal: AbortSignal,
): {
  readonly inputTokensMax: number;
  readonly outputTokensMax: number;
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number | undefined;
} {
  const budget =
    deps === undefined ? DEFAULT_EXPLORATION_BUDGET : modelWindowAwareBudget(deps, modelId);
  return {
    inputTokensMax: options.modelInputTokensMax ?? budget.modelInputTokensMax,
    outputTokensMax: options.modelOutputTokensMax ?? budget.modelOutputTokensMax,
    signal,
    deadlineAtMs: options.deadlineAtMs,
  };
}

function hybridGatewayAnswerResult(
  response: NormalizedResponse,
  modelId: string,
): GroundedAnswerResult {
  const content = response.content.trim();
  assertUsableAssistantContent(content, modelId);
  return {
    content,
    usage: {
      promptTokens: response.usage.promptTokens,
      completionTokens: response.usage.completionTokens,
    },
    finishReason: response.finishReason,
  };
}

interface HybridGatewayRepairContext {
  readonly synthesisBudget: GroundedSynthesisCallBudget;
  readonly model: ModelPort;
  readonly modelId: string;
  readonly signal: AbortSignal;
  readonly correlationId: string | undefined;
  readonly deps: UiHandlerDeps | undefined;
  lastPrompt: readonly GatewayChatMessage[] | undefined;
  sourceEvidenceCount?: number | undefined;
}

function hybridRepairMessages(
  ctx: HybridGatewayRepairContext,
  original: string,
  options: GroundedAnswerOptions,
): readonly GatewayChatMessage[] | undefined {
  const profile =
    ctx.deps === undefined ? undefined : currentContextProfileForModel(ctx.deps, ctx.modelId);
  const inputMax = Math.min(
    options.modelInputTokensMax ?? 0,
    profile?.effectiveInputBudget ?? Number.MAX_SAFE_INTEGER,
  );
  const messages = hybridRepairPrompt(ctx.lastPrompt, original);
  if (
    messages.length === 0 ||
    promptByteLength(messages) > modelInputPromptByteLimit(inputMax) ||
    countGatewayPromptTokens({ messages }, profile?.tokenAccounting) > inputMax
  )
    return undefined;
  return messages;
}

function hybridRepairPrompt(
  lastPrompt: readonly GatewayChatMessage[] | undefined,
  original: string,
): readonly GatewayChatMessage[] {
  const system = lastPrompt?.[0];
  const user = lastPrompt?.[1];
  if (system === undefined || user === undefined) return [];
  return [
    system,
    { ...user, content: `${user.content}\n\n${buildCitationRepairPrompt(original, "numeric")}` },
  ];
}

function hybridRepairSignal(
  parent: AbortSignal,
  options: GroundedAnswerOptions,
): AbortSignal | undefined {
  const remainingMs =
    options.deadlineAtMs === undefined ? undefined : options.deadlineAtMs - Date.now();
  if (remainingMs !== undefined && remainingMs <= 0) return undefined;
  const signals = [parent, ...(options.signal === undefined ? [] : [options.signal])];
  if (remainingMs !== undefined) signals.push(AbortSignal.timeout(Math.ceil(remainingMs)));
  return AbortSignal.any(signals);
}

async function hybridGatewayRepair(
  ctx: HybridGatewayRepairContext,
  original: string,
  options: GroundedAnswerOptions,
): Promise<GroundedAnswerResult> {
  const countsBefore = capturePluralSynthesisCounts(ctx.synthesisBudget);
  const messages = hybridRepairMessages(ctx, original, options);
  const signal = hybridRepairSignal(ctx.signal, options);
  if (
    messages === undefined ||
    ctx.synthesisBudget.remaining() <= 0 ||
    signal === undefined ||
    (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs)
  )
    return uninvokedCitationRepair(original);
  logHybridRepairPrompt(ctx, messages, options);
  if (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs)
    return uninvokedCitationRepair(original);
  ensureNotCancelled(signal);
  const response = await callPluralGroundedSynthesis({
    purpose: "citation-repair",
    deps: ctx.deps,
    evidenceCount: ctx.sourceEvidenceCount,
    model: ctx.model,
    signal,
    budget: ctx.synthesisBudget,
    grants: hybridSynthesisGrants(ctx.deps, ctx.modelId, options, signal),
    accounting:
      ctx.deps === undefined
        ? undefined
        : currentContextProfileForModel(ctx.deps, ctx.modelId)?.tokenAccounting,
    request: {
      modelId: ctx.modelId,
      messages,
      stream: false,
      maxOutputTokens: options.modelOutputTokensMax,
      logContext: { correlationId: ctx.correlationId },
    },
  });
  assertUsableAssistantContent(response.content.trim(), ctx.modelId);
  return withPluralSynthesisUsage(
    {
      content: response.content.trim(),
      modelInvoked: true,
      usage: { promptTokens: 0, completionTokens: 0 },
    },
    ctx.synthesisBudget,
    countsBefore,
  );
}

function logHybridRepairPrompt(
  ctx: HybridGatewayRepairContext,
  messages: readonly GatewayChatMessage[],
  options: GroundedAnswerOptions,
): void {
  logGroundedPromptSelection(
    ctx.correlationId,
    { messages },
    Math.min(
      options.modelInputTokensMax ?? 0,
      ctx.deps === undefined
        ? Number.MAX_SAFE_INTEGER
        : modelWindowAwareBudget(ctx.deps, ctx.modelId).modelInputTokensMax,
    ),
    ctx.deps === undefined
      ? undefined
      : currentContextProfileForModel(ctx.deps, ctx.modelId)?.tokenAccounting,
  );
}

// ─── Citations + summaries ────────────────────────────────────────────────────

// Both citation arrays are derived from the SAME selected set so that the [n] markers in the
// prompt are always consistent with the citation arrays surfaced to the client.
function citedHybridSelections(
  selected: readonly SelectedCandidate<HybridPayload>[],
  assistantContent: string,
): readonly SelectedCandidate<HybridPayload>[] {
  const supportedMarkers = new Set(selected.map((candidate) => candidate.marker));
  const { citedMarkers } = reconcileNumericCitations(assistantContent, supportedMarkers);
  return selected.filter((candidate) => citedMarkers.has(candidate.marker));
}

function selectedFolderCitations(
  selected: readonly SelectedCandidate<HybridPayload>[],
  redactor: Redactor,
): readonly GroundedEvidenceCitation[] {
  return selected
    .filter((s): s is SelectedCandidate<FolderPayload> => s.kind === "folder")
    .map((s) => ({
      scopePath: redactString(redactor, s.payload.scopePath),
      lineRange: s.payload.lineRange,
      score: s.payload.score,
      stableId: redactString(redactor, s.payload.stableId),
      source: s.sourceLabel,
      sourceScopeFingerprint: s.payload.sourceScopeFingerprint,
      sourceId: s.payload.sourceId,
      marker: s.marker,
    }));
}

function selectedConnectorCitations(
  store: KnowledgeStore,
  selected: readonly SelectedCandidate<HybridPayload>[],
  redactor: Redactor,
): readonly LocalKnowledgeEvidenceCitation[] {
  return selected
    .filter((s): s is SelectedCandidate<ConnectorPayload> => s.kind === "connector")
    .map((s) =>
      projectLocalKnowledgeCitation(
        s.payload.reference,
        `[${String(s.marker)}]`,
        s.payload.lookup,
        (value) => redactString(redactor, value),
        store,
      ),
    );
}

function selectedConnectorPreviewCitations(
  store: KnowledgeStore,
  selected: readonly SelectedCandidate<HybridPayload>[],
  redactor: Redactor,
): readonly import("@oscharko-dev/keiko-contracts").StoredPdfCitationPreviewCitation[] {
  return buildStoredPreviewCitations(
    store,
    selected
      .filter((s): s is SelectedCandidate<ConnectorPayload> => s.kind === "connector")
      .filter((s) => referenceAllowsEvidencePersistence(store, s.payload.reference))
      .map((s) => {
        const sourceLabel = s.payload.lookup(s.payload.reference);
        return {
          marker: `[${String(s.marker)}]`,
          ...(sourceLabel === undefined
            ? {}
            : { sourceLabel: redactString(redactor, sourceLabel) }),
          reference: s.payload.reference,
        };
      }),
  );
}

function connectorCapsuleIds(connector: RetrievedConnector): ReadonlySet<string> {
  return new Set(connector.selected.capsules.map((capsule) => String(capsule.id)));
}

function knowledgeCitationsForConnector(
  citations: readonly LocalKnowledgeEvidenceCitation[],
  connector: RetrievedConnector,
): readonly LocalKnowledgeEvidenceCitation[] {
  const capsuleIds = connectorCapsuleIds(connector);
  return citations.filter((citation) => capsuleIds.has(String(citation.lineage.capsuleId)));
}

function selectedConnectorSkips(skipped: readonly SkippedConnector[]): readonly {
  readonly selected: SelectedLocalKnowledgeScope;
  readonly reason: string;
}[] {
  return skipped.flatMap((entry) =>
    entry.selected === undefined ? [] : [{ selected: entry.selected, reason: entry.reason }],
  );
}

function buildHybridRetrievalActivity(
  store: KnowledgeStore,
  connectors: readonly RetrievedConnector[],
  skipped: readonly SkippedConnector[],
  knowledgeCitations: readonly LocalKnowledgeEvidenceCitation[],
  reranker: GroundedRerankerDiagnostics,
  ctx: HybridGroundedAskCtx,
  shortenedCapsuleIds: ReadonlySet<KnowledgeCapsuleId>,
): HybridGroundedAnswer["retrievalActivity"] {
  return tryBuildKnowledgePodRetrievalActivity({
    store,
    sources: connectors.map((connector) => ({
      selected: connector.selected,
      result: retrievalActivityResultFromRetrieval(
        { ...connector.result, shortenedCapsuleIds },
        knowledgeCitationsForConnector(knowledgeCitations, connector),
        reranker,
      ),
    })),
    skipped: selectedConnectorSkips(skipped),
    diagnostics: ctx.deps.diagnostics,
    correlationId: ctx.correlationId,
    redactLabel: (value) => redactString(currentContentRedactor(ctx.deps), value),
  });
}

function zeroExploration(): GroundedAnswerContextPackSummary["usage"] {
  return {
    searchCalls: 0,
    filesRead: 0,
    excerptBytes: 0,
    modelInputTokens: 0,
    modelOutputTokens: 0,
    elapsedMs: 0,
    rerankCalls: 0,
  };
}

function zeroBudget(): GroundedAnswerContextPackSummary["budget"] {
  return {
    searchCallsMax: 0,
    filesReadMax: 0,
    excerptBytesMax: 0,
    modelInputTokensMax: 0,
    modelOutputTokensMax: 0,
    elapsedMsMax: 0,
    rerankCallsMax: 0,
  };
}

function zeroOmittedCounts(): Record<CandidateOmissionReason, number> {
  const counts = {} as Record<CandidateOmissionReason, number>;
  for (const reason of CANDIDATE_OMISSION_REASONS) counts[reason] = 0;
  return counts;
}

// The hybrid contract requires a folder summary even when a chat has zero folders (connector-only
// merge). This is a structurally empty, deterministic summary — no source pack to derive from.
function emptyFolderSummary(): GroundedAnswerContextPackSummary {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    scopeId: "scope-empty",
    scopeKind: "workspace-root",
    fileCount: 0,
    queryKind: "natural-language",
    usage: zeroExploration(),
    budget: zeroBudget(),
    citationCount: 0,
    omittedCount: 0,
    omittedCounts: zeroOmittedCounts(),
    uncertaintyCount: 0,
    elapsedMs: 0,
  };
}

function folderSummary(
  folders: readonly RetrievedFolder[],
  cited: readonly SelectedCandidate<HybridPayload>[],
  _redactor: Redactor,
  deps: Pick<UiHandlerDeps, "contextProfile">,
): GroundedAnswerContextPackSummary {
  if (folders.length === 0) return emptyFolderSummary();
  return mergeContextPackSummaries(
    folders.map((src) =>
      buildGroundedAnswerContextPackSummary(
        src.pack,
        folderCitationCount(src.pack, cited),
        src.elapsedMs,
        groundedContextSummaryInput(deps, src.pack),
      ),
    ),
  );
}

function folderCitationCount(
  pack: ConnectedContextPack,
  cited: readonly SelectedCandidate<HybridPayload>[],
): number {
  const availableIds = new Set(
    pack.files.flatMap((file) => file.excerpts.map((excerpt) => excerpt.atom.stableId)),
  );
  return cited
    .filter(isFolderCandidate)
    .filter((candidate) => availableIds.has(candidate.payload.stableId)).length;
}

export function hashString32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.at(index)?.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function connectorSourceCount(connectors: readonly RetrievedConnector[]): number {
  const sourceIds = new Set<string>();
  for (const src of connectors) {
    for (const capsule of src.selected.capsules) {
      for (const id of capsule.sourceIds) sourceIds.add(String(id));
    }
  }
  return sourceIds.size;
}

// One merged knowledge summary across every connector. Counts are aggregated so the wire shape
// stays a single LocalKnowledgeGroundedAnswerContextSummary even when N connectors contributed.
// referencesUsed = connector candidates in the SHARED prompt-selected set; referenceBudget = the
// shared prompt-reference cap so the invariant referencesUsed <= referenceBudget always holds.
function knowledgeSummary(
  chat: Chat,
  connectors: readonly RetrievedConnector[],
  citationCount: number,
  referencesUsed: number,
  referenceBudget: number,
  reranker: GroundedRerankerDiagnostics,
): LocalKnowledgeGroundedAnswerContextSummary {
  const capsuleCount = connectors.reduce((acc, src) => acc + src.selected.capsules.length, 0);
  const label = connectors.map((src) => src.label).join("+");
  const scopeKind = connectors.length === 1 ? connectors[0]?.selected.scopeKind : "capsule-set";
  const capsules = connectors.flatMap((src) => src.selected.capsules);
  // Unlike the local-knowledge context pack, this joined multi-connector label previously reached
  // the client-facing summary with no redaction or safe-text gate at all — a raw pod/pod-set
  // display name containing a filesystem path or PII leaked verbatim. Gate each connector's label
  // individually before joining, so one unsafe label falls back without discarding the others.
  const safeLabel = connectors.map((src) => activityDisplayName(src.label)).join("+");
  const chatLabelHash = hashString32(`${chat.id}|${label}`);
  return {
    kind: "local-knowledge",
    scopeKind: scopeKind ?? "capsule-set",
    scopeId: `lk-${chatLabelHash}`,
    scopeLabel: safeLabel,
    capsuleCount,
    sourceCount: connectorSourceCount(connectors),
    citationCount,
    referenceBudget,
    referencesUsed,
    reranker,
    indexLifecycle: buildLocalKnowledgeIndexLifecycle(capsules),
  };
}

function skippedUncertainty(
  skipped: readonly SkippedConnector[],
  redactor: Redactor,
): readonly GroundedUncertainty[] {
  return skipped.map((entry) => ({
    kind: entry.reason,
    claim: redactString(redactor, `Connector ${entry.label} skipped: ${entry.message}`),
  }));
}

function folderUncertainty(
  folders: readonly RetrievedFolder[],
  redactor: Redactor,
): readonly GroundedUncertainty[] {
  return folders.flatMap((src) =>
    src.pack.uncertainty.map((u) => ({
      kind: u.kind,
      claim: redactString(redactor, u.claim),
    })),
  );
}

// The folder evidence the model was shown: every retrieved folder pack restricted to the excerpts
// of the sent (reranked and window-fitted) folder candidates. A `[path:line]` citation and its
// entailment judgment obey the same sent-evidence boundary as a numeric `[n]`; an excerpt the fit or
// the rerank cap left out of the prompt supports nothing (PR #3678 review).
function sentFolderPacks(
  folders: readonly RetrievedFolder[],
  selected: readonly SelectedCandidate<HybridPayload>[],
): readonly ConnectedContextPack[] {
  const sent = new Set(
    selected.filter(isFolderCandidate).map((candidate) => candidate.payload.stableId),
  );
  return folders.map(({ pack }) => {
    const inventory = {
      ...pack,
      files: pack.files
        .map((file) => ({
          ...file,
          excerpts: file.excerpts.filter((excerpt) => sent.has(excerpt.atom.stableId)),
        }))
        .filter((file) => file.excerpts.length > 0),
    };
    return withSentSelectionDiagnostics(inventory, [inventory], Date.now());
  });
}

function fittedFolderDiagnostics(
  folders: readonly RetrievedFolder[],
  selected: readonly SelectedCandidate<HybridPayload>[],
): readonly RetrievedFolder[] {
  const sentPacks = sentFolderPacks(folders, selected);
  const nowMs = Date.now();
  return folders.map((source) => ({
    ...source,
    pack: withSentSelectionDiagnostics(source.pack, sentPacks, nowMs),
  }));
}

function hybridNumericReconciliation(
  answer: string,
  selected: readonly SelectedCandidate<HybridPayload>[],
  correlationId: string | undefined,
  metadata: CitationReconciliationMetadata = {},
): NumericCitationReconciliation {
  const supportedMarkers = new Set(selected.map((candidate) => candidate.marker));
  const reconciliation = reconcileNumericCitations(answer, supportedMarkers);
  logCitationReconciliation(
    {
      answer,
      referenceCount: supportedMarkers.size,
      attachedIndices: [...reconciliation.citedMarkers],
      refusal: isNoEvidenceAnswerText(answer),
    },
    correlationId,
    metadata,
  );
  return reconciliation;
}

function hybridCitationMetadata(assistant: RepairedHybridAnswer): CitationReconciliationMetadata {
  const counts = assistant.insufficiencyObservation;
  return {
    answerKind: assistant.answerKind,
    citationBehaviour: assistant.citationBehaviour,
    citationRepairDisposition: assistant.citationRepairDisposition,
    namedMarkerCount: assistant.namedMarkerCount,
    passagesShortened: assistant.passagesShortened,
    shortenedRefusal: assistant.shortenedRefusal,
    ...(counts === undefined
      ? {}
      : {
          insufficiencyDeclaredCount: counts.declaredCount,
          declaredInScopeCount: counts.inScopeCount,
          declaredUnreadInScopeCount: counts.unreadInScopeCount,
          declaredNotInScopeCount: counts.notInScopeCount,
        }),
  };
}

// GEN-AI-GROUNDING-001/-008 (RB-4): reconcile the hybrid answer's inline `[path:line]` citations
// against the FOLDER evidence packs the model actually received. Connector citations use marker
// labels rather than repo paths, so path-shaped inline references are validated against folder
// evidence (where the [path:line] format applies). Mirrors the single/multi-source reconciliation.
function hybridReconciliationUncertainty(
  assistant: RepairedHybridAnswer,
  folders: readonly RetrievedFolder[],
  selected: readonly SelectedCandidate<HybridPayload>[],
  redactor: Redactor,
  sourceEvidenceAvailable: boolean,
  correlationId: string | undefined,
): readonly GroundedUncertainty[] {
  const nowMs = Date.now();
  const reconciliation = reconcileAndLogInlineCitations(
    assistant.content,
    buildPackCitationIndex(sentFolderPacks(folders, selected)),
    correlationId,
    hybridCitationMetadata(assistant),
  );
  const unsupported = unsupportedCitationMarker(reconciliation.unsupported, nowMs);
  const numericReconciliation = hybridNumericReconciliation(
    assistant.content,
    selected,
    correlationId,
    hybridCitationMetadata(assistant),
  );
  const unsupportedNumeric = unsupportedNumericCitationMarker(
    numericReconciliation.unsupportedMarkers,
    nowMs,
  );
  const missing =
    sourceEvidenceAvailable &&
    unsupported === undefined &&
    unsupportedNumeric === undefined &&
    reconciliation.citedScopePaths.size === 0 &&
    numericReconciliation.citedMarkers.size === 0
      ? missingCitationMarkerFor(assistant.content, nowMs, assistant.answerKind)
      : undefined;
  const markers = [
    ...(unsupported === undefined ? [] : [unsupported]),
    ...(unsupportedNumeric === undefined ? [] : [unsupportedNumeric]),
    ...(missing === undefined ? [] : [missing]),
    ...(assistant.finishReason === "length" ? [incompleteAnswerMarker(nowMs)] : []),
  ];
  return markers.map((m) => ({ kind: m.kind, claim: redactString(redactor, m.claim) }));
}

// Knowledge M1.2 (#2563) / #2947: judge the hybrid answer's `[path:line]` and connector `[n]`
// citations against their selected evidence. Capsule policy applies here — a connector capsule that
// denies `answerSynthesis` keeps the stage inert.
function hybridEntailmentStage(
  ctx: HybridGroundedAskCtx,
  capsules: readonly KnowledgeCapsule[],
): EntailmentStage | undefined {
  return ctx.entailmentStageFactory !== undefined
    ? ctx.entailmentStageFactory({ capsules, modelId: ctx.modelId, signal: ctx.signal })
    : createEntailmentStage(
        ctx.deps,
        capsules,
        ctx.modelId,
        // The request's correlation, so the verdict line joins the ask (PR #3678 review).
        {
          diagnostics: ctx.deps.diagnostics,
          correlationId: ctx.correlationId,
          assertEvidenceCurrent: ctx.assertEvidenceCurrent,
        },
        ctx.signal,
      );
}

async function evaluateHybridUncertainty(
  ctx: HybridGroundedAskCtx,
  answerContent: string,
  sources: Pick<RetrievedSources, "folders" | "connectors">,
  selected: readonly SelectedCandidate<HybridPayload>[],
): Promise<readonly GroundedUncertainty[]> {
  ctx.assertEvidenceCurrent?.();
  const capsules = sources.connectors.flatMap((src) => src.selected.capsules);
  const stage = hybridEntailmentStage(ctx, capsules);
  if (stage === undefined) return [];
  const sentPacks = sentFolderPacks(sources.folders, selected);
  const redactor = currentContentRedactor(ctx.deps);
  const numeric = numericEntailmentEvidence(selected);
  if (stage.evaluateHybrid !== undefined) {
    const markers = await stage.evaluateHybrid(answerContent, sentPacks, numeric, Date.now());
    return markers.map((marker) => ({
      kind: marker.kind,
      claim: redactString(redactor, marker.claim),
    }));
  }
  const empty: { readonly uncertainty: readonly GroundedUncertainty[] } = { uncertainty: [] };
  const folder = await appendGroundedAnswerEntailment(
    empty,
    stage,
    answerContent,
    sentPacks,
    redactor,
  );
  ctx.assertEvidenceCurrent?.();
  const all = await appendGroundedAnswerNumericEntailment(
    folder,
    stage,
    answerContent,
    numeric,
    redactor,
  );
  return all.uncertainty;
}

// ─── Evidence persistence ─────────────────────────────────────────────────────

// Persists ONE evidence run per folder source (mirrors the #532 per-source persist) plus the
// connector retrieval/answer-context audit via the LK sink (mirrors the single-connector path).
// Returns the first folder run id, surfaced as the answer's primary evidenceRunId, plus the full
// folder evidence set so reviewers can inspect every connected-context source.
function persistFolderEvidence(
  ctx: HybridGroundedAskCtx,
  folders: readonly RetrievedFolder[],
  cited: readonly SelectedCandidate<HybridPayload>[],
  completedSynthesisCallCount: number | undefined,
  sentPacks: readonly ConnectedContextPack[],
): { readonly firstRunId: string | undefined; readonly runIds: readonly string[] } {
  let firstRunId: string | undefined;
  const runIds: string[] = [];
  for (const [ordinal, src] of folders.entries()) {
    const pack = withSentEvidenceInventory(src.pack, sentPacks);
    const finishedAt = Date.now();
    const startedAt = Math.max(0, finishedAt - src.elapsedMs);
    const runId = groundedEvidenceRunId({
      chatId: ctx.chat.id,
      clientTurnId: ctx.clientTurnId,
      workspaceRoot: src.scope.workspaceRoot,
      sourceKind: "folder",
      ordinal,
    });
    persistConnectedContextEvidence(
      {
        runId,
        modelId: ctx.modelId,
        workspaceRoot: src.scope.workspaceRoot,
        sourceScopeFingerprint: src.sourceScopeFingerprint,
        chatId: ctx.chat.id,
        plan: src.plan,
        pack,
        retrievedFileCount: src.pack.files.length,
        citationCount: folderCitationCount(pack, cited),
        completedSynthesisCallCount,
        elapsedMs: src.elapsedMs,
        startedAt,
        finishedAt,
        ...groundedContextAssemblyInput({ contextProfile: ctx.contextProfile }, pack),
      },
      {
        store: ctx.deps.evidenceStore,
        env: ctx.deps.env,
        additionalSecrets: currentRedactionSecrets(ctx.deps),
        costClassResolver: resolveCostClass,
        onRetentionDeleted: evidenceRetentionObserver("grounded-qa-hybrid"),
      },
    );
    firstRunId ??= runId;
    runIds.push(runId);
  }
  return { firstRunId, runIds };
}

// ─── Assembly + public entry ──────────────────────────────────────────────────

interface RetrievedSources {
  readonly folders: readonly RetrievedFolder[];
  readonly connectors: readonly RetrievedConnector[];
  readonly skipped: readonly SkippedConnector[];
  readonly skippedFolders: readonly SkippedConnector[];
  readonly folderSourceCount: number;
  readonly connectorSourceCount: number;
}

interface HybridContextPackInput {
  readonly ctx: HybridGroundedAskCtx;
  readonly sources: RetrievedSources;
  readonly selected: readonly SelectedCandidate<HybridPayload>[];
  readonly limits: ReturnType<typeof currentGroundingLimits>;
  readonly assistant: GroundedAnswerResult;
  readonly knowledgeCitationCount: number;
  readonly reranker: GroundedRerankerDiagnostics;
}

function buildHybridContextPack(
  input: HybridContextPackInput,
  summary: GroundedAnswerContextPackSummary,
): HybridGroundedAnswer["contextPack"] {
  const { ctx, sources, selected, limits, assistant, knowledgeCitationCount, reranker } = input;
  const selectedConnectorCount = selected.filter((s) => s.kind === "connector").length;
  return {
    kind: "hybrid",
    folderSourceCount: sources.folderSourceCount,
    connectorSourceCount: sources.connectorSourceCount,
    folder: {
      ...summary,
      filesInPrompt: sentGroundedFileCount(sentFolderPacks(sources.folders, selected)),
      usage: {
        ...summary.usage,
        modelInputTokens: summary.usage.modelInputTokens + assistant.usage.promptTokens,
        modelOutputTokens: summary.usage.modelOutputTokens + assistant.usage.completionTokens,
      },
    },
    knowledge: knowledgeSummary(
      ctx.chat,
      sources.connectors,
      knowledgeCitationCount,
      selectedConnectorCount,
      limits.maxPromptReferences,
      reranker,
    ),
    reranker,
  };
}

function noEvidenceUncertainty(
  selected: readonly SelectedCandidate<HybridPayload>[],
  redactor: Redactor,
  nowMs: number,
): readonly GroundedUncertainty[] {
  // KEIKO-0196: share the marker with the folder/multi-source topologies via
  // noEvidenceMarker, so the "no-evidence" claim text is the same in every grounding
  // topology (and the UncertaintyMarker's emittedAtMs is honestly attributed rather than
  // fabricated in-place).
  return selected.length === 0
    ? [
        {
          ...noEvidenceMarker(nowMs),
          claim: redactString(redactor, noEvidenceMarker(nowMs).claim),
        },
      ]
    : [];
}

// Assembles the hybrid answer's uncertainty markers: per-source pack markers, skipped-source
// notices, empty-selection no-evidence, and citation reconciliation (RB-4). Split out to keep
// assembleHybridAnswer under the LOC bound.
function hybridAnswerUncertainty(
  sources: RetrievedSources,
  selected: readonly SelectedCandidate<HybridPayload>[],
  assistant: GroundedAnswerResult,
  redactor: Redactor,
  nowMs: number,
  correlationId: string | undefined,
): readonly GroundedUncertainty[] {
  return [
    ...folderUncertainty(sources.folders, redactor),
    ...skippedUncertainty(sources.skippedFolders, redactor),
    ...skippedUncertainty(sources.skipped, redactor),
    ...noEvidenceUncertainty(selected, redactor, nowMs),
    ...hybridReconciliationUncertainty(
      assistant,
      sources.folders,
      selected,
      redactor,
      true,
      correlationId,
    ),
  ];
}

function hybridAnswerContextPack(
  input: HybridContextPackInput & {
    readonly cited: readonly SelectedCandidate<HybridPayload>[];
  },
): HybridGroundedAnswer["contextPack"] {
  const { ctx, sources, cited } = input;
  const summary = folderSummary(sources.folders, cited, currentContentRedactor(ctx.deps), {
    contextProfile: ctx.contextProfile,
  });
  return buildHybridContextPack(input, summary);
}

function hybridEvidenceForAnswer(
  ctx: HybridGroundedAskCtx,
  sources: RetrievedSources,
  selected: readonly SelectedCandidate<HybridPayload>[],
  cited: readonly SelectedCandidate<HybridPayload>[],
  sourceEvidenceAvailable: boolean,
  completedSynthesisCallCount: number | undefined,
): Pick<HybridGroundedAnswer, "evidenceRunId" | "evidenceRunIds"> {
  if (!sourceEvidenceAvailable) return { evidenceRunIds: [] };
  const folder = persistFolderEvidence(
    ctx,
    sources.folders,
    cited,
    completedSynthesisCallCount,
    sentFolderPacks(sources.folders, selected),
  );
  return { evidenceRunId: folder.firstRunId, evidenceRunIds: folder.runIds };
}

function hybridUncertaintyForAnswer(
  sources: RetrievedSources,
  selected: readonly SelectedCandidate<HybridPayload>[],
  assistant: RepairedHybridAnswer,
  ctx: HybridGroundedAskCtx,
  sourceEvidenceAvailable: boolean,
  nowMs: number,
): readonly GroundedUncertainty[] {
  const redactor = currentContentRedactor(ctx.deps);
  const { correlationId } = ctx;
  const markers = sourceEvidenceAvailable
    ? hybridAnswerUncertainty(sources, selected, assistant, redactor, nowMs, correlationId)
    : [
        ...folderUncertainty(sources.folders, redactor),
        ...skippedUncertainty(sources.skippedFolders, redactor),
        ...skippedUncertainty(sources.skipped, redactor),
        ...noEvidenceUncertainty(selected, redactor, nowMs),
        ...hybridReconciliationUncertainty(
          assistant,
          sources.folders,
          selected,
          redactor,
          sourceEvidenceAvailable,
          correlationId,
        ),
      ];
  return qualifiedUncertainty(assistant, assessmentAwareUncertainty(assistant.content, markers));
}

// A replaced refusal carries its own marker: a plain "no evidence" marker would contradict it.
function qualifiedUncertainty(
  assistant: RepairedHybridAnswer,
  markers: readonly GroundedUncertainty[],
): readonly GroundedUncertainty[] {
  if (assistant.passagesShortened !== true) return markers;
  return [
    ...markers.filter(
      (marker) => assistant.shortenedRefusal !== true || marker.kind !== "no-evidence",
    ),
    { kind: "passages-shortened", claim: "Some passages were shortened." },
  ];
}

interface HybridAnswerProjection {
  readonly cited: readonly SelectedCandidate<HybridPayload>[];
  readonly citations: readonly GroundedEvidenceCitation[];
  readonly knowledgeCitations: readonly LocalKnowledgeEvidenceCitation[];
  readonly retrievalActivity: HybridGroundedAnswer["retrievalActivity"];
  readonly evidence: Pick<HybridGroundedAnswer, "evidenceRunId" | "evidenceRunIds">;
  readonly uncertainty: readonly GroundedUncertainty[];
}

function shortenedHybridCapsules(
  selected: readonly SelectedCandidate<HybridPayload>[],
  ctx: HybridGroundedAskCtx,
  passagesShortened: true | undefined,
): ReadonlySet<KnowledgeCapsuleId> {
  if (passagesShortened !== true) return new Set();
  const initial = selected.flatMap((candidate) =>
    isConnectorCandidate(candidate) && candidate.payload.shortened === true
      ? [candidate.payload.reference.capsuleId]
      : [],
  );
  return shortenedKnowledgeCapsules(initial, ctx.deps.chatToolTurn?.knowledgeCitations);
}
function projectHybridAnswer(
  ctx: HybridGroundedAskCtx,
  sources: RetrievedSources,
  store: KnowledgeStore,
  selected: readonly SelectedCandidate<HybridPayload>[],
  assistant: RepairedHybridAnswer,
  reranker: GroundedRerankerDiagnostics,
  sourceEvidenceAvailable: boolean,
): HybridAnswerProjection {
  const cited = citedHybridSelections(selected, assistant.content);
  const citations = selectedFolderCitations(cited, currentContentRedactor(ctx.deps));
  const knowledgeCitations = selectedConnectorCitations(
    store,
    cited,
    currentContentRedactor(ctx.deps),
  );
  const retrievalActivity = buildHybridRetrievalActivity(
    store,
    sources.connectors,
    sources.skipped,
    knowledgeCitations,
    reranker,
    ctx,
    shortenedHybridCapsules(selected, ctx, assistant.passagesShortened),
  );
  return {
    cited,
    citations,
    knowledgeCitations,
    retrievalActivity,
    evidence: hybridEvidenceForAnswer(
      ctx,
      sources,
      selected,
      cited,
      sourceEvidenceAvailable,
      assistant.completedSynthesisCallCount,
    ),
    uncertainty: hybridUncertaintyForAnswer(
      sources,
      selected,
      assistant,
      ctx,
      sourceEvidenceAvailable,
      Date.now(),
    ),
  };
}

interface AssembleHybridAnswerInput {
  readonly ctx: HybridGroundedAskCtx;
  readonly sources: RetrievedSources;
  readonly store: KnowledgeStore;
  readonly selected: readonly SelectedCandidate<HybridPayload>[];
  readonly limits: ReturnType<typeof currentGroundingLimits>;
  readonly assistant: GroundedAnswerResult;
  readonly reranker: GroundedRerankerDiagnostics;
  readonly ids: { readonly userMessageId: string; readonly assistantMessageId: string };
  readonly sourceEvidenceAvailable?: boolean;
  /** Candidates before the window fit; defaults to `selected.length` (nothing trimmed). */
  readonly availableReferenceCount?: number;
  /** The longest length the window fit allowed a Pod passage in `selected`. */
  readonly passageChars?: number;
}

// The context meter's view of a hybrid prompt: the exact system and user messages the answerer sent
// (the same pure builder over the same selected candidates) and the same prompt without candidates
// (grounded-prompt-context.ts). The selected set is already capped, so every candidate is sent.
function hybridPromptContext(
  ctx: HybridGroundedAskCtx,
  { sent: selected, passageChars }: FittedPassages,
  assistant: GroundedAnswerResult,
  availableReferenceCount: number,
): GroundedPromptContextWire {
  const system = {
    role: "system" as const,
    content: hybridSystemPrompt(ctx.deps, { sent: selected, passageChars }),
  };
  return sentPromptContext(
    {
      messages: [
        system,
        {
          role: "user",
          content: hybridUserMessage(ctx, selected),
        },
      ],
      withoutSources: [
        system,
        {
          role: "user",
          content: hybridUserMessage(ctx, []),
        },
      ],
      sentReferenceCount: selected.length,
      availableReferenceCount,
      protectedSkill: hybridSkillUsage(ctx),
    },
    assistant.usage.promptTokens,
    currentContextProfileForModel(ctx.deps, ctx.modelId),
  );
}

function totalFolderOmissions(folders: readonly RetrievedFolder[]): number {
  return folders.reduce((total, source) => total + connectedContextOmittedCount(source.pack), 0);
}

function assembleHybridAnswer(
  input: AssembleHybridAnswerInput,
): HybridGroundedAnswer & Pick<GroundedAnswer, "promptContext"> {
  const {
    ctx,
    sources,
    store,
    selected,
    limits,
    assistant,
    reranker,
    ids,
    sourceEvidenceAvailable = true,
  } = input;
  const redactor = currentContentRedactor(ctx.deps);
  const projection = projectHybridAnswer(
    ctx,
    sources,
    store,
    selected,
    assistant,
    reranker,
    sourceEvidenceAvailable,
  );
  const elapsedMs = sources.folders.reduce((acc, src) => acc + src.elapsedMs, 0);
  return {
    groundingKind: "hybrid",
    ...ids,
    ...projection.evidence,
    content: redactString(redactor, assistant.content),
    ...groundedAnswerEvidenceFields(assistant),
    citations: projection.citations,
    knowledgeCitations: projection.knowledgeCitations,
    uncertainty: projection.uncertainty,
    omittedCount: totalFolderOmissions(sources.folders),
    elapsedMs,
    retrievalActivity: projection.retrievalActivity,
    contextPack: hybridAnswerContextPack({
      ctx,
      sources,
      selected,
      cited: projection.cited,
      limits,
      assistant,
      knowledgeCitationCount: projection.knowledgeCitations.length,
      reranker,
    }),
    ...hybridPromptContextField(input),
  };
}

// A deterministic abstention sends no prompt and reports none. An answer-only request (governed
// memory context, no source evidence) does call the model, so its prompt is reported like every
// other grounded request (PR #3678 review).
function hybridPromptContextField(
  input: AssembleHybridAnswerInput,
): Pick<GroundedAnswer, "promptContext"> {
  const modelInvoked =
    input.assistant.modelInvoked ??
    (input.sourceEvidenceAvailable !== false ||
      input.ctx.answerOnlyContextAvailable === true ||
      currentOwnAssessmentPolicy(input.ctx.deps) === "allowed");
  if (!modelInvoked) return {};
  const available = input.availableReferenceCount ?? input.selected.length;
  return {
    promptContext: hybridPromptContext(
      input.ctx,
      { sent: input.selected, passageChars: input.passageChars ?? KNOWLEDGE_PASSAGE_MAX_CHARS },
      input.assistant,
      available,
    ),
  };
}

interface ResolvedAnswerer {
  readonly answer: HybridAnswerer;
  readonly knowledgeStore?: KnowledgeStore | undefined;
}

interface AnswerMeta {
  readonly folderScopeCount: number;
  readonly connectorScopeCount: number;
  readonly folderResult: FolderRetrieval;
  readonly connectorResult: ConnectorRetrieval;
}

function resolveHybridAnswerer(
  ctx: HybridGroundedAskCtx,
  knowledgeStore?: KnowledgeStore,
): ResolvedAnswerer | RouteResult {
  if (ctx.answer !== undefined) return { answer: ctx.answer, knowledgeStore };
  const readinessAdmission =
    ctx.readinessAdmission ?? captureConversationReadinessAdmission(ctx.deps, ctx.modelId);
  if ("status" in readinessAdmission) return readinessAdmission;
  const resolvedModel = ctx.deps.modelPortFactory(ctx.modelId);
  if (resolvedModel === undefined) {
    return { status: 400, body: errorBody("NO_MODEL", "No model provider is configured.") };
  }
  const model = withConversationReadinessAdmission(
    withChatOutageWindow(withChatContentPolicy(ctx.deps, resolvedModel)),
    ctx.modelId,
    readinessAdmission,
    ctx.deps,
  );
  return {
    knowledgeStore,
    answer: createHybridAnswerer(
      withMarkdownSkillAdmission(
        withKnowledgeEvidenceEpoch(model, ctx.assertEvidenceCurrent),
        ctx.deps.store.markdownSkills,
        ctx.userMessage?.id,
        ctx.deps.markdownSkillAuthority,
      ),
      ctx.modelId,
      ctx.signal,
      ctx.correlationId,
      ctx.deps,
    ),
  };
}

async function noEvidenceAssistant(
  ctx: HybridGroundedAskCtx,
  selected: readonly SelectedCandidate<HybridPayload>[],
): Promise<
  | { readonly assistant: GroundedAnswerResult; readonly promptCtx: HybridGroundedAskCtx }
  | RouteResult
> {
  ensureNotCancelled(ctx.signal);
  ctx.assertEvidenceCurrent?.();
  if (
    ctx.answerOnlyContextAvailable !== true &&
    currentOwnAssessmentPolicy(ctx.deps) !== "allowed"
  ) {
    // Share the localized deterministic search outcome with folder and multi-source paths.
    return {
      assistant: {
        content: connectedSearchNoEvidenceAnswer(ctx.content),
        answerKind: "refusal",
        usage: { promptTokens: 0, completionTokens: 0 },
      },
      promptCtx: ctx,
    };
  }
  const answerer = resolveHybridAnswerer(ctx);
  if ("status" in answerer) return answerer;
  const { assistant, promptCtx } = await answerHybridWithinWindow(ctx, answerer, selected);
  ensureNotCancelled(ctx.signal);
  return { assistant, promptCtx };
}

function noEvidenceSources(meta: AnswerMeta): RetrievedSources {
  return {
    folders: meta.folderResult.retrieved,
    connectors: meta.connectorResult.retrieved,
    skipped: meta.connectorResult.skipped,
    skippedFolders: meta.folderResult.skipped,
    folderSourceCount: meta.folderScopeCount,
    connectorSourceCount: meta.connectorScopeCount,
  };
}

async function assembleHybridNoEvidenceRoute(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  meta: AnswerMeta,
  selected: readonly SelectedCandidate<HybridPayload>[],
  limits: ReturnType<typeof currentGroundingLimits>,
  reranker: GroundedRerankerDiagnostics,
): Promise<RouteResult> {
  const outcome = await noEvidenceAssistant(ctx, selected);
  if ("status" in outcome) return outcome;
  const { assistant, promptCtx } = outcome;
  ensureNotCancelled(ctx.signal);
  const sources = noEvidenceSources(meta);
  const uncertainty =
    ctx.answerOnlyContextAvailable === true
      ? await evaluateHybridUncertainty(ctx, assistant.content, sources, selected)
      : [];
  return publishHybridAnswer({
    ctx: promptCtx,
    sources,
    store,
    selected,
    limits,
    assistant,
    reranker,
    sourceEvidenceAvailable: false,
    uncertainty,
  });
}

function withHybridAnswerDuration(
  answer: HybridGroundedAnswer,
  ctx: HybridGroundedAskCtx,
): HybridGroundedAnswer {
  const elapsedMs = Math.max(0, Date.now() - (ctx.startedAtMs ?? Date.now()));
  return {
    ...withToolResultsAsSource(answer, ctx.deps.chatToolTurn),
    elapsedMs,
    contextPack: {
      ...answer.contextPack,
      folder: { ...answer.contextPack.folder, elapsedMs },
    },
  };
}

export async function runHybridGroundedAsk(ctx: HybridGroundedAskCtx): Promise<RouteResult> {
  const startedAtMs = Date.now();
  const env = openStoreForDeps(ctx.deps);
  try {
    return await runHybridWithStore(
      {
        ...ctx,
        startedAtMs,
        originalSynthesisBudget: modelWindowAwareBudget(ctx.deps, ctx.modelId),
      },
      env.store,
      env.vectorIndex,
    );
  } catch (error) {
    if (ctx.signal.aborted) {
      return { status: 499, body: errorBody("CANCELLED", "Grounded request was cancelled.") };
    }
    return mapHybridError(error, ctx.deps, ctx.correlationId);
  } finally {
    env.close();
  }
}

interface CappedSources {
  readonly folderScopes: readonly ChatConnectedScope[];
  readonly connectorScopes: readonly ChatLocalKnowledgeScope[];
  readonly allFolderCount: number;
  readonly allConnectorCount: number;
  readonly overCapFolderSkipped: readonly SkippedConnector[];
  readonly overCapConnectorSkipped: readonly SkippedConnector[];
}

interface CapCandidate {
  readonly kind: "folder" | "connector";
  readonly index: number;
  readonly connectedAtMs: number;
}

function combinedSourceCap(limits: ReturnType<typeof currentGroundingLimits>): number {
  return Math.max(limits.maxConnectedSources, limits.maxLocalKnowledgeSources);
}

function combinedSourceCandidates(
  folders: readonly ChatConnectedScope[],
  connectors: readonly ChatLocalKnowledgeScope[],
): readonly CapCandidate[] {
  return [
    ...folders.map((scope, index): CapCandidate => ({
      kind: "folder",
      index,
      connectedAtMs: scope.connectedAtMs,
    })),
    ...connectors.map((scope, index): CapCandidate => ({
      kind: "connector",
      index,
      connectedAtMs: scope.connectedAtMs,
    })),
  ].sort((a, b) => {
    if (a.connectedAtMs !== b.connectedAtMs) return a.connectedAtMs - b.connectedAtMs;
    if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    return a.index - b.index;
  });
}

function capSelectedIndexes(
  folders: readonly ChatConnectedScope[],
  connectors: readonly ChatLocalKnowledgeScope[],
  totalCap: number,
): { readonly folderIndexes: ReadonlySet<number>; readonly connectorIndexes: ReadonlySet<number> } {
  const selected = combinedSourceCandidates(folders, connectors).slice(0, totalCap);
  return {
    folderIndexes: new Set(
      selected
        .filter((candidate) => candidate.kind === "folder")
        .map((candidate) => candidate.index),
    ),
    connectorIndexes: new Set(
      selected
        .filter((candidate) => candidate.kind === "connector")
        .map((candidate) => candidate.index),
    ),
  };
}

function skippedFoldersForCaps(
  all: readonly ChatConnectedScope[],
  perListFolders: readonly ChatConnectedScope[],
  selected: { readonly folderIndexes: ReadonlySet<number> },
  limits: ReturnType<typeof currentGroundingLimits>,
): readonly SkippedConnector[] {
  return [
    ...perListFolders.flatMap((cs, index): readonly SkippedConnector[] =>
      selected.folderIndexes.has(index)
        ? []
        : [
            {
              label: sourceLabels([cs])[0] ?? `folder-${String(index)}`,
              reason: "source-skipped",
              message: "Exceeded combined source limit.",
            },
          ],
    ),
    ...all.slice(limits.maxConnectedSources).map((cs, i): SkippedConnector => ({
      label: sourceLabels([cs])[0] ?? `folder-${String(limits.maxConnectedSources + i)}`,
      reason: "source-skipped",
      message: "Exceeded maxConnectedSources limit.",
    })),
  ];
}

function skippedConnectorsForCaps(
  allConnectors: readonly ChatLocalKnowledgeScope[],
  perListConnectors: readonly ChatLocalKnowledgeScope[],
  selected: { readonly connectorIndexes: ReadonlySet<number> },
  limits: ReturnType<typeof currentGroundingLimits>,
): readonly SkippedConnector[] {
  return [
    ...perListConnectors.flatMap((_cs, index): readonly SkippedConnector[] =>
      selected.connectorIndexes.has(index)
        ? []
        : [
            {
              label: `connector-${String(index)}`,
              reason: "source-skipped",
              message: "Exceeded combined source limit.",
            },
          ],
    ),
    ...allConnectors.slice(limits.maxLocalKnowledgeSources).map((_cs, i): SkippedConnector => ({
      label: `connector-${String(limits.maxLocalKnowledgeSources + i)}`,
      reason: "source-skipped",
      message: "Exceeded maxLocalKnowledgeSources limit.",
    })),
  ];
}

// Cap both source lists at their respective operator limits before any budget-split or retrieval
// loop, then cap the combined total to the release contract ("up to 16 sources" total by default).
// A chat row may carry legacy over-limit sources (e.g. operator lowered a limit after connection,
// or a direct DB edit). Capping here is the single choke-point: all loops downstream derive their
// iteration counts from these sliced lists. Over-cap entries are tagged as "source-skipped"
// uncertainties so callers can observe the omission without path information.
function capSourcesToLimits(
  ctx: HybridGroundedAskCtx,
  limits: ReturnType<typeof currentGroundingLimits>,
): CappedSources {
  const all = buildConnectedScopes(ctx.chat);
  const allConnectors = buildLocalKnowledgeScopes(ctx.chat);
  const perListFolders = all.slice(0, limits.maxConnectedSources);
  const perListConnectors = allConnectors.slice(0, limits.maxLocalKnowledgeSources);
  const selected = capSelectedIndexes(perListFolders, perListConnectors, combinedSourceCap(limits));
  return {
    folderScopes: perListFolders.filter((_scope, index) => selected.folderIndexes.has(index)),
    connectorScopes: perListConnectors.filter((_scope, index) =>
      selected.connectorIndexes.has(index),
    ),
    allFolderCount: all.length,
    allConnectorCount: allConnectors.length,
    overCapFolderSkipped: skippedFoldersForCaps(all, perListFolders, selected, limits),
    overCapConnectorSkipped: skippedConnectorsForCaps(
      allConnectors,
      perListConnectors,
      selected,
      limits,
    ),
  };
}

async function retrieveHybridSources(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  vectorIndex: VectorIndexOptions,
  capped: CappedSources,
  plan: ConnectorQuestionPlan,
  query: RetrievalQuery,
): Promise<{
  readonly folderResult: FolderRetrieval;
  readonly connectorResult: ConnectorRetrieval;
}> {
  let folderResult: FolderRetrieval | undefined;
  let connectorResult: ConnectorRetrieval | undefined;
  await mapWithConcurrency(
    ["folders", "connectors"] as const,
    2,
    async (kind, _index, signal) => {
      const child = { ...ctx, signal };
      if (kind === "folders") {
        folderResult = await retrieveFolderPacks(
          child,
          capped.folderScopes,
          query,
          ctx.folderRetriever ?? defaultRetriever(ctx.signal, ctx.deps, ctx.correlationId),
        );
      } else {
        connectorResult = await retrieveConnectors(child, store, vectorIndex, plan);
      }
    },
    ctx.signal,
  );
  if (folderResult === undefined || connectorResult === undefined)
    throw new TypeError("Hybrid retrieval did not settle both source kinds");
  return { folderResult, connectorResult };
}

async function settleConnectorAcquisition(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  vectorIndex: VectorIndexOptions,
  initial: { readonly plan: ConnectorQuestionPlan; readonly result: ConnectorRetrieval },
): Promise<
  { readonly plan: ConnectorQuestionPlan; readonly result: ConnectorRetrieval } | RouteResult
> {
  if (initial.plan.isCurrent()) return initial;
  recordKnowledgeEmbeddingEpochChange(
    ctx.deps,
    ctx.correlationId,
    new KnowledgeEmbeddingEpochChanged(),
    true,
  );
  // Only the read phase may retry. Re-resolve every scope and retain the independent folder work.
  const plan = planConnectorQueries(ctx, store, initial.plan.scopes);
  if ("status" in plan) return plan;
  const result = await retrieveConnectors(ctx, store, vectorIndex, plan);
  if (!plan.isCurrent()) throw new KnowledgeEmbeddingEpochChanged();
  return { plan, result };
}

function hybridAnswerMeta(
  ctx: HybridGroundedAskCtx,
  capped: CappedSources,
  folders: FolderRetrieval,
  connectors: ConnectorRetrieval,
): AnswerMeta {
  return {
    folderScopeCount: capped.allFolderCount,
    connectorScopeCount: capped.allConnectorCount,
    folderResult: {
      ...folders,
      skipped: [
        ...(ctx.preSkippedFolders ?? []),
        ...capped.overCapFolderSkipped,
        ...folders.skipped,
      ],
    },
    connectorResult: {
      ...connectors,
      skipped: [...capped.overCapConnectorSkipped, ...connectors.skipped],
    },
  };
}

async function runHybridWithStore(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  vectorIndex: VectorIndexOptions,
): Promise<RouteResult> {
  const limits = currentGroundingLimits(ctx.deps);
  const capped = capSourcesToLimits(ctx, limits);
  const plan = planConnectorQueries(ctx, store, capped.connectorScopes);
  if ("status" in plan) return plan;
  const query = buildQuery(ctx.retrievalContent ?? ctx.content, () => Date.now());
  const { folderResult, connectorResult } = await retrieveHybridSources(
    ctx,
    store,
    vectorIndex,
    capped,
    plan,
    query,
  );
  ensureNotCancelled(ctx.signal);
  const acquisition = await settleConnectorAcquisition(ctx, store, vectorIndex, {
    plan,
    result: connectorResult,
  });
  if ("status" in acquisition) return acquisition;
  const acquired = acquisition.plan.epoch;
  const binding =
    acquired === undefined ? undefined : bindKnowledgeEvidenceEpoch(ctx.deps, store, acquired);
  if (binding !== undefined) ctx.onKnowledgeEmbeddingEpoch?.(binding.epoch);
  const assertEvidenceCurrent = binding?.assertCurrent;
  const answerCtx = {
    ...ctx,
    ...(assertEvidenceCurrent === undefined ? {} : { assertEvidenceCurrent }),
    folderOmissionMetadata: folderOmissionMetadata(
      folderResult.retrieved,
      currentContentRedactor(ctx.deps),
    ),
    folderOmissionPacks: folderResult.retrieved,
  };
  return await answerAndAssemble(
    answerCtx,
    store,
    hybridAnswerMeta(ctx, capped, folderResult, acquisition.result),
  );
}

function folderOmissionMetadata(
  folders: readonly RetrievedFolder[],
  redactor: Redactor,
  pathByteLimit?: number,
): readonly string[] {
  return folders.flatMap((source) => {
    const reasons = [
      ...omissionReasonLines(source.pack),
      ...sizeExclusionLines(source.pack, redactor, pathByteLimit),
    ];
    return reasons.length === 0
      ? []
      : [`Folder source: ${redactString(redactor, source.label)}`, ...reasons];
  });
}

async function selectHybridPromptCandidates(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  folders: readonly RetrievedFolder[],
  connectors: readonly RetrievedConnector[],
  limits: ReturnType<typeof currentGroundingLimits>,
): Promise<HybridRerankedSelection> {
  ctx.assertEvidenceCurrent?.();
  const externalRerankingDenied = connectorsDenyExternalReranking(connectors);
  const preliminary = buildUnifiedSelection(
    ctx,
    folders,
    connectors,
    store,
    !externalRerankingDenied,
  );
  const redact = providerExcerptRedactor(ctx.deps);
  const result = await rerankHybridSelection(
    ctx,
    preliminary,
    limits,
    externalRerankingDenied,
    (candidate) => hydrateConnectorSelection(store, candidate, redact, limits.maxExcerptChars),
  );
  ensureNotCancelled(ctx.signal);
  ctx.assertEvidenceCurrent?.();
  return result;
}

async function answerAndAssemble(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  meta: AnswerMeta,
): Promise<RouteResult> {
  const limits = currentGroundingLimits(ctx.deps);
  const { retrieved: folders } = meta.folderResult;
  const connectors = meta.connectorResult.retrieved;
  const { selected, diagnostics: reranker } = await selectHybridPromptCandidates(
    ctx,
    store,
    folders,
    connectors,
    limits,
  );
  ensureNotCancelled(ctx.signal);
  if (selected.length === 0) {
    return await assembleHybridNoEvidenceRoute(ctx, store, meta, selected, limits, reranker);
  }
  const answerer = resolveHybridAnswerer(ctx, store);
  if ("status" in answerer) return answerer;
  const { assistant, sent, passageChars, promptCtx } = await answerHybridWithinWindow(
    ctx,
    answerer,
    selected,
  );
  ensureNotCancelled(ctx.signal);
  // Citations and the prompt share follow the candidates the model was actually shown.
  return finalizeHybridAnswer(promptCtx, store, meta, {
    selected: sent,
    passageChars,
    availableReferenceCount: selected.length,
    limits,
    assistant,
    reranker,
  });
}

function hybridPromptMessages(
  ctx: HybridGroundedAskCtx,
  passages: FittedPassages,
): readonly GatewayChatMessage[] {
  return [
    { role: "system", content: hybridSystemPrompt(ctx.deps, passages) },
    {
      role: "user",
      content: hybridUserMessage(ctx, passages.sent),
    },
  ];
}

function hybridContextWithinWindow(
  ctx: HybridGroundedAskCtx,
  selected: readonly SelectedCandidate<HybridPayload>[],
): HybridGroundedAskCtx {
  const profile = hybridSynthesisProfile(ctx);
  if (profile === undefined || ctx.folderOmissionPacks === undefined) return ctx;
  const shortest = {
    sent: withPassageChars(selected, ANSWER_PASSAGE_CHARS_MIN),
    passageChars: ANSWER_PASSAGE_CHARS_MIN,
  };
  const tokens = (messages: readonly GatewayChatMessage[]): number =>
    countGatewayPromptTokens({ messages }, profile.tokenAccounting);
  if (tokens(hybridPromptMessages(ctx, shortest)) <= profile.effectiveInputBudget) return ctx;
  const withMetadata = (bytes: number): HybridGroundedAskCtx => ({
    ...ctx,
    folderOmissionMetadata: folderOmissionMetadata(
      ctx.folderOmissionPacks ?? [],
      currentContentRedactor(ctx.deps),
      bytes,
    ),
  });
  const fitted = fitPromptOmissionMetadata(
    (bytes) => hybridPromptMessages(withMetadata(bytes), shortest),
    (messages) => tokens(messages) <= profile.effectiveInputBudget,
    modelInputPromptByteLimit(profile.effectiveInputBudget),
  );
  const promptCtx = withMetadata(fitted?.omissionPathBytes ?? 0);
  if (fitted !== undefined)
    logPromptWindowFit(
      {
        state: "trimmed",
        referenceCount: selected.length,
        sentReferenceCount: selected.length,
        promptTokens: tokens(fitted.messages),
        inputBudget: profile.effectiveInputBudget,
      },
      ctx.correlationId,
    );
  return promptCtx;
}

// The highest-ranked candidates whose prompt fits the model's current input budget. Candidates keep
// their markers, so a prefix keeps `[1]..[n]` consistent with the citations derived from it.
function hybridCandidatesWithinWindow(
  ctx: HybridGroundedAskCtx,
  selected: readonly SelectedCandidate<HybridPayload>[],
): FittedPassages {
  const ceiling = currentGroundingLimits(ctx.deps).maxExcerptChars;
  const completePassageChars = selected.map((candidate) =>
    isConnectorCandidate(candidate) && candidate.payload.shortened !== true
      ? candidate.redactedText.length
      : 0,
  );
  const render = (count: number, passageChars: number): KnowledgePromptInput => ({
    messages: hybridPromptMessages(ctx, {
      sent: withPassageChars(selected.slice(0, count), passageChars),
      passageChars,
    }),
    completePassageChars,
  });
  const fitted = fitKnowledgePrompt(
    selected.length,
    render,
    hybridSynthesisProfile(ctx),
    { correlationId: ctx.correlationId, diagnostics: ctx.deps.diagnostics },
    { floor: ANSWER_PASSAGE_CHARS_MIN, ceiling },
  );
  const { passageChars } = fitted;
  return {
    sent: withPassageChars(selected.slice(0, fitted.referenceCount), passageChars),
    passageChars,
  };
}

// Like the folder, multi-source and Knowledge Pod answerers: each attempt fits the candidates to the
// model's current input budget, and a provider overflow that states the real window re-fits and
// sends once more (withAdoptedContextWindowRetry, PR #3678 review).
interface FittedHybridAnswer {
  readonly assistant: GroundedAnswerResult;
  readonly sent: readonly SelectedCandidate<HybridPayload>[];
  readonly passageChars: number;
  readonly promptCtx: HybridGroundedAskCtx;
}

type HybridAnswerPlan = Omit<FittedHybridAnswer, "assistant">;

function conversationOnlyHybridAnswer(fitted: FittedHybridAnswer): boolean {
  const folders = fitted.promptCtx.folderOmissionPacks ?? [];
  return (
    folders.length > 0 &&
    folders.every((source) => source.plan.targetDecision?.conversationOnly === true) &&
    fitted.sent.length === 0
  );
}

async function answerHybridWithinWindow(
  ctx: HybridGroundedAskCtx,
  answerer: ResolvedAnswerer,
  selected: readonly SelectedCandidate<HybridPayload>[],
): Promise<FittedHybridAnswer & { readonly assistant: RepairedHybridAnswer }> {
  const observe = citationBehaviourObserverFor(ctx.deps, ctx.modelId, ctx.correlationId);
  const remainingBefore = answerer.answer.remainingSynthesisCalls?.();
  const reservedBefore = answerer.answer.reservedSynthesisOutputTokens?.();
  const completedBefore = answerer.answer.completedSynthesisCalls?.();
  const fitted = await fitHybridWithinWindow(ctx, answerer, selected);
  ctx.assertEvidenceCurrent?.();
  const assistant = {
    ...fitted.assistant,
    ...pluralSynthesisCountFields(
      remainingBefore,
      answerer.answer.remainingSynthesisCalls?.(),
      reservedBefore,
      answerer.answer.reservedSynthesisOutputTokens?.(),
      completedBefore,
      answerer.answer.completedSynthesisCalls?.(),
    ),
  };
  const normalized = normalizeGroundedAnswerAssessment(
    assistant,
    currentOwnAssessmentPolicy(ctx.deps),
    ctx.correlationId,
    ctx.content,
    undefined,
    conversationOnlyHybridAnswer(fitted),
  );
  const validated = validatedHybridEvidence(fitted.promptCtx, normalized, fitted.sent);
  const repaired = await repairHybridAnswer(
    fitted.promptCtx,
    answerer,
    validated,
    fitted.sent,
    observe,
  );
  return { ...fitted, assistant: qualifiedRefusal(ctx, repaired, fitted) };
}

function fitHybridWithinWindow(
  ctx: HybridGroundedAskCtx,
  answerer: ResolvedAnswerer,
  selected: readonly SelectedCandidate<HybridPayload>[],
): Promise<FittedHybridAnswer> {
  let retainedPlan: HybridAnswerPlan | undefined;
  return withAdoptedContextWindowRetry(
    ctx.deps,
    {
      modelId: ctx.modelId,
      surface: "grounded",
      correlationId: ctx.correlationId,
      settleRetryFailure: (error, originalFailure) =>
        settleHybridRetry(ctx, answerer, retainedPlan, error, originalFailure),
    },
    (attempt) =>
      hybridAnswerAttempt(ctx, answerer, selected, attempt.retryFollows, (plan) => {
        if (!attempt.retrying) retainedPlan = plan;
      }),
  );
}

function settleHybridRetry(
  ctx: HybridGroundedAskCtx,
  answerer: ResolvedAnswerer,
  plan: HybridAnswerPlan | undefined,
  error: unknown,
  originalFailure: unknown,
): FittedHybridAnswer | undefined {
  if (plan === undefined) return undefined;
  const response = ctx.deps.chatToolTurn?.settleRetryFailure(
    error,
    originalFailure,
    ctx.modelId,
    ctx.signal,
  );
  if (response === undefined) return undefined;
  const assistant = withPlainSourceMarkers(
    hybridGatewayAnswerResult(response, ctx.modelId),
    plan.sent,
  );
  return {
    ...plan,
    assistant: {
      ...assistant,
      usage: answerer.answer.takeFailedSynthesisUsage?.() ?? assistant.usage,
    },
  };
}

function expandHybridHistory(
  initial: HybridGroundedAskCtx,
  passages: FittedPassages,
): HybridGroundedAskCtx {
  const { promptCtx } = fitGroundedHistory(
    initial.deps.groundedHistory,
    hybridSynthesisProfile(initial),
    { promptCtx: initial, messages: hybridPromptMessages(initial, passages) },
    (answerContent) => {
      const expanded = { ...initial, answerContent };
      return { promptCtx: expanded, messages: hybridPromptMessages(expanded, passages) };
    },
  );
  return promptCtx;
}

async function hybridAnswerAttempt(
  ctx: HybridGroundedAskCtx,
  answerer: ResolvedAnswerer,
  selected: readonly SelectedCandidate<HybridPayload>[],
  retryFollows: (error: unknown) => boolean,
  observePlan: (plan: HybridAnswerPlan) => void,
): Promise<FittedHybridAnswer> {
  const budget = ctx.originalSynthesisBudget ?? modelWindowAwareBudget(ctx.deps, ctx.modelId);
  const usage = hybridRetrievalUsage(ctx);
  const initial = hybridContextWithinWindow(
    {
      ...ctx,
      synthesisInputTokensMax: Math.max(0, budget.modelInputTokensMax - usage.promptTokens),
    },
    selected,
  );
  const passages = hybridCandidatesWithinWindow(initial, selected);
  const { sent, passageChars } = passages;
  const promptCtx = expandHybridHistory(initial, passages);
  const user = hybridUserMessage(promptCtx, sent);
  const system = hybridSystemPrompt(ctx.deps, passages);
  ctx.assertEvidenceCurrent?.();
  logFittedHybridSelection(promptCtx, sent, system, user);
  observePlan({ sent, passageChars, promptCtx });
  const observeContextDispatch =
    answerer.knowledgeStore === undefined
      ? undefined
      : beginKnowledgeContextAudit(
          answerer.knowledgeStore,
          sent.filter(isConnectorCandidate).map((selected) => selected.payload.reference),
          ctx.modelId,
        );
  const answered = normalizeGroundedAnswerPayload(
    await answerer.answer(system, user, {
      retryFollows,
      observeContextDispatch,
      sourceEvidenceCount: sent.length,
      modelInputTokensMax: budget.modelInputTokensMax - usage.promptTokens,
      modelOutputTokensMax: budget.modelOutputTokensMax - usage.completionTokens,
      ...(budget.elapsedMsMax === null
        ? {}
        : { deadlineAtMs: (ctx.startedAtMs ?? Date.now()) + budget.elapsedMsMax }),
    }),
  );
  const assistant = withPlainSourceMarkers(answered, sent);
  if (assistant.modelInvoked !== false) observeContextDispatch?.();
  return { assistant, sent, passageChars, promptCtx };
}

// A model that writes a source's name into its marker (`[1, Lastenheft]`) cited that source: the
// marker is made plain before the repair, the reconciliation and the stored answer read it.
function withPlainSourceMarkers(
  answer: GroundedAnswerResult,
  sent: readonly SelectedCandidate<HybridPayload>[],
): GroundedAnswerResult {
  const names = new Map(
    sent.map((candidate) => [
      candidate.marker,
      [candidate.sourceLabel, passagePromptLabel(candidate.sourceLabel, true)],
    ]),
  );
  const plain = plainCitationMarkers(answer.content, (index) => names.get(index) ?? []);
  return plain.rewritten === 0
    ? answer
    : { ...answer, content: plain.text, namedMarkerCount: plain.rewritten };
}

function logFittedHybridSelection(
  ctx: HybridGroundedAskCtx,
  selected: readonly SelectedCandidate<HybridPayload>[],
  system: string,
  user: string,
): void {
  const profile = hybridSynthesisProfile(ctx);
  logGroundedPromptSelection(
    ctx.correlationId,
    {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      sentEvidencePacks: sentFolderPacks(ctx.folderOmissionPacks ?? [], selected),
      protectedSkill: hybridSkillUsage(ctx),
    },
    profile?.effectiveInputBudget ?? 0,
    profile?.tokenAccounting,
  );
}

function hybridRetrievalUsage(ctx: HybridGroundedAskCtx): GroundedAnswerResult["usage"] {
  return {
    promptTokens: (ctx.folderOmissionPacks ?? []).reduce(
      (sum, source) => sum + source.pack.usage.modelInputTokens,
      0,
    ),
    completionTokens: (ctx.folderOmissionPacks ?? []).reduce(
      (sum, source) => sum + source.pack.usage.modelOutputTokens,
      0,
    ),
  };
}

function hybridSynthesisProfile(
  ctx: HybridGroundedAskCtx,
): ReturnType<typeof currentContextProfileForModel> {
  const profile = currentContextProfileForModel(ctx.deps, ctx.modelId) ?? DEFAULT_CONTEXT_PROFILE;
  return {
    ...profile,
    effectiveInputBudget: Math.min(
      profile.effectiveInputBudget,
      ctx.synthesisInputTokensMax ?? profile.effectiveInputBudget,
    ),
  };
}

function validatedHybridEvidence(
  ctx: HybridGroundedAskCtx,
  assistant: GroundedAnswerResult,
  sent: readonly SelectedCandidate<HybridPayload>[],
): GroundedAnswerResult {
  const sentEvidencePacks = sentFolderPacks(ctx.folderOmissionPacks ?? [], sent);
  const evidenceScopeIndex = verifiedPluralInsufficiencyScopeIndex(
    ctx.folderOmissionPacks ?? [],
    assistant.content,
    sentEvidencePacks,
    ctx.insufficiencyScopeIndex,
  );
  return {
    ...assistant,
    insufficiencyDeclarations: undefined,
    evidenceScopeIndex,
    sentEvidencePacks,
    filesInPrompt: sentGroundedFileCount(sentEvidencePacks),
    ...validateGroundedAnswerEvidence(assistant.content, evidenceScopeIndex, ctx.content),
  };
}

function hybridRepairPack(ctx: HybridGroundedAskCtx): ConnectedContextPack | undefined {
  const sources = ctx.folderOmissionPacks ?? [];
  const original = sources[0]?.pack;
  if (original === undefined) return undefined;
  return {
    ...original,
    usage: {
      ...original.usage,
      modelInputTokens: sources.reduce(
        (sum, source) => sum + source.pack.usage.modelInputTokens,
        0,
      ),
      modelOutputTokens: sources.reduce(
        (sum, source) => sum + source.pack.usage.modelOutputTokens,
        0,
      ),
    },
  };
}

async function repairHybridAnswer(
  ctx: HybridGroundedAskCtx,
  answerer: ResolvedAnswerer,
  answer: GroundedAnswerResult,
  sent: readonly SelectedCandidate<HybridPayload>[],
  observeCitationBehaviour: ReturnType<typeof citationBehaviourObserverFor>,
): Promise<RepairedHybridAnswer> {
  const budget = ctx.originalSynthesisBudget ?? modelWindowAwareBudget(ctx.deps, ctx.modelId);
  const pack = hybridRepairPack(ctx);
  let budgetRefused = false;
  const repair = answerer.answer.repair;
  const repairContext = {
    question: ctx.answerContent ?? ctx.content,
    pack,
    budget,
    answer,
    nowMs: Date.now,
    numericMarkers: new Set(sent.map((candidate) => candidate.marker)),
    ...(budget.elapsedMsMax === null
      ? {}
      : { deadlineAtMs: (ctx.startedAtMs ?? Date.now()) + budget.elapsedMsMax }),
    ...(repair === undefined
      ? {}
      : {
          invokeRepair: async (
            original: string,
            options: GroundedAnswerOptions,
          ): Promise<GroundedAnswerPayload> => {
            ctx.assertEvidenceCurrent?.();
            const result = withPlainSourceMarkers(
              normalizeGroundedAnswerPayload(await repair(original, options)),
              sent,
            );
            budgetRefused = result.modelInvoked === false;
            return result;
          },
        }),
    deps: {
      answerer: pluralSynthesisMetadata(answerer.answer),
      signal: ctx.signal,
      reliableCitationBehaviour: citationBehaviourFor(ctx.deps, ctx.modelId),
      observeCitationBehaviour,
      toolTurn: ctx.deps.chatToolTurn,
    },
  };
  const repaired = await repairGroundedAnswer(repairContext);
  const finalAnswer = finalPluralRepairAnswer(repairContext, repaired, budgetRefused);
  recordHybridGroundedAnswer(ctx, finalAnswer, repaired.failure);
  return finalAnswer;
}

function recordHybridGroundedAnswer(
  ctx: HybridGroundedAskCtx,
  finalAnswer: GroundedAnswerResult & {
    readonly citationRepairDisposition: CitationRepairDisposition;
  },
  failure: unknown,
): void {
  const packs = (ctx.folderOmissionPacks ?? []).map((source) => source.pack);
  recordPluralGroundedAnswer(
    packs,
    finalAnswer,
    finalAnswer.citationRepairDisposition,
    ctx.correlationId,
    failure,
    currentOwnAssessmentPolicy(ctx.deps),
  );
  if (packs.length === 0 && failure !== undefined)
    recordPluralCitationRepairFailure(ctx.deps, ctx.correlationId, failure);
}

interface HybridFinalizeInput {
  readonly selected: readonly SelectedCandidate<HybridPayload>[];
  readonly passageChars: number;
  /** Candidates selected before the window fit; more than `selected` means the window trimmed. */
  readonly availableReferenceCount: number;
  readonly limits: ReturnType<typeof currentGroundingLimits>;
  readonly assistant: GroundedAnswerResult;
  readonly reranker: GroundedRerankerDiagnostics;
}

// Assemble the hybrid answer, judge its selected folder and connector evidence (#2563, #2947), and
// attach the result. Extracted from answerAndAssemble to keep both functions under the LOC bound.
async function finalizeHybridAnswer(
  ctx: HybridGroundedAskCtx,
  store: KnowledgeStore,
  meta: AnswerMeta,
  input: HybridFinalizeInput,
): Promise<RouteResult> {
  const sources: RetrievedSources = {
    folders: fittedFolderDiagnostics(meta.folderResult.retrieved, input.selected),
    connectors: meta.connectorResult.retrieved,
    skipped: meta.connectorResult.skipped,
    skippedFolders: meta.folderResult.skipped,
    folderSourceCount: meta.folderScopeCount,
    connectorSourceCount: meta.connectorScopeCount,
  };
  const uncertainty = await evaluateHybridUncertainty(
    ctx,
    input.assistant.content,
    sources,
    input.selected,
  );
  return publishHybridAnswer({ ctx, store, sources, ...input, uncertainty });
}

function publishHybridAnswer(
  input: Omit<AssembleHybridAnswerInput, "ids"> & {
    readonly uncertainty: readonly GroundedUncertainty[];
  },
): RouteResult {
  const { ctx, store, selected, assistant, uncertainty } = input;
  ensureNotCancelled(ctx.signal);
  // No provider awaits between this check and the message, evidence, and citation writes.
  ctx.assertEvidenceCurrent?.();
  const [user, message] = persistHybridGroundedExchange(ctx, assistant.content);
  const answer = assembleHybridAnswer({
    ...input,
    ids: { userMessageId: user.id, assistantMessageId: message.id },
  });
  const previewCitations = selectedConnectorPreviewCitations(
    store,
    selected,
    currentContentRedactor(ctx.deps),
  );
  const completedAnswer = withHybridAnswerDuration(
    {
      ...answer,
      content: message.content,
      uncertainty: [...answer.uncertainty, ...uncertainty],
    },
    ctx,
  );
  ctx.deps.store.attachGroundedAnswer(message.id, completedAnswer, previewCitations);
  return { status: 200, body: completedAnswer };
}

function persistHybridGroundedExchange(
  ctx: HybridGroundedAskCtx,
  assistantContent: string,
): readonly [ChatMessage, ChatMessage] {
  return persistGroundedExchange(
    ctx.deps,
    ctx.chat.id,
    redactString(currentContentRedactor(ctx.deps), ctx.content),
    redactString(currentContentRedactor(ctx.deps), assistantContent),
    ctx.userMessage,
  );
}

// Expected domain failures retain their canonical mapping. Unexpected failures reach the shared
// route boundary with their original cause, which emits body-free diagnostics and an opaque 500.
function mapHybridError(
  error: unknown,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): RouteResult {
  if (error instanceof KnowledgeEmbeddingEpochChanged) {
    return knowledgeEmbeddingEpochChangedResult(error, deps, correlationId);
  }
  const gatewayResult = mappedGatewayError(error, deps, correlationId);
  if (gatewayResult !== undefined) return gatewayResult;
  // GRD-016: mirror the single-source and multi-source paths — a vague/no-anchor question
  // (ClarificationNeededError) or a typed workspace read error is a client-actionable 400, not
  // an opaque 500. Without these branches a folders+connectors ask with no anchors 500s.
  if (error instanceof ClarificationNeededError) {
    return clarificationRequest(clarificationUserMessage(error));
  }
  const workspaceResult = mappedWorkspaceError(error, { correlationId });
  if (workspaceResult !== undefined) return workspaceResult;
  throw error;
}
